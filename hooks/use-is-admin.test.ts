// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useIsAdmin } from "./use-is-admin";

const state = vi.hoisted(() => ({
  authenticated: true,
  loading: false,
  tenant: "school",
  me: undefined as
    | {
        isActive: boolean;
        isSuperAdmin: boolean;
        deletionPending?: boolean;
        memberships: Array<{ organizationSlug: string; role: string }>;
      }
    | undefined,
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ tenant: state.tenant }),
}));
vi.mock("convex/react", () => ({
  useConvexAuth: () => ({
    isAuthenticated: state.authenticated,
    isLoading: state.loading,
  }),
  useQuery: (_reference: unknown, args: unknown) =>
    args === "skip" ? undefined : state.me,
}));

beforeEach(() => {
  state.authenticated = true;
  state.loading = false;
  state.tenant = "school";
  state.me = {
    isActive: true,
    isSuperAdmin: false,
    memberships: [{ organizationSlug: "school", role: "admin" }],
  };
});
afterEach(cleanup);

test("admin controls follow reactive membership revocation without waiting for JWT refresh", () => {
  const { result, rerender } = renderHook(useIsAdmin);
  expect(result.current.isAdmin).toBe(true);
  state.me!.memberships[0].role = "member";
  rerender();
  expect(result.current.isAdmin).toBe(false);
});

test("a membership in another tenant does not grant admin controls", () => {
  state.tenant = "other";
  const { result } = renderHook(useIsAdmin);
  expect(result.current.isAdmin).toBe(false);
});

test.each(["inactive", "deleting", "signedOut"] as const)(
  "%s accounts have no admin controls",
  (reason) => {
    if (reason === "inactive") state.me!.isActive = false;
    if (reason === "deleting") state.me!.deletionPending = true;
    if (reason === "signedOut") state.authenticated = false;
    const { result } = renderHook(useIsAdmin);
    expect(result.current.isAdmin).toBe(false);
  },
);

test("the explicit active global-admin exception remains available", () => {
  state.tenant = "other";
  state.me!.isSuperAdmin = true;
  const { result } = renderHook(useIsAdmin);
  expect(result.current.isSuperAdmin).toBe(true);
  expect(result.current.isAdmin).toBe(true);
});
