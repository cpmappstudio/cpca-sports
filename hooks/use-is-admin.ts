"use client";

import { useParams } from "next/navigation";
import { useConvexAuth, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { DEFAULT_TENANT_SLUG } from "@/lib/tenancy/config";
export function useIsAdmin() {
  const { tenant } = useParams<{ tenant?: string }>();
  const { isAuthenticated, isLoading } = useConvexAuth();
  const user = useQuery(api.users.me, isAuthenticated ? {} : "skip");
  const role = user?.memberships.find(
    (membership) =>
      membership.organizationSlug === (tenant ?? DEFAULT_TENANT_SLUG),
  )?.role;
  const active = Boolean(user?.isActive && !user.deletionPending);
  const isSuperAdmin = active && Boolean(user?.isSuperAdmin);
  const isOrgAdmin = active && (role === "admin" || role === "superadmin");
  return {
    isAdmin: isSuperAdmin || isOrgAdmin,
    isSuperAdmin,
    isOrgAdmin,
    isLoaded: !isLoading && (!isAuthenticated || user !== undefined),
  };
}
