// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Id } from "@/convex/_generated/dataModel";
import type { CoachDetail } from "@/lib/coaches/types";
import messages from "@/messages/es/coaches.json";
import { CoachDialog } from "./coach-dialog";
import { CoachPasswordDialog } from "./coach-password-dialog";

const state = vi.hoisted(() => ({
  fetch: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { success: state.success, error: state.error },
}));
vi.mock("convex/react", () => ({
  useQuery: () => [{ _id: "position", name: "Coach", kind: "position" }],
}));
vi.mock("@/components/ui/select", () => ({
  Select: ({
    children,
    value,
    onValueChange,
    disabled,
  }: {
    children: ReactNode;
    value: string;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => (
    <select
      value={value}
      disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => <option value="">Selecciona</option>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ children, value }: { children: ReactNode; value: string }) => (
    <option value={value}>{children}</option>
  ),
}));

const coachId = "coach" as Id<"coaches">;
const programId = "program" as Id<"programs">;
const positionId = "position" as Id<"programCoachOptions">;
const detail: CoachDetail = {
  coach: {
    _id: coachId,
    _creationTime: 1,
    programId,
    positionId,
    organizationId: "school" as Id<"organizations">,
    userId: "user" as Id<"users">,
    createdBy: "admin" as Id<"users">,
    createdAt: 1,
    updatedAt: 1,
    isArchived: false,
  },
  user: {
    _id: "user" as Id<"users">,
    firstName: "Coach",
    lastName: "Test",
    email: "coach@example.com",
    isActive: true,
    imageUrl: undefined,
    deletionPending: undefined,
  },
  program: { _id: programId, name: "Soccer" },
  position: { _id: positionId, name: "Coach" },
  isAdmin: true,
};

function wrapper(children: ReactNode) {
  return (
    <NextIntlClientProvider
      locale="es"
      timeZone="America/New_York"
      messages={{ Coaches: messages }}
    >
      {children}
    </NextIntlClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("fetch", state.fetch);
  state.fetch.mockResolvedValue({ ok: true, json: async () => ({ coachId }) });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("creating a coach submits the selected assignment and the exact password once", async () => {
  const close = vi.fn();
  const saved = vi.fn();
  const result = render(
    wrapper(
      <CoachDialog
        open
        onOpenChange={close}
        tenant="school"
        programs={[{ _id: programId, name: "Soccer" }]}
        onSaved={saved}
      />,
    ),
  );
  for (const [label, value] of [
    [/Nombre/, "Coach"],
    [/Apellido/, "Test"],
    [/Correo electrónico/, "coach@example.com"],
    [/Contraseña temporal/, " fake-password "],
  ] as const)
    fireEvent.change(result.getByLabelText(label), { target: { value } });
  const selects = result.getAllByRole("combobox");
  fireEvent.change(selects[0], { target: { value: programId } });
  fireEvent.change(selects[1], { target: { value: positionId } });
  let finish!: () => void;
  state.fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ok: true, json: async () => ({ coachId }) });
      }),
  );
  const form = result
    .getByRole("button", { name: "Guardar coach" })
    .closest("form")!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(close).not.toHaveBeenCalled();
  expect(state.fetch).toHaveBeenCalledTimes(1);
  const body = state.fetch.mock.calls[0][1].body as FormData;
  expect(body.get("programId")).toBe(programId);
  expect(body.get("positionId")).toBe(positionId);
  expect(body.get("password")).toBe(" fake-password ");
  await act(async () => finish());
  expect(saved).toHaveBeenCalledWith(coachId);
  expect(close).toHaveBeenCalledWith(false);
});

test("editing a profile does not offer a password field and keeps a failed save available for correction", async () => {
  state.fetch.mockResolvedValueOnce({
    ok: false,
    json: async () => ({ error: "Some account changes may already be saved" }),
  });
  const close = vi.fn();
  const result = render(
    wrapper(
      <CoachDialog
        open
        onOpenChange={close}
        tenant="school"
        programs={[{ _id: programId, name: "Soccer" }]}
        coach={detail}
      />,
    ),
  );
  expect(result.container.querySelector('input[type="password"]')).toBeNull();
  fireEvent.change(result.getByLabelText(/Nombre/), {
    target: { value: "Changed" },
  });
  fireEvent.submit(
    result.getByRole("button", { name: "Guardar coach" }).closest("form")!,
  );
  await waitFor(() => expect(state.error).toHaveBeenCalled());
  expect(close).not.toHaveBeenCalled();
  expect((result.getByLabelText(/Nombre/) as HTMLInputElement).value).toBe(
    "Changed",
  );
  const body = state.fetch.mock.calls[0][1].body as FormData;
  expect(body.has("password")).toBe(false);
});

test("live profile updates preserve the program, position and login draft", () => {
  const otherProgramId = "other_program" as Id<"programs">;
  const programs = [
    { _id: programId, name: "Soccer" },
    { _id: otherProgramId, name: "Basketball" },
  ];
  const close = vi.fn();
  const result = render(
    wrapper(
      <CoachDialog
        open
        onOpenChange={close}
        tenant="school"
        programs={programs}
        coach={detail}
      />,
    ),
  );
  fireEvent.change(result.getAllByRole("combobox")[0], {
    target: { value: otherProgramId },
  });
  fireEvent.change(result.getAllByRole("combobox")[1], {
    target: { value: positionId },
  });
  fireEvent.click(result.getByRole("checkbox"));
  result.rerender(
    wrapper(
      <CoachDialog
        open
        onOpenChange={close}
        tenant="school"
        programs={programs}
        coach={{
          ...detail,
          user: { ...detail.user, firstName: "Remote update" },
        }}
      />,
    ),
  );
  expect((result.getAllByRole("combobox")[0] as HTMLSelectElement).value).toBe(
    otherProgramId,
  );
  expect((result.getAllByRole("combobox")[1] as HTMLSelectElement).value).toBe(
    positionId,
  );
  expect(result.getByRole("checkbox").getAttribute("aria-checked")).toBe(
    "false",
  );
});

test("closing and reopening starts a fresh draft from the current coach", () => {
  const props = {
    onOpenChange: vi.fn(),
    tenant: "school",
    programs: [{ _id: programId, name: "Soccer" }],
  };
  const result = render(
    wrapper(<CoachDialog {...props} open coach={detail} />),
  );
  fireEvent.change(result.getByLabelText(/Nombre/), {
    target: { value: "Unsaved draft" },
  });
  fireEvent.click(result.getByRole("checkbox"));
  const latest = {
    ...detail,
    user: { ...detail.user, firstName: "Latest", isActive: true },
  };
  result.rerender(
    wrapper(<CoachDialog {...props} open={false} coach={latest} />),
  );
  result.rerender(wrapper(<CoachDialog {...props} open coach={latest} />));
  expect((result.getByLabelText(/Nombre/) as HTMLInputElement).value).toBe(
    "Latest",
  );
  expect(result.getByRole("checkbox").getAttribute("aria-checked")).toBe(
    "true",
  );
});

test("the separate password dialog sends no profile changes and preserves whitespace", async () => {
  const close = vi.fn();
  const result = render(
    wrapper(
      <CoachPasswordDialog
        open
        onOpenChange={close}
        tenant="school"
        coachId={coachId}
      />,
    ),
  );
  fireEvent.change(result.getByLabelText("Nueva contraseña"), {
    target: { value: " fake-password " },
  });
  fireEvent.submit(
    result.getByRole("button", { name: "Cambiar contraseña" }).closest("form")!,
  );
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  const body = state.fetch.mock.calls[0][1].body as FormData;
  expect([...body.keys()].sort()).toEqual(["intent", "password"]);
  expect(body.get("password")).toBe(" fake-password ");
});
