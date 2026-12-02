import type { OrganizationMembership, User } from "@clerk/backend";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { clerkClient } from "../clerk";
import { ConvexError } from "convex/values";

export async function advanceClerkRevision(ctx: MutationCtx, key: string) {
  // Keep the revision after removal so an older in-flight read cannot recreate access.
  const row = await ctx.db
    .query("clerkSyncRevisions")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  const revision = (row?.revision ?? 0) + 1;
  if (row) await ctx.db.patch("clerkSyncRevisions", row._id, { revision });
  else await ctx.db.insert("clerkSyncRevisions", { key, revision });
  return revision;
}

export async function matchesClerkRevision(
  ctx: MutationCtx | QueryCtx,
  key: string,
  revision: number,
) {
  const row = await ctx.db
    .query("clerkSyncRevisions")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();
  return row?.revision === revision;
}

export function singleTenantRole(data: {
  public_metadata?: { isSuperAdmin?: unknown; role?: unknown };
}): "superadmin" | "admin" | "member" {
  const metadata = data.public_metadata;
  if (
    metadata?.isSuperAdmin === true ||
    metadata?.role === "superadmin" ||
    metadata?.role === "org:superadmin"
  )
    return "superadmin";
  return metadata?.role === "admin" || metadata?.role === "org:admin"
    ? "admin"
    : "member";
}

export async function reconcileClerkUser(
  ctx: ActionCtx,
  clerkId: string,
): Promise<User | null> {
  const revision: number = await ctx.runMutation(internal.clerkSync.begin, {
    key: `user:${clerkId}`,
  });
  const user = await clerkClient.users.getUser(clerkId);
  const applied = await ctx.runMutation(internal.users.upsertFromClerk, {
    data: clerkProfile(user),
    revision,
  });
  return applied ? user : null;
}

export async function reconcileClerkMembership(
  ctx: ActionCtx,
  clerkOrgId: string,
  clerkUserId: string,
): Promise<boolean> {
  const revision: number = await ctx.runMutation(internal.clerkSync.begin, {
    key: `membership:${clerkOrgId}:${clerkUserId}`,
  });
  let membership: OrganizationMembership | undefined;
  try {
    membership = (
      await clerkClient.organizations.getOrganizationMembershipList({
        organizationId: clerkOrgId,
        userId: [clerkUserId],
        limit: 1,
      })
    ).data[0];
  } catch (error) {
    if (!isClerkResourceNotFound(error)) throw error;
  }
  return await ctx.runMutation(internal.clerkSync.applyMembership, {
    clerkOrgId,
    clerkUserId,
    revision,
    data: membership
      ? clerkMembershipProfile(membership, clerkUserId)
      : undefined,
  });
}

export async function isClerkUserUnavailable(
  ctx: MutationCtx | QueryCtx,
  clerkId: string,
) {
  const [deleted, deleting] = await Promise.all([
    ctx.db
      .query("clerkUserTombstones")
      .withIndex("byClerkId", (q) => q.eq("clerkId", clerkId))
      .unique(),
    ctx.db
      .query("coachAccountDeletions")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", clerkId))
      .unique(),
  ]);
  return Boolean(deleted || deleting);
}

export function clerkProfile(user: User) {
  return {
    id: user.id,
    first_name: user.firstName,
    last_name: user.lastName,
    image_url: user.imageUrl,
    primary_email_address_id: user.primaryEmailAddressId,
    email_addresses: user.emailAddresses.map(({ id, emailAddress }) => ({
      id,
      email_address: emailAddress,
    })),
    public_metadata: user.publicMetadata,
    banned: user.banned,
    locked: user.locked,
    updated_at: user.updatedAt,
    external_id: user.externalId,
  };
}

export function clerkMembershipProfile(
  membership: OrganizationMembership,
  clerkUserId: string,
) {
  return {
    id: membership.id,
    role: membership.role,
    public_user_data: {
      user_id: clerkUserId,
      first_name: membership.publicUserData?.firstName,
      last_name: membership.publicUserData?.lastName,
      image_url: membership.publicUserData?.imageUrl,
      identifier: membership.publicUserData?.identifier,
    },
    organization: {
      id: membership.organization.id,
      name: membership.organization.name,
      slug: membership.organization.slug,
      image_url: membership.organization.imageUrl,
    },
  };
}

export function isClerkResourceNotFound(error: unknown) {
  const detail = error as {
    status?: number;
    errors?: Array<{ code?: string }>;
  };
  return (
    detail?.status === 404 ||
    detail?.errors?.some(({ code }) => code === "resource_not_found")
  );
}

export function isClerkRequestRejected(error: unknown) {
  const status = (error as { status?: number })?.status;
  return (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

export function isAccountPolicyRefusal(error: unknown) {
  return (
    error instanceof ConvexError &&
    typeof error.data === "object" &&
    (error.data?.code === "ACCOUNT_PROTECTED" ||
      error.data?.code === "ROLE_CHANGE_REFUSED")
  );
}
