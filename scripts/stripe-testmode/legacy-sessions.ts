/**
 * Find membership Checkout sessions that are still open and were created
 * before the H-D2 fix (no aligned expires_at: lifetime longer than the
 * 32-minute reservation). Dry run by default; `--apply` expires them.
 *
 * Only subscription-mode sessions tagged metadata.kind = "subscription" are
 * touched. Paid or already-expired sessions are never changed, and nothing is
 * cancelled or refunded.
 *
 *   npx tsx scripts/stripe-testmode/legacy-sessions.ts            # report only
 *   npx tsx scripts/stripe-testmode/legacy-sessions.ts --apply    # expire them
 *
 * The key guard in lib.ts limits this copy to TEST mode. A production run
 * needs an explicitly approved copy without that guard.
 */
import type Stripe from "stripe";
import { iso, prisma, runScript, short, stripe } from "./lib";

const RESERVATION_SECONDS = 32 * 60;
const apply = process.argv.includes("--apply");

runScript(async () => {
  const open: Stripe.Checkout.Session[] = [];
  for await (const session of stripe.checkout.sessions.list({ status: "open", limit: 100 })) open.push(session);

  const membership = open.filter((s) => s.mode === "subscription" && s.metadata?.kind === "subscription");
  const legacy = membership.filter((s) => s.expires_at - s.created > RESERVATION_SECONDS + 60);
  const otherOpen = open.filter((s) => !membership.includes(s));

  console.log(
    `open sessions: ${open.length} | membership: ${membership.length} | pre-fix (long-lived): ${legacy.length} | other (ads/untagged): ${otherOpen.length}`,
  );

  const perCustomer = new Map<string, number>();
  for (const s of membership) {
    const customer = typeof s.customer === "string" ? s.customer : (s.customer?.id ?? "none");
    perCustomer.set(customer, (perCustomer.get(customer) ?? 0) + 1);
  }
  console.log(`customers with more than one open membership session: ${[...perCustomer.values()].filter((n) => n > 1).length}`);

  for (const s of legacy) {
    const userId = s.metadata?.userId;
    const local = userId ? await prisma.subscription.findUnique({ where: { userId } }) : null;
    console.log(
      `  ${short(s.id)} plan=${s.metadata?.planCode ?? s.metadata?.plan} created=${iso(s.created)} expires=${iso(s.expires_at)}`,
      `stored=${local?.stripeCheckoutSessionId === s.id} accountStatus=${local?.status ?? "unknown"}`,
    );
    if (apply) {
      try {
        await stripe.checkout.sessions.expire(s.id);
        console.log("    expired");
      } catch (err) {
        console.log("    not expired:", (err as Error).message);
      }
    }
  }
  for (const s of otherOpen) {
    console.log(`  other: ${short(s.id)} mode=${s.mode} kind=${s.metadata?.kind ?? "-"} expires=${iso(s.expires_at)}`);
  }
  if (!apply && legacy.length) console.log("Dry run: nothing changed. Re-run with --apply to expire the sessions listed above.");
});
