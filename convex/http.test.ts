/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { Webhook } from "svix";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import schema from "./schema";

const clerk = vi.hoisted(() => ({
  users: { getUser: vi.fn(), updateUserMetadata: vi.fn() },
  organizations: {
    getOrganization: vi.fn(),
    getOrganizationMembershipList: vi.fn(),
    createOrganizationMembership: vi.fn(),
  },
}));
vi.mock("./clerk", () => ({ clerkClient: clerk }));
const modules = import.meta.glob("./**/*.ts");
const signingSecret = `whsec_${btoa("unit-test-signature-only")}`;
const currentProfile = {
  id: "new_customer",
  firstName: "New",
  lastName: "Customer",
  imageUrl: "https://example.com/customer.png",
  primaryEmailAddressId: "email_customer",
  emailAddresses: [
    { id: "email_customer", emailAddress: "customer@example.com" },
  ],
  publicMetadata: {},
  banned: false,
  locked: false,
};

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv("TENANCY_MODE", "multi");
  vi.stubEnv("CLERK_WEBHOOK_SECRET", signingSecret);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function deliver(
  t: ReturnType<typeof convexTest>,
  type = "user.created",
  publicMetadata = {},
  dataOverride?: Record<string, unknown>,
) {
  const payload = JSON.stringify({
    type,
    data: dataOverride ?? {
      id: "new_customer",
      first_name: "New",
      last_name: "Customer",
      email_addresses: [{ email_address: "customer@example.com" }],
      unsafe_metadata: { pendingOrganizationSlug: "school" },
      public_metadata: publicMetadata,
    },
  });
  const timestamp = new Date();
  const id = "msg_signup";
  return t.fetch("/clerk-webhook", {
    method: "POST",
    body: payload,
    headers: {
      "svix-id": id,
      "svix-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
      "svix-signature": new Webhook(signingSecret).sign(id, timestamp, payload),
    },
  });
}

function mockOrganization() {
  let pending: string | null = "school";
  const memberships: Array<{ id: string; role: string }> = [];
  clerk.users.getUser.mockImplementation(async () => ({
    ...currentProfile,
    unsafeMetadata: { pendingOrganizationSlug: pending },
  }));
  clerk.users.updateUserMetadata.mockImplementation(async () => {
    pending = null;
  });
  clerk.organizations.getOrganization.mockResolvedValue({
    id: "org_school",
    slug: "school",
    name: "School",
    imageUrl: "https://example.com/school.png",
  });
  clerk.organizations.getOrganizationMembershipList.mockImplementation(
    async () => ({
      data: memberships.map((membership) => ({
        ...membership,
        organization: {
          id: "org_school",
          slug: "school",
          name: "School",
          imageUrl: "",
        },
        publicUserData: {
          userId: "new_customer",
          identifier: "customer@example.com",
        },
      })),
    }),
  );
  clerk.organizations.createOrganizationMembership.mockImplementation(
    async () => {
      const membership = { id: "membership", role: "org:member" };
      memberships.push(membership);
      return membership;
    },
  );
  return memberships;
}

test("signup sync retries a temporary failure, creates the local membership, and accepts replays", async () => {
  mockOrganization();
  clerk.organizations.createOrganizationMembership.mockRejectedValueOnce(
    new Error("Temporary API failure"),
  );
  const t = convexTest(schema, modules);
  expect((await deliver(t)).status).toBe(500);
  expect(clerk.users.updateUserMetadata).not.toHaveBeenCalled();
  expect((await deliver(t)).status).toBe(200);
  expect((await deliver(t)).status).toBe(200);
  const memberships = await t.run((ctx) =>
    ctx.db.query("organizationMembers").collect(),
  );
  expect(memberships).toHaveLength(1);
  expect(memberships[0].role).toBe("member");
  expect(clerk.organizations.getOrganization).toHaveBeenCalledWith({
    slug: "school",
  });
  expect(clerk.users.updateUserMetadata).toHaveBeenCalledWith("new_customer", {
    unsafeMetadata: { pendingOrganizationSlug: null },
  });
  // A late replay must not recreate access that was subsequently revoked.
  await t.run((ctx) =>
    ctx.db.delete("organizationMembers", memberships[0]._id),
  );
  expect((await deliver(t)).status).toBe(200);
  expect(
    await t.run((ctx) => ctx.db.query("organizationMembers").collect()),
  ).toEqual([]);
});

test("user.updated can complete pending signup without downgrading an existing administrator", async () => {
  const memberships = mockOrganization();
  memberships.push({ id: "existing_admin", role: "org:admin" });
  const t = convexTest(schema, modules);
  expect((await deliver(t, "user.updated")).status).toBe(200);
  expect(
    clerk.organizations.createOrganizationMembership,
  ).not.toHaveBeenCalled();
  expect(
    await t.run((ctx) => ctx.db.query("organizationMembers").collect()),
  ).toMatchObject([{ clerkMembershipId: "existing_admin", role: "admin" }]);
});

test("a concurrent delivery that created the remote membership can still finish local sync", async () => {
  const memberships = mockOrganization();
  clerk.organizations.createOrganizationMembership.mockImplementationOnce(
    async () => {
      memberships.push({ id: "raced_member", role: "org:member" });
      throw new Error("Already a member");
    },
  );
  const t = convexTest(schema, modules);
  expect((await deliver(t)).status).toBe(200);
  expect(
    await t.run((ctx) => ctx.db.query("organizationMembers").collect()),
  ).toHaveLength(1);
});

test("single-tenant sync preserves the superadmin role without writing back to Clerk metadata", async () => {
  vi.stubEnv("TENANCY_MODE", "single");
  vi.stubEnv("DEFAULT_TENANT_SLUG", "school");
  clerk.users.getUser.mockResolvedValue({
    ...currentProfile,
    publicMetadata: { isSuperAdmin: true },
    unsafeMetadata: {},
  });
  const t = convexTest(schema, modules);
  expect(
    (await deliver(t, "user.created", { isSuperAdmin: true })).status,
  ).toBe(200);
  expect(
    (await deliver(t, "user.created", { isSuperAdmin: true })).status,
  ).toBe(200);
  expect((await deliver(t, "user.updated", { role: "member" })).status).toBe(
    200,
  );
  expect(
    await t.run((ctx) => ctx.db.query("organizationMembers").collect()),
  ).toMatchObject([{ role: "superadmin" }]);
  expect(
    clerk.organizations.createOrganizationMembership,
  ).not.toHaveBeenCalled();
  expect(clerk.users.updateUserMetadata).not.toHaveBeenCalled();
});

test("an invalid signature is rejected before any Clerk API call", async () => {
  const t = convexTest(schema, modules);
  const response = await t.fetch("/clerk-webhook", {
    method: "POST",
    body: "{}",
  });
  expect(response.status).toBe(400);
  expect(clerk.users.getUser).not.toHaveBeenCalled();
  expect(clerk.users.updateUserMetadata).not.toHaveBeenCalled();
});

test.each(["user.created", "user.updated"])(
  "%s replays preserve the current Clerk profile instead of stale event fields",
  async (type) => {
    mockOrganization();
    const t = convexTest(schema, modules);
    expect((await deliver(t)).status).toBe(200);
    const latestProfile = {
      ...currentProfile,
      firstName: "Latest",
      lastName: "Profile",
      imageUrl: "https://example.com/latest.png",
      primaryEmailAddressId: "latest_email",
      emailAddresses: [
        { id: "secondary_email", emailAddress: "secondary@example.com" },
        { id: "latest_email", emailAddress: "latest@example.com" },
      ],
      unsafeMetadata: {},
    };
    clerk.users.getUser.mockResolvedValue(latestProfile);

    expect((await deliver(t, "user.updated")).status).toBe(200);
    expect((await deliver(t, type)).status).toBe(200);
    const users = await t.run((ctx) => ctx.db.query("users").collect());
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      clerkId: latestProfile.id,
      firstName: latestProfile.firstName,
      lastName: latestProfile.lastName,
      email: "latest@example.com",
      imageUrl: latestProfile.imageUrl,
    });
  },
);

test("cleared Clerk profile fields do not fall back to data in an old event", async () => {
  mockOrganization();
  const t = convexTest(schema, modules);
  expect((await deliver(t)).status).toBe(200);
  clerk.users.getUser.mockResolvedValue({
    ...currentProfile,
    firstName: null,
    lastName: null,
    imageUrl: "",
    primaryEmailAddressId: null,
    emailAddresses: [],
    unsafeMetadata: {},
  });
  expect((await deliver(t)).status).toBe(200);
  const users = await t.run((ctx) => ctx.db.query("users").collect());
  expect(users).toHaveLength(1);
  expect(users[0]).toMatchObject({
    firstName: "",
    lastName: "",
    email: "user_new_customer@temp.clerk",
  });
  expect(users[0].imageUrl).toBeUndefined();
});

test.each([100, 200])(
  "overlapping user webhooks cannot restore admin from updatedAt=%s",
  async (olderUpdatedAt) => {
    vi.stubEnv("TENANCY_MODE", "single");
    vi.stubEnv("DEFAULT_TENANT_SLUG", "school");
    const t = convexTest(schema, modules);
    let release!: (value: unknown) => void;
    let entered!: () => void;
    const hasEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const snapshot = new Promise((resolve) => {
      release = resolve;
    });
    clerk.users.getUser
      .mockImplementationOnce(() => {
        entered();
        return snapshot;
      })
      .mockResolvedValue({
        ...currentProfile,
        updatedAt: 200,
        publicMetadata: { role: "member" },
        unsafeMetadata: {},
      });
    const older = deliver(t, "user.updated");
    await hasEntered;
    expect((await deliver(t, "user.updated")).status).toBe(200);
    release({
      ...currentProfile,
      updatedAt: olderUpdatedAt,
      publicMetadata: { role: "admin" },
      unsafeMetadata: {},
    });
    expect((await older).status).toBe(200);
    expect(
      await t.run((ctx) => ctx.db.query("organizationMembers").unique()),
    ).toMatchObject({ role: "member" });
    expect(clerk.users.updateUserMetadata).not.toHaveBeenCalled();
  },
);

test("an in-flight membership snapshot cannot undo a completed revocation", async () => {
  const t = convexTest(schema, modules);
  const data = {
    id: "membership",
    role: "org:member",
    public_user_data: {
      user_id: "new_customer",
      identifier: "customer@example.com",
    },
    organization: { id: "org_school", name: "School", slug: "school" },
  };
  const { internal } = await import("./_generated/api");
  await t.mutation(internal.members.upsertFromClerk, { data });
  let release!: (value: unknown) => void;
  let entered!: () => void;
  const hasEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const snapshot = new Promise((resolve) => {
    release = resolve;
  });
  clerk.organizations.getOrganizationMembershipList
    .mockImplementationOnce(() => {
      entered();
      return snapshot;
    })
    .mockResolvedValue({ data: [] });
  const older = deliver(t, "organizationMembership.created", {}, data);
  await hasEntered;
  expect(
    (await deliver(t, "organizationMembership.deleted", {}, data)).status,
  ).toBe(200);
  release({
    data: [
      {
        id: "membership",
        role: "org:member",
        organization: {
          id: "org_school",
          name: "School",
          slug: "school",
          imageUrl: "",
        },
        publicUserData: {
          userId: "new_customer",
          identifier: "customer@example.com",
        },
      },
    ],
  });
  expect((await older).status).toBe(200);
  expect(
    await t.run((ctx) => ctx.db.query("organizationMembers").collect()),
  ).toEqual([]);
});

test("late membership creation and update events cannot restore revoked access", async () => {
  const t = convexTest(schema, modules);
  const data = {
    id: "old_membership",
    role: "org:member",
    public_user_data: {
      user_id: "new_customer",
      identifier: "customer@example.com",
    },
    organization: { id: "org_school", name: "School", slug: "school" },
  };
  const { internal } = await import("./_generated/api");
  await t.mutation(internal.members.upsertFromClerk, { data });
  clerk.organizations.getOrganizationMembershipList.mockResolvedValue({
    data: [],
  });
  expect(
    (await deliver(t, "organizationMembership.created", {}, data)).status,
  ).toBe(200);
  expect(
    (await deliver(t, "organizationMembership.updated", {}, data)).status,
  ).toBe(200);
  expect(
    await t.run((ctx) => ctx.db.query("organizationMembers").collect()),
  ).toEqual([]);
});

test("an old membership deletion keeps the replacement's current identity and role", async () => {
  const t = convexTest(schema, modules);
  const data = {
    id: "old_membership",
    role: "org:member",
    public_user_data: {
      user_id: "new_customer",
      identifier: "customer@example.com",
    },
    organization: { id: "org_school", name: "School", slug: "school" },
  };
  const { internal } = await import("./_generated/api");
  await t.mutation(internal.members.upsertFromClerk, { data });
  clerk.organizations.getOrganizationMembershipList.mockResolvedValue({
    data: [
      {
        id: "current_membership",
        role: "org:admin",
        organization: {
          id: "org_school",
          name: "School",
          slug: "school",
          imageUrl: "",
        },
        publicUserData: { userId: "new_customer" },
      },
    ],
  });
  expect(
    (await deliver(t, "organizationMembership.deleted", {}, data)).status,
  ).toBe(200);
  expect(
    await t.run((ctx) => ctx.db.query("organizationMembers").collect()),
  ).toMatchObject([{ clerkMembershipId: "current_membership", role: "admin" }]);
});

test("replaying a user event after Clerk deletion is acknowledged without resurrecting the account", async () => {
  const t = convexTest(schema, modules);
  clerk.users.getUser.mockRejectedValueOnce({ status: 404 });
  expect((await deliver(t)).status).toBe(200);
  clerk.users.getUser.mockResolvedValue({
    ...currentProfile,
    unsafeMetadata: {},
  });
  expect((await deliver(t)).status).toBe(200);
  expect(await t.run((ctx) => ctx.db.query("users").collect())).toEqual([]);
  expect(
    await t.run((ctx) => ctx.db.query("clerkUserTombstones").unique()),
  ).toMatchObject({
    clerkId: "new_customer",
  });
});
