import {
  save as saveDocumentPdf,
  options as documentPdfOptions,
} from "./documentPdfHttp";
import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { Webhook } from "svix";
import { WebhookEvent } from "@clerk/backend";
import { internal } from "./_generated/api";
import { clerkClient } from "./clerk";
import {
  isClerkResourceNotFound,
  reconcileClerkUser,
  reconcileClerkMembership,
} from "./lib/clerkProfile";
import { isSingleTenantMode } from "./lib/tenancy";

// Centralized webhook endpoint paths
const CLERK_WEBHOOK_PATH = "/clerk-webhook";
const SQUARE_WEBHOOK_PATH = "/square-webhook";
const SINGLE_TENANT_MODE = isSingleTenantMode();

const handleClerkWebhook = httpAction(async (ctx, request) => {
  const event = await validateClerkRequest(request);
  if (!event) {
    return new Response("Invalid signature", { status: 400 });
  }

  try {
    switch (event.type) {
      // User events
      case "user.created":
      case "user.updated": {
        // Retries can arrive after newer role changes or after pending signup was cleared.
        let currentUser;
        try {
          currentUser = await reconcileClerkUser(ctx, event.data.id);
        } catch (error) {
          if (!isClerkResourceNotFound(error)) throw error;
          await ctx.runMutation(internal.users.deactivateUser, {
            clerkId: event.data.id,
          });
          break;
        }
        if (!currentUser || SINGLE_TENANT_MODE) break;

        const pendingOrgSlug =
          currentUser.unsafeMetadata.pendingOrganizationSlug;
        if (typeof pendingOrgSlug === "string" && pendingOrgSlug) {
          const organization = await clerkClient.organizations.getOrganization({
            slug: pendingOrgSlug,
          });
          const membershipArgs = {
            organizationId: organization.id,
            userId: [event.data.id],
            limit: 1,
          };
          let membership = (
            await clerkClient.organizations.getOrganizationMembershipList(
              membershipArgs,
            )
          ).data[0];
          if (!membership) {
            try {
              membership =
                await clerkClient.organizations.createOrganizationMembership({
                  organizationId: organization.id,
                  userId: event.data.id,
                  role: "org:member",
                });
            } catch (error) {
              // Another delivery may have created the membership in the meantime.
              membership = (
                await clerkClient.organizations.getOrganizationMembershipList(
                  membershipArgs,
                )
              ).data[0];
              if (!membership) throw error;
            }
          }
          await reconcileClerkMembership(ctx, organization.id, event.data.id);
          await clerkClient.users.updateUserMetadata(event.data.id, {
            unsafeMetadata: { pendingOrganizationSlug: null },
          });
        }
        break;
      }

      case "user.deleted":
        if (event.data?.id) {
          await ctx.runMutation(internal.users.deactivateUser, {
            clerkId: event.data.id,
          });
        }
        break;

      // Organization events
      case "organization.created":
        if (SINGLE_TENANT_MODE) {
          break;
        }
        await ctx.runMutation(internal.organizations.createFromClerk, {
          clerkOrgId: event.data.id,
          name: event.data.name,
          slug: event.data.slug ?? event.data.id,
          imageUrl: event.data.image_url ?? undefined,
        });
        break;

      case "organization.updated":
        if (SINGLE_TENANT_MODE) {
          break;
        }
        await ctx.runMutation(internal.organizations.updateFromClerk, {
          clerkOrgId: event.data.id,
          name: event.data.name,
          slug: event.data.slug ?? event.data.id,
          imageUrl: event.data.image_url ?? undefined,
        });
        break;

      case "organization.deleted":
        if (SINGLE_TENANT_MODE) {
          break;
        }
        if (event.data.id) {
          await ctx.runMutation(internal.organizations.deleteFromClerk, {
            clerkOrgId: event.data.id,
          });
        }
        break;

      // Organization membership events
      case "organizationMembership.created":
      case "organizationMembership.updated":
      case "organizationMembership.deleted": {
        if (SINGLE_TENANT_MODE) {
          break;
        }
        await reconcileClerkMembership(
          ctx,
          event.data.organization.id,
          event.data.public_user_data.user_id,
        );
        break;
      }
    }

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const err = error as Error;
    console.error(`Webhook error: ${err.message}`);
    return new Response(JSON.stringify({ success: false }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

const handleSquareWebhook = httpAction(async (ctx, request) => {
  const body = await request.text();
  const signature = request.headers.get("x-square-hmacsha256-signature");

  if (!signature) {
    return new Response("Missing signature", { status: 401 });
  }

  const notificationUrl = process.env.CONVEX_SITE_URL + SQUARE_WEBHOOK_PATH;

  try {
    // Use Node.js action to verify signature and process webhook
    const result = await ctx.runAction(
      internal.square_webhook.verifyAndProcessSquareWebhook,
      {
        body,
        signature,
        notificationUrl,
      },
    );

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    const err = error as Error;
    console.error(`Square webhook error: ${err.message}`);

    // Return appropriate error status
    if (err.message === "Invalid signature") {
      return new Response("Invalid signature", { status: 401 });
    }

    if (err.message === "SQUARE_WEBHOOK_SIGNATURE_KEY not configured") {
      return new Response("Webhook not configured", { status: 500 });
    }

    // Return 200 for other errors to prevent Square from retrying infinitely
    return new Response(
      JSON.stringify({ status: "error", message: err.message }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
});

const http = httpRouter();
http.route({
  path: "/application-document-pdf",
  method: "POST",
  handler: saveDocumentPdf,
});
http.route({
  path: "/application-document-pdf",
  method: "OPTIONS",
  handler: documentPdfOptions,
});

http.route({
  path: CLERK_WEBHOOK_PATH,
  method: "POST",
  handler: handleClerkWebhook,
});

http.route({
  path: SQUARE_WEBHOOK_PATH,
  method: "POST",
  handler: handleSquareWebhook,
});

async function validateClerkRequest(
  request: Request,
): Promise<WebhookEvent | undefined> {
  const webhookSecret = process.env.CLERK_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error("CLERK_WEBHOOK_SECRET not configured");
    return undefined;
  }

  const payload = await request.text();
  const svixHeaders = {
    "svix-id": request.headers.get("svix-id") || "",
    "svix-timestamp": request.headers.get("svix-timestamp") || "",
    "svix-signature": request.headers.get("svix-signature") || "",
  };

  const wh = new Webhook(webhookSecret);
  try {
    const event = wh.verify(payload, svixHeaders) as WebhookEvent;
    return event;
  } catch (err) {
    const error = err as Error;
    console.error(`Webhook verification failed: ${error.message}`);
    return undefined;
  }
}

export default http;
