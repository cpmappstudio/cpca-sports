// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Preloaded } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { AvailableProgramForApplication } from "./preadmission-types";
import { PreAdmissionForm } from "./preadmission-form";

const state = vi.hoisted(() => ({
  programs: [] as AvailableProgramForApplication[],
  submit: vi.fn(),
}));
vi.mock("convex/react", () => ({
  Authenticated: ({ children }: { children: ReactNode }) => children,
  usePreloadedQuery: () => state.programs,
  useMutation: () => state.submit,
}));
const translate = (key: string) => key;
vi.mock("next-intl", () => ({ useTranslations: () => translate }));
vi.mock("./photo-upload", () => ({
  PhotoUpload: ({ onChange }: { onChange: (id: string) => void }) => (
    <button type="button" onClick={() => onChange("photo")}>
      Take photo
    </button>
  ),
}));
vi.mock("@/components/sections/shell/programs/program-icon-avatar", () => ({
  ProgramIconAvatar: () => null,
}));
vi.mock("./success-message", () => ({
  SuccessMessage: () => <p>Submitted</p>,
}));
const preloadedPrograms = {} as Preloaded<
  typeof api.programs.listForApplication
>;
const soccer: AvailableProgramForApplication = {
  _id: "soccer" as AvailableProgramForApplication["_id"],
  organizationId: "school" as AvailableProgramForApplication["organizationId"],
  name: "Soccer",
  updatedAt: 1,
  formDefinition: JSON.stringify({
    version: 2,
    steps: [{ id: "details", title: "Details", icon: "number", elements: [] }],
  }),
};
const basketball = {
  ...soccer,
  _id: "basketball" as typeof soccer._id,
  name: "Basketball",
};
const form = () => (
  <PreAdmissionForm
    organizationSlug="school"
    preloadedPrograms={preloadedPrograms}
  />
);

beforeEach(() => {
  vi.clearAllMocks();
  state.programs = [];
  state.submit.mockResolvedValue({ applicationCode: "APP-TEST" });
});
afterEach(cleanup);

test("a published program appears without reload and unrelated catalog changes preserve applicant input", () => {
  const view = render(form());
  expect(view.getByText("emptyPrograms")).toBeTruthy();
  state.programs = [soccer];
  view.rerender(form());
  expect(view.getByRole("button", { name: "Soccer" })).toBeTruthy();
  fireEvent.change(view.getByPlaceholderText("firstNamePlaceholder"), {
    target: { value: "Student" },
  });
  state.programs = [basketball, soccer];
  view.rerender(form());
  expect(view.getByRole("button", { name: "Basketball" })).toBeTruthy();
  expect(
    (view.getByPlaceholderText("firstNamePlaceholder") as HTMLInputElement)
      .value,
  ).toBe("Student");
});

test("a customer submits the selected live program and cannot submit it after deactivation", async () => {
  state.programs = [soccer];
  const view = render(form());
  const fill = () => {
    fireEvent.click(view.getByRole("button", { name: "Take photo" }));
    for (const [field, value] of Object.entries({
      firstName: "Student",
      lastName: "Test",
      email: "student@example.com",
      telephone: "123",
    })) {
      fireEvent.change(view.getByPlaceholderText(`${field}Placeholder`), {
        target: { value },
      });
    }
    fireEvent.click(view.getByRole("button", { name: "navigation.next" }));
  };
  fill();
  const revisedSoccer = {
    ...soccer,
    formDefinition: JSON.stringify({
      version: 2,
      steps: [
        { id: "new", title: "New details", icon: "number", elements: [] },
      ],
    }),
  };
  state.programs = [revisedSoccer];
  view.rerender(form());
  expect(view.getByPlaceholderText("firstNamePlaceholder")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "navigation.next" }));
  state.programs = [];
  view.rerender(form());
  expect(view.getByText("emptyPrograms")).toBeTruthy();
  expect(
    (view.getByPlaceholderText("firstNamePlaceholder") as HTMLInputElement)
      .value,
  ).toBe("Student");
  fireEvent.click(view.getByRole("button", { name: "navigation.submit" }));
  expect(state.submit).not.toHaveBeenCalled();
  state.programs = [soccer];
  view.rerender(form());
  fireEvent.click(view.getByRole("button", { name: "Soccer" }));
  fireEvent.click(view.getByRole("button", { name: "navigation.next" }));
  await act(async () =>
    fireEvent.click(view.getByRole("button", { name: "navigation.submit" })),
  );
  expect(state.submit).toHaveBeenCalledWith(
    expect.objectContaining({
      organizationSlug: "school",
      programId: soccer._id,
      applicant: expect.objectContaining({ firstName: "Student" }),
    }),
  );
  expect(view.getByText("Submitted")).toBeTruthy();
});

test("withdrawing a selected program requires an explicit replacement, even if only one remains", async () => {
  state.programs = [soccer, basketball];
  const view = render(form());
  fireEvent.click(view.getByRole("button", { name: "Soccer" }));
  fireEvent.click(view.getByRole("button", { name: "Take photo" }));
  for (const [field, value] of Object.entries({
    firstName: "Student",
    lastName: "Test",
    email: "student@example.com",
    telephone: "123",
  })) {
    fireEvent.change(view.getByPlaceholderText(`${field}Placeholder`), {
      target: { value },
    });
  }
  fireEvent.click(view.getByRole("button", { name: "navigation.next" }));

  state.programs = [basketball];
  view.rerender(form());
  expect(view.getByText("programUnavailable")).toBeTruthy();
  expect(
    (view.getByPlaceholderText("firstNamePlaceholder") as HTMLInputElement)
      .value,
  ).toBe("Student");
  fireEvent.click(view.getByRole("button", { name: "navigation.submit" }));
  expect(state.submit).not.toHaveBeenCalled();

  // Further catalog updates must not restore an implicit selection either.
  state.programs = [];
  view.rerender(form());
  state.programs = [basketball];
  view.rerender(form());
  fireEvent.click(view.getByRole("button", { name: "navigation.submit" }));
  expect(state.submit).not.toHaveBeenCalled();

  fireEvent.click(view.getByRole("button", { name: "Basketball" }));
  expect(view.queryByText("programUnavailable")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "navigation.next" }));
  await act(async () =>
    fireEvent.click(view.getByRole("button", { name: "navigation.submit" })),
  );
  expect(state.submit).toHaveBeenCalledOnce();
  expect(state.submit).toHaveBeenCalledWith(
    expect.objectContaining({ programId: basketball._id }),
  );
});
