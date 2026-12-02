// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ApplicationListItem } from "@/lib/applications/list-types";
import enApplications from "@/messages/en/applications.json";
import esApplications from "@/messages/es/applications.json";
import enCommon from "@/messages/en/common.json";
import esCommon from "@/messages/es/common.json";
import enPreadmission from "@/messages/en/preadmission.json";
import esPreadmission from "@/messages/es/preadmission.json";
import { ApplicationsTable } from "./applications-table";

const state = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("convex/react", () => ({
  useMutation: () => vi.fn(),
  useQuery: state.query,
}));
vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

const createUrl = vi.fn<(blob: Blob) => string>(() => "blob:applications-csv");
const revokeUrl = vi.fn();
let filename: string;
beforeEach(() => {
  vi.clearAllMocks();
  filename = "";
  vi.stubGlobal("URL", {
    createObjectURL: createUrl,
    revokeObjectURL: revokeUrl,
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    filename = this.download;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function application(
  firstName: string,
  day: number,
  paidAmount: number,
): ApplicationListItem {
  return {
    _id: firstName as ApplicationListItem["_id"],
    _creationTime: Date.UTC(2026, 0, day),
    organizationId: "school" as ApplicationListItem["organizationId"],
    applicationCode: `APP-${firstName}`,
    status: "admitted",
    isArchived: false,
    applicant: {
      firstName,
      lastName: "Student",
      email: "student@example.com",
      telephone: "",
    },
    program: { name: "Soccer" },
    account: {
      firstName: "Parent",
      lastName: "Test",
      email: "parent@example.com",
    },
    formValues: { "form:contract": "YES" },
    paymentSummary: {
      totalDue: 25000,
      totalPaid: paidAmount,
      totalPending: 25000 - paidAmount,
      feeCount: 1,
      paidCount: paidAmount === 25000 ? 1 : 0,
    },
  };
}

async function readDownloadedCSV() {
  expect(createUrl).toHaveBeenCalledOnce();
  const blob = createUrl.mock.calls[0][0] as Blob;
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  expect([...new Uint8Array(bytes).slice(0, 3)]).toEqual([239, 187, 191]);
  return new TextDecoder().decode(bytes.slice(3));
}

test.each(["en", "es"] as const)(
  "Export downloads one summary per filtered student with localized headers in %s",
  async (locale) => {
    const Applications = locale === "es" ? esApplications : enApplications;
    const Common = locale === "es" ? esCommon : enCommon;
    const preadmission = locale === "es" ? esPreadmission : enPreadmission;
    const props = {
      applications: [
        application("Beta", 1, 25000),
        application("Alpha", 2, 10000),
      ],
      organizationSlug: "school",
      isAdmin: true,
      tableConfiguration: {
        visibleColumns: ["fullName", "paymentProgress", "form:contract"],
        fields: [
          {
            id: "form:contract",
            label: "Contract",
            section: "Athlete",
            programs: ["Soccer"],
          },
        ],
      },
    };
    const view = (visibleColumns = props.tableConfiguration.visibleColumns) => (
      <NextIntlClientProvider
        locale={locale}
        timeZone="UTC"
        messages={{ Applications, Common, preadmission }}
        onError={(error) => {
          throw error;
        }}
      >
        <ApplicationsTable
          {...props}
          tableConfiguration={{ ...props.tableConfiguration, visibleColumns }}
        />
      </NextIntlClientProvider>
    );
    const result = render(view());
    const queriesBeforeExport = state.query.mock.calls.length;
    fireEvent.click(
      screen.getByRole("button", { name: Common.actions.export }),
    );
    const csv = await readDownloadedCSV();
    const summary = Applications.payments.summary;
    expect(csv).toBe(
      `"${Applications.fullName}","${Applications.payment}","${summary.totalDue} (USD)","${summary.totalPaid} (USD)","${summary.pending} (USD)","Contract"\n` +
        '"Alpha Student","40%","250.00","100.00","150.00","YES"\n' +
        '"Beta Student","100%","250.00","250.00","0.00","YES"',
    );
    expect(filename).toMatch(/^applications-school-\d{4}-\d{2}-\d{2}\.csv$/);
    expect(revokeUrl).toHaveBeenCalledWith("blob:applications-csv");
    expect(state.query).toHaveBeenCalledTimes(queriesBeforeExport);

    createUrl.mockClear();
    fireEvent.change(
      screen.getByPlaceholderText(Applications.searchPlaceholder),
      {
        target: { value: "Alpha" },
      },
    );
    fireEvent.click(
      screen.getByRole("button", { name: Common.actions.export }),
    );
    expect(await readDownloadedCSV()).not.toContain("Beta Student");

    createUrl.mockClear();
    result.rerender(view(["fullName", "form:contract"]));
    fireEvent.click(
      screen.getByRole("button", { name: Common.actions.export }),
    );
    expect(await readDownloadedCSV()).toBe(
      `"${Applications.fullName}","Contract"\n"Alpha Student","YES"`,
    );
  },
);
