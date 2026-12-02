/// <reference types="vite/client" />
import type { User } from "@clerk/backend";
import type { FunctionArgs, FunctionReference } from "convex/server";
import type { Id } from "./_generated/dataModel";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { POST } from "../app/api/organizations/[tenant]/coaches/route";
import {
  PATCH,
  DELETE,
} from "../app/api/organizations/[tenant]/coaches/[coachId]/route";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { provision, updateAssignment, getAccount } from "./coaches";
import { rollbackCreation, deleteLocal } from "./coachAccountDeletions";
import { clerkProfile } from "./lib/clerkProfile";

const mocks = vi.hoisted(() => ({
  action: vi.fn(),
  access: vi.fn(),
  auth: vi.fn(),
  users: {
    createUser: vi.fn(),
    getUserList: vi.fn(),
    getUser: vi.fn(),
    updateUser: vi.fn(),
    updateUserMetadata: vi.fn(),
    updateUserProfileImage: vi.fn(),
    getOrganizationMembershipList: vi.fn(),
    banUser: vi.fn(),
    unbanUser: vi.fn(),
    unlockUser: vi.fn(),
    deleteUser: vi.fn(),
  },
  organizations: {
    createOrganizationMembership: vi.fn(),
    getOrganizationMembershipList: vi.fn(),
  },
  emailAddresses: {
    createEmailAddress: vi.fn(),
    updateEmailAddress: vi.fn(),
    deleteEmailAddress: vi.fn(),
  },
}));
vi.mock("./clerk", () => ({ clerkClient: mocks }));
vi.mock("server-only", () => ({}));
vi.mock("convex/nextjs", () => ({ fetchAction: mocks.action }));
vi.mock("@clerk/nextjs/server", () => ({ auth: mocks.auth }));
vi.mock("@/lib/auth/tenant-access", () => ({ getTenantAccess: mocks.access }));

const modules = import.meta.glob("./**/*.ts");
const remoteUsers = new Map<string, User>();
const memberships: Array<{
  id: string;
  role: string;
  organization: { id: string; name: string; slug: string; imageUrl: string };
}> = [];
let revision = 0;
let nextUser = 0;
let nextEmail = 0;

function remoteUser(id: string, changes: Partial<User> = {}): User {
  return {
    id,
    firstName: "Coach",
    lastName: "Test",
    emailAddresses: [{ id: `email_${id}`, emailAddress: "coach@example.com" }],
    primaryEmailAddressId: `email_${id}`,
    imageUrl: "",
    publicMetadata: {},
    banned: false,
    locked: false,
    updatedAt: ++revision,
    ...changes,
  } as User;
}

function readRemote(id: string) {
  const user = remoteUsers.get(id);
  if (!user) throw { status: 404 };
  return structuredClone(user);
}

function changeRemote(id: string, changes: Partial<User>) {
  const user = { ...readRemote(id), ...changes, updatedAt: ++revision } as User;
  remoteUsers.set(id, user);
  return structuredClone(user);
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubEnv("TENANCY_MODE", "single");
  vi.stubEnv("DEFAULT_TENANT_SLUG", "school");
  remoteUsers.clear();
  memberships.length = 0;
  revision = 0;
  nextUser = 0;
  nextEmail = 0;
  mocks.auth.mockResolvedValue({
    userId: "admin",
    getToken: async () => "test-token",
  });
  mocks.access.mockResolvedValue({ hasAccess: true, isAdmin: true });
  mocks.users.createUser.mockImplementation(async (args) => {
    const id = `created_${++nextUser}`;
    const user = remoteUser(id, {
      firstName: args.firstName,
      lastName: args.lastName,
      publicMetadata: args.publicMetadata ?? {},
      externalId: args.externalId ?? null,
      emailAddresses: [
        { id: `email_${id}`, emailAddress: args.emailAddress[0] },
      ] as User["emailAddresses"],
    });
    remoteUsers.set(id, user);
    return structuredClone(user);
  });
  mocks.users.getUser.mockImplementation(async (id) => readRemote(id));
  mocks.users.getUserList.mockImplementation(async (args) => ({
    data: [...remoteUsers.values()].filter((user) =>
      args.externalId.includes(user.externalId),
    ),
  }));
  mocks.users.updateUserMetadata.mockImplementation(async (id, args) =>
    changeRemote(id, {
      publicMetadata: {
        ...readRemote(id).publicMetadata,
        ...args.publicMetadata,
      },
    }),
  );
  mocks.organizations.getOrganizationMembershipList.mockImplementation(
    async () => ({
      data: structuredClone(memberships),
    }),
  );
  mocks.users.getOrganizationMembershipList.mockImplementation(async () => ({
    data: structuredClone(memberships),
  }));
  mocks.users.updateUser.mockImplementation(async (id, args) =>
    changeRemote(id, {
      ...(args.firstName !== undefined ? { firstName: args.firstName } : {}),
      ...(args.lastName !== undefined ? { lastName: args.lastName } : {}),
      ...(args.primaryEmailAddressID
        ? { primaryEmailAddressId: args.primaryEmailAddressID }
        : {}),
    }),
  );
  mocks.users.banUser.mockImplementation(async (id) =>
    changeRemote(id, { banned: true }),
  );
  mocks.users.unbanUser.mockImplementation(async (id) =>
    changeRemote(id, { banned: false }),
  );
  mocks.users.unlockUser.mockImplementation(async (id) =>
    changeRemote(id, { locked: false }),
  );
  mocks.users.deleteUser.mockImplementation(async (id) => {
    readRemote(id);
    remoteUsers.delete(id);
    return { id, deleted: true };
  });
  mocks.users.updateUserProfileImage.mockImplementation(async (id) =>
    changeRemote(id, { imageUrl: "https://example.com/coach.webp" }),
  );
  mocks.emailAddresses.createEmailAddress.mockImplementation(async (args) => {
    const user = readRemote(args.userId);
    const id = `email_added_${++nextEmail}`;
    changeRemote(user.id, {
      emailAddresses: [
        ...user.emailAddresses,
        {
          id,
          emailAddress: args.emailAddress,
          verification: { status: args.verified ? "verified" : "unverified" },
        },
      ] as User["emailAddresses"],
      ...(args.primary ? { primaryEmailAddressId: id } : {}),
    });
    return { id };
  });
  mocks.emailAddresses.updateEmailAddress.mockImplementation(
    async (emailId, args) => {
      for (const user of remoteUsers.values()) {
        const address = user.emailAddresses.find(
          (email) => email.id === emailId,
        );
        if (!address) continue;
        changeRemote(user.id, {
          ...(args.primary ? { primaryEmailAddressId: emailId } : {}),
          emailAddresses: user.emailAddresses.map((email) =>
            email.id === emailId
              ? {
                  ...email,
                  verification: {
                    status: args.verified
                      ? "verified"
                      : email.verification?.status,
                  },
                }
              : email,
          ) as User["emailAddresses"],
        });
        return { id: emailId };
      }
      throw { status: 404 };
    },
  );
  mocks.emailAddresses.deleteEmailAddress.mockImplementation(
    async (emailId) => {
      for (const user of remoteUsers.values())
        if (user.emailAddresses.some((email) => email.id === emailId)) {
          if (user.primaryEmailAddressId === emailId) throw { status: 400 };
          changeRemote(user.id, {
            emailAddresses: user.emailAddresses.filter(
              (email) => email.id !== emailId,
            ),
          });
        }
      return { id: emailId };
    },
  );
  mocks.organizations.createOrganizationMembership.mockImplementation(
    async (args) => {
      const membership = {
        id: "membership",
        role: args.role,
        organization: {
          id: args.organizationId,
          name: "School",
          slug: "school",
          imageUrl: "",
        },
      };
      memberships.push(membership);
      return membership;
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const organizationId = await ctx.db.insert("organizations", {
      clerkOrgId: "org_school",
      slug: "school",
      name: "School",
      createdAt: 1,
    });
    const adminId = await ctx.db.insert("users", {
      clerkId: "admin",
      firstName: "Admin",
      lastName: "Test",
      email: "admin@example.com",
      isActive: true,
      isSuperAdmin: false,
    });
    await ctx.db.insert("organizationMembers", {
      organizationId,
      userId: adminId,
      clerkMembershipId: "membership_admin",
      role: "admin",
      createdAt: 1,
    });
    const programId = await ctx.db.insert("programs", {
      organizationId,
      name: "Soccer",
      isDraft: false,
      formDefinition: "{}",
      createdBy: adminId,
      createdAt: 1,
      updatedAt: 1,
    });
    const positionId = await ctx.db.insert("programCoachOptions", {
      programId,
      name: "Coach",
      normalizedName: "coach",
      kind: "position",
      createdBy: adminId,
      createdAt: 1,
    });
    const placeId = await ctx.db.insert("programCoachOptions", {
      programId,
      name: "Field",
      normalizedName: "field",
      kind: "place",
      createdBy: adminId,
      createdAt: 1,
    });
    return { organizationId, adminId, programId, positionId, placeId };
  });
  const admin = t.withIdentity({ subject: "admin" });
  mocks.action.mockImplementation(
    async (
      reference: FunctionReference<"action", "public">,
      args: Record<string, unknown>,
    ) => admin.action(reference, args),
  );
  const profile = {
    organizationSlug: "school",
    programId: ids.programId,
    positionId: ids.positionId,
    firstName: " Coach ",
    lastName: " Test ",
    email: " COACH@example.com ",
    isActive: true,
  };
  const input = { ...profile, password: " fake-password-with-spaces " };
  const create = async () => admin.action(api.coachAccounts.create, input);
  const userForCoach = async (coachId: Awaited<ReturnType<typeof create>>) =>
    t.run(async (ctx) => {
      const coach = (await ctx.db.get("coaches", coachId))!;
      return (await ctx.db.get("users", coach.userId))!;
    });
  return { t, admin, ...ids, input, profile, create, userForCoach };
}

function request(
  method: string,
  fields: Record<string, string>,
  path = "/api/coaches",
) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return new Request(`http://localhost${path}`, { method, body });
}

test("a failed email edit followed by a corrected save leaves no unwanted verified address", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  mocks.users.updateUser.mockRejectedValueOnce({ status: 503 });
  await expect(
    f.admin.action(api.coachAccounts.update, {
      ...f.profile,
      coachId,
      email: "wrong-mailbox@example.com",
    }),
  ).rejects.toThrow("Some account changes");
  await f.admin.action(api.coachAccounts.update, {
    ...f.profile,
    coachId,
    email: "right-mailbox@example.com",
  });
  expect((await f.userForCoach(coachId)).email).toBe(
    "right-mailbox@example.com",
  );
  expect(
    readRemote(user.clerkId).emailAddresses.map((email) => email.emailAddress),
  ).not.toContain("wrong-mailbox@example.com");
  for (const [, args] of mocks.users.updateUser.mock.calls)
    expect(args).not.toHaveProperty("password");
});

test("an email switch rejected before commit keeps the current email and existing secondary addresses", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  changeRemote(user.clerkId, {
    emailAddresses: [
      ...readRemote(user.clerkId).emailAddresses,
      {
        id: "kept_secondary",
        emailAddress: "keep@example.com",
      },
    ] as User["emailAddresses"],
  });
  mocks.emailAddresses.createEmailAddress.mockRejectedValueOnce({
    status: 422,
  });
  await expect(
    f.admin.action(api.coachAccounts.update, {
      ...f.profile,
      coachId,
      email: "wrong-mailbox@example.com",
    }),
  ).rejects.toThrow("Some account changes");
  expect((await f.userForCoach(coachId)).email).toBe("coach@example.com");
  expect(
    readRemote(user.clerkId).emailAddresses.map((email) => email.emailAddress),
  ).toEqual(["coach@example.com", "keep@example.com"]);
  expect(mocks.emailAddresses.deleteEmailAddress).not.toHaveBeenCalled();
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toEqual([]);
});

test("saving an unchanged primary email does not modify any login address", async () => {
  const f = await setup();
  const coachId = await f.create();
  await f.admin.action(api.coachAccounts.update, { ...f.profile, coachId });
  expect(mocks.emailAddresses.createEmailAddress).not.toHaveBeenCalled();
  expect(mocks.emailAddresses.updateEmailAddress).not.toHaveBeenCalled();
  expect(mocks.emailAddresses.deleteEmailAddress).not.toHaveBeenCalled();
});

test("a primary email switch with a lost reply finishes old-email cleanup and synchronizes its actual result", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  const createEmail =
    mocks.emailAddresses.createEmailAddress.getMockImplementation()!;
  mocks.emailAddresses.createEmailAddress.mockImplementationOnce(
    async (args) => {
      await createEmail(args);
      throw { status: 503 };
    },
  );
  await expect(
    f.admin.action(api.coachAccounts.update, {
      ...f.profile,
      coachId,
      email: "new@example.com",
    }),
  ).rejects.toThrow("Some account changes");
  expect((await f.userForCoach(coachId)).email).toBe("new@example.com");
  expect(
    readRemote(user.clerkId).emailAddresses.map((email) => email.emailAddress),
  ).toEqual(["new@example.com"]);
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toEqual([]);
});

test("old-email cleanup remains in the existing job until Clerk can finish it", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  const oldPrimaryId = readRemote(user.clerkId).primaryEmailAddressId;
  mocks.emailAddresses.deleteEmailAddress
    .mockRejectedValueOnce({ status: 503 })
    .mockRejectedValueOnce({ status: 503 });
  vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(
    f.admin.action(api.coachAccounts.update, {
      ...f.profile,
      coachId,
      email: "new@example.com",
    }),
  ).rejects.toThrow("Some account changes");
  const pending = await f.t.run((ctx) =>
    ctx.db.query("clerkAccountChanges").unique(),
  );
  expect(pending).toMatchObject({
    kind: "profile",
    emailChange: {
      emailAddress: "new@example.com",
      previousPrimaryId: oldPrimaryId,
    },
  });
  expect(JSON.stringify(pending)).not.toContain(f.input.password);
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect((await f.userForCoach(coachId)).email).toBe("new@example.com");
  expect(
    readRemote(user.clerkId).emailAddresses.map((email) => email.emailAddress),
  ).toEqual(["new@example.com"]);
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toEqual([]);
});

test.each([404, 503])(
  "old-email cleanup handles a committed deletion followed by status %s without disabling the user",
  async (status) => {
    const f = await setup();
    const coachId = await f.create();
    const user = await f.userForCoach(coachId);
    const deleteEmail =
      mocks.emailAddresses.deleteEmailAddress.getMockImplementation()!;
    mocks.emailAddresses.deleteEmailAddress.mockImplementationOnce(
      async (id) => {
        await deleteEmail(id);
        throw { status };
      },
    );
    const save = f.admin.action(api.coachAccounts.update, {
      ...f.profile,
      coachId,
      email: "new@example.com",
    });
    if (status === 404) await save;
    else await expect(save).rejects.toThrow("Some account changes");
    expect(await f.userForCoach(coachId)).toMatchObject({
      email: "new@example.com",
      isActive: true,
    });
    expect(
      readRemote(user.clerkId).emailAddresses.map(
        (email) => email.emailAddress,
      ),
    ).toEqual(["new@example.com"]);
    expect(
      await f.t.run((ctx) => ctx.db.query("clerkUserTombstones").collect()),
    ).toEqual([]);
    expect(
      await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
    ).toEqual([]);
  },
);

test("successful email replacement preserves secondary addresses unrelated to the edit", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  changeRemote(user.clerkId, {
    emailAddresses: [
      ...readRemote(user.clerkId).emailAddresses,
      {
        id: "kept_secondary",
        emailAddress: "keep@example.com",
      },
    ] as User["emailAddresses"],
  });
  await f.admin.action(api.coachAccounts.update, {
    ...f.profile,
    coachId,
    email: "new@example.com",
  });
  expect(
    readRemote(user.clerkId).emailAddresses.map((email) => email.emailAddress),
  ).toEqual(["keep@example.com", "new@example.com"]);
});

test("member deletion cannot leave a concurrently provisioned coach with a deleted login", async () => {
  const f = await setup();
  const createUser = mocks.users.createUser.getMockImplementation()!;
  const deleteUser = mocks.users.deleteUser.getMockImplementation()!;
  let newbornId!: string;
  let signalNewborn!: () => void;
  let releaseCreation!: () => void;
  let signalDeletion!: () => void;
  let releaseDeletion!: () => void;
  const hasNewborn = new Promise<void>((resolve) => {
    signalNewborn = resolve;
  });
  const canCreate = new Promise<void>((resolve) => {
    releaseCreation = resolve;
  });
  const hasDeletion = new Promise<void>((resolve) => {
    signalDeletion = resolve;
  });
  const canDelete = new Promise<void>((resolve) => {
    releaseDeletion = resolve;
  });
  mocks.users.createUser.mockImplementationOnce(async (args) => {
    const user = await createUser(args);
    newbornId = user.id;
    await f.t.mutation(internal.users.upsertFromClerk, {
      data: clerkProfile(user),
    });
    signalNewborn();
    await canCreate;
    return user;
  });
  mocks.users.deleteUser.mockImplementationOnce(async (id) => {
    signalDeletion();
    await canDelete;
    return deleteUser(id);
  });
  const creation = f.create().then(
    (id) => ({ id }),
    (error: unknown) => ({ error }),
  );
  await hasNewborn;
  const deletion = f.admin.action(api.users.deleteSingleTenantUser, {
    organizationSlug: "school",
    clerkUserId: newbornId,
  });
  await hasDeletion;
  releaseCreation();
  try {
    await creation;
  } finally {
    releaseDeletion();
    await deletion;
  }
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(remoteUsers.has(newbornId)).toBe(false);
  expect(await f.t.run((ctx) => ctx.db.query("coaches").collect())).toEqual([]);
});

test.each(["inactive", "deleting"])(
  "%s coaches cannot read another user's profile",
  async (state) => {
    const f = await setup();
    const coachId = await f.create();
    const user = await f.userForCoach(coachId);
    if (state === "inactive")
      await f.admin.action(api.coachAccounts.setActive, {
        organizationSlug: "school",
        coachId,
        isActive: false,
      });
    else
      await f.admin.mutation(internal.coachAccountDeletions.begin, {
        organizationSlug: "school",
        coachId,
      });
    const owner = f.t.withIdentity({ subject: user.clerkId });
    expect(
      await owner.query(api.coaches.getMine, { organizationSlug: "school" }),
    ).toBeNull();
    expect(
      await owner.query(api.users.getById, { userId: f.adminId }),
    ).toBeNull();
    expect(await owner.query(api.users.me, {})).toMatchObject({
      isActive: false,
    });
    expect(
      await f.admin.query(api.users.getById, { userId: user._id }),
    ).toMatchObject({ isActive: false });
  },
);

test("active users retain the existing own-profile and shared-organization profile access", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  const owner = f.t.withIdentity({ subject: user.clerkId });
  expect(
    await owner.query(api.users.getById, { userId: user._id }),
  ).toMatchObject({ _id: user._id });
  expect(
    await owner.query(api.users.getById, { userId: f.adminId }),
  ).toMatchObject({ _id: f.adminId });
  expect(
    await f.admin.query(api.users.getById, { userId: user._id }),
  ).toMatchObject({ _id: user._id });
});

test.each(["single", "multi"])(
  "POST creates the login and usable local coach without waiting for webhooks (%s)",
  async (mode) => {
    vi.stubEnv("TENANCY_MODE", mode);
    const f = await setup();
    const response = await POST(
      request("POST", {
        firstName: f.input.firstName,
        lastName: f.input.lastName,
        email: f.input.email,
        password: f.input.password,
        isActive: "true",
        programId: f.programId,
        positionId: f.positionId,
      }),
      { params: Promise.resolve({ tenant: "school" }) },
    );
    expect(response.status).toBe(201);
    const { coachId } = await response.json();
    const user = await f.userForCoach(coachId);
    expect(user).toMatchObject({
      firstName: "Coach",
      email: "coach@example.com",
      isActive: true,
    });
    expect(mocks.users.createUser).toHaveBeenCalledWith(
      expect.objectContaining({
        password: f.input.password,
        emailAddress: ["coach@example.com"],
      }),
    );
    const owner = f.t.withIdentity({ subject: user.clerkId });
    expect(
      await owner.query(api.coaches.getMine, { organizationSlug: "school" }),
    ).toBe(coachId);
    expect(await owner.query(api.users.me, {})).toMatchObject({
      memberships: [{ role: "member" }],
    });
    expect(
      await f.admin.mutation(internal.coaches.provision, {
        organizationSlug: "school",
        profile: clerkProfile(readRemote(user.clerkId)),
        revision: await f.t.mutation(internal.clerkSync.begin, {
          key: `user:${user.clerkId}`,
        }),
        programId: f.programId,
        positionId: f.positionId,
      }),
    ).toBe(coachId);
  },
);

test("setup and cleanup helpers are internal; a caller cannot choose an existing Clerk identity", async () => {
  for (const fn of [
    provision,
    updateAssignment,
    getAccount,
    rollbackCreation,
    deleteLocal,
  ])
    expect(fn.isInternal).toBe(true);
  const f = await setup();
  await expect(
    f.admin.action(api.coachAccounts.create, {
      ...f.input,
      clerkId: "admin",
    } as unknown as FunctionArgs<typeof api.coachAccounts.create>),
  ).rejects.toThrow();
  expect(mocks.users.createUser).not.toHaveBeenCalled();
  expect(await f.t.run((ctx) => ctx.db.get("users", f.adminId))).toMatchObject({
    clerkId: "admin",
  });
});

test("inactive or foreign administrators cannot create accounts, including direct Convex calls", async () => {
  const f = await setup();
  await f.t.run((ctx) => ctx.db.patch("users", f.adminId, { isActive: false }));
  await expect(f.create()).rejects.toThrow("inactive");
  await expect(
    f.admin.mutation(api.coachOptions.create, {
      programId: f.programId,
      kind: "place",
      name: "Other place",
    }),
  ).rejects.toThrow("inactive");
  await expect(
    f.t
      .withIdentity({ subject: "foreign" })
      .action(api.coachAccounts.create, f.input),
  ).rejects.toThrow();
  expect(mocks.users.createUser).not.toHaveBeenCalled();
  mocks.access.mockResolvedValue({ hasAccess: false, isAdmin: false });
  const response = await POST(request("POST", {}), {
    params: Promise.resolve({ tenant: "school" }),
  });
  expect(response.status).toBe(403);
  expect(mocks.action).not.toHaveBeenCalled();
});

test("revoking organization membership also revokes direct activity reads and writes", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  const owner = f.t.withIdentity({ subject: user.clerkId });
  await f.t.run(async (ctx) => {
    const membership = (await ctx.db
      .query("organizationMembers")
      .withIndex("byUserAndOrg", (q) =>
        q.eq("userId", user._id).eq("organizationId", f.organizationId),
      )
      .unique())!;
    await ctx.db.delete("organizationMembers", membership._id);
  });
  expect(
    await owner.query(api.coaches.getMine, { organizationSlug: "school" }),
  ).toBeNull();
  await expect(
    owner.query(api.coachActivities.getSummary, { coachId }),
  ).rejects.toThrow("access");
  await expect(
    owner.mutation(api.coachActivities.generateUploadUrl, { coachId }),
  ).rejects.toThrow("access");
});

test("failed creation keeps a durable rollback, blocks replayed webhooks, and retries Clerk before deleting locally", async () => {
  vi.stubEnv("TENANCY_MODE", "multi");
  const f = await setup();
  mocks.organizations.createOrganizationMembership.mockRejectedValueOnce({
    status: 503,
  });
  mocks.users.deleteUser.mockRejectedValueOnce({ status: 503 });
  await expect(f.create()).rejects.toThrow("cleanup is pending");
  const job = (await f.t.run((ctx) =>
    ctx.db.query("coachAccountDeletions").unique(),
  ))!;
  expect(job).toMatchObject({ clerkDeleted: false, attempts: 1 });
  expect(remoteUsers.has(job.clerkId)).toBe(true);
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkUserTombstones").collect()),
  ).toEqual([]);
  expect(
    await f.t.mutation(internal.users.upsertFromClerk, {
      data: clerkProfile(readRemote(job.clerkId)),
    }),
  ).toBeNull();
  expect(
    await f.t.mutation(internal.members.upsertFromSingleTenant, {
      clerkUserId: job.clerkId,
      organizationSlug: "school",
      role: "member",
    }),
  ).toBeNull();
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(remoteUsers.has(job.clerkId)).toBe(false);
  expect(
    await f.t.run((ctx) => ctx.db.query("coachAccountDeletions").collect()),
  ).toEqual([]);
  expect(await f.t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(
    1,
  );
});

test("profile save and password change are separate, and a partial profile failure never changes the password", async () => {
  const f = await setup();
  const coachId = await f.create();
  const { password, organizationSlug, ...profile } = f.input;
  const context = {
    params: Promise.resolve({ tenant: organizationSlug, coachId }),
  };
  const combined = await PATCH(request("PATCH", { password }), context);
  expect(combined.status).toBe(400);
  mocks.users.updateUserProfileImage.mockRejectedValueOnce({ status: 503 });
  await expect(
    f.admin.action(api.coachAccounts.update, {
      ...profile,
      organizationSlug,
      coachId,
      firstName: "Changed",
      image: { data: new ArrayBuffer(2), contentType: "image/jpeg" },
    }),
  ).rejects.toThrow("Some account changes");
  expect(await f.userForCoach(coachId)).toMatchObject({ firstName: "Changed" });
  for (const [, args] of mocks.users.updateUser.mock.calls)
    expect(args).not.toHaveProperty("password");
  const response = await PATCH(
    request("PATCH", { intent: "password", password }),
    context,
  );
  expect(response.status).toBe(200);
  expect(mocks.users.updateUser).toHaveBeenLastCalledWith(expect.any(String), {
    password,
    signOutOfOtherSessions: true,
  });
});

test("PATCH reuses an existing email, syncs login status, and protects privileged accounts", async () => {
  const f = await setup();
  const coachId = await f.create();
  const { password: _password, ...profile } = f.input;
  void _password;
  const user = await f.userForCoach(coachId);
  changeRemote(user.clerkId, {
    emailAddresses: [
      ...readRemote(user.clerkId).emailAddresses,
      { id: "secondary", emailAddress: "secondary@example.com" },
    ] as User["emailAddresses"],
  });
  await f.admin.action(api.coachAccounts.update, {
    ...profile,
    coachId,
    email: "secondary@example.com",
  });
  expect(mocks.emailAddresses.createEmailAddress).not.toHaveBeenCalled();
  expect(await f.userForCoach(coachId)).toMatchObject({
    email: "secondary@example.com",
  });
  const response = await PATCH(
    request("PATCH", {
      intent: "status",
      isActive: "false",
    }),
    { params: Promise.resolve({ tenant: "school", coachId }) },
  );
  expect(response.status).toBe(200);
  expect(await f.userForCoach(coachId)).toMatchObject({ isActive: false });
  changeRemote(user.clerkId, { publicMetadata: { isSuperAdmin: true } });
  await expect(
    f.admin.action(api.coachAccounts.setPassword, {
      organizationSlug: "school",
      coachId,
      password: "fake-new-password",
    }),
  ).rejects.toThrow("Privileged");
});

test("deletion reserves the account before Clerk, prevents new applications, and survives failed requests", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  const applicationId = await f.t.run((ctx) =>
    ctx.db.insert("applications", {
      userId: f.adminId,
      organizationId: f.organizationId,
      applicationCode: "APP-TEST",
      status: "pending",
      formData: {},
    }),
  );
  const jobId = await f.admin.mutation(internal.coachAccountDeletions.begin, {
    coachId,
    organizationSlug: "school",
  });
  expect(await f.userForCoach(coachId)).toMatchObject({
    isActive: false,
    deletionPending: true,
  });
  await expect(
    f.admin.mutation(api.applications.transferOwnership, {
      applicationId,
      targetUserId: user._id,
    }),
  ).rejects.toThrow("inactive");
  await expect(
    f.t.mutation(internal.coachAccountDeletions.deleteLocal, { jobId }),
  ).rejects.toThrow("not been confirmed");
  await expect(
    f.admin.mutation(api.coachActivities.generateUploadUrl, { coachId }),
  ).rejects.toThrow("being deleted");
  expect(
    await f.t.mutation(internal.users.upsertFromClerk, {
      data: clerkProfile(readRemote(user.clerkId)),
    }),
  ).toBeNull();
  mocks.users.deleteUser.mockRejectedValueOnce({ status: 503 });
  const response = await DELETE(
    new Request("http://localhost/api/coaches", { method: "DELETE" }),
    {
      params: Promise.resolve({ tenant: "school", coachId }),
    },
  );
  expect(response.status).toBe(202);
  expect(remoteUsers.has(user.clerkId)).toBe(true);
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(remoteUsers.has(user.clerkId)).toBe(false);
  expect(await f.t.run((ctx) => ctx.db.get("coaches", coachId))).toBeNull();
  expect(
    await f.t.run((ctx) => ctx.db.get("applications", applicationId)),
  ).toMatchObject({ userId: f.adminId });
});

test("a stopped deletion attempt has a durable successor before any Clerk I/O", async () => {
  const f = await setup();
  const coachId = await f.create();
  const jobId = await f.admin.mutation(internal.coachAccountDeletions.begin, {
    coachId,
    organizationSlug: "school",
  });
  await f.t.mutation(internal.coachAccountDeletions.startAttempt, { jobId });
  const job = (await f.t.run((ctx) =>
    ctx.db.get("coachAccountDeletions", jobId),
  ))!;
  expect(job.attempts).toBe(1);
  expect(
    await f.t.run((ctx) =>
      ctx.db.system.get("_scheduled_functions", job.retryId!),
    ),
  ).toMatchObject({ state: { kind: "pending" } });
  expect(mocks.users.deleteUser).not.toHaveBeenCalled();
  await expect(
    f.admin.action(api.users.setSingleTenantRole, {
      organizationSlug: "school",
      clerkUserId: job.clerkId,
      role: "admin",
    }),
  ).rejects.toThrow("being deleted");
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(await f.t.run((ctx) => ctx.db.get("coaches", coachId))).toBeNull();
});

test("completed deletion batches remove every activity even when more than one transaction is needed", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  await f.t.run(async (ctx) => {
    for (let index = 0; index < 51; index++) {
      const imageStorageId = await ctx.storage.store(
        new Blob([`photo ${index}`]),
      );
      await ctx.db.insert("coachActivities", {
        coachId,
        programId: f.programId,
        placeId: f.placeId,
        placeName: "Field",
        activityDate: "2026-01-01",
        startTime: "10:00",
        endTime: "11:00",
        title: `Practice ${index}`,
        imageStorageId,
        completed: true,
        createdBy: user._id,
        updatedBy: user._id,
        createdAt: 1,
        updatedAt: 1,
      });
    }
  });
  expect(
    await f.admin.action(api.coachAccounts.remove, {
      organizationSlug: "school",
      coachId,
    }),
  ).toEqual({ deleted: false });
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(
    await f.t.run((ctx) => ctx.db.query("coachActivities").collect()),
  ).toEqual([]);
  expect(await f.t.run((ctx) => ctx.db.get("users", user._id))).toBeNull();
  expect(remoteUsers.has(user.clerkId)).toBe(false);
});

test("an old profile snapshot cannot overwrite a more recent Clerk update", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  const old = clerkProfile(readRemote(user.clerkId));
  await f.t.mutation(internal.users.upsertFromClerk, {
    data: { ...old, first_name: "Latest", updated_at: 100 },
  });
  await f.t.mutation(internal.users.upsertFromClerk, { data: old });
  expect(await f.userForCoach(coachId)).toMatchObject({
    firstName: "Latest",
    clerkUpdatedAt: 100,
  });
});

test("a committed Clerk creation with a lost response remains recoverable without storing the password", async () => {
  const f = await setup();
  const create = mocks.users.createUser.getMockImplementation()!;
  mocks.users.createUser.mockImplementationOnce(async (args) => {
    await create(args);
    throw { status: 503 };
  });
  await expect(f.create()).rejects.toThrow();
  const attempts = await f.t.run((ctx) =>
    ctx.db.query("coachAccountCreations").collect(),
  );
  expect(remoteUsers.size === 0 || attempts.length > 0).toBe(true);
  expect(JSON.stringify(attempts)).not.toContain(f.input.password);
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(remoteUsers.size).toBe(0);
});

test.each(["coaches", "members"])(
  "a role change reserves the account before Clerk and excludes %s deletion",
  async (origin) => {
    const f = await setup();
    const coachId = await f.create();
    const user = await f.userForCoach(coachId);
    let entered!: () => void;
    let commit!: () => void;
    const hasEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const mayCommit = new Promise<void>((resolve) => {
      commit = resolve;
    });
    mocks.users.updateUserMetadata.mockImplementationOnce(async (id, args) => {
      entered();
      await mayCommit;
      return changeRemote(id, { publicMetadata: args.publicMetadata });
    });
    const promotion = f.admin.action(api.users.setSingleTenantRole, {
      organizationSlug: "school",
      clerkUserId: user.clerkId,
      role: "admin",
    });
    await hasEntered;
    let deletionError: unknown;
    try {
      if (origin === "coaches")
        await f.admin.action(api.coachAccounts.remove, {
          organizationSlug: "school",
          coachId,
        });
      else
        await f.admin.action(api.users.deleteSingleTenantUser, {
          organizationSlug: "school",
          clerkUserId: user.clerkId,
        });
    } catch (error) {
      deletionError = error;
    } finally {
      commit();
    }
    await promotion.catch(() => {});
    expect(deletionError).toBeDefined();
    expect(remoteUsers.has(user.clerkId)).toBe(true);
    expect(mocks.users.deleteUser).not.toHaveBeenCalled();
    expect(await f.userForCoach(coachId)).not.toHaveProperty(
      "deletionPending",
      true,
    );
  },
);

test("a permanent deletion refusal cancels recovery and restores the current account state", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  mocks.users.deleteUser.mockRejectedValueOnce({ status: 503 });
  await f.admin.action(api.coachAccounts.remove, {
    organizationSlug: "school",
    coachId,
  });
  changeRemote(user.clerkId, { publicMetadata: { role: "admin" } });
  const job = (await f.t.run((ctx) =>
    ctx.db.query("coachAccountDeletions").unique(),
  ))!;
  await f.t.action(internal.coachAccounts.processDeletion, { jobId: job._id });
  expect((await f.userForCoach(coachId)).deletionPending).not.toBe(true);
  expect((await f.userForCoach(coachId)).isActive).toBe(true);
  expect(
    await f.t.run((ctx) => ctx.db.query("coachAccountDeletions").collect()),
  ).toEqual([]);
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(remoteUsers.has(user.clerkId)).toBe(true);
});

test("program deletion preserves the old places and history after a coach moves programs", async () => {
  const f = await setup();
  const coachId = await f.create();
  const second = await f.t.run(async (ctx) => {
    const storageId = await ctx.storage.store(
      new Blob(["test photo"], { type: "image/jpeg" }),
    );
    await ctx.db.insert("coachActivities", {
      coachId,
      programId: f.programId,
      placeId: f.placeId,
      placeName: "Field",
      activityDate: "2026-01-01",
      startTime: "10:00",
      endTime: "11:00",
      title: "Historical practice",
      imageStorageId: storageId,
      completed: true,
      createdBy: f.adminId,
      updatedBy: f.adminId,
      createdAt: 1,
      updatedAt: 1,
    });
    const programId = await ctx.db.insert("programs", {
      organizationId: f.organizationId,
      name: "Other program",
      isDraft: false,
      createdBy: f.adminId,
      createdAt: 1,
      updatedAt: 1,
    });
    const positionId = await ctx.db.insert("programCoachOptions", {
      programId,
      name: "Coach",
      normalizedName: "coach",
      kind: "position",
      createdBy: f.adminId,
      createdAt: 1,
    });
    return { programId, positionId };
  });
  await f.admin.action(api.coachAccounts.update, {
    firstName: f.input.firstName,
    lastName: f.input.lastName,
    email: f.input.email,
    isActive: true,
    organizationSlug: "school",
    coachId,
    ...second,
  });
  await expect(
    f.admin.mutation(api.programs.remove, { programId: f.programId }),
  ).rejects.toThrow("history");
  expect(
    await f.t.run((ctx) => ctx.db.get("programCoachOptions", f.placeId)),
  ).not.toBeNull();
});

test("successful creation retires its intent atomically; a late recovery cannot delete the coach", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  const externalId = mocks.users.createUser.mock.calls[0][0]
    .externalId as string;
  expect(externalId).toMatch(/^cpca-coach:/);
  const creationId = externalId.slice(
    "cpca-coach:".length,
  ) as Id<"coachAccountCreations">;
  expect(
    await f.t.run((ctx) => ctx.db.query("coachAccountCreations").collect()),
  ).toEqual([]);
  await f.t.action(internal.coachAccountCreations.recover, { creationId });
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(remoteUsers.has(user.clerkId)).toBe(true);
  expect(mocks.users.deleteUser).not.toHaveBeenCalled();
});

test("an ambiguous empty creation lookup retains recovery until the delayed account appears", async () => {
  const f = await setup();
  let externalId!: string;
  mocks.users.createUser.mockImplementationOnce(async (args) => {
    externalId = args.externalId;
    throw { status: 503 };
  });
  await expect(f.create()).rejects.toThrow("cleanup is pending");
  expect(
    await f.t.run((ctx) => ctx.db.query("coachAccountCreations").collect()),
  ).toHaveLength(1);
  remoteUsers.set(
    "delayed",
    remoteUser("delayed", { externalId, publicMetadata: { role: "member" } }),
  );
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(remoteUsers.has("delayed")).toBe(false);
  expect(
    await f.t.run((ctx) => ctx.db.query("coachAccountCreations").collect()),
  ).toEqual([]);
});

test("a definitive Clerk creation rejection leaves no cleanup job or reservation", async () => {
  const f = await setup();
  mocks.users.createUser.mockRejectedValueOnce({ status: 422 });
  await expect(f.create()).rejects.toThrow();
  expect(
    await f.t.run((ctx) => ctx.db.query("coachAccountCreations").collect()),
  ).toEqual([]);
  expect(
    await f.t.run((ctx) => ctx.db.query("coachAccountDeletions").collect()),
  ).toEqual([]);
  expect(mocks.users.getUserList).toHaveBeenCalledWith({
    externalId: [mocks.users.createUser.mock.calls[0][0].externalId],
    limit: 1,
  });
});

test("a role write with a lost response reconciles its persisted intent without replaying credentials", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  mocks.users.updateUserMetadata.mockImplementationOnce(async (id, args) => {
    changeRemote(id, { publicMetadata: args.publicMetadata });
    throw { status: 503 };
  });
  await expect(
    f.admin.action(api.users.setSingleTenantRole, {
      organizationSlug: "school",
      clerkUserId: user.clerkId,
      role: "admin",
    }),
  ).rejects.toThrow("pending");
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toHaveLength(1);
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(mocks.users.updateUserMetadata).toHaveBeenCalledTimes(1);
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toEqual([]);
  const me = await f.t
    .withIdentity({ subject: user.clerkId })
    .query(api.users.me, {});
  expect(me?.memberships).toMatchObject([{ role: "admin" }]);
});

test("a permanent role write rejection restores current state and releases the account", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.users.updateUserMetadata.mockRejectedValueOnce({ status: 422 });
  await expect(
    f.admin.action(api.users.setSingleTenantRole, {
      organizationSlug: "school",
      clerkUserId: user.clerkId,
      role: "admin",
    }),
  ).rejects.toThrow("refused");
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toEqual([]);
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(mocks.users.updateUserMetadata).toHaveBeenCalledTimes(1);
  expect((await f.userForCoach(coachId)).isActive).toBe(true);
});

test("deletion recovery does not overlap an in-flight Clerk delete", async () => {
  const f = await setup();
  const coachId = await f.create();
  const deleteUser = mocks.users.deleteUser.getMockImplementation()!;
  let entered!: () => void;
  let finish!: () => void;
  const hasEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const mayFinish = new Promise<void>((resolve) => {
    finish = resolve;
  });
  mocks.users.deleteUser.mockImplementationOnce(async (id) => {
    entered();
    await mayFinish;
    return deleteUser(id);
  });
  const removal = f.admin.action(api.coachAccounts.remove, {
    coachId,
    organizationSlug: "school",
  });
  await hasEntered;
  const job = (await f.t.run((ctx) =>
    ctx.db.query("coachAccountDeletions").unique(),
  ))!;
  expect(
    await f.t.action(internal.coachAccounts.processDeletion, {
      jobId: job._id,
    }),
  ).toBe(false);
  expect(mocks.users.deleteUser).toHaveBeenCalledTimes(1);
  finish();
  expect(await removal).toEqual({ deleted: true });
});

test("deletion cancellation reads Clerk again instead of restoring its rejected snapshot", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  mocks.users.deleteUser.mockRejectedValueOnce({ status: 503 });
  await f.admin.action(api.coachAccounts.remove, {
    coachId,
    organizationSlug: "school",
  });
  changeRemote(user.clerkId, { publicMetadata: { role: "admin" } });
  mocks.users.getUser.mockImplementationOnce(async (id) => {
    const rejectedSnapshot = readRemote(id);
    changeRemote(id, { publicMetadata: { role: "member" } });
    return rejectedSnapshot;
  });
  const job = (await f.t.run((ctx) =>
    ctx.db.query("coachAccountDeletions").unique(),
  ))!;
  await f.t.action(internal.coachAccounts.processDeletion, { jobId: job._id });
  const me = await f.t
    .withIdentity({ subject: user.clerkId })
    .query(api.users.me, {});
  expect(me?.memberships).toMatchObject([{ role: "member" }]);
  expect(me?.isActive).toBe(true);
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toEqual([]);
});

test("deleting a coach from member management uses the same guarded cleanup", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  await f.admin.action(api.users.deleteSingleTenantUser, {
    organizationSlug: "school",
    clerkUserId: user.clerkId,
  });
  expect(remoteUsers.has(user.clerkId)).toBe(false);
  expect(await f.t.run((ctx) => ctx.db.get("coaches", coachId))).toBeNull();
});

test("an interrupted account edit is reconciled after the action deadline without storing or replaying its password", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  const { changeId } = await f.admin.mutation(
    internal.coaches.beginAccountChange,
    {
      organizationSlug: "school",
      coachId,
      kind: "password",
    },
  );
  await f.t.action(internal.clerkAccountChanges.recover, { changeId });
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toHaveLength(1);
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toEqual([]);
  expect(mocks.users.updateUser).not.toHaveBeenCalled();
  expect((await f.userForCoach(coachId)).clerkId).toBe(user.clerkId);
});

test("a superseded creation snapshot retries the local commit without creating a second Clerk user", async () => {
  const f = await setup();
  mocks.users.getUser.mockImplementationOnce(async (id) => {
    const snapshot = readRemote(id);
    await f.t.mutation(internal.clerkSync.begin, { key: `user:${id}` });
    return snapshot;
  });
  const coachId = await f.create();
  expect((await f.userForCoach(coachId)).isActive).toBe(true);
  expect(mocks.users.createUser).toHaveBeenCalledTimes(1);
  expect(
    await f.t.run((ctx) => ctx.db.query("coaches").collect()),
  ).toHaveLength(1);
});

test("a stale creation snapshot cannot downgrade a newly promoted account, even with equal Clerk timestamps", async () => {
  const f = await setup();
  mocks.users.getUser.mockImplementationOnce(async (id) => {
    const snapshot = readRemote(id);
    const current = {
      ...changeRemote(id, { publicMetadata: { role: "admin" } }),
      updatedAt: snapshot.updatedAt,
    } as User;
    remoteUsers.set(id, current);
    const revision = await f.t.mutation(internal.clerkSync.begin, {
      key: `user:${id}`,
    });
    await f.t.mutation(internal.users.upsertFromClerk, {
      data: clerkProfile(current),
      revision,
    });
    return snapshot;
  });
  await expect(f.create()).rejects.toThrow("Privileged");
  expect(await f.t.run((ctx) => ctx.db.query("coaches").collect())).toEqual([]);
  expect(
    await f.t.run((ctx) => ctx.db.query("organizationMembers").collect()),
  ).toEqual(
    expect.arrayContaining([expect.objectContaining({ role: "admin" })]),
  );
  expect(remoteUsers.size).toBe(1);
  expect(mocks.users.deleteUser).not.toHaveBeenCalled();
});

test("a cancelled multi-tenant deletion restores memberships ignored while deletion was pending", async () => {
  vi.stubEnv("TENANCY_MODE", "multi");
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  mocks.users.deleteUser.mockRejectedValueOnce({ status: 503 });
  await f.admin.action(api.coachAccounts.remove, {
    coachId,
    organizationSlug: "school",
  });
  memberships[0].role = "org:admin";
  expect(
    await f.t.mutation(internal.members.upsertFromClerk, {
      data: {
        id: "membership",
        role: "org:admin",
        public_user_data: { user_id: user.clerkId },
        organization: { id: "org_school", name: "School", slug: "school" },
      },
    }),
  ).toBeNull();
  const job = (await f.t.run((ctx) =>
    ctx.db.query("coachAccountDeletions").unique(),
  ))!;
  await f.t.action(internal.coachAccounts.processDeletion, { jobId: job._id });
  const me = await f.t
    .withIdentity({ subject: user.clerkId })
    .query(api.users.me, {});
  expect(me?.memberships).toMatchObject([{ role: "admin" }]);
  expect(me?.isActive).toBe(true);
  expect(
    await f.t.run((ctx) => ctx.db.query("coachAccountDeletions").collect()),
  ).toEqual([]);
});

test("failed cancellation reconciliation retries synchronization, never the refused deletion", async () => {
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  mocks.users.deleteUser.mockRejectedValueOnce({ status: 503 });
  await f.admin.action(api.coachAccounts.remove, {
    coachId,
    organizationSlug: "school",
  });
  changeRemote(user.clerkId, { publicMetadata: { role: "admin" } });
  mocks.users.getUser
    .mockResolvedValueOnce(readRemote(user.clerkId))
    .mockRejectedValueOnce({ status: 503 });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const job = (await f.t.run((ctx) =>
    ctx.db.query("coachAccountDeletions").unique(),
  ))!;
  await f.t.action(internal.coachAccounts.processDeletion, { jobId: job._id });
  expect(
    await f.t.run((ctx) => ctx.db.query("coachAccountDeletions").collect()),
  ).toEqual([]);
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toHaveLength(1);
  await f.t.finishAllScheduledFunctions(() => vi.runAllTimers());
  expect(mocks.users.deleteUser).toHaveBeenCalledTimes(1);
  expect((await f.userForCoach(coachId)).isActive).toBe(true);
  expect(
    await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
  ).toEqual([]);
});

test("a duplicate rejection after an SDK retry still looks up and cleans its own committed creation", async () => {
  const f = await setup();
  const create = mocks.users.createUser.getMockImplementation()!;
  mocks.users.createUser.mockImplementationOnce(async (args) => {
    await create(args);
    throw { status: 422 };
  });
  await expect(f.create()).rejects.toThrow();
  expect(remoteUsers.size).toBe(0);
  expect(
    await f.t.run((ctx) => ctx.db.query("coachAccountCreations").collect()),
  ).toEqual([]);
});

test("cancelled accounts stay blocked until profile and membership reconciliation both finish", async () => {
  vi.stubEnv("TENANCY_MODE", "multi");
  const f = await setup();
  const coachId = await f.create();
  const user = await f.userForCoach(coachId);
  mocks.users.deleteUser.mockRejectedValueOnce({ status: 503 });
  await f.admin.action(api.coachAccounts.remove, {
    coachId,
    organizationSlug: "school",
  });
  memberships[0].role = "org:admin";
  let entered!: () => void;
  let finish!: () => void;
  const hasEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const mayFinish = new Promise<void>((resolve) => {
    finish = resolve;
  });
  mocks.organizations.getOrganizationMembershipList.mockImplementationOnce(
    async () => {
      entered();
      await mayFinish;
      return { data: [] };
    },
  );
  const job = (await f.t.run((ctx) =>
    ctx.db.query("coachAccountDeletions").unique(),
  ))!;
  const recovery = f.t.action(internal.coachAccounts.processDeletion, {
    jobId: job._id,
  });
  await hasEntered;
  const owner = f.t.withIdentity({ subject: user.clerkId });
  try {
    expect((await f.userForCoach(coachId)).deletionPending).toBe(true);
    await expect(
      owner.query(api.coachActivities.getSummary, { coachId }),
    ).rejects.toThrow();
  } finally {
    finish();
    await recovery;
  }
  expect((await f.userForCoach(coachId)).deletionPending).not.toBe(true);
  expect(
    await owner.query(api.coaches.getMine, { organizationSlug: "school" }),
  ).toBeNull();
});

test.each(["profile", "password", "status"])(
  "%s writes exclude role changes and deletion until their SDK call finishes",
  async (kind) => {
    const f = await setup();
    const coachId = await f.create();
    const user = await f.userForCoach(coachId);
    let entered!: () => void;
    let finish!: () => void;
    const hasEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const mayFinish = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const sdk =
      kind === "status" ? mocks.users.banUser : mocks.users.updateUser;
    const implementation = sdk.getMockImplementation()!;
    sdk.mockImplementationOnce(async (...args) => {
      entered();
      await mayFinish;
      return implementation(...args);
    });
    const target = { coachId, organizationSlug: "school" };
    const { password, ...profile } = f.input;
    const operation =
      kind === "status"
        ? f.admin.action(api.coachAccounts.setActive, {
            ...target,
            isActive: false,
          })
        : kind === "password"
          ? f.admin.action(api.coachAccounts.setPassword, {
              ...target,
              password,
            })
          : f.admin.action(api.coachAccounts.update, { ...profile, ...target });
    await hasEntered;
    try {
      await expect(
        f.admin.action(api.users.setSingleTenantRole, {
          organizationSlug: "school",
          clerkUserId: user.clerkId,
          role: "admin",
        }),
      ).rejects.toThrow("in progress");
      await expect(
        f.admin.action(api.coachAccounts.remove, target),
      ).rejects.toThrow("in progress");
      expect(mocks.users.deleteUser).not.toHaveBeenCalled();
    } finally {
      finish();
      await operation;
    }
    expect(
      await f.t.run((ctx) => ctx.db.query("clerkAccountChanges").collect()),
    ).toEqual([]);
    expect((await f.userForCoach(coachId)).isActive).toBe(kind !== "status");
  },
);
