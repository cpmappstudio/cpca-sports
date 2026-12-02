// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Doc } from "@/convex/_generated/dataModel";
import { ProgramCreateWorkspace } from "./program-create-workspace";
import { ProgramsGrid } from "../programs-grid";

const state = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock("convex/react", () => ({
  useMutation: () => state.save,
  useQuery: () => undefined,
  useConvex: () => ({}),
}));
const translate = (key: string) => key;
vi.mock("next-intl", () => ({
  useTranslations: () => translate,
  useLocale: () => "en",
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-document-attachment-upload", () => ({
  useDocumentAttachmentUpload: () => vi.fn(),
}));
vi.mock(
  "@/components/sections/shell/form-defaults/form-defaults-editor-shell",
  () => ({
    FormDefaultsEditorShell: ({ action }: { action: ReactNode }) => (
      <div>{action}</div>
    ),
  }),
);
vi.mock("./program-save-dialog", () => ({
  ProgramSaveDialog: ({
    open,
    canSaveProgram,
    onConfirm,
  }: {
    open: boolean;
    canSaveProgram: boolean;
    onConfirm: (values: {
      saveProgram: boolean;
      saveTemplate: boolean;
      templateName: string;
    }) => Promise<void>;
  }) =>
    open ? (
      <>
        <button
          disabled={!canSaveProgram}
          onClick={() =>
            void onConfirm({
              saveProgram: true,
              saveTemplate: false,
              templateName: "",
            })
          }
        >
          Save program
        </button>
        <button
          onClick={() =>
            void onConfirm({
              saveProgram: false,
              saveTemplate: true,
              templateName: "Template",
            })
          }
        >
          Save template
        </button>
      </>
    ) : null,
}));
vi.mock("./program-documents", () => ({ ProgramDocuments: () => null }));
vi.mock("./program-payments", () => ({ ProgramPayments: () => null }));
vi.mock("./program-coach-options", () => ({ ProgramCoachOptions: () => null }));
vi.mock("./program-use-template-dialog", () => ({
  ProgramUseTemplateDialog: () => null,
}));
vi.mock("./program-icon-picker", () => ({ ProgramIconPicker: () => null }));
vi.mock("./form-builder/program-form-builder", () => ({
  ProgramFormBuilder: () => null,
}));
vi.mock("@/components/sections/shell/programs/program-icon-avatar", () => ({
  ProgramIconAvatar: () => null,
}));
vi.mock("../program-create-dialog", () => ({
  ProgramCreateDialog: () => null,
}));

const draft: Doc<"programs"> = {
  _id: "draft" as Doc<"programs">["_id"],
  _creationTime: 1,
  organizationId: "school" as Doc<"programs">["organizationId"],
  createdBy: "admin" as Doc<"programs">["createdBy"],
  name: "Soccer",
  description: "Admissions",
  isDraft: true,
  isActive: true,
  createdAt: 1,
  updatedAt: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.save.mockResolvedValue({ savedProgram: true, templateId: null });
});
afterEach(cleanup);

test("an unchanged draft can be saved once, failed saves remain retryable, and another draft resets readiness", async () => {
  const view = render(
    <ProgramCreateWorkspace initialProgram={draft} templates={[]} />,
  );
  fireEvent.click(view.getByRole("button", { name: "header.saveAction" }));
  expect(
    (view.getByRole("button", { name: "Save program" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  state.save.mockRejectedValueOnce(new Error("Offline"));
  await act(async () =>
    fireEvent.click(view.getByRole("button", { name: "Save program" })),
  );
  expect(
    (view.getByRole("button", { name: "Save program" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  await act(async () =>
    fireEvent.click(view.getByRole("button", { name: "Save program" })),
  );
  expect(state.save).toHaveBeenCalledWith(
    expect.objectContaining({
      programId: draft._id,
      saveProgram: true,
      saveTemplate: false,
      formDefinition: expect.any(String),
    }),
  );
  fireEvent.click(view.getByRole("button", { name: "header.saveAction" }));
  expect(
    (view.getByRole("button", { name: "Save program" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  view.rerender(
    <ProgramCreateWorkspace
      initialProgram={{ ...draft, _id: "another-draft" as typeof draft._id }}
      templates={[]}
    />,
  );
  expect(
    (view.getByRole("button", { name: "Save program" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
});

test("saving only a template does not mark the draft program as published", async () => {
  state.save.mockResolvedValue({ savedProgram: false, templateId: "template" });
  const view = render(
    <ProgramCreateWorkspace initialProgram={draft} templates={[]} />,
  );
  fireEvent.click(view.getByRole("button", { name: "header.saveAction" }));
  await act(async () =>
    fireEvent.click(view.getByRole("button", { name: "Save template" })),
  );
  fireEvent.click(view.getByRole("button", { name: "header.saveAction" }));
  expect(
    (view.getByRole("button", { name: "Save program" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
});

test("the administration card labels drafts separately from active programs", () => {
  const props = {
    organizationId: draft.organizationId,
    organizationSlug: "school",
    busyProgramId: null,
    onEdit: vi.fn(),
    onToggleActive: vi.fn(),
    onDelete: vi.fn(),
  };
  const view = render(<ProgramsGrid {...props} programs={[draft]} />);
  expect(view.getByText("programsGrid.status.draft")).toBeTruthy();
  expect(view.queryByTitle("programsGrid.status.active")).toBeNull();
  view.rerender(
    <ProgramsGrid {...props} programs={[{ ...draft, isDraft: false }]} />,
  );
  expect(view.queryByText("programsGrid.status.draft")).toBeNull();
  expect(view.getByTitle("programsGrid.status.active")).toBeTruthy();
});
