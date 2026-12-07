/**
 * H-D2 Checkout scenarios through the real API against Stripe TEST mode.
 *
 *   npx tsx scripts/stripe-testmode/checkout-scenarios.ts run [email]     C7, repeat click, C8, lapsed-but-open, C5 reuse
 *   npx tsx scripts/stripe-testmode/checkout-scenarios.ts c12 [email]     C12: tab A open, tab B started, tab A must be expired
 *   npx tsx scripts/stripe-testmode/checkout-scenarios.ts expiry [email]  C11 part 1: create a session, record expires_at
 *   npx tsx scripts/stripe-testmode/checkout-scenarios.ts check [email]   C11 part 2: after expires_at, read Stripe + local state
 *   npx tsx scripts/stripe-testmode/checkout-scenarios.ts probe           Stripe's real minimum expires_at
 */
import type Stripe from "stripe";
import { call, iso, login, prisma, row, runScript, short, stripe, type ApiResult } from "./lib";

const [, , command = "run", emailArg] = process.argv;
const subscribe = (token: string, planCode: string) => call(token, "POST", "/subscriptions/subscribe", { planCode });
const fmt = (r: ApiResult) =>
  `${r.status}${r.code ? ":" + r.code : ""}${r.data ? ":" + short(r.data.payment.sessionId) : ""}`;
const sessionsFor = async (customer: string, status?: Stripe.Checkout.Session.Status) =>
  (await stripe.checkout.sessions.list({ customer, limit: 100, ...(status ? { status } : {}) })).data;
const lapse = (id: string) =>
  prisma.subscription.update({ where: { id }, data: { checkoutSessionExpiresAt: new Date(Date.now() - 60_000) } });

async function run(email: string) {
  const token = await login(email);

  const parallel = await Promise.all(Array.from({ length: 6 }, () => subscribe(token, "MEMBER_MONTHLY")));
  let local = await row(email);
  console.log("C7 six parallel requests:", parallel.map(fmt).join(" | "));
  console.log(
    "C7 sessions in Stripe:",
    (await sessionsFor(local.stripeCustomerId!)).map((s) => `${short(s.id)}:${s.status}`).join(", "),
  );

  const repeat = await subscribe(token, "MEMBER_MONTHLY");
  console.log("repeat click:", fmt(repeat), "| same session:", repeat.data?.payment.sessionId === local.stripeCheckoutSessionId);
  const monthly = local.stripeCheckoutSessionId!;

  const yearly = await subscribe(token, "MEMBER_YEARLY");
  console.log("C8 switch to yearly:", fmt(yearly), "| monthly session now:", (await stripe.checkout.sessions.retrieve(monthly)).status);

  local = await row(email);
  const yearlyId = local.stripeCheckoutSessionId!;
  await lapse(local.id);
  const after = await subscribe(token, "MEMBER_YEARLY");
  console.log(
    "lapsed reservation, Stripe session still open:",
    fmt(after),
    "| old session now:",
    (await stripe.checkout.sessions.retrieve(yearlyId)).status,
  );

  // C5: Checkout cancelled on Stripe's page (no event is sent); the same session is offered again.
  const again = await subscribe(token, "MEMBER_YEARLY");
  console.log("C5 subscribe again within the window:", fmt(again), "| same session:", again.data?.payment.sessionId === after.data?.payment.sessionId);

  local = await row(email);
  const open = await sessionsFor(local.stripeCustomerId!, "open");
  console.log("open sessions now:", open.length, open.map((s) => short(s.id)).join(","), "| stored:", short(local.stripeCheckoutSessionId));
}

async function c12(email: string) {
  const token = await login(email);
  const a = await subscribe(token, "MEMBER_YEARLY");
  const tabA = await stripe.checkout.sessions.retrieve(a.data!.payment.sessionId);
  console.log("tab A:", short(tabA.id), tabA.status, tabA.metadata?.planCode);
  const b = await subscribe(token, "MEMBER_MONTHLY");
  console.log("tab B:", fmt(b));
  console.log("tab A after B:", (await stripe.checkout.sessions.retrieve(tabA.id)).status);
  console.log("tab A URL (open it to confirm Stripe refuses payment):", tabA.url);
}

async function expiry(email: string) {
  const token = await login(email);
  const r = await subscribe(token, "MEMBER_MONTHLY");
  const local = await row(email);
  const s = await stripe.checkout.sessions.retrieve(r.data!.payment.sessionId);
  console.log(
    JSON.stringify(
      {
        session: short(s.id),
        status: s.status,
        created: iso(s.created),
        expires_at: iso(s.expires_at),
        lifetimeMinutes: ((s.expires_at - s.created) / 60).toFixed(2),
        localReservation: local.checkoutSessionExpiresAt?.toISOString(),
        deltaMs: local.checkoutSessionExpiresAt!.getTime() - s.expires_at * 1000,
      },
      null,
      1,
    ),
  );
}

async function check(email: string) {
  const local = await row(email);
  const s = await stripe.checkout.sessions.retrieve(local.stripeCheckoutSessionId!);
  console.log("now:", new Date().toISOString(), "| session", short(s.id), "status:", s.status, "| expires_at:", iso(s.expires_at));
  const events = (await stripe.events.list({ type: "checkout.session.expired", limit: 50 })).data.filter(
    (e) => (e.data.object as { id: string }).id === s.id,
  );
  console.log("checkout.session.expired event in Stripe:", events.length ? `yes, created ${iso(events[0].created)}` : "not yet");
  console.log("local reservation:", local.checkoutSessionExpiresAt?.toISOString() ?? null);
  const token = await login(email);
  const retry = await subscribe(token, "MEMBER_MONTHLY");
  console.log("subscribe after expiry:", fmt(retry), "| new session differs:", retry.data?.payment.sessionId !== s.id);
}

async function probe() {
  const customer = (await stripe.customers.list({ limit: 1 })).data[0]?.id;
  for (const minutes of [29, 29.5, 30]) {
    try {
      const s = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer,
        line_items: [{ price: process.env.STRIPE_PRICE_MEMBER_BASIC_MONTHLY!, quantity: 1 }],
        success_url: "http://localhost:5173/probe",
        expires_at: Math.floor(Date.now() / 1000 + minutes * 60),
      });
      console.log(`${minutes} min: accepted (lifetime ${((s.expires_at - s.created) / 60).toFixed(2)} min)`);
      await stripe.checkout.sessions.expire(s.id);
    } catch (err) {
      console.log(`${minutes} min: rejected - ${(err as Error).message}`);
    }
  }
}

const commands: Record<string, (email: string) => Promise<void>> = { run, c12, expiry, check, probe };

runScript(async () => {
  const handler = commands[command];
  if (!handler) throw new Error(`unknown command ${command}`);
  await handler(emailArg ?? (command === "run" ? "jonas.martens@demo.labunity.test" : "lucas.janssens@demo.labunity.test"));
});
