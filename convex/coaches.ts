import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import {
  mutation,
  query,
  internalMutation,
  internalQuery,
} from "./_generated/server";
import { internal } from "./_generated/api";
import { requireCoachAccess, requireCoachAdmin } from "./lib/coachAccess";
import { getCurrentUserOrNull } from "./lib/auth";
import { getCurrentUser } from "./lib/auth";
import { getOrgMembership, requireOrgAdmin } from "./lib/permissions";
import { reserveAccountChange } from "./clerkAccountChanges";
import {
  cancelPendingRetry,
  assertNoAccountChange,
  clerkAccountChangeFields,
  coachCreationExternalId,
} from "./lib/accountJobs";
import {
  coachAssignmentFields,
  requireManageableCoach,
  validateCoachAssignment,
} from "./lib/coachAccounts";

const coachListItemValidator = v.object({
  _id: v.id("coaches"),
  _creationTime: v.number(),
  userId: v.id("users"),
  organizationId: v.id("organizations"),
  programId: v.id("programs"),
  positionId: v.id("programCoachOptions"),
  firstName: v.string(),
  lastName: v.string(),
  fullName: v.string(),
  email: v.string(),
  imageUrl: v.optional(v.string()),
  isActive: v.boolean(),
  isArchived: v.boolean(),
  programName: v.string(),
  programIconKey: v.optional(v.string()),
  positionName: v.string(),
  createdAt: v.number(),
  updatedAt: v.number(),
});

const coachDetailValidator = v.object({
  coach: v.object({
    _id: v.id("coaches"),
    _creationTime: v.number(),
    organizationId: v.id("organizations"),
    userId: v.id("users"),
    programId: v.id("programs"),
    positionId: v.id("programCoachOptions"),
    isArchived: v.boolean(),
    createdBy: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  }),
  user: v.object({
    _id: v.id("users"),
    firstName: v.string(),
    lastName: v.string(),
    email: v.string(),
    imageUrl: v.optional(v.string()),
    isActive: v.boolean(),
    deletionPending: v.optional(v.boolean()),
    deletionError: v.optional(v.literal("protected_account")),
  }),
  program: v.object({ _id: v.id("programs"), name: v.string() }),
  position: v.object({
    _id: v.id("programCoachOptions"),
    name: v.string(),
  }),
  isAdmin: v.boolean(),
});

export const listByOrganization = query({
  args: { organizationSlug: v.string(), isArchived: v.optional(v.boolean()) },
  returns: v.array(coachListItemValidator),
  handler: async (ctx, args) => {
    const { organization } = await requireOrgAdmin(ctx, args.organizationSlug);
    const isArchived = args.isArchived === true;
    const coaches = await ctx.db
      .query("coaches")
      .withIndex("byOrganizationAndArchived", (q) =>
        q.eq("organizationId", organization._id).eq("isArchived", isArchived),
      )
      .collect();

    const rows = await Promise.all(
      coaches.map(async (coach) => {
        const [user, program, position] = await Promise.all([
          ctx.db.get(coach.userId),
          ctx.db.get(coach.programId),
          ctx.db.get(coach.positionId),
        ]);
        if (!user || !program || !position) return null;
        return {
          _id: coach._id,
          _creationTime: coach._creationTime,
          userId: coach.userId,
          organizationId: coach.organizationId,
          programId: coach.programId,
          positionId: coach.positionId,
          firstName: user.firstName,
          lastName: user.lastName,
          fullName: `${user.firstName} ${user.lastName}`.trim(),
          email: user.email,
          imageUrl: user.imageUrl,
          isActive: user.isActive,
          isArchived: coach.isArchived,
          programName: program.name,
          positionName: position.name,
          createdAt: coach.createdAt,
          updatedAt: coach.updatedAt,
          programIconKey: program.iconKey,
        };
      }),
    );
    return rows
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((left, right) => right.updatedAt - left.updatedAt);
  },
});

export const getById = query({
  args: { coachId: v.id("coaches"), organizationSlug: v.string() },
  returns: v.union(coachDetailValidator, v.null()),
  handler: async (ctx, args) => {
    try {
      const { coach, isAdmin } = await requireCoachAccess(ctx, args.coachId);
      const [organization, coachUser, program, position] = await Promise.all([
        ctx.db
          .query("organizations")
          .withIndex("bySlug", (q) => q.eq("slug", args.organizationSlug))
          .unique(),
        ctx.db.get(coach.userId),
        ctx.db.get(coach.programId),
        ctx.db.get(coach.positionId),
      ]);
      if (
        !organization ||
        organization._id !== coach.organizationId ||
        !coachUser ||
        !program ||
        !position
      ) {
        return null;
      }
      return {
        coach,
        user: {
          _id: coachUser._id,
          firstName: coachUser.firstName,
          lastName: coachUser.lastName,
          email: coachUser.email,
          imageUrl: coachUser.imageUrl,
          isActive: coachUser.isActive,
          deletionPending: coachUser.deletionPending,
          ...(coachUser.deletionError
            ? { deletionError: coachUser.deletionError }
            : {}),
        },
        program: { _id: program._id, name: program.name },
        position: { _id: position._id, name: position.name },
        isAdmin,
      };
    } catch {
      return null;
    }
  },
});

export const getMine = query({
  args: { organizationSlug: v.string() },
  returns: v.union(v.id("coaches"), v.null()),
  handler: async (ctx, args) => {
    const user = await getCurrentUserOrNull(ctx);
    if (!user) return null;
    const organization = await ctx.db
      .query("organizations")
      .withIndex("bySlug", (q) => q.eq("slug", args.organizationSlug))
      .unique();
    if (!organization) return null;
    if (!(await getOrgMembership(ctx, user._id, organization._id))) return null;
    const coach = await ctx.db
      .query("coaches")
      .withIndex("byUserAndOrganization", (q) =>
        q.eq("userId", user._id).eq("organizationId", organization._id),
      )
      .unique();
    return coach?._id ?? null;
  },
});

export const validateAssignment = internalQuery({
  args: {
    organizationSlug: v.string(),
    ...coachAssignmentFields,
    coachId: v.optional(v.id("coaches")),
  },
  returns: v.object({
    organizationId: v.id("organizations"),
    clerkOrgId: v.string(),
  }),
  handler: async (ctx, args) => {
    const { organization } = await requireOrgAdmin(ctx, args.organizationSlug);
    if (args.coachId) {
      await requireManageableCoach(ctx, {
        coachId: args.coachId,
        organizationSlug: args.organizationSlug,
      });
    }
    await validateCoachAssignment(ctx, organization._id, args);
    return {
      organizationId: organization._id,
      clerkOrgId: organization.clerkOrgId,
    };
  },
});

export const provision = internalMutation({
  args: {
    organizationSlug: v.string(),
    profile: v.any(),
    revision: v.number(),
    creationId: v.optional(v.id("coachAccountCreations")),
    ...coachAssignmentFields,
  },
  returns: v.union(v.id("coaches"), v.null()),
  handler: async (ctx, args) => {
    const { user: admin, organization } = await requireOrgAdmin(
      ctx,
      args.organizationSlug,
    );
    await validateCoachAssignment(ctx, organization._id, args);
    // Nested mutations reuse webhook synchronization in this same transaction.
    await assertNoAccountChange(ctx, args.profile.id);
    const applied = await ctx.runMutation(internal.users.upsertFromClerk, {
      data: args.profile,
      revision: args.revision,
    });
    if (!applied) return null;
    const [user, tombstone] = await Promise.all([
      ctx.db
        .query("users")
        .withIndex("byClerkId", (q) => q.eq("clerkId", args.profile.id))
        .unique(),
      ctx.db
        .query("clerkUserTombstones")
        .withIndex("byClerkId", (q) => q.eq("clerkId", args.profile.id))
        .unique(),
    ]);
    if (tombstone) throw new Error("This Clerk user has been deleted");
    if (!user || user.isSuperAdmin || user.deletionPending)
      throw new Error("Invalid coach account");
    const membership = await getOrgMembership(ctx, user._id, organization._id);
    if (membership?.role !== "member")
      throw new Error("Coach membership is not ready");
    const existingCoach = await ctx.db
      .query("coaches")
      .withIndex("byUser", (q) => q.eq("userId", user._id))
      .first();
    if (existingCoach) {
      if (
        existingCoach.organizationId === organization._id &&
        existingCoach.createdBy === admin._id &&
        existingCoach.programId === args.programId &&
        existingCoach.positionId === args.positionId
      )
        return existingCoach._id;
      throw new Error("This Clerk user is already a coach");
    }
    const creation = args.creationId
      ? await ctx.db.get("coachAccountCreations", args.creationId)
      : null;
    if (
      !creation ||
      creation.abandoned ||
      creation.createdBy !== admin._id ||
      creation.organizationId !== organization._id ||
      args.profile.external_id !== coachCreationExternalId(creation._id)
    )
      throw new Error("Invalid coach creation attempt");
    const now = Date.now();
    const coachId = await ctx.db.insert("coaches", {
      organizationId: organization._id,
      userId: user._id,
      programId: args.programId,
      positionId: args.positionId,
      isArchived: false,
      createdBy: admin._id,
      createdAt: now,
      updatedAt: now,
    });
    await cancelPendingRetry(ctx, creation.retryId);
    await ctx.db.delete("coachAccountCreations", creation._id);
    return coachId;
  },
});

export const updateAssignment = internalMutation({
  args: {
    coachId: v.id("coaches"),
    organizationSlug: v.string(),
    ...coachAssignmentFields,
    changeId: v.id("clerkAccountChanges"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { coach, user } = await requireManageableCoach(ctx, args);
    const change = await ctx.db.get("clerkAccountChanges", args.changeId);
    if (
      !change ||
      change.kind !== "profile" ||
      change.attempts !== 0 ||
      change.clerkId !== user.clerkId ||
      change.organizationId !== coach.organizationId
    )
      throw new Error("Account change is no longer active");
    await validateCoachAssignment(ctx, coach.organizationId, args);
    await ctx.db.patch("coaches", coach._id, {
      programId: args.programId,
      positionId: args.positionId,
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const setArchived = mutation({
  args: { coachId: v.id("coaches"), isArchived: v.boolean() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { coach } = await requireCoachAdmin(ctx, args.coachId);
    await ctx.db.patch(coach._id, {
      isArchived: args.isArchived,
      updatedAt: Date.now(),
    });
    return null;
  },
});

export const getAccount = internalQuery({
  args: {
    coachId: v.id("coaches"),
    organizationSlug: v.string(),
    allowDeletionPending: v.optional(v.boolean()),
  },
  returns: v.object({ clerkId: v.string(), clerkOrgId: v.string() }),
  handler: async (ctx, args) => {
    const { user, coach } = await requireManageableCoach(ctx, args);
    const organization = await ctx.db.get(
      "organizations",
      coach.organizationId,
    );
    if (!organization) throw new Error("Organization not found");
    return { clerkId: user.clerkId, clerkOrgId: organization.clerkOrgId };
  },
});

export const beginAccountChange = internalMutation({
  args: {
    coachId: v.id("coaches"),
    organizationSlug: v.string(),
    kind: clerkAccountChangeFields.kind,
  },
  returns: v.object({
    clerkId: v.string(),
    clerkOrgId: v.string(),
    changeId: v.id("clerkAccountChanges"),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    clerkId: string;
    clerkOrgId: string;
    changeId: Id<"clerkAccountChanges">;
  }> => {
    if (!["profile", "status", "password"].includes(args.kind))
      throw new Error("Invalid coach account change");
    const { user, coach } = await requireManageableCoach(ctx, args);
    const actor = await getCurrentUser(ctx);
    const organization = await ctx.db.get(
      "organizations",
      coach.organizationId,
    );
    if (!organization) throw new Error("Organization not found");
    const changeId = await reserveAccountChange(ctx, {
      clerkId: user.clerkId,
      organizationId: coach.organizationId,
      requestedBy: actor._id,
      kind: args.kind,
    });
    return {
      clerkId: user.clerkId,
      clerkOrgId: organization.clerkOrgId,
      changeId,
    };
  },
});
export const findProvisioned = internalQuery({
  args: { clerkId: v.string() },
  returns: v.union(v.id("coaches"), v.null()),
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("byClerkId", (q) => q.eq("clerkId", args.clerkId))
      .unique();
    if (!user) return null;
    const coach = await ctx.db
      .query("coaches")
      .withIndex("byUser", (q) => q.eq("userId", user._id))
      .first();
    return coach?._id ?? null;
  },
});
