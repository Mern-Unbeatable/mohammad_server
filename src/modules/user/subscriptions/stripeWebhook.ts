import type Stripe from "stripe";
import { prisma } from "@/infrastructure/prisma";
import { env } from "@/config/env";
import { logger } from "@/config/logger";
import { BadRequestError } from "@/shared/errors/AppError";
import { getStripe } from "./stripeClient";
import { processStripeEvent } from "./stripeSync";

/** A PROCESSING claim older than this is treated as a crashed attempt and may be retried. */
const STALE_PROCESSING_MS = 5 * 60 * 1000;

type WebhookResult = { received: true; duplicate?: true };

/**
 * Claim an event for processing. Exactly one delivery wins; PROCESSED events
 * and fresh in-flight claims are acknowledged as duplicates.
 */
async function claimEvent(event: Stripe.Event): Promise<boolean> {
  const now = new Date();
  const existing = await prisma.stripeWebhookEvent.findUnique({
    where: { stripeEventId: event.id },
  });
  if (existing?.processingStatus === "PROCESSED") return false;

  if (!existing) {
    try {
      await prisma.stripeWebhookEvent.create({
        data: {
          stripeEventId: event.id,
          eventType: event.type,
          processingStatus: "PROCESSING",
          attemptCount: 1,
          lastAttemptAt: now,
          stripeCreatedAt: event.created ? new Date(event.created * 1000) : null,
        },
      });
      return true;
    } catch {
      // Unique-constraint race: another delivery is handling this event.
      return false;
    }
  }

  const staleBefore = new Date(now.getTime() - STALE_PROCESSING_MS);
  const claimed = await prisma.stripeWebhookEvent.updateMany({
    where: {
      stripeEventId: event.id,
      OR: [
        { processingStatus: { in: ["FAILED", "RECEIVED"] } },
        { processingStatus: "PROCESSING", lastAttemptAt: null },
        { processingStatus: "PROCESSING", lastAttemptAt: { lt: staleBefore } },
      ],
    },
    data: {
      processingStatus: "PROCESSING",
      attemptCount: { increment: 1 },
      lastAttemptAt: now,
    },
  });
  return claimed.count > 0;
}

export async function handleStripeWebhook(
  rawBody: Buffer,
  signature: string | undefined,
): Promise<WebhookResult> {
  if (!env.stripe.webhookSecret) {
    throw new BadRequestError("STRIPE_WEBHOOK_SECRET is not configured");
  }
  if (!signature) {
    throw new BadRequestError("Missing Stripe-Signature header");
  }

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(rawBody, signature, env.stripe.webhookSecret);
  } catch (err) {
    logger.warn({ err }, "Stripe webhook signature verification failed");
    throw new BadRequestError("Invalid Stripe webhook signature");
  }

  if (!(await claimEvent(event))) return { received: true, duplicate: true };

  try {
    await processStripeEvent(event);
    await prisma.stripeWebhookEvent.update({
      where: { stripeEventId: event.id },
      data: { processingStatus: "PROCESSED", processedAt: new Date(), lastError: null },
    });
  } catch (err) {
    await prisma.stripeWebhookEvent.update({
      where: { stripeEventId: event.id },
      data: {
        processingStatus: "FAILED",
        lastError: String(err instanceof Error ? err.message : err).slice(0, 500),
      },
    });
    // Surface the failure so Stripe retries delivery.
    throw err;
  }

  return { received: true };
}
