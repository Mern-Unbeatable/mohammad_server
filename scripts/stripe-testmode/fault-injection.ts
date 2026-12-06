/**
 * H-D2 fault injection against Stripe TEST mode and the dev database.
 * Real Stripe for everything except the injected failures on
 * checkout.sessions.expire / retrieve. Run: npx tsx scripts/stripe-testmode/fault-injection.ts
 */
import "dotenv/config";

if (!(process.env.STRIPE_SECRET_KEY ?? "").startsWith("sk_test_")) {
  throw new Error("Refusing to run: STRIPE_SECRET_KEY is not a test key");
}

const EMAIL = process.argv[2] ?? "pieter.rahman@demo.labunity.test";
const short = (id?: string | null) => (id ? `…${id.slice(-10)}` : String(id));

async function main() {
  const { prisma } = await import("@/infrastructure/prisma");
  const { getStripe } = await import("@/modules/user/subscriptions/stripeClient");
  const { subscriptionsService } = await import("@/modules/user/subscriptions/subscriptions.service");

  const user = await prisma.user.findUniqueOrThrow({ where: { email: EMAIL } });
  const stripe = getStripe();
  const rowNow = () => prisma.subscription.findUniqueOrThrow({ where: { userId: user.id } });
  const lapse = async () =>
    prisma.subscription.update({
      where: { userId: user.id },
      data: { checkoutSessionExpiresAt: new Date(Date.now() - 60_000) },
    });
  const openSessions = async (customer: string) =>
    (await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 })).data.map((s) => short(s.id));
  const attempt = async (label: string) => {
    try {
      const r = await subscriptionsService.subscribe(user.id, { planCode: "MEMBER_MONTHLY" });
      console.log(`${label}: OK new session ${short(r.payment.sessionId)}`);
    } catch (err) {
      const e = err as { statusCode?: number; details?: { code?: string }; message: string };
      console.log(`${label}: ${e.statusCode ?? "ERR"} ${e.details?.code ?? e.message}`);
    }
  };

  // Baseline: one open session.
  await attempt("setup");
  let row = await rowNow();
  const original = row.stripeCheckoutSessionId!;
  const customer = row.stripeCustomerId!;
  console.log("open before:", await openSessions(customer));

  // 1. Stripe refuses to expire the old session (e.g. outage) after the local reservation lapsed.
  await lapse();
  const realExpire = stripe.checkout.sessions.expire.bind(stripe.checkout.sessions);
  stripe.checkout.sessions.expire = (async () => {
    throw Object.assign(new Error("Injected: Stripe unavailable"), { type: "StripeConnectionError" });
  }) as never;
  await attempt("expire fails");
  row = await rowNow();
  console.log("  stored session kept:", row.stripeCheckoutSessionId === original, "| reservation:", row.checkoutSessionExpiresAt);
  console.log("  open sessions:", await openSessions(customer));

  // 2. Stripe cannot even be read.
  const realRetrieve = stripe.checkout.sessions.retrieve.bind(stripe.checkout.sessions);
  stripe.checkout.sessions.retrieve = (async () => {
    throw Object.assign(new Error("Injected: network error"), { type: "StripeConnectionError" });
  }) as never;
  await attempt("retrieve fails");
  console.log("  open sessions:", await openSessions(customer));

  // 3. Stripe recovers: the old session is expired first, then exactly one new one opens.
  stripe.checkout.sessions.expire = realExpire as never;
  stripe.checkout.sessions.retrieve = realRetrieve as never;
  await attempt("recovered");
  console.log("  original now:", (await stripe.checkout.sessions.retrieve(original)).status);
  console.log("  open sessions:", await openSessions(customer));

  // 4. Session creation fails: window released, no session, retry works.
  await lapse();
  const realCreate = stripe.checkout.sessions.create.bind(stripe.checkout.sessions);
  stripe.checkout.sessions.create = (async () => {
    throw Object.assign(new Error("Injected: create failed"), { type: "StripeAPIError" });
  }) as never;
  await attempt("create fails");
  row = await rowNow();
  console.log("  reservation released:", row.checkoutSessionExpiresAt === null, "| open sessions:", await openSessions(customer));
  stripe.checkout.sessions.create = realCreate as never;
  await attempt("retry after create failure");
  console.log("  open sessions:", await openSessions(customer));

  await prisma.$disconnect();
}

main().catch((err) => {
  console.error("ERR", err instanceof Error ? err.message : err);
  process.exit(1);
});
