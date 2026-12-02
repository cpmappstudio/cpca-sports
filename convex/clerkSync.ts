import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { advanceClerkRevision, matchesClerkRevision } from "./lib/clerkProfile";
import { internal } from "./_generated/api";

export const begin = internalMutation({
  args: { key: v.string() },
  returns: v.number(),
  handler: async (ctx, { key }): Promise<number> =>
    advanceClerkRevision(ctx, key),
});

export const applyMembership = internalMutation({
  args: {
    clerkOrgId: v.string(),
    clerkUserId: v.string(),
    revision: v.number(),
    data: v.optional(v.any()),
  },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    if (
      !(await matchesClerkRevision(
        ctx,
        `membership:${args.clerkOrgId}:${args.clerkUserId}`,
        args.revision,
      ))
    )
      return false;
    if (args.data) {
      await ctx.runMutation(internal.members.upsertFromClerk, {
        data: args.data,
      });
    } else {
      await ctx.runMutation(internal.members.deleteFromClerk, {
        data: {
          organization: { id: args.clerkOrgId },
          public_user_data: { user_id: args.clerkUserId },
        },
      });
    }
    return true;
  },
});
