import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { ConvexError, v } from "convex/values";

export const emailChangeValidator = v.object({
  emailAddress: v.string(),
  previousPrimaryId: v.optional(v.string()),
});

export const clerkAccountChangeFields = {
  clerkId: v.string(),
  organizationId: v.id("organizations"),
  kind: v.union(
    v.literal("role"),
    v.literal("profile"),
    v.literal("password"),
    v.literal("status"),
    v.literal("deleteUser"),
  ),
  role: v.optional(v.union(v.literal("admin"), v.literal("member"))),
  emailChange: v.optional(emailChangeValidator),
  requestedBy: v.optional(v.id("users")),
  attempts: v.number(),
  runningUntil: v.optional(v.number()),
  lastError: v.optional(v.string()),
  retryId: v.optional(v.id("_scheduled_functions")),
};

export const coachCreationFields = {
  organizationId: v.id("organizations"),
  createdBy: v.id("users"),
  abandoned: v.boolean(),
  clerkId: v.optional(v.string()),
  attempts: v.number(),
  retryId: v.optional(v.id("_scheduled_functions")),
};

export const coachDeletionFields = {
  clerkId: v.string(),
  organizationId: v.id("organizations"),
  coachId: v.optional(v.id("coaches")),
  clerkDeleted: v.boolean(),
  attempts: v.number(),
  runningUntil: v.optional(v.number()),
  lastError: v.optional(v.string()),
  retryId: v.optional(v.id("_scheduled_functions")),
};

export function coachCreationExternalId(
  creationId: Id<"coachAccountCreations">,
) {
  return `cpca-coach:${creationId}`;
}

// Default-runtime actions end within 30 minutes; recovery must not overlap them.
export const ACCOUNT_RECOVERY_MS = 31 * 60 * 1000;

export async function assertNoAccountChange(ctx: MutationCtx, clerkId: string) {
  const existing = await ctx.db
    .query("clerkAccountChanges")
    .withIndex("by_clerkId", (q) => q.eq("clerkId", clerkId))
    .unique();
  if (existing)
    throw new ConvexError({
      status: 409,
      message: "Another account change is in progress",
    });
}

export function accountRetryDelay(attempts: number) {
  return Math.min(60_000 * 2 ** Math.min(attempts, 6), 3_600_000);
}

export async function cancelPendingRetry(
  ctx: MutationCtx,
  retryId: Id<"_scheduled_functions"> | undefined,
) {
  if (!retryId) return;
  const scheduled = await ctx.db.system.get("_scheduled_functions", retryId);
  if (scheduled?.state.kind === "pending") await ctx.scheduler.cancel(retryId);
}
