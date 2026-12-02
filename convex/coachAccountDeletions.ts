import { ConvexError, v } from "convex/values";
import { internalMutation } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { requireManageableCoach } from "./lib/coachAccounts";
import {
  ACCOUNT_RECOVERY_MS,
  accountRetryDelay,
  cancelPendingRetry,
  assertNoAccountChange,
  coachDeletionFields as jobFields,
} from "./lib/accountJobs";
import { advanceClerkRevision } from "./lib/clerkProfile";
import { reserveAccountChange } from "./clerkAccountChanges";

async function enqueue(
  ctx: MutationCtx,
  account: {
    clerkId: string;
    organizationId: Id<"organizations">;
    coachId?: Id<"coaches">;
  },
) {
  const existing = await ctx.db
    .query("coachAccountDeletions")
    .withIndex("by_clerkId", (q) => q.eq("clerkId", account.clerkId))
    .unique();
  if (existing) return existing._id;
  await assertNoAccountChange(ctx, account.clerkId);
  const user = await ctx.db
    .query("users")
    .withIndex("byClerkId", (q) => q.eq("clerkId", account.clerkId))
    .unique();
  if (user) {
    const application = await ctx.db
      .query("applications")
      .withIndex("byUserId", (q) => q.eq("userId", user._id))
      .first();
    if (application)
      throw new ConvexError(
        "This coach has an application and cannot be deleted",
      );
    await ctx.db.patch("users", user._id, {
      isActive: false,
      deletionPending: true,
      deletionError: undefined,
    });
  }
  const jobId = await ctx.db.insert("coachAccountDeletions", {
    ...account,
    clerkDeleted: false,
    attempts: 0,
  });
  await advanceClerkRevision(ctx, `user:${account.clerkId}`);
  const retryId = await ctx.scheduler.runAfter(
    60_000,
    internal.coachAccounts.processDeletion,
    {
      jobId,
    },
  );
  await ctx.db.patch("coachAccountDeletions", jobId, { retryId });
  return jobId;
}

export const begin = internalMutation({
  args: { coachId: v.id("coaches"), organizationSlug: v.string() },
  returns: v.id("coachAccountDeletions"),
  handler: async (ctx, args) => {
    const { coach, user } = await requireManageableCoach(ctx, {
      ...args,
      allowDeletionPending: true,
    });
    return await enqueue(ctx, {
      clerkId: user.clerkId,
      organizationId: coach.organizationId,
      coachId: coach._id,
    });
  },
});

export const rollbackCreation = internalMutation({
  args: { clerkId: v.string(), organizationId: v.id("organizations") },
  returns: v.id("coachAccountDeletions"),
  handler: async (ctx, args) => enqueue(ctx, args),
});

export const startAttempt = internalMutation({
  args: { jobId: v.id("coachAccountDeletions") },
  returns: v.union(
    v.object({
      ...jobFields,
      _id: v.id("coachAccountDeletions"),
      _creationTime: v.number(),
      clerkOrgId: v.string(),
      busy: v.boolean(),
    }),
    v.null(),
  ),
  handler: async (
    ctx,
    { jobId },
  ): Promise<
    | (Doc<"coachAccountDeletions"> & { clerkOrgId: string; busy: boolean })
    | null
  > => {
    const job = await ctx.db.get("coachAccountDeletions", jobId);
    if (!job) return null;
    const organization = await ctx.db.get("organizations", job.organizationId);
    if ((job.runningUntil ?? 0) > Date.now())
      return { ...job, clerkOrgId: organization?.clerkOrgId ?? "", busy: true };
    await cancelPendingRetry(ctx, job.retryId);
    // Arm recovery before external I/O, including a scheduled action that crashes.
    const retryId: Id<"_scheduled_functions"> = await ctx.scheduler.runAfter(
      ACCOUNT_RECOVERY_MS,
      internal.coachAccounts.processDeletion,
      { jobId },
    );
    await ctx.db.patch("coachAccountDeletions", jobId, {
      retryId,
      attempts: job.attempts + 1,
      runningUntil: Date.now() + ACCOUNT_RECOVERY_MS,
    });
    return {
      ...job,
      retryId,
      attempts: job.attempts + 1,
      clerkOrgId: organization?.clerkOrgId ?? "",
      runningUntil: Date.now() + ACCOUNT_RECOVERY_MS,
      busy: false,
    };
  },
});

export const confirmClerkDeletion = internalMutation({
  args: { jobId: v.id("coachAccountDeletions"), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { jobId, attempt }) => {
    const job = await ctx.db.get("coachAccountDeletions", jobId);
    if (job && job.attempts === attempt)
      await ctx.db.patch("coachAccountDeletions", jobId, {
        clerkDeleted: true,
        lastError: undefined,
      });
    return null;
  },
});

export const recordFailure = internalMutation({
  args: { jobId: v.id("coachAccountDeletions"), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { jobId, attempt }) => {
    const job = await ctx.db.get("coachAccountDeletions", jobId);
    if (!job || job.attempts !== attempt) return null;
    await cancelPendingRetry(ctx, job.retryId);
    const retryId = await ctx.scheduler.runAfter(
      accountRetryDelay(job.attempts),
      internal.coachAccounts.processDeletion,
      { jobId },
    );
    await ctx.db.patch("coachAccountDeletions", jobId, {
      lastError: "Account deletion failed; a retry is scheduled.",
      runningUntil: undefined,
      retryId,
    });
    return null;
  },
});

export const cancel = internalMutation({
  args: { jobId: v.id("coachAccountDeletions"), attempt: v.number() },
  returns: v.union(v.id("clerkAccountChanges"), v.null()),
  handler: async (
    ctx,
    { jobId, attempt },
  ): Promise<Id<"clerkAccountChanges"> | null> => {
    const job = await ctx.db.get("coachAccountDeletions", jobId);
    if (!job || job.clerkDeleted || job.attempts !== attempt) return null;
    const user = await ctx.db
      .query("users")
      .withIndex("byClerkId", (q) => q.eq("clerkId", job.clerkId))
      .unique();
    await cancelPendingRetry(ctx, job.retryId);
    await ctx.db.delete("coachAccountDeletions", jobId);
    if (user) {
      await ctx.db.patch("users", user._id, {
        deletionError: "protected_account",
      });
    }
    return reserveAccountChange(ctx, {
      clerkId: job.clerkId,
      organizationId: job.organizationId,
      kind: "status",
    });
  },
});

export const deleteLocal = internalMutation({
  args: { jobId: v.id("coachAccountDeletions") },
  returns: v.boolean(),
  handler: async (ctx, { jobId }) => {
    const job = await ctx.db.get("coachAccountDeletions", jobId);
    if (!job) return true;
    if (!job.clerkDeleted)
      throw new ConvexError("Clerk deletion has not been confirmed");
    if (job.coachId) {
      const activities = await ctx.db
        .query("coachActivities")
        .withIndex("byCoach", (q) => q.eq("coachId", job.coachId!))
        .take(50);
      for (const activity of activities) {
        await ctx.storage.delete(activity.imageStorageId);
        if (activity.checkOutImageStorageId)
          await ctx.storage.delete(activity.checkOutImageStorageId);
        await ctx.db.delete("coachActivities", activity._id);
        await ctx.scheduler.runAfter(
          0,
          internal.coachActivityAdjustments.removeForActivity,
          { activityId: activity._id },
        );
      }
      const remaining = await ctx.db
        .query("coachActivities")
        .withIndex("byCoach", (q) => q.eq("coachId", job.coachId!))
        .first();
      if (remaining) {
        await ctx.scheduler.runAfter(
          0,
          internal.coachAccountDeletions.deleteLocal,
          { jobId },
        );
        return false;
      }
      if (await ctx.db.get("coaches", job.coachId))
        await ctx.db.delete("coaches", job.coachId);
    }
    const user = await ctx.db
      .query("users")
      .withIndex("byClerkId", (q) => q.eq("clerkId", job.clerkId))
      .unique();
    if (user) {
      const memberships = await ctx.db
        .query("organizationMembers")
        .withIndex("byUserId", (q) => q.eq("userId", user._id))
        .collect();
      for (const membership of memberships)
        await ctx.db.delete("organizationMembers", membership._id);
      const preferences = await ctx.db
        .query("applicationTablePreferences")
        .withIndex("by_userId_and_organizationId", (q) =>
          q.eq("userId", user._id),
        )
        .collect();
      for (const preference of preferences)
        await ctx.db.delete("applicationTablePreferences", preference._id);
      await ctx.db.delete("users", user._id);
    }
    const tombstone = await ctx.db
      .query("clerkUserTombstones")
      .withIndex("byClerkId", (q) => q.eq("clerkId", job.clerkId))
      .unique();
    if (!tombstone)
      await ctx.db.insert("clerkUserTombstones", {
        clerkId: job.clerkId,
        deletedAt: Date.now(),
      });
    await cancelPendingRetry(ctx, job.retryId);
    await ctx.db.delete("coachAccountDeletions", jobId);
    return true;
  },
});
