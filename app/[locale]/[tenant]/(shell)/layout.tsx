import {
  SidebarAppSidebar,
  NavbarAppSidebar,
} from "@/components/sections/shell/organizations/app-sidebar";
import { SidebarLayout } from "@/components/layouts/sidebar-layout";
import { TenantAccessPending } from "@/components/sections/shell/organizations/tenant-access-pending";
import { getTenantAccess } from "@/lib/auth/tenant-access";
import { fetchQuery } from "convex/nextjs";
import { api } from "@/convex/_generated/api";
import { getAuthToken } from "@/lib/auth/auth";
import { CoachRouteGuard } from "@/components/sections/shell/coaches/coach-route-guard";

interface LayoutProps {
  children: React.ReactNode;
  params: Promise<{ tenant: string }>;
}

export default async function OrgLayout({ children, params }: LayoutProps) {
  const { tenant } = await params;
  const tenantAccess = await getTenantAccess(tenant);
  if (!tenantAccess.hasAccess) {
    return <TenantAccessPending tenant={tenant} />;
  }
  const token = await getAuthToken();
  const coachId = tenantAccess.isAdmin
    ? null
    : await fetchQuery(
        api.coaches.getMine,
        { organizationSlug: tenant },
        { token },
      );

  return (
    <SidebarLayout
      fullWidth
      navbar={<NavbarAppSidebar />}
      sidebar={
        <SidebarAppSidebar
          isTenantAdmin={tenantAccess.isAdmin}
          coachId={coachId ?? undefined}
        />
      }
    >
      <main className="flex-1">
        <CoachRouteGuard
          tenant={tenant}
          isTenantAdmin={tenantAccess.isAdmin}
          initialCoachId={coachId ?? undefined}
        >
          {children}
        </CoachRouteGuard>
      </main>
    </SidebarLayout>
  );
}
