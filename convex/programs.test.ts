/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const formDefinition = JSON.stringify({
  version: 2,
  steps: [{ id: "custom", title: "Details", icon: "number", elements: [] }],
});

async function setup() {
  const t = convexTest(schema, modules);
  const organizationId = await t.run(async (ctx) => {
    const organizationId = await ctx.db.insert("organizations", {
      clerkOrgId: "org_school",
      slug: "school",
      name: "School",
      createdAt: 1,
    });
    for (const role of ["admin", "member"] as const) {
      const userId = await ctx.db.insert("users", {
        clerkId: role,
        firstName: role,
        lastName: "Test",
        email: `${role}@example.com`,
        isActive: true,
        isSuperAdmin: false,
      });
      await ctx.db.insert("organizationMembers", {
        userId,
        organizationId,
        role,
        clerkMembershipId: role,
        createdAt: 1,
      });
    }
    return organizationId;
  });
  return {
    t,
    organizationId,
    admin: t.withIdentity({ subject: "admin" }),
    member: t.withIdentity({ subject: "member" }),
  };
}

test("a member sees and applies to a newly saved program, but not drafts or templates", async () => {
  const { t, admin, member, organizationId } = await setup();
  const programId = await admin.mutation(api.programs.createDraft, {
    organizationId,
    name: "Soccer",
    description: "Soccer admissions",
  });
  const list = () =>
    member.query(api.programs.listForApplication, {
      organizationSlug: "school",
    });
  expect(await list()).toEqual([]);
  await admin.mutation(api.programs.save, {
    programId,
    name: "Soccer",
    formDefinition,
    saveProgram: false,
    saveTemplate: true,
    templateName: "Soccer template",
    templateSections: [],
  });
  expect(await list()).toEqual([]);
  await admin.mutation(api.programs.save, {
    programId,
    name: "Soccer",
    formDefinition,
    saveProgram: true,
    saveTemplate: false,
  });
  expect(await list()).toMatchObject([
    { _id: programId, name: "Soccer", formDefinition },
  ]);
  const application = await member.mutation(api.applications.submit, {
    organizationSlug: "school",
    programId,
    applicant: {
      firstName: "Student",
      lastName: "Test",
      email: "student@example.com",
      telephone: "123",
    },
    formData: {},
  });
  expect(
    await member.query(api.applications.getById, {
      applicationId: application.applicationId,
    }),
  ).toMatchObject({
    programId,
    formDefinitionSnapshot: formDefinition,
    status: "pending",
  });
  await admin.mutation(api.programs.setActive, { programId, isActive: false });
  expect(await list()).toEqual([]);
  await expect(
    member.mutation(api.applications.submit, {
      organizationSlug: "school",
      programId,
      applicant: {
        firstName: "Student",
        lastName: "Test",
        email: "student@example.com",
        telephone: "123",
      },
      formData: {},
    }),
  ).rejects.toThrow("not available");
  await admin.mutation(api.programs.setActive, { programId, isActive: true });
  await t.run((ctx) =>
    ctx.db.patch("programs", programId, { formDefinition: undefined }),
  );
  expect(await list()).toEqual([]);
});

test("the catalog excludes other organizations and requires the customer's membership", async () => {
  const { t, admin, member, organizationId } = await setup();
  const programId = await admin.mutation(api.programs.createDraft, {
    organizationId,
    name: "Soccer",
    description: "Soccer admissions",
  });
  await admin.mutation(api.programs.save, {
    programId,
    name: "Soccer",
    formDefinition,
    saveProgram: true,
    saveTemplate: false,
  });
  const foreignProgramId = await t.run(async (ctx) => {
    const otherOrganizationId = await ctx.db.insert("organizations", {
      clerkOrgId: "org_other",
      name: "Other",
      slug: "other",
      createdAt: 1,
    });
    const program = await ctx.db.get("programs", programId);
    return ctx.db.insert("programs", {
      organizationId: otherOrganizationId,
      name: "Foreign",
      isDraft: false,
      formDefinition,
      createdBy: program!.createdBy,
      createdAt: 1,
      updatedAt: 1,
    });
  });
  expect(
    await member.query(api.programs.listForApplication, {
      organizationSlug: "school",
    }),
  ).toMatchObject([{ _id: programId }]);
  await expect(
    member.query(api.programs.listForApplication, {
      organizationSlug: "other",
    }),
  ).rejects.toThrow("do not have access");
  await expect(
    t.query(api.programs.listForApplication, { organizationSlug: "school" }),
  ).rejects.toThrow("Not authenticated");
  await expect(
    member.mutation(api.applications.submit, {
      organizationSlug: "school",
      programId: foreignProgramId,
      applicant: {
        firstName: "Student",
        lastName: "Test",
        email: "student@example.com",
        telephone: "123",
      },
      formData: {},
    }),
  ).rejects.toThrow("does not belong");
});
