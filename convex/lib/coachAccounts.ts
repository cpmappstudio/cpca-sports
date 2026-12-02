import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireCoachAdminForOrganization } from "./coachAccess";

export const coachAssignmentFields = {
  programId: v.id("programs"),
  positionId: v.id("programCoachOptions"),
};

export const coachProfileFields = {
  ...coachAssignmentFields,
  firstName: v.string(),
  lastName: v.string(),
  email: v.string(),
  isActive: v.boolean(),
  image: v.optional(v.object({ data: v.bytes(), contentType: v.string() })),
};

export async function validateCoachAssignment(
  ctx: QueryCtx | MutationCtx,
  organizationId: Id<"organizations">,
  assignment: {
    programId: Id<"programs">;
    positionId: Id<"programCoachOptions">;
  },
) {
  const [program, position] = await Promise.all([
    ctx.db.get("programs", assignment.programId),
    ctx.db.get("programCoachOptions", assignment.positionId),
  ]);
  if (!program || program.organizationId !== organizationId)
    throw new ConvexError("Invalid program");
  if (
    !position ||
    position.programId !== program._id ||
    position.kind !== "position"
  )
    throw new ConvexError("Invalid position");
}

export async function requireManageableCoach(
  ctx: QueryCtx | MutationCtx,
  args: {
    coachId: Id<"coaches">;
    organizationSlug: string;
    allowDeletionPending?: boolean;
  },
) {
  const { coach } = await requireCoachAdminForOrganization(
    ctx,
    args.coachId,
    args.organizationSlug,
  );
  const [user, memberships] = await Promise.all([
    ctx.db.get("users", coach.userId),
    ctx.db
      .query("organizationMembers")
      .withIndex("byUserId", (q) => q.eq("userId", coach.userId))
      .collect(),
  ]);
  if (!user) throw new ConvexError("Coach user not found");
  if (user.deletionPending && !args.allowDeletionPending)
    throw new ConvexError("This account is being deleted");
  if (
    user.isSuperAdmin ||
    memberships.some(
      (membership) =>
        membership.role !== "member" ||
        membership.organizationId !== coach.organizationId,
    )
  )
    throw new ConvexError(
      "Privileged or shared accounts cannot be managed as coaches",
    );
  return { coach, user };
}
