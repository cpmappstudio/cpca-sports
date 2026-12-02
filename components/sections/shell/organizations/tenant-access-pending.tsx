"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@clerk/nextjs";
import { useConvexAuth, useQuery } from "convex/react";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { api } from "@/convex/_generated/api";
import { useRouter } from "@/i18n/navigation";
import { Button } from "@/components/ui/button";
import { OrgMismatchError } from "./org-mismatch-error";

export function TenantAccessPending({ tenant }: { tenant: string }) {
  const t = useTranslations("Common.organizations.sync");
  const router = useRouter();
  const { getToken } = useAuth();
  const { isAuthenticated } = useConvexAuth();
  const user = useQuery(api.users.me, isAuthenticated ? {} : "skip");
  const ready = Boolean(
    user?.isActive &&
    (user.isSuperAdmin ||
      user.memberships.some(
        (membership) => membership.organizationSlug === tenant,
      )),
  );
  const [delayed, setDelayed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const timeout = setTimeout(() => setDelayed(true), 20_000);
    return () => clearTimeout(timeout);
  }, [attempt, tenant]);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    async function resume() {
      try {
        // Single-tenant roles may have changed since the first session token.
        const token = await getToken({ skipCache: true });
        if (!token) throw new Error("Session unavailable");
        if (!cancelled) router.refresh();
      } catch {
        if (!cancelled) setDelayed(true);
      }
    }
    void resume();
    return () => {
      cancelled = true;
    };
  }, [ready, getToken, router, attempt]);

  if (delayed) {
    return (
      <div className="space-y-4">
        <div role="alert" className="space-y-3 text-center">
          <p>{t("delayed")}</p>
          <Button
            variant="outline"
            onClick={() => {
              setDelayed(false);
              setAttempt((value) => value + 1);
              router.refresh();
            }}
          >
            {t("retry")}
          </Button>
        </div>
        <OrgMismatchError urlSlug={tenant} />
      </div>
    );
  }

  return (
    <div
      role="status"
      className="flex min-h-48 items-center justify-center gap-3"
    >
      <Loader2 aria-hidden="true" className="size-5 animate-spin" />
      <p>{t("pending")}</p>
    </div>
  );
}
