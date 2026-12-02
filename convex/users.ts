import { action, query, internalMutation } from "./_generated/server";
import { ConvexError, v } from "convex/values";
import { clerkClient } from "./clerk";
import { internal } from "./_generated/api";
import { DEFAULT_TENANT_SLUG, isSingleTenantMode } from "./lib/tenancy";
import {
  isClerkUserUnavailable,
  matchesClerkRevision,
  singleTenantRole,
} from "./lib/clerkProfile";
import type { Id } from "./_generated/dataModel";
import { performRoleChange } from "./clerkAccountChanges";
import { removeCoachAccount } from "./coachAccounts";
import { getCurrentUserOrNull } from "./lib/auth";

/**
 * Get the current authenticated user's profile with their organization memberships.
 */
export const me = query({
  args: {},
  returns: v.union(
    v.object({
      _id: v.id("users"),
      _creationTime: v.number(),
      clerkId: v.string(),
      firstName: v.string(),
      lastName: v.string(),
      email: v.string(),
      imageUrl: v.optional(v.string()),
      isActive: v.boolean(),
      isSuperAdmin: v.boolean(),
      deletionPending: v.optional(v.boolean()),
      clerkUpdatedAt: v.optional(v.number()),
      deletionError: v.optional(v.literal("protected_account")),
      memberships: v.array(
        v.object({
          organizationId: v.id("organizations"),
          organizationSlug: v.string(),
          organizationName: v.string(),
          role: v.union(
            v.literal("superadmin"),
            v.literal("admin"),
            v.literal("member"),
          ),
        }),
      ),
    }),
    v.null(),
  ),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return null;
    }

    const user = await ctx.db
      .query("users")
      .withIndex("byClerkId", (q) => q.eq("clerkId", identity.subject))
      .unique();

    if (!user) {
      return null;
    }

    // Get all memberships for this user
    const memberships = await ctx.db
      .query("organizationMembers")
      .withIndex("byUserId", (q) => q.eq("userId", user._id))
      .collect();

    // Batch fetch all organizations at once to avoid N+1
    const orgIds = [...new Set(memberships.map((m) => m.organizationId))];
    const orgs = await Promise.all(orgIds.map((id) => ctx.db.get(id)));
    const orgMap = new Map(orgs.filter(Boolean).map((o) => [o!._id, o!]));

    const enrichedMemberships = memberships.map((m) => {
      const org = orgMap.get(m.organizationId);
      return {
        organizationId: m.organizationId,
        organizationSlug: org?.slug ?? "",
        organizationName: org?.name ?? "",
        role: m.role,
      };
    });

    return {
      ...user,
      memberships: enrichedMemberships,
    };
  },
});

/**
 * Get a user by ID.
 */
export const getById = query({
  args: { userId: v.id("users") },
  returns: v.union(
    v.object({
      _id: v.id("users"),
      _creationTime: v.number(),
      clerkId: v.string(),
      firstName: v.string(),
      lastName: v.string(),
      email: v.string(),
      imageUrl: v.optional(v.string()),
      isActive: v.boolean(),
      isSuperAdmin: v.boolean(),
      deletionPending: v.optional(v.boolean()),
      clerkUpdatedAt: v.optional(v.number()),
      deletionError: v.optional(v.literal("protected_account")),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const currentUser = await getCurrentUserOrNull(ctx);
    if (!currentUser) {
      return null;
    }

    const targetUser = await ctx.db.get(args.userId);
    if (!targetUser) {
      return null;
    }

    if (currentUser._id === targetUser._id || currentUser.isSuperAdmin) {
      return targetUser;
    }

    const [currentMemberships, targetMemberships] = await Promise.all([
      ctx.db
        .query("organizationMembers")
        .withIndex("byUserId", (q) => q.eq("userId", currentUser._id))
        .collect(),
      ctx.db
        .query("organizationMembers")
        .withIndex("byUserId", (q) => q.eq("userId", targetUser._id))
        .collect(),
    ]);

    const currentOrgIds = new Set(
      currentMemberships.map((membership) => membership.organizationId),
    );
    const sharesOrganization = targetMemberships.some((membership) =>
      currentOrgIds.has(membership.organizationId),
    );

    return sharesOrganization ? targetUser : null;
  },
});

/**
 * Upsert user from Clerk webhook (internal).
 * Handles both user.created and user.updated events.
 * Reads isSuperAdmin from Clerk's publicMetadata.
 */
export const upsertFromClerk = internalMutation({
  args: { data: v.any(), revision: v.optional(v.number()) },
  returns: v.union(v.id("users"), v.null()),
  handler: async (ctx, { data, revision }): Promise<Id<"users"> | null> => {
    const clerkId = data.id;
    if (
      revision !== undefined &&
      !(await matchesClerkRevision(ctx, `user:${clerkId}`, revision))
    )
      return null;
    if (await isClerkUserUnavailable(ctx, clerkId)) return null;

    const primaryEmail = data.email_addresses?.find(
      (item: { id?: string }) => item.id === data.primary_email_address_id,
    );
    const email =
      primaryEmail?.email_address ||
      data.email_addresses?.[0]?.email_address ||
      data.primary_email_address ||
      `user_${clerkId}@temp.clerk`;

    const firstName = data.first_name || "";
    const lastName = data.last_name || "";
    const imageUrl = data.image_url || data.profile_image_url || undefined;
    const isSuperAdmin = data.public_metadata?.isSuperAdmin === true;
    const isActive = data.banned !== true && data.locked !== true;

    const existingUser = await ctx.db
      .query("users")
      .withIndex("byClerkId", (q) => q.eq("clerkId", clerkId))
      .unique();

    if (existingUser) {
      if (
        existingUser.clerkUpdatedAt !== undefined &&
        (data.updated_at === undefined ||
          existingUser.clerkUpdatedAt > data.updated_at)
      ) {
        return null;
      }
      await ctx.db.patch(existingUser._id, {
        email,
        firstName,
        lastName,
        imageUrl,
        isActive,
        isSuperAdmin,
        ...(data.updated_at !== undefined && {
          clerkUpdatedAt: data.updated_at,
        }),
      });
    }

    const userId =
      existingUser?._id ??
      (await ctx.db.insert("users", {
        clerkId,
        email,
        firstName,
        lastName,
        imageUrl,
        isActive,
        isSuperAdmin,
        ...(data.updated_at !== undefined && {
          clerkUpdatedAt: data.updated_at,
        }),
      }));
    if (isSingleTenantMode()) {
      await ctx.runMutation(internal.members.upsertFromSingleTenant, {
        clerkUserId: clerkId,
        organizationSlug: DEFAULT_TENANT_SLUG,
        role: singleTenantRole(data),
      });
    }
    return userId;
  },
});

/**
 * Deactivate user from Clerk webhook (internal).
 */
export const deactivateUser = internalMutation({
  args: { clerkId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const [user, tombstone] = await Promise.all([
      ctx.db
        .query("users")
        .withIndex("byClerkId", (q) => q.eq("clerkId", args.clerkId))
        .unique(),
      ctx.db
        .query("clerkUserTombstones")
        .withIndex("byClerkId", (q) => q.eq("clerkId", args.clerkId))
        .unique(),
    ]);

    if (user) {
      await ctx.db.patch(user._id, { isActive: false });
    }
    if (tombstone) {
      await ctx.db.patch(tombstone._id, { deletedAt: Date.now() });
    } else {
      await ctx.db.insert("clerkUserTombstones", {
        clerkId: args.clerkId,
        deletedAt: Date.now(),
      });
    }

    return null;
  },
});

/**
 * Update a user's role in single-tenant mode by writing to Clerk publicMetadata.
 * Convex membership is updated immediately to keep the UI in sync.
 */
export const setSingleTenantRole = action({
  args: {
    organizationSlug: v.string(),
    clerkUserId: v.string(),
    role: v.union(v.literal("admin"), v.literal("member")),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const changeId = await ctx.runMutation(
      internal.clerkAccountChanges.beginMemberChange,
      {
        ...args,
        kind: "role",
      },
    );
    await performRoleChange(ctx, changeId, 0);

    return null;
  },
});

/**
 * Delete a user from Clerk in single-tenant mode.
 * The Convex user record is deactivated immediately.
 */
export const deleteSingleTenantUser = action({
  args: {
    organizationSlug: v.string(),
    clerkUserId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    if (!isSingleTenantMode() || args.organizationSlug !== DEFAULT_TENANT_SLUG)
      throw new ConvexError("Single-tenant user deletion is not enabled");
    const coachId = await ctx.runQuery(internal.coaches.findProvisioned, {
      clerkId: args.clerkUserId,
    });
    if (coachId) {
      const result = await removeCoachAccount(ctx, {
        organizationSlug: args.organizationSlug,
        coachId,
      });
      if (!result.deleted)
        throw new ConvexError({
          status: 503,
          message: "Account deletion is pending and will retry automatically.",
        });
      return null;
    }
    const changeId = await ctx.runMutation(
      internal.clerkAccountChanges.beginMemberChange,
      {
        ...args,
        kind: "deleteUser",
      },
    );
    try {
      const targetUser = await clerkClient.users.getUser(args.clerkUserId);
      const targetRole = targetUser.publicMetadata?.role;
      const isTargetSuperAdmin =
        targetUser.publicMetadata?.isSuperAdmin === true ||
        targetRole === "superadmin" ||
        targetRole === "org:superadmin";
      if (isTargetSuperAdmin) {
        throw new Error("Cannot delete a SuperAdmin");
      }

      await clerkClient.users.deleteUser(args.clerkUserId);

      await ctx.runMutation(internal.users.deactivateUser, {
        clerkId: args.clerkUserId,
      });

      return null;
    } finally {
      await ctx.runMutation(internal.clerkAccountChanges.complete, {
        changeId,
        attempt: 0,
      });
    }
  },
});
