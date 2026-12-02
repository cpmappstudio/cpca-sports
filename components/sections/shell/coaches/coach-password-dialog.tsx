"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import type { Id } from "@/convex/_generated/dataModel";
import { ROUTES } from "@/lib/navigation/routes";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function CoachPasswordDialog({
  open,
  onOpenChange,
  tenant,
  coachId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tenant: string;
  coachId: Id<"coaches">;
}) {
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const t = useTranslations("Coaches.coachDialog");

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting.current) return;
    const form = new FormData(event.currentTarget);
    form.set("intent", "password");
    submitting.current = true;
    setSaving(true);
    try {
      const response = await fetch(ROUTES.api.coaches.detail(tenant, coachId), {
        method: "PATCH",
        body: form,
      });
      const result = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(result.error || t("passwordError"));
      toast.success(t("passwordUpdated"));
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("passwordError"));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!submitting.current) onOpenChange(value);
      }}
    >
      <DialogContent
        showCloseButton={!saving}
        onEscapeKeyDown={(event) => {
          if (saving) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("passwordTitle")}</DialogTitle>
          <DialogDescription>{t("passwordDescription")}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <Label htmlFor="coach-new-password">{t("newPassword")}</Label>
          <Input
            id="coach-new-password"
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={8}
            required
            disabled={saving}
          />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {t("cancel")}
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? t("saving") : t("savePassword")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
