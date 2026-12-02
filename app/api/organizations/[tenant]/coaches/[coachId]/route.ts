import { NextResponse } from "next/server";
import { fetchAction } from "convex/nextjs";
import type { Id } from "@/convex/_generated/dataModel";
import { api } from "@/convex/_generated/api";
import {
  formActive,
  formString,
  readCoachProfile,
} from "@/lib/coaches/account-form";
import {
  coachRouteError,
  requireCoachRouteAdmin,
} from "@/lib/coaches/route-access";

interface RouteContext {
  params: Promise<{ tenant: string; coachId: string }>;
}

export async function PATCH(request: Request, { params }: RouteContext) {
  try {
    const { tenant, coachId: rawCoachId } = await params;
    const coachId = rawCoachId as Id<"coaches">;
    const { token } = await requireCoachRouteAdmin(tenant);
    const form = await request.formData();
    const intent = formString(form, "intent");
    const target = { coachId, organizationSlug: tenant };
    if (intent === "status") {
      await fetchAction(
        api.coachAccounts.setActive,
        { ...target, isActive: formActive(form) },
        { token },
      );
      return NextResponse.json({ coachId });
    }
    if (intent === "password") {
      await fetchAction(
        api.coachAccounts.setPassword,
        { ...target, password: formString(form, "password") },
        { token },
      );
      return NextResponse.json({ coachId });
    }
    if (intent || formString(form, "password")) {
      return NextResponse.json(
        { error: "Password changes must be submitted separately" },
        { status: 400 },
      );
    }
    await fetchAction(
      api.coachAccounts.update,
      { ...target, ...(await readCoachProfile(form)) },
      { token },
    );
    return NextResponse.json({ coachId });
  } catch (error) {
    const resolved = coachRouteError(error, "Failed to update coach");
    return NextResponse.json(
      { error: resolved.message },
      { status: resolved.status },
    );
  }
}

export async function DELETE(_request: Request, { params }: RouteContext) {
  try {
    const { tenant, coachId: rawCoachId } = await params;
    const coachId = rawCoachId as Id<"coaches">;
    const { token } = await requireCoachRouteAdmin(tenant);
    const result = await fetchAction(
      api.coachAccounts.remove,
      { coachId, organizationSlug: tenant },
      { token },
    );
    return NextResponse.json(result, { status: result.deleted ? 200 : 202 });
  } catch (error) {
    const resolved = coachRouteError(error, "Failed to delete coach");
    return NextResponse.json(
      { error: resolved.message },
      { status: resolved.status },
    );
  }
}
