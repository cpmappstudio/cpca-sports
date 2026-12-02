// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TenantAccessPending } from "./tenant-access-pending";

const state = vi.hoisted(() => ({
  user: null as null | {
    isActive: boolean;
    isSuperAdmin: boolean;
    memberships: Array<{ organizationSlug: string }>;
  },
  authenticated: true,
  getToken: vi.fn(),
  refresh: vi.fn(),
  query: vi.fn(),
}));
vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ getToken: state.getToken }),
}));
vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isAuthenticated: state.authenticated }),
  useQuery: (_reference: unknown, args: unknown) => {
    state.query(args);
    return args === "skip" ? undefined : state.user;
  },
}));
vi.mock("@/i18n/navigation", () => ({
  useRouter: () => router,
}));
const router = { refresh: state.refresh };
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("./org-mismatch-error", () => ({
  OrgMismatchError: ({ urlSlug }: { urlSlug: string }) => (
    <p>No access: {urlSlug}</p>
  ),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  state.user = null;
  state.authenticated = true;
  state.getToken.mockResolvedValue("fresh-session-token");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test("waits for both the local user and membership, then refreshes the session before the page", async () => {
  const view = render(<TenantAccessPending tenant="school" />);
  expect(view.getByRole("status").textContent).toBe("pending");
  expect(state.refresh).not.toHaveBeenCalled();
  state.user = { isActive: true, isSuperAdmin: false, memberships: [] };
  view.rerender(<TenantAccessPending tenant="school" />);
  expect(state.refresh).not.toHaveBeenCalled();
  state.user.memberships = [{ organizationSlug: "school" }];
  await act(async () => view.rerender(<TenantAccessPending tenant="school" />));
  expect(state.getToken).toHaveBeenCalledWith({ skipCache: true });
  expect(state.refresh).toHaveBeenCalledOnce();
});

test("skips protected reads before Convex authentication and offers recovery after a delay", async () => {
  state.authenticated = false;
  const view = render(<TenantAccessPending tenant="school" />);
  expect(state.query).toHaveBeenCalledWith("skip");
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(view.getByRole("alert").textContent).toContain("delayed");
  expect(view.getByText("No access: school")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "retry" }));
  expect(view.getByRole("status")).toBeTruthy();
});

test("does not resume for another organization or an inactive user; token failures stay recoverable", async () => {
  state.user = {
    isActive: true,
    isSuperAdmin: false,
    memberships: [{ organizationSlug: "other" }],
  };
  const view = render(<TenantAccessPending tenant="school" />);
  expect(state.getToken).not.toHaveBeenCalled();
  state.user = { isActive: false, isSuperAdmin: true, memberships: [] };
  view.rerender(<TenantAccessPending tenant="school" />);
  expect(state.getToken).not.toHaveBeenCalled();
  state.user = { isActive: true, isSuperAdmin: true, memberships: [] };
  state.getToken.mockRejectedValueOnce(new Error("Offline"));
  await act(async () => view.rerender(<TenantAccessPending tenant="school" />));
  expect(view.getByRole("alert")).toBeTruthy();
  expect(state.refresh).not.toHaveBeenCalled();
  await act(async () =>
    fireEvent.click(view.getByRole("button", { name: "retry" })),
  );
  expect(state.getToken).toHaveBeenCalledTimes(2);
  expect(state.refresh).toHaveBeenCalled();
});
