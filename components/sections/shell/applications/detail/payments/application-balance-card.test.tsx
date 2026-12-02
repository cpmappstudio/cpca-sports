// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import type { Fee } from "@/lib/applications/fee-types";
import messages from "@/messages/en/applications.json";
import { ApplicationBalanceCard } from "./application-balance-card";

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});
afterEach(cleanup);

function fee(year: number, changes: Partial<Fee> = {}): Fee {
  return {
    _id: `fee_${year}` as Id<"fees">,
    _creationTime: 1,
    applicationId: "application" as Id<"applications">,
    name: "Sports fee",
    totalAmount: 25000,
    paidAmount: 25000,
    status: "paid",
    createdAt: Date.UTC(year, 6, 8, 12),
    createdBy: "admin" as Id<"users">,
    downPaymentPercent: 0,
    isRefundable: false,
    isIncluded: false,
    isDefault: false,
    isRequired: true,
    ...changes,
  };
}

const fees = [
  fee(2024, { paidAt: Date.UTC(2026, 0, 1, 12) }),
  fee(2026),
  fee(2026, {
    dueDate: "2025-01-01",
    totalAmount: 10000,
    paidAmount: 2500,
    status: "partially_paid",
  }),
];
const totals = { totalDue: 60000, totalPaid: 52500, totalPending: 7500 };

function view(items: Fee[] | undefined = fees) {
  return (
    <NextIntlClientProvider
      locale="en"
      timeZone="UTC"
      messages={{ Applications: messages }}
    >
      <ApplicationBalanceCard fees={items} {...totals} />
    </NextIntlClientProvider>
  );
}

function expectAmount(label: string, value: string) {
  const tile = screen.getByText(label).parentElement!.parentElement!;
  expect(within(tile).getByText(value)).toBeTruthy();
}

async function selectYear(year: string) {
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: year }));
}

test("the CardAction defaults to all years and lists distinct fee years newest first", async () => {
  render(view());
  const trigger = screen.getByRole("combobox", {
    name: messages.payments.summary.filterYear,
  });
  expect(trigger.closest('[data-slot="card-action"]')).not.toBeNull();
  expect(trigger.textContent).toContain("All years");
  expectAmount("Total Due", "$600.00");
  expectAmount("Total Paid", "$525.00");
  expectAmount("Pending", "$75.00");
  fireEvent.keyDown(trigger, { key: "Enter" });
  expect(
    (await screen.findAllByRole("option")).map((item) => item.textContent),
  ).toEqual(["All years", "2026", "2025", "2024"]);
});

test("filtering uses the due year or creation year, not the year a payment was made", async () => {
  render(view());
  await selectYear("2025");
  expectAmount("Total Due", "$100.00");
  expectAmount("Total Paid", "$25.00");
  expectAmount("Pending", "$75.00");
  await selectYear("2024");
  expectAmount("Total Due", "$250.00");
  expectAmount("Total Paid", "$250.00");
  expectAmount("Pending", "$0.00");
  await selectYear("All years");
  expectAmount("Total Due", "$600.00");
  expectAmount("Total Paid", "$525.00");
});

test("live fee updates recalculate the selected year, including when its last fee is removed", async () => {
  const result = render(view());
  await selectYear("2025");
  result.rerender(
    view(
      fees.map((item) => ({
        ...item,
        paidAmount: item.totalAmount,
        status: "paid",
      })),
    ),
  );
  expectAmount("Total Paid", "$100.00");
  expectAmount("Pending", "$0.00");
  result.rerender(view(fees.filter((item) => item.dueDate === undefined)));
  expect(screen.getByRole("combobox").textContent).toContain("2025");
  expectAmount("Total Due", "$0.00");
  expectAmount("Total Paid", "$0.00");
  expectAmount("Pending", "$0.00");
});

test("year totals preserve the existing aggregate treatment of overpayments", async () => {
  render(
    view([
      fee(2024, { totalAmount: 10000, paidAmount: 15000 }),
      fee(2024, { totalAmount: 10000, paidAmount: 0, status: "pending" }),
    ]),
  );
  await selectYear("2024");
  expectAmount("Total Due", "$200.00");
  expectAmount("Total Paid", "$150.00");
  expectAmount("Pending", "$50.00");
});

test("the year control waits for fees to load", () => {
  render(
    <NextIntlClientProvider locale="en" messages={{ Applications: messages }}>
      <ApplicationBalanceCard fees={undefined} {...totals} />
    </NextIntlClientProvider>,
  );
  expect((screen.getByRole("combobox") as HTMLButtonElement).disabled).toBe(
    true,
  );
  expectAmount("Total Due", "$600.00");
});
