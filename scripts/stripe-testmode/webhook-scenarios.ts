/**
 * H-D2 webhook scenarios against Stripe TEST mode and the dev database.
 *
 * No Stripe CLI / webhook endpoint is configured locally, so real test-mode
 * events are fetched from the Events API, signed with a throwaway secret that
 * exists only in this process, and passed through the real handleStripeWebhook
 * (signature check, claim table, processing). server/.env is not modified.
 *
 * Run: npx tsx scripts/stripe-testmode/webhook-scenarios.ts
 */
import "dotenv/config";
import { randomBytes } from "crypto";
import type Stripe from "stripe";

if (!(process.env.STRIPE_SECRET_KEY ?? "").startsWith("sk_test_")) {
  throw new Error("Refusing to run: STRIPE_SECRET_KEY is not a test key");
}
const SECRET = `whsec_verify_${randomBytes(12).toString("hex")}`;
process.env.STRIPE_WEBHOOK_SECRET = SECRET;

const LATE_EMAIL = "omar.dubois@demo.labunity.test";
const RACE_EMAIL = "karim.lambert@demo.labunity.test";
const short = (id?: string | null) => (id ? `…${id.slice(-10)}` : String(id));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const { prisma } = await import("@/infrastructure/prisma");
  const { getStripe } = await import("@/modules/user/subscriptions/stripeClient");
  const { subscriptionsService } = await import("@/modules/user/subscriptions/subscriptions.service");
  const { ensureStripeCustomer } = await import("@/modules/user/subscriptions/subscriptions.service");
  const stripe = getStripe();
  const priceMonthly = process.env.STRIPE_PRICE_MEMBER_BASIC_MONTHLY!;
  const startedAt = Math.floor(Date.now() / 1000) - 5;

  const userOf = (email: string) => prisma.user.findUniqueOrThrow({ where: { email } });
  const rowOf = (userId: string) => prisma.subscription.findUniqueOrThrow({ where: { userId } });
  const outcome = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      return "OK";
    } catch (err) {
      const e = err as { statusCode?: number; details?: { code?: string }; message: string };
      return `${e.statusCode ?? "ERR"} ${e.details?.code ?? e.message}`;
    }
  };

  /** A paid test-mode subscription created outside Checkout (card pm_card_visa). */
  const paidSubscription = async (customer: string, userId: string) => {
    const pm = await stripe.paymentMethods.attach("pm_card_visa", { customer });
    return stripe.subscriptions.create({
      customer,
      items: [{ price: priceMonthly }],
      default_payment_method: pm.id,
      metadata: { userId, planCode: "MEMBER_MONTHLY", productFamily: "MEMBER", kind: "subscription", source: "hd2-verification" },
    });
  };

  /** Real events for one subscription, oldest first. */
  const eventsFor = async (subscriptionId: string) => {
    await sleep(4000);
    const all: Stripe.Event[] = [];
    for await (const event of stripe.events.list({ created: { gte: startedAt }, limit: 100 })) all.push(event);
    return all
      .filter((event) => {
        const object = event.data.object as { id?: string; subscription?: string; parent?: { subscription_details?: { subscription?: string } } };
        return (
          object.id === subscriptionId ||
          object.subscription === subscriptionId ||
          object.parent?.subscription_details?.subscription === subscriptionId
        );
      })
      .sort((a, b) => a.created - b.created);
  };

  const deliver = async (event: Stripe.Event) => {
    const payload = JSON.stringify(event);
    const header = stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
    try {
      const result = await subscriptionsService.handleStripeWebhook(Buffer.from(payload), header);
      return result.duplicate ? "duplicate" : "processed";
    } catch (err) {
      return `failed: ${(err as Error).message}`;
    }
  };

  // Signature check stays intact.
  const bad = await outcome(() => subscriptionsService.handleStripeWebhook(Buffer.from("{}"), "t=1,v1=deadbeef"));
  console.log("forged signature:", bad);

  // ---- C13 approximation and late payment with an existing subscription ----
  const late = await userOf(LATE_EMAIL);
  console.log("\n[", LATE_EMAIL, "]");
  console.log("subscribe:", await outcome(() => subscriptionsService.subscribe(late.id, { planCode: "MEMBER_MONTHLY" })));
  const customer = (await rowOf(late.id)).stripeCustomerId!;
  const openSession = (await rowOf(late.id)).stripeCheckoutSessionId!;

  // Paid in Stripe, webhook never delivered.
  const sub1 = await paidSubscription(customer, late.id);
  console.log("paid outside the app's knowledge:", short(sub1.id), sub1.status);

  const reuse = await outcome(async () => {
    const r = await subscriptionsService.subscribe(late.id, { planCode: "MEMBER_MONTHLY" });
    console.log("  returned session", short(r.payment.sessionId), "(stored open session reused:", r.payment.sessionId === openSession, ")");
  });
  console.log("subscribe again, reservation still live:", reuse);

  await prisma.subscription.update({ where: { userId: late.id }, data: { checkoutSessionExpiresAt: new Date(Date.now() - 60_000) } });
  console.log("subscribe again, reservation lapsed:", await outcome(() => subscriptionsService.subscribe(late.id, { planCode: "MEMBER_MONTHLY" })));
  let row = await rowOf(late.id);
  console.log("  row:", row.status, short(row.stripeSubscriptionId), "| old session now:", (await stripe.checkout.sessions.retrieve(openSession)).status);

  // Real events for sub1, delivered twice: the claim table must absorb the repeats.
  const sub1Events = await eventsFor(sub1.id);
  console.log("sub1 events:", sub1Events.map((e) => e.type).join(", "));
  const first = await Promise.all(sub1Events.map(deliver));
  const repeat = await Promise.all(sub1Events.map(deliver));
  console.log("  first delivery:", first.join(", "));
  console.log("  repeat delivery:", repeat.join(", "));
  row = await rowOf(late.id);
  console.log("  row:", row.status, short(row.stripeSubscriptionId));

  // A second paid subscription arrives late (old Checkout / dashboard). Delivered out of order.
  const sub2 = await paidSubscription(customer, late.id);
  const sub2Events = (await eventsFor(sub2.id)).reverse();
  console.log("late duplicate:", short(sub2.id), "events (newest first):", sub2Events.map((e) => e.type).join(", "));
  console.log("  delivery:", (await Promise.all(sub2Events.map(deliver))).join(", "));
  row = await rowOf(late.id);
  const audits = await prisma.billingAuditLog.findMany({
    where: { userId: late.id, action: "DUPLICATE_STRIPE_SUBSCRIPTION" },
    orderBy: { createdAt: "asc" },
  });
  console.log("  row still linked to sub1:", row.stripeSubscriptionId === sub1.id, "| status:", row.status);
  console.log("  duplicate audits:", audits.length, audits.map((a) => JSON.stringify(a.details)).slice(0, 1).join(""));
  const sub2Now = await stripe.subscriptions.retrieve(sub2.id);
  console.log("  duplicate left untouched in Stripe:", sub2Now.status, "(not cancelled, not refunded)");

  // ---- Concurrent first payments on one account ----
  const race = await userOf(RACE_EMAIL);
  console.log("\n[", RACE_EMAIL, "]");
  const raceCustomer = await ensureStripeCustomer(race.id);
  const subA = await paidSubscription(raceCustomer, race.id);
  const subB = await paidSubscription(raceCustomer, race.id);
  const [eventsA, eventsB] = [await eventsFor(subA.id), await eventsFor(subB.id)];
  const pick = (events: Stripe.Event[]) => events.filter((e) => e.type === "customer.subscription.created" || e.type === "invoice.paid");
  const results = await Promise.all([...pick(eventsA), ...pick(eventsB)].map(deliver));
  console.log("  concurrent delivery:", results.join(", "));
  const raceRow = await rowOf(race.id);
  const raceAudits = await prisma.billingAuditLog.count({ where: { userId: race.id, action: "DUPLICATE_STRIPE_SUBSCRIPTION" } });
  console.log("  linked:", short(raceRow.stripeSubscriptionId), "(one of A", short(subA.id), "/ B", short(subB.id), ") | duplicate audits:", raceAudits);

  console.log("\nTest-mode artifacts left for review:", [sub1.id, sub2.id, subA.id, subB.id].map(short).join(", "));
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error("ERR", err instanceof Error ? err.message : err);
  process.exit(1);
});
