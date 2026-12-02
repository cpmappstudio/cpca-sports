import { beforeEach, expect, test, vi } from "vitest";
import { getTenantAccess } from "./tenant-access";

const state = vi.hoisted(() => ({
  single: false,
  claims: {} as unknown,
  me: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: "customer", sessionClaims: state.claims }),
}));
vi.mock("convex/nextjs", () => ({ fetchQuery: state.me }));
vi.mock("./auth", () => ({ getAuthToken: async () => "token" }));
vi.mock("@/lib/tenancy/config", () => ({
  DEFAULT_TENANT_SLUG: "school",
  isSingleTenantMode: () => state.single,
}));

beforeEach(() => {
  vi.clearAllMocks();
  state.single = false;
  state.claims = { metadata: { role: "member" } };
});

test.each([false, true])(
  "waits for local membership before protected queries in single=%s",
  async (single) => {
    state.single = single;
    state.me.mockResolvedValue(null);
    expect(await getTenantAccess("school")).toEqual({
      hasAccess: false,
      isAdmin: false,
    });
    state.me.mockResolvedValue({
      isActive: true,
      isSuperAdmin: false,
      memberships: [],
    });
    expect(await getTenantAccess("school")).toEqual({
      hasAccess: false,
      isAdmin: false,
    });
    state.me.mockResolvedValue({
      isActive: true,
      isSuperAdmin: false,
      memberships: [{ organizationSlug: "school", role: "member" }],
    });
    expect(await getTenantAccess("school")).toEqual({
      hasAccess: true,
      isAdmin: false,
    });
  },
);

test("single-tenant access uses synchronized permissions, not stale claims, and requires the canonical slug", async () => {
  state.single = true;
  state.me.mockResolvedValue({
    isActive: true,
    isSuperAdmin: true,
    memberships: [],
  });
  state.claims = {};
  expect(await getTenantAccess("school")).toEqual({
    hasAccess: true,
    isAdmin: true,
  });
  state.claims = { metadata: { isSuperAdmin: true } };
  expect(await getTenantAccess("school")).toEqual({
    hasAccess: true,
    isAdmin: true,
  });
  expect(await getTenantAccess("other")).toEqual({
    hasAccess: false,
    isAdmin: false,
  });
  state.me.mockResolvedValue({
    isActive: false,
    isSuperAdmin: true,
    memberships: [],
  });
  expect(await getTenantAccess("school")).toEqual({
    hasAccess: false,
    isAdmin: false,
  });
});

test("a pending account remains blocked even after its profile becomes active during reconciliation", async () => {
  state.me.mockResolvedValue({
    isActive: true,
    deletionPending: true,
    isSuperAdmin: true,
    memberships: [],
  });
  expect(await getTenantAccess("school")).toEqual({
    hasAccess: false,
    isAdmin: false,
  });
});
