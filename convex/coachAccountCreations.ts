import { ConvexError, v } from "convex/values";
import {
  internalAction,
  internalMutation,
  type ActionCtx,
} from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { clerkClient } from "./clerk";
import { requireOrgAdmin } from "./lib/permissions";
import {
  coachAssignmentFields,
  validateCoachAssignment,
} from "./lib/coachAccounts";
import {
  ACCOUNT_RECOVERY_MS,
  accountRetryDelay,
  cancelPendingRetry,
  coachCreationFields as fields,
  coachCreationExternalId,
} from "./lib/accountJobs";
import { isClerkResourceNotFound } from "./lib/clerkProfile";

const validator = v.object({
  ...fields,
  _id: v.id("coachAccountCreations"),
  _creationTime: v.number(),
});

export const begin = internalMutation({
  args: { organizationSlug: v.string(), ...coachAssignmentFields },
  returns: v.object({
    creationId: v.id("coachAccountCreations"),
    clerkOrgId: v.string(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    creationId: Id<"coachAccountCreations">;
    clerkOrgId: string;
  }> => {
    const { user, organization } = await requireOrgAdmin(
      ctx,
      args.organizationSlug,
    );
    await validateCoachAssignment(ctx, organization._id, args);
    const creationId = await ctx.db.insert("coachAccountCreations", {
      organizationId: organization._id,
      createdBy: user._id,
      abandoned: false,
      attempts: 0,
    });
    const retryId = await ctx.scheduler.runAfter(
      ACCOUNT_RECOVERY_MS,
      internal.coachAccountCreations.recover,
      { creationId },
    );
    await ctx.db.patch("coachAccountCreations", creationId, { retryId });
    return { creationId, clerkOrgId: organization.clerkOrgId };
  },
});

export const abandon = internalMutation({
  args: {
    creationId: v.id("coachAccountCreations"),
    clerkId: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { creationId, clerkId }) => {
    if (await ctx.db.get("coachAccountCreations", creationId))
      await ctx.db.patch("coachAccountCreations", creationId, {
        abandoned: true,
        ...(clerkId ? { clerkId } : {}),
      });
    return null;
  },
});

export const complete = internalMutation({
  args: { creationId: v.id("coachAccountCreations") },
  returns: v.null(),
  handler: async (ctx, { creationId }) => {
    const creation = await ctx.db.get("coachAccountCreations", creationId);
    if (creation) {
      await cancelPendingRetry(ctx, creation.retryId);
      await ctx.db.delete("coachAccountCreations", creationId);
    }
    return null;
  },
});

export const claimRecovery = internalMutation({
  args: { creationId: v.id("coachAccountCreations") },
  returns: v.union(validator, v.null()),
  handler: async (
    ctx,
    { creationId },
  ): Promise<Doc<"coachAccountCreations"> | null> => {
    const creation = await ctx.db.get("coachAccountCreations", creationId);
    if (
      !creation ||
      (!creation.abandoned &&
        Date.now() < creation._creationTime + ACCOUNT_RECOVERY_MS)
    )
      return null;
    await cancelPendingRetry(ctx, creation.retryId);
    const retryId = await ctx.scheduler.runAfter(
      accountRetryDelay(creation.attempts),
      internal.coachAccountCreations.recover,
      { creationId },
    );
    const next = { retryId, abandoned: true, attempts: creation.attempts + 1 };
    await ctx.db.patch("coachAccountCreations", creationId, next);
    return { ...creation, ...next };
  },
});

type CreationRecovery =
  | { kind: "cleanup"; jobId: Id<"coachAccountDeletions"> }
  | { kind: "saved"; coachId: Id<"coaches"> }
  | { kind: "absent" }
  | { kind: "pending" };

export async function recoverCreation(
  ctx: ActionCtx,
  creationId: Id<"coachAccountCreations">,
): Promise<CreationRecovery> {
  const creation = await ctx.runMutation(
    internal.coachAccountCreations.claimRecovery,
    { creationId },
  );
  if (!creation) return { kind: "pending" };
  const externalId = coachCreationExternalId(creationId);
  try {
    let user;
    if (creation.clerkId) {
      try {
        user = await clerkClient.users.getUser(creation.clerkId);
      } catch (error) {
        if (!isClerkResourceNotFound(error)) throw error;
      }
      if (!user) {
        const jobId = await ctx.runMutation(
          internal.coachAccountDeletions.rollbackCreation,
          {
            clerkId: creation.clerkId,
            organizationId: creation.organizationId,
          },
        );
        await ctx.runMutation(internal.coachAccountCreations.complete, {
          creationId,
        });
        return { kind: "cleanup", jobId };
      }
    } else {
      user = (
        await clerkClient.users.getUserList({
          externalId: [externalId],
          limit: 1,
        })
      ).data[0];
    }
    // Unknown provider results stay recoverable; never guess another user's ID from email.
    if (!user) return { kind: "absent" };
    if (user.externalId !== externalId)
      throw new ConvexError("The creation's external identity has changed");
    if (!creation.clerkId)
      await ctx.runMutation(internal.coachAccountCreations.abandon, {
        creationId,
        clerkId: user.id,
      });
    const saved = await ctx.runQuery(internal.coaches.findProvisioned, {
      clerkId: user.id,
    });
    const outcome: CreationRecovery = saved
      ? { kind: "saved", coachId: saved }
      : {
          kind: "cleanup",
          jobId: await ctx.runMutation(
            internal.coachAccountDeletions.rollbackCreation,
            {
              clerkId: user.id,
              organizationId: creation.organizationId,
            },
          ),
        };
    await ctx.runMutation(internal.coachAccountCreations.complete, {
      creationId,
    });
    return outcome;
  } catch {
    // The next lookup was persisted before contacting Clerk.
  }
  return { kind: "pending" };
}

export const recover = internalAction({
  args: { creationId: v.id("coachAccountCreations") },
  returns: v.null(),
  handler: async (ctx, { creationId }): Promise<null> => {
    await recoverCreation(ctx, creationId);
    return null;
  },
});
