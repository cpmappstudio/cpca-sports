import { ConvexError, v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
  type MutationCtx,
} from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { clerkClient } from "./clerk";
import { DEFAULT_TENANT_SLUG, isSingleTenantMode } from "./lib/tenancy";
import { requireOrgAdmin, getOrgMembership } from "./lib/permissions";
import {
  advanceClerkRevision,
  isClerkResourceNotFound,
  isClerkUserUnavailable,
  reconcileClerkUser,
  singleTenantRole,
  reconcileClerkMembership,
  isClerkRequestRejected,
  isAccountPolicyRefusal,
} from "./lib/clerkProfile";
import {
  ACCOUNT_RECOVERY_MS,
  accountRetryDelay,
  cancelPendingRetry,
  assertNoAccountChange,
  emailChangeValidator,
  clerkAccountChangeFields as fields,
} from "./lib/accountJobs";
const validator = v.object({
  ...fields,
  _id: v.id("clerkAccountChanges"),
  _creationTime: v.number(),
});

export async function reserveAccountChange(
  ctx: MutationCtx,
  args: Pick<
    Doc<"clerkAccountChanges">,
    "clerkId" | "organizationId" | "kind" | "role" | "requestedBy"
  >,
): Promise<Id<"clerkAccountChanges">> {
  if (args.kind === "role" && !args.role)
    throw new ConvexError("A role is required");
  if (await isClerkUserUnavailable(ctx, args.clerkId))
    throw new ConvexError("This account is being deleted or has been deleted");
  await assertNoAccountChange(ctx, args.clerkId);
  const changeId = await ctx.db.insert("clerkAccountChanges", {
    ...args,
    attempts: 0,
    runningUntil: Date.now() + ACCOUNT_RECOVERY_MS,
  });
  await advanceClerkRevision(ctx, `user:${args.clerkId}`);
  const retryId = await ctx.scheduler.runAfter(
    ACCOUNT_RECOVERY_MS,
    internal.clerkAccountChanges.recover,
    { changeId },
  );
  await ctx.db.patch("clerkAccountChanges", changeId, { retryId });
  return changeId;
}

export const beginMemberChange = internalMutation({
  args: {
    organizationSlug: v.string(),
    clerkUserId: v.string(),
    kind: v.union(v.literal("role"), v.literal("deleteUser")),
    role: v.optional(v.union(v.literal("admin"), v.literal("member"))),
  },
  returns: v.id("clerkAccountChanges"),
  handler: async (ctx, args): Promise<Id<"clerkAccountChanges">> => {
    if (!isSingleTenantMode() || args.organizationSlug !== DEFAULT_TENANT_SLUG)
      throw new ConvexError("Single-tenant role updates are not enabled");
    const { user: actor, organization } = await requireOrgAdmin(
      ctx,
      args.organizationSlug,
    );
    if (actor.clerkId === args.clerkUserId)
      throw new ConvexError("You cannot change your own account");
    const target = await ctx.db
      .query("users")
      .withIndex("byClerkId", (q) => q.eq("clerkId", args.clerkUserId))
      .unique();
    if (!target || !(await getOrgMembership(ctx, target._id, organization._id)))
      throw new ConvexError("Organization member not found");
    if (target.isSuperAdmin)
      throw new ConvexError("Cannot manage a SuperAdmin account");
    if (args.kind === "deleteUser") {
      const coach = await ctx.db
        .query("coaches")
        .withIndex("byUser", (q) => q.eq("userId", target._id))
        .first();
      if (coach)
        throw new ConvexError("Delete coach accounts from the coaches page");
    }
    return reserveAccountChange(ctx, {
      clerkId: target.clerkId,
      organizationId: organization._id,
      requestedBy: actor._id,
      kind: args.kind,
      role: args.role,
    });
  },
});

export const get = internalQuery({
  args: { changeId: v.id("clerkAccountChanges") },
  returns: v.union(
    v.object({
      ...fields,
      _id: v.id("clerkAccountChanges"),
      _creationTime: v.number(),
      clerkOrgId: v.optional(v.string()),
    }),
    v.null(),
  ),
  handler: async (ctx, { changeId }) => {
    const change = await ctx.db.get("clerkAccountChanges", changeId);
    if (!change) return null;
    const organization = await ctx.db.get(
      "organizations",
      change.organizationId,
    );
    return { ...change, clerkOrgId: organization?.clerkOrgId };
  },
});

export const setEmailChange = internalMutation({
  args: {
    changeId: v.id("clerkAccountChanges"),
    emailChange: emailChangeValidator,
  },
  returns: v.null(),
  handler: async (ctx, { changeId, emailChange }) => {
    const change = await ctx.db.get("clerkAccountChanges", changeId);
    if (!change || change.kind !== "profile" || change.attempts !== 0)
      throw new ConvexError("Account change is no longer active");
    await ctx.db.patch("clerkAccountChanges", changeId, { emailChange });
    return null;
  },
});

async function finishEmailChange(change: Doc<"clerkAccountChanges">) {
  if (!change.emailChange) return;
  const { emailAddress, previousPrimaryId } = change.emailChange;
  if (!previousPrimaryId) return;
  const user = await clerkClient.users.getUser(change.clerkId);
  const primary = user.emailAddresses.find(
    (email) => email.id === user.primaryEmailAddressId,
  );
  if (
    primary?.emailAddress.toLowerCase() !== emailAddress ||
    user.primaryEmailAddressId === previousPrimaryId ||
    !user.emailAddresses.some((email) => email.id === previousPrimaryId)
  )
    return;
  try {
    await clerkClient.emailAddresses.deleteEmailAddress(previousPrimaryId);
  } catch (error) {
    if (!isClerkResourceNotFound(error)) throw error;
  }
}

export async function reconcileAccountChange(
  ctx: ActionCtx,
  changeId: Id<"clerkAccountChanges">,
): Promise<boolean> {
  const change = await ctx.runQuery(internal.clerkAccountChanges.get, {
    changeId,
  });
  if (!change) return true;
  try {
    await finishEmailChange(change);
    if (!(await reconcileClerkUser(ctx, change.clerkId))) return false;
  } catch (error) {
    if (!isClerkResourceNotFound(error)) throw error;
    await ctx.runMutation(internal.users.deactivateUser, {
      clerkId: change.clerkId,
    });
    return true;
  }
  return (
    isSingleTenantMode() ||
    !change.clerkOrgId ||
    (await reconcileClerkMembership(ctx, change.clerkOrgId, change.clerkId))
  );
}
export const complete = internalMutation({
  args: { changeId: v.id("clerkAccountChanges"), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { changeId, attempt }) => {
    const change = await ctx.db.get("clerkAccountChanges", changeId);
    if (change && change.attempts === attempt) {
      if (change.kind === "status") {
        const user = await ctx.db
          .query("users")
          .withIndex("byClerkId", (q) => q.eq("clerkId", change.clerkId))
          .unique();
        if (user?.deletionPending)
          await ctx.db.patch("users", user._id, { deletionPending: undefined });
      }
      await cancelPendingRetry(ctx, change.retryId);
      await ctx.db.delete("clerkAccountChanges", changeId);
    }
    return null;
  },
});

export const claimRecovery = internalMutation({
  args: { changeId: v.id("clerkAccountChanges") },
  returns: v.union(validator, v.null()),
  handler: async (
    ctx,
    { changeId },
  ): Promise<Doc<"clerkAccountChanges"> | null> => {
    const change = await ctx.db.get("clerkAccountChanges", changeId);
    if (!change || (change.runningUntil ?? 0) > Date.now()) return null;
    await cancelPendingRetry(ctx, change.retryId);
    const retryId = await ctx.scheduler.runAfter(
      ACCOUNT_RECOVERY_MS,
      internal.clerkAccountChanges.recover,
      { changeId },
    );
    const next = {
      attempts: change.attempts + 1,
      retryId,
      runningUntil: Date.now() + ACCOUNT_RECOVERY_MS,
    };
    await ctx.db.patch("clerkAccountChanges", changeId, next);
    return { ...change, ...next };
  },
});

export const retry = internalMutation({
  args: { changeId: v.id("clerkAccountChanges"), attempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { changeId, attempt }) => {
    const change = await ctx.db.get("clerkAccountChanges", changeId);
    if (change && change.attempts === attempt) {
      await cancelPendingRetry(ctx, change.retryId);
      const retryId = await ctx.scheduler.runAfter(
        accountRetryDelay(attempt),
        internal.clerkAccountChanges.recover,
        { changeId },
      );
      await ctx.db.patch("clerkAccountChanges", changeId, {
        retryId,
        runningUntil: undefined,
        lastError: "Account reconciliation is pending.",
      });
    }
    return null;
  },
});

export async function performRoleChange(
  ctx: ActionCtx,
  changeId: Id<"clerkAccountChanges">,
  attempt: number,
): Promise<void> {
  let change: Doc<"clerkAccountChanges"> | null = null;
  try {
    change = await ctx.runQuery(internal.clerkAccountChanges.get, { changeId });
    if (!change || change.attempts !== attempt) return;
    if (change.kind !== "role" || !change.role)
      throw new Error("Invalid role operation");
    const user = await clerkClient.users.getUser(change.clerkId);
    if (
      singleTenantRole({ public_metadata: user.publicMetadata }) ===
      "superadmin"
    ) {
      if (!(await reconcileAccountChange(ctx, changeId)))
        throw new Error("Account synchronization was superseded");
      await ctx.runMutation(internal.clerkAccountChanges.complete, {
        changeId,
        attempt,
      });
      throw new ConvexError({
        code: "ACCOUNT_PROTECTED",
        status: 409,
        message: "Cannot update role for a SuperAdmin",
      });
    }
    if (user.publicMetadata.role !== change.role) {
      try {
        await clerkClient.users.updateUserMetadata(user.id, {
          publicMetadata: { role: change.role },
        });
      } catch (error) {
        if (!isClerkRequestRejected(error) || isClerkResourceNotFound(error))
          throw error;
        if (!(await reconcileAccountChange(ctx, changeId)))
          throw new Error("Account synchronization was superseded");
        await ctx.runMutation(internal.clerkAccountChanges.complete, {
          changeId,
          attempt,
        });
        console.warn("[Clerk accounts] Role change refused", changeId);
        throw new ConvexError({
          code: "ROLE_CHANGE_REFUSED",
          status: 409,
          message:
            "Clerk refused the role change. The current account is synchronized; no further retries are scheduled.",
        });
      }
    }
    if (!(await reconcileAccountChange(ctx, changeId)))
      throw new Error("Account synchronization was superseded");
    await ctx.runMutation(internal.clerkAccountChanges.complete, {
      changeId,
      attempt,
    });
  } catch (error) {
    if (change && isClerkResourceNotFound(error)) {
      await ctx.runMutation(internal.users.deactivateUser, {
        clerkId: change.clerkId,
      });
      await ctx.runMutation(internal.clerkAccountChanges.complete, {
        changeId,
        attempt,
      });
    } else if (!isAccountPolicyRefusal(error)) {
      await ctx.runMutation(internal.clerkAccountChanges.retry, {
        changeId,
        attempt,
      });
      throw new ConvexError({
        status: 503,
        message: "The role change is pending and will retry automatically.",
      });
    }
    throw error;
  }
}

export const recover = internalAction({
  args: { changeId: v.id("clerkAccountChanges") },
  returns: v.null(),
  handler: async (ctx, { changeId }): Promise<null> => {
    const change = await ctx.runMutation(
      internal.clerkAccountChanges.claimRecovery,
      { changeId },
    );
    if (!change) return null;
    if (change.kind === "role") {
      try {
        await performRoleChange(ctx, changeId, change.attempts);
      } catch {
        /* The operation records its retry or releases its reservation. */
      }
    } else {
      try {
        if (!(await reconcileAccountChange(ctx, changeId)))
          throw new Error("Account synchronization was superseded");
        await ctx.runMutation(internal.clerkAccountChanges.complete, {
          changeId,
          attempt: change.attempts,
        });
      } catch {
        await ctx.runMutation(internal.clerkAccountChanges.retry, {
          changeId,
          attempt: change.attempts,
        });
      }
    }
    return null;
  },
});
