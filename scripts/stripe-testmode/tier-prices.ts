/**
 * Create (or find) the TEST-mode Stripe Prices for the Standard and Premium
 * member plans, monthly and yearly, matching the plan catalogue: EUR,
 * excluding VAT, a year costing twelve months.
 *
 *   npx tsx scripts/stripe-testmode/tier-prices.ts          # report only
 *   npx tsx scripts/stripe-testmode/tier-prices.ts --apply  # create what is missing
 *
 * Idempotent: each Price carries a lookup key, so a second run reuses it. The
 * monthly and yearly Prices of a tier share one Stripe Product.
 * Prints the `.env` lines to set; it never edits `.env` or prints secrets.
 */
import type Stripe from "stripe";
import { SUBSCRIPTION_PLANS, type PlanDefinition } from "@/modules/user/subscriptions/planCatalogue";
import { runScript, stripe } from "./lib";

const apply = process.argv.includes("--apply");

const TIER_PRODUCTS: Record<string, string> = {
  STANDARD: "Lab Unity Standard membership",
  PREMIUM: "Lab Unity Premium membership",
};

const lookupKey = (code: string) => `lab_unity_${code.toLowerCase()}_eur`;

const plans = SUBSCRIPTION_PLANS.filter((plan) => plan.family === "MEMBER" && TIER_PRODUCTS[plan.tier]);

async function findPrice(plan: PlanDefinition) {
  const found = (await stripe.prices.list({ lookup_keys: [lookupKey(plan.code)], active: true, limit: 1 })).data[0];
  if (
    found &&
    (found.unit_amount !== plan.price || found.currency !== plan.currency || found.recurring?.interval !== plan.period)
  ) {
    throw new Error(`${lookupKey(plan.code)} exists but does not match the catalogue (${found.unit_amount} ${found.currency})`);
  }
  return found;
}

/** The tier's Product: the one its other interval's Price already uses, else a new one. */
async function productFor(plan: PlanDefinition, known: Map<string, string>) {
  const existing = known.get(plan.tier);
  if (existing) return existing;
  const product = await stripe.products.create({
    name: TIER_PRODUCTS[plan.tier],
    metadata: { family: plan.family, tier: plan.tier },
  });
  known.set(plan.tier, product.id);
  return product.id;
}

runScript(async () => {
  const lines: string[] = [];
  const products = new Map<string, string>();
  const found = new Map<string, Stripe.Price>();
  for (const plan of plans) {
    const price = await findPrice(plan);
    if (!price) continue;
    found.set(plan.code, price);
    products.set(plan.tier, typeof price.product === "string" ? price.product : price.product.id);
  }

  for (const plan of plans) {
    const existing = found.get(plan.code);
    if (existing) {
      console.log(`${plan.code}: found ${existing.id}`);
      lines.push(`${plan.priceEnvKey}=${existing.id}`);
      continue;
    }
    if (!apply) {
      console.log(`${plan.code}: missing (run with --apply to create)`);
      continue;
    }
    const price = await stripe.prices.create({
      product: await productFor(plan, products),
      currency: plan.currency,
      unit_amount: plan.price,
      recurring: { interval: plan.period },
      tax_behavior: "exclusive",
      lookup_key: lookupKey(plan.code),
      nickname: `${plan.tier} ${plan.billingCycle.toLowerCase()} (excl. VAT)`,
      metadata: { planCode: plan.code, tier: plan.tier },
    });
    console.log(`${plan.code}: created ${price.id} (${price.unit_amount} ${price.currency}/${plan.period}, livemode=${price.livemode})`);
    lines.push(`${plan.priceEnvKey}=${price.id}`);
  }
  if (lines.length) console.log(`\n.env lines:\n${lines.join("\n")}`);
});
