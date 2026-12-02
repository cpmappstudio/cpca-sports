import "server-only";

import { fetchQuery } from "convex/nextjs";
import { api } from "@/convex/_generated/api";
import { getAuthToken } from "@/lib/auth/auth";
import { DEFAULT_TENANT_SLUG, isSingleTenantMode } from "@/lib/tenancy/config";

interface TenantAccess {
  hasAccess: boolean;
  isAdmin: boolean;
}

function isAdminRole(role: string | undefined) {
  return role === "admin" || role === "superadmin";
}

/**
 * Resolve the current user's access level for a tenant slug.
 * Uses Convex memberships so it doesn't depend on Clerk active-org sync timing.
 */
export async function getTenantAccess(
  tenant: string,
  token?: string,
): Promise<TenantAccess> {
  const resolvedToken = token ?? (await getAuthToken());
  const currentUser = await fetchQuery(
    api.users.me,
    {},
    { token: resolvedToken },
  );
  const membership = currentUser?.memberships.find(
    (item) => item.organizationSlug === tenant,
  );

  if (
    !currentUser?.isActive ||
    currentUser.deletionPending ||
    (!currentUser.isSuperAdmin && !membership)
  ) {
    return { hasAccess: false, isAdmin: false };
  }

  if (isSingleTenantMode() && tenant !== DEFAULT_TENANT_SLUG)
    return { hasAccess: false, isAdmin: false };

  const hasAccess = currentUser.isSuperAdmin || Boolean(membership);
  const isAdmin = currentUser.isSuperAdmin || isAdminRole(membership?.role);

  return { hasAccess, isAdmin };
}
