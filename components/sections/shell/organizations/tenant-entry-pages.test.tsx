// @vitest-environment jsdom
import { expect, test, vi } from "vitest";
import { getFunctionName } from "convex/server";
import OrgLayout from "@/app/[locale]/[tenant]/(shell)/layout";
import ApplicationsPage from "@/app/[locale]/[tenant]/(shell)/applications/page";
import PreadmissionPage from "@/app/[locale]/[tenant]/(shell)/preadmission/page";
import { TenantAccessPending } from "./tenant-access-pending";

const queries = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/tenant-access", () => ({
  getTenantAccess: async () => ({ hasAccess: false, isAdmin: false }),
}));
vi.mock("@/lib/auth/auth", () => ({ getAuthToken: async () => "token" }));
vi.mock("@/i18n/navigation", () => ({
  useRouter: vi.fn,
  usePathname: () => "/school/applications",
  Link: () => null,
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("convex/nextjs", () => ({
  preloadQuery: async (reference: Parameters<typeof getFunctionName>[0]) => {
    queries(getFunctionName(reference));
    return {};
  },
  fetchQuery: queries,
}));
vi.mock("@/components/sections/shell/organizations/app-sidebar", () => ({
  SidebarAppSidebar: () => null,
  NavbarAppSidebar: () => null,
}));
vi.mock("@/components/layouts/sidebar-layout", () => ({
  SidebarLayout: () => null,
}));
vi.mock(
  "@/components/sections/shell/applications/applications-table-wrapper",
  () => ({
    ApplicationsTableWrapper: () => null,
  }),
);
vi.mock(
  "@/components/sections/shell/applications/applications-table-admin-wrapper",
  () => ({
    ApplicationsTableAdminWrapper: () => null,
  }),
);

test("both layout and entry pages stop before protected reads while the customer is still syncing", async () => {
  const params = Promise.resolve({ tenant: "school" });
  const results = await Promise.all([
    OrgLayout({ params, children: null }),
    ApplicationsPage({ params, searchParams: Promise.resolve({}) }),
    PreadmissionPage({ params }),
  ]);
  for (const result of results) {
    expect(result.type).toBe(TenantAccessPending);
    expect(result.props).toEqual({ tenant: "school" });
  }
  expect(queries.mock.calls.map(([name]) => name)).toEqual([
    "organizations:getBySlug",
  ]);
});
