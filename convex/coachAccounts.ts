import type { User } from "@clerk/backend";
import { ConvexError, v, type Infer } from "convex/values";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { clerkClient } from "./clerk";
import {
  clerkProfile,
  isClerkResourceNotFound,
  reconcileClerkMembership,
  isClerkRequestRejected,
  isAccountPolicyRefusal,
} from "./lib/clerkProfile";
import { recoverCreation } from "./coachAccountCreations";
import { reconcileAccountChange } from "./clerkAccountChanges";
import { coachCreationExternalId } from "./lib/accountJobs";
import { isSingleTenantMode } from "./lib/tenancy";
import { coachProfileFields } from "./lib/coachAccounts";

const accountTarget = {
  organizationSlug: v.string(),
  coachId: v.id("coaches"),
};
const profileValidator = v.object(coachProfileFields);
type Profile = Infer<typeof profileValidator>;

function validateProfile(profile: Profile) {
  if (
    !profile.firstName.trim() ||
    !profile.lastName.trim() ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email.trim())
  )
    throw new ConvexError({
      status: 400,
      message: "Valid name and email are required",
    });
  if (
    profile.image &&
    (!["image/jpeg", "image/png", "image/webp"].includes(
      profile.image.contentType,
    ) ||
      !profile.image.data.byteLength ||
      profile.image.data.byteLength > 5 * 1024 * 1024)
  )
    throw new ConvexError({
      status: 400,
      message: "Use a JPG, PNG or WebP image under 5 MB",
    });
}

function accountError(
  error: unknown,
  partial: "profile" | "password" | false = false,
) {
  if (error instanceof ConvexError && !partial) return error;
  const clerkError = error as {
    status?: number;
    errors?: Array<{ longMessage?: string; message?: string }>;
  };
  return new ConvexError({
    status: partial ? 409 : (clerkError?.status ?? 500),
    message:
      partial === "profile"
        ? "Some account changes may already be saved. Reload the profile before retrying; the password was not changed."
        : partial === "password"
          ? "The password update could not be confirmed. It may already have changed; verify the account before retrying."
          : (clerkError?.errors?.[0]?.longMessage ??
            clerkError?.errors?.[0]?.message ??
            "The account operation could not be completed."),
  });
}

async function verifyManagedAccount(user: User, clerkOrgId: string) {
  if (
    user.publicMetadata.isSuperAdmin === true ||
    ["admin", "superadmin", "org:admin", "org:superadmin"].includes(
      String(user.publicMetadata.role),
    )
  )
    throw new ConvexError({
      code: "ACCOUNT_PROTECTED",
      status: 409,
      message: "Privileged accounts cannot be managed as coaches",
    });
  if (!isSingleTenantMode()) {
    const memberships = await clerkClient.users.getOrganizationMembershipList({
      userId: user.id,
      limit: 2,
    });
    if (
      memberships.data.some(
        (membership) =>
          membership.role !== "org:member" ||
          membership.organization.id !== clerkOrgId,
      )
    )
      throw new ConvexError({
        code: "ACCOUNT_PROTECTED",
        status: 409,
        message: "Privileged or shared accounts cannot be managed as coaches",
      });
  }
}

async function getAccount(
  ctx: ActionCtx,
  target: { organizationSlug: string; coachId: Id<"coaches"> },
  kind: "profile" | "password" | "status",
): Promise<{ user: User; changeId: Id<"clerkAccountChanges"> }> {
  const account = await ctx.runMutation(internal.coaches.beginAccountChange, {
    ...target,
    kind,
  });
  try {
    const user = await clerkClient.users.getUser(account.clerkId);
    await verifyManagedAccount(user, account.clerkOrgId);
    return { user, changeId: account.changeId };
  } catch (error) {
    await ctx.runMutation(internal.clerkAccountChanges.complete, {
      changeId: account.changeId,
      attempt: 0,
    });
    throw error;
  }
}

async function resyncAfterFailure(
  ctx: ActionCtx,
  changeId: Id<"clerkAccountChanges">,
): Promise<boolean> {
  try {
    return await reconcileAccountChange(ctx, changeId);
  } catch {
    // The reservation remains until durable recovery can read Clerk again.
    console.error(
      "[Coach accounts] Immediate profile synchronization failed",
      changeId,
    );
    return false;
  }
}

async function setLoginStatus(user: User, active: boolean): Promise<User> {
  if (active) {
    if (user.banned) user = await clerkClient.users.unbanUser(user.id);
    if (user.locked) user = await clerkClient.users.unlockUser(user.id);
  } else if (!user.banned) {
    user = await clerkClient.users.banUser(user.id);
  }
  return user;
}

async function deleteAccount(
  ctx: ActionCtx,
  jobId: Id<"coachAccountDeletions">,
): Promise<boolean> {
  const job = await ctx.runMutation(
    internal.coachAccountDeletions.startAttempt,
    { jobId },
  );
  if (!job) return true;
  if (job.busy) return false;
  let observedUser: User | undefined;
  try {
    if (!job.clerkDeleted) {
      try {
        observedUser = await clerkClient.users.getUser(job.clerkId);
        await verifyManagedAccount(observedUser, job.clerkOrgId);
        await clerkClient.users.deleteUser(job.clerkId);
      } catch (error) {
        if (!isClerkResourceNotFound(error)) throw error;
      }
      await ctx.runMutation(
        internal.coachAccountDeletions.confirmClerkDeletion,
        {
          jobId,
          attempt: job.attempts,
        },
      );
    }
    return await ctx.runMutation(internal.coachAccountDeletions.deleteLocal, {
      jobId,
    });
  } catch (error) {
    if (observedUser && isAccountPolicyRefusal(error)) {
      const changeId = await ctx.runMutation(
        internal.coachAccountDeletions.cancel,
        {
          jobId,
          attempt: job.attempts,
        },
      );
      if (changeId) {
        const reconciled = await resyncAfterFailure(ctx, changeId);
        await ctx.runMutation(
          reconciled
            ? internal.clerkAccountChanges.complete
            : internal.clerkAccountChanges.retry,
          { changeId, attempt: 0 },
        );
      }
      throw error;
    }
    await ctx.runMutation(internal.coachAccountDeletions.recordFailure, {
      jobId,
      attempt: job.attempts,
    });
    return false;
  }
}

export const create = action({
  args: {
    organizationSlug: v.string(),
    ...profileValidator.fields,
    password: v.string(),
  },
  returns: v.id("coaches"),
  handler: async (ctx, args): Promise<Id<"coaches">> => {
    validateProfile(args);
    if (args.password.length < 8)
      throw new ConvexError({
        status: 400,
        message: "Password must have at least 8 characters",
      });
    const assignment = {
      organizationSlug: args.organizationSlug,
      programId: args.programId,
      positionId: args.positionId,
    };
    const creation = await ctx.runMutation(
      internal.coachAccountCreations.begin,
      assignment,
    );
    let clerkId: string | undefined;
    try {
      let user = await clerkClient.users.createUser({
        firstName: args.firstName.trim(),
        lastName: args.lastName.trim(),
        emailAddress: [args.email.trim().toLowerCase()],
        password: args.password,
        externalId: coachCreationExternalId(creation.creationId),
        publicMetadata: isSingleTenantMode() ? { role: "member" } : undefined,
      });
      clerkId = user.id;
      user = await setLoginStatus(user, args.isActive);
      if (args.image)
        user = await clerkClient.users.updateUserProfileImage(user.id, {
          file: new Blob([args.image.data], { type: args.image.contentType }),
        });
      if (!isSingleTenantMode()) {
        await clerkClient.organizations.createOrganizationMembership({
          organizationId: creation.clerkOrgId,
          userId: user.id,
          role: "org:member",
        });
        await reconcileClerkMembership(ctx, creation.clerkOrgId, user.id);
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const revision: number = await ctx.runMutation(
          internal.clerkSync.begin,
          {
            key: `user:${user.id}`,
          },
        );
        const current = await clerkClient.users.getUser(user.id);
        const coachId: Id<"coaches"> | null = await ctx.runMutation(
          internal.coaches.provision,
          {
            ...assignment,
            profile: clerkProfile(current),
            creationId: creation.creationId,
            revision,
          },
        );
        if (coachId) return coachId;
      }
      throw new Error("Account synchronization is busy; retry coach creation");
    } catch (error) {
      if (clerkId) {
        const saved = await ctx.runQuery(internal.coaches.findProvisioned, {
          clerkId,
        });
        if (saved) return saved;
      }
      await ctx.runMutation(internal.coachAccountCreations.abandon, {
        creationId: creation.creationId,
        clerkId,
      });
      const recovery = await recoverCreation(ctx, creation.creationId);
      if (recovery.kind === "saved") return recovery.coachId;
      if (recovery.kind === "absent" && isClerkRequestRejected(error)) {
        await ctx.runMutation(internal.coachAccountCreations.complete, {
          creationId: creation.creationId,
        });
      } else {
        if (
          recovery.kind !== "cleanup" ||
          !(await deleteAccount(ctx, recovery.jobId))
        )
          throw new ConvexError({
            status: 503,
            message:
              "Coach creation failed. Account cleanup is pending and will retry automatically.",
          });
      }
      throw accountError(error);
    }
  },
});

export const update = action({
  args: { ...accountTarget, ...profileValidator.fields },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    validateProfile(args);
    const target = {
      coachId: args.coachId,
      organizationSlug: args.organizationSlug,
    };
    await ctx.runQuery(internal.coaches.validateAssignment, {
      ...target,
      programId: args.programId,
      positionId: args.positionId,
    });
    const account = await getAccount(ctx, target, "profile");
    let user = account.user;
    let reconciled = true;
    try {
      const email = args.email.trim().toLowerCase();
      const existingEmail = user.emailAddresses.find(
        (item) => item.emailAddress.toLowerCase() === email,
      );
      if (existingEmail?.id !== user.primaryEmailAddressId) {
        await ctx.runMutation(internal.clerkAccountChanges.setEmailChange, {
          changeId: account.changeId,
          emailChange: {
            emailAddress: email,
            previousPrimaryId: user.primaryEmailAddressId ?? undefined,
          },
        });
        if (existingEmail)
          await clerkClient.emailAddresses.updateEmailAddress(
            existingEmail.id,
            {
              verified: true,
              primary: true,
            },
          );
        else
          await clerkClient.emailAddresses.createEmailAddress({
            userId: user.id,
            emailAddress: email,
            verified: true,
            primary: true,
          });
      }
      user = await clerkClient.users.updateUser(user.id, {
        firstName: args.firstName.trim(),
        lastName: args.lastName.trim(),
      });
      if (args.image)
        user = await clerkClient.users.updateUserProfileImage(user.id, {
          file: new Blob([args.image.data], { type: args.image.contentType }),
        });
      user = await setLoginStatus(user, args.isActive);
      if (!(await reconcileAccountChange(ctx, account.changeId)))
        throw new Error("Account synchronization was superseded");
      await ctx.runMutation(internal.coaches.updateAssignment, {
        ...target,
        programId: args.programId,
        positionId: args.positionId,
        changeId: account.changeId,
      });
      return null;
    } catch (error) {
      reconciled = await resyncAfterFailure(ctx, account.changeId);
      throw accountError(error, "profile");
    } finally {
      await ctx.runMutation(
        reconciled
          ? internal.clerkAccountChanges.complete
          : internal.clerkAccountChanges.retry,
        {
          changeId: account.changeId,
          attempt: 0,
        },
      );
    }
  },
});

export const setActive = action({
  args: { ...accountTarget, isActive: v.boolean() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { user, changeId } = await getAccount(
      ctx,
      {
        coachId: args.coachId,
        organizationSlug: args.organizationSlug,
      },
      "status",
    );
    let reconciled = true;
    try {
      await setLoginStatus(user, args.isActive);
      if (!(await reconcileAccountChange(ctx, changeId)))
        throw new Error("Account synchronization was superseded");
      return null;
    } catch (error) {
      reconciled = await resyncAfterFailure(ctx, changeId);
      throw accountError(error, "profile");
    } finally {
      await ctx.runMutation(
        reconciled
          ? internal.clerkAccountChanges.complete
          : internal.clerkAccountChanges.retry,
        { changeId, attempt: 0 },
      );
    }
  },
});

export const setPassword = action({
  args: { ...accountTarget, password: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    if (args.password.length < 8)
      throw new ConvexError({
        status: 400,
        message: "Password must have at least 8 characters",
      });
    const { user, changeId } = await getAccount(
      ctx,
      {
        coachId: args.coachId,
        organizationSlug: args.organizationSlug,
      },
      "password",
    );
    let reconciled = true;
    try {
      await clerkClient.users.updateUser(user.id, {
        password: args.password,
        signOutOfOtherSessions: true,
      });
      return null;
    } catch (error) {
      reconciled = await resyncAfterFailure(ctx, changeId);
      throw accountError(
        error,
        isClerkRequestRejected(error) ? false : "password",
      );
    } finally {
      await ctx.runMutation(
        reconciled
          ? internal.clerkAccountChanges.complete
          : internal.clerkAccountChanges.retry,
        { changeId, attempt: 0 },
      );
    }
  },
});

export async function removeCoachAccount(
  ctx: ActionCtx,
  args: { organizationSlug: string; coachId: Id<"coaches"> },
): Promise<{ deleted: boolean }> {
  const account = await ctx.runQuery(internal.coaches.getAccount, {
    ...args,
    allowDeletionPending: true,
  });
  try {
    await verifyManagedAccount(
      await clerkClient.users.getUser(account.clerkId),
      account.clerkOrgId,
    );
  } catch (error) {
    // A resumed deletion may already have removed the Clerk account.
    if (!isClerkResourceNotFound(error)) throw error;
  }
  const jobId = await ctx.runMutation(
    internal.coachAccountDeletions.begin,
    args,
  );
  return { deleted: await deleteAccount(ctx, jobId) };
}

export const remove = action({
  args: accountTarget,
  returns: v.object({ deleted: v.boolean() }),
  handler: removeCoachAccount,
});

export const processDeletion = internalAction({
  args: { jobId: v.id("coachAccountDeletions") },
  returns: v.boolean(),
  handler: async (ctx, { jobId }): Promise<boolean> => {
    try {
      return await deleteAccount(ctx, jobId);
    } catch (error) {
      if (isAccountPolicyRefusal(error)) return false;
      throw error;
    }
  },
});
