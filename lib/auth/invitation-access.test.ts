import { beforeEach, expect, test, vi } from "vitest";
import { POST } from "../../app/api/organizations/[tenant]/invitations/route";

const state = vi.hoisted(() => ({
  access: vi.fn(),
  invite: vi.fn(),
  client: vi.fn(),
}));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({
    userId: "admin",
    orgId: "org_school",
    orgSlug: "school",
    has: () => true,
  }),
  clerkClient: state.client,
}));
vi.mock("./tenant-access", () => ({ getTenantAccess: state.access }));
vi.mock("@/lib/tenancy/config", () => ({
  DEFAULT_TENANT_SLUG: "school",
  isSingleTenantMode: () => false,
}));

beforeEach(() => {
  vi.clearAllMocks();
  state.client.mockResolvedValue({
    organizations: { createOrganizationInvitation: state.invite },
  });
  state.invite.mockResolvedValue({
    id: "invitation",
    emailAddress: "coach@example.com",
    role: "org:member",
  });
});

function invite() {
  return POST(
    new Request("http://localhost/api/organizations/school/invitations", {
      method: "POST",
      body: JSON.stringify({
        emailAddress: "coach@example.com",
        role: "org:member",
      }),
    }),
    { params: Promise.resolve({ tenant: "school" }) },
  );
}

test("stale Clerk role claims cannot bypass the local inactive or pending-account guard", async () => {
  state.access.mockResolvedValue({ hasAccess: false, isAdmin: false });
  expect((await invite()).status).toBe(403);
  expect(state.client).not.toHaveBeenCalled();
});

test("active synchronized admins retain the existing Clerk organization invitation flow", async () => {
  state.access.mockResolvedValue({ hasAccess: true, isAdmin: true });
  expect((await invite()).status).toBe(200);
  expect(state.invite).toHaveBeenCalledWith(
    expect.objectContaining({
      organizationId: "org_school",
      inviterUserId: "admin",
      role: "org:member",
    }),
  );
});
