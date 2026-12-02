import { NextResponse } from "next/server";
import { fetchAction } from "convex/nextjs";
import { api } from "@/convex/_generated/api";
import { formString, readCoachProfile } from "@/lib/coaches/account-form";
import {
  coachRouteError,
  requireCoachRouteAdmin,
} from "@/lib/coaches/route-access";

interface RouteContext {
  params: Promise<{ tenant: string }>;
}

export async function POST(request: Request, { params }: RouteContext) {
  try {
    const { tenant } = await params;
    const { token } = await requireCoachRouteAdmin(tenant);
    const form = await request.formData();
    const coachId = await fetchAction(
      api.coachAccounts.create,
      {
        ...(await readCoachProfile(form)),
        organizationSlug: tenant,
        password: formString(form, "password"),
      },
      { token },
    );

    return NextResponse.json({ coachId }, { status: 201 });
  } catch (error) {
    const resolved = coachRouteError(error, "Failed to create coach");
    return NextResponse.json(
      { error: resolved.message },
      { status: resolved.status },
    );
  }
}
