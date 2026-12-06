import Stripe from "stripe";
import { env } from "@/config/env";
import { logger } from "@/config/logger";
import { BadRequestError } from "@/shared/errors/AppError";
import { SUBSCRIPTION_PLANS, type PlanDefinition } from "./planCatalogue";

let stripeClient: Stripe | null = null;

/** The individual membership (and ad checkout) needs the key plus both member prices. */
export function isPaymentConfigured(): boolean {
  return Boolean(
    env.stripe.secretKey && env.stripe.priceMonthly && env.stripe.priceYearly,
  );
}

export function getStripe(): Stripe {
  if (!env.stripe.secretKey) {
    throw new BadRequestError(
      "Stripe is not configured. Set STRIPE_SECRET_KEY and price IDs.",
    );
  }
  if (!stripeClient) {
    stripeClient = new Stripe(env.stripe.secretKey);
  }
  return stripeClient;
}

/** Stripe Price ID configured for a catalogue plan, or null when unset. */
export function planPriceId(plan: PlanDefinition): string | null {
  return env.stripe.priceIds[plan.priceEnvKey] ?? null;
}

export function getPlanPriceId(plan: PlanDefinition): string {
  const priceId = planPriceId(plan);
  if (!priceId) {
    throw new BadRequestError(
      `Stripe price ID missing for ${plan.code}. Set ${plan.priceEnvKey}.`,
    );
  }
  return priceId;
}

/** Catalogue plan that sells a given Stripe Price, if any. */
export function planForStripePriceId(
  priceId: string | null | undefined,
): PlanDefinition | null {
  if (!priceId) return null;
  return SUBSCRIPTION_PLANS.find((plan) => planPriceId(plan) === priceId) ?? null;
}

/**
 * Fail fast on billing configuration that would silently break payments in
 * production. Called once at boot; never logs secret values.
 */
export function assertBillingConfiguration(): void {
  if (!env.stripe.secretKey) return;

  if (env.isProduction && !env.stripe.webhookSecret) {
    throw new Error(
      "STRIPE_WEBHOOK_SECRET must be set in production when STRIPE_SECRET_KEY is configured.",
    );
  }
  if (env.isProduction && env.stripe.secretKey.startsWith("sk_test_")) {
    logger.warn("Stripe is using a test-mode secret key in production.");
  }

  const priceIds = new Map<string, string>();
  for (const plan of SUBSCRIPTION_PLANS) {
    const priceId = planPriceId(plan);
    if (!priceId) continue;
    if (!priceId.startsWith("price_")) {
      logger.warn(`${plan.priceEnvKey} does not look like a Stripe Price ID.`);
    }
    const clash = priceIds.get(priceId);
    if (clash) {
      throw new Error(
        `${plan.priceEnvKey} and ${clash} point at the same Stripe Price; each plan needs its own Price.`,
      );
    }
    priceIds.set(priceId, plan.priceEnvKey);
  }
}

type CheckoutTaxOptions = Pick<
  Stripe.Checkout.SessionCreateParams,
  | "automatic_tax"
  | "billing_address_collection"
  | "tax_id_collection"
  | "customer_update"
>;

/**
 * Checkout options for Stripe Tax (21% Belgian VAT on Lab Unity). When
 * STRIPE_AUTOMATIC_TAX=true, Checkout shows the VAT line, collects the
 * billing address it needs to pick the rate, and lets companies enter their
 * VAT number (shown on the invoice; EU reverse charge applies to valid
 * foreign VAT numbers). On by default; STRIPE_AUTOMATIC_TAX=false turns it
 * off for accounts without Stripe Tax. An existing Stripe customer must let Checkout save the address
 * and name it collects (`customer_update`).
 */
export function checkoutTaxOptions(hasCustomer: boolean): CheckoutTaxOptions {
  if (!env.stripe.automaticTax) return {};
  return {
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    tax_id_collection: { enabled: true },
    ...(hasCustomer
      ? { customer_update: { address: "auto", name: "auto" } }
      : {}),
  };
}
