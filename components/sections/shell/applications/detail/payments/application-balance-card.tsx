"use client";

import { useState } from "react";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CalendarDays, DollarSign, CheckCircle2, Clock } from "lucide-react";
import { useTranslations } from "next-intl";
import { formatCurrency } from "@/lib/utils/currency";
import type { Fee } from "@/lib/applications/fee-types";
import { calculateFeeSummary } from "@/convex/lib/feeSummary";

interface ApplicationBalanceCardProps {
  fees: Fee[] | undefined;
  totalDue: number;
  totalPaid: number;
  totalPending: number;
}

function feeYear(fee: Fee) {
  return (
    fee.dueDate?.slice(0, 4) ?? new Date(fee.createdAt).getFullYear().toString()
  );
}

export function ApplicationBalanceCard({
  fees,
  totalDue,
  totalPaid,
  totalPending,
}: ApplicationBalanceCardProps) {
  const t = useTranslations("Applications.payments.summary");
  const [year, setYear] = useState("all");
  const years = [...new Set(fees?.map(feeYear))].sort((a, b) =>
    b.localeCompare(a),
  );
  const summary =
    year === "all"
      ? { totalDue, totalPaid, totalPending }
      : calculateFeeSummary(
          (fees ?? []).filter((fee) => feeYear(fee) === year),
        );

  return (
    <Card>
      <CardHeader className="items-center">
        <CardTitle className="leading-snug">{t("title")}</CardTitle>
        <CardAction>
          <Select
            value={year}
            onValueChange={setYear}
            disabled={fees === undefined}
          >
            <SelectTrigger size="sm" aria-label={t("filterYear")}>
              <CalendarDays className="size-4" aria-hidden="true" />
              <SelectValue>{year === "all" ? t("allYears") : year}</SelectValue>
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              <SelectItem value="all">{t("allYears")}</SelectItem>
              {years.map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardAction>
      </CardHeader>
      <CardContent aria-live="polite">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div className="flex flex-col gap-2 p-3 rounded-lg bg-blue-500/10 border border-blue-500/20">
            <div className="flex items-center gap-2">
              <div
                className="size-4 rounded-full bg-blue-500/20 flex items-center justify-center shrink-0"
                aria-hidden="true"
              >
                <DollarSign className="size-3 text-blue-600 dark:text-blue-400" />
              </div>
              <p className="text-sm font-medium text-muted-foreground">
                {t("totalDue")}
              </p>
            </div>
            <p className="text-lg font-bold text-blue-600 dark:text-blue-400">
              {formatCurrency(summary.totalDue)}
            </p>
          </div>

          <div className="flex flex-col gap-2 p-3 rounded-lg bg-green-500/10 border border-green-500/20">
            <div className="flex items-center gap-2">
              <div
                className="size-4 rounded-full bg-green-500/20 flex items-center justify-center shrink-0"
                aria-hidden="true"
              >
                <CheckCircle2 className="size-3 text-green-600 dark:text-green-400" />
              </div>
              <p className="text-sm font-medium text-muted-foreground">
                {t("totalPaid")}
              </p>
            </div>
            <p className="text-lg font-bold text-green-600 dark:text-green-400">
              {formatCurrency(summary.totalPaid)}
            </p>
          </div>

          <div className="flex flex-col gap-2 p-3 rounded-lg bg-orange-500/10 border border-orange-500/20">
            <div className="flex items-center gap-2">
              <div
                className="size-4 rounded-full bg-orange-500/20 flex items-center justify-center shrink-0"
                aria-hidden="true"
              >
                <Clock className="size-3 text-orange-600 dark:text-orange-400" />
              </div>
              <p className="text-sm font-medium text-muted-foreground">
                {t("pending")}
              </p>
            </div>
            <p className="text-lg font-bold text-orange-600 dark:text-orange-400">
              {formatCurrency(summary.totalPending)}
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
