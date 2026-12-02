import type { Id } from "@/convex/_generated/dataModel";
import { CoachRouteError } from "./route-access";

export function formString(form: FormData, key: string) {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}

export function formActive(form: FormData) {
  const value = formString(form, "isActive");
  if (value !== "true" && value !== "false")
    throw new CoachRouteError(400, "A valid login status is required");
  return value === "true";
}

export async function readCoachProfile(form: FormData) {
  const image = form.get("image");
  if (
    image instanceof File &&
    image.size > 0 &&
    (image.size > 5 * 1024 * 1024 ||
      !["image/jpeg", "image/png", "image/webp"].includes(image.type))
  )
    throw new CoachRouteError(400, "Use a JPG, PNG or WebP image under 5 MB");
  return {
    firstName: formString(form, "firstName").trim(),
    lastName: formString(form, "lastName").trim(),
    email: formString(form, "email").trim().toLowerCase(),
    programId: formString(form, "programId") as Id<"programs">,
    positionId: formString(form, "positionId") as Id<"programCoachOptions">,
    isActive: formActive(form),
    ...(image instanceof File && image.size > 0
      ? { image: { data: await image.arrayBuffer(), contentType: image.type } }
      : {}),
  };
}
