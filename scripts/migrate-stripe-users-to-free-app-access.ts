/**
 * Move specific live-Stripe members onto Basic Free *application* access while
 * preserving Stripe customer/subscription ids and payment history.
 *
 * Sets plan FREE + status TRIAL (365-day trial) and appAccessDetachedFromStripe=true
 * so webhooks/reconcile mirror billing fields but do not restore paid entitlements.
 *
 * Does NOT call the Stripe API.
 *
 * Usage:
 *   npx tsx scripts/migrate-stripe-users-to-free-app-access.ts
 *   npx tsx scripts/migrate-stripe-users-to-free-app-access.ts --execute
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PrismaClient,
  Role,
  SubscriptionPlan,
  SubscriptionProductFamily,
  SubscriptionStatus,
} from "@prisma/client";
import { DEFAULT_TRIAL_DAYS } from "../src/modules/user/subscriptions/subscriptionLifecycle";

const prisma = new PrismaClient();
const EXECUTE = process.argv.includes("--execute");

const TARGET_EMAILS = [
  "omar.dubois@demo.labunity.test",
  "karim.lambert@demo.labunity.test",
  "gangsn490@gmail.com",
  "premium.labs@gmail.com",
  "user.lab@gmail.com",
  "standerd.lab@gmail.com",
];

async function main() {
  const now = new Date();
  const rows = await prisma.subscription.findMany({
    where: { user: { email: { in: TARGET_EMAILS } } },
    include: { user: { select: { id: true, email: true, role: true } } },
  });

  const byEmail = new Map(rows.map((r) => [r.user.email, r]));
  const missing = TARGET_EMAILS.filter((e) => !byEmail.has(e));
  if (missing.length) {
    throw new Error(`Missing target users: ${missing.join(", ")}`);
  }

  const backup = rows.map((row) => ({
    id: row.id,
    userId: row.userId,
    email: row.user.email,
    role: row.user.role,
    before: {
      plan: row.plan,
      status: row.status,
      planCode: row.planCode,
      productFamily: row.productFamily,
      amount: row.amount,
      billingCycle: row.billingCycle,
      startDate: row.startDate,
      renewalDate: row.renewalDate,
      nextPayment: row.nextPayment,
      paymentMethod: row.paymentMethod,
      trialDaysLeft: row.trialDaysLeft,
      trialDaysTotal: row.trialDaysTotal,
      stripeCustomerId: row.stripeCustomerId,
      stripeSubscriptionId: row.stripeSubscriptionId,
      stripePriceId: row.stripePriceId,
      stripeCheckoutSessionId: row.stripeCheckoutSessionId,
      checkoutSessionExpiresAt: row.checkoutSessionExpiresAt,
      stripeStatus: row.stripeStatus,
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
      appAccessDetachedFromStripe: row.appAccessDetachedFromStripe,
    },
  }));

  const paymentsBefore = await prisma.payment.findMany({
    where: { user: { email: { in: TARGET_EMAILS } } },
    select: {
      id: true,
      userId: true,
      amount: true,
      status: true,
      stripeInvoiceId: true,
      stripeCustomerId: true,
    },
  });

  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const backupDir = join(process.cwd(), "scripts", "backups");
  mkdirSync(backupDir, { recursive: true });
  const backupPath = join(backupDir, `stripe-users-free-app-access-${stamp}.json`);
  writeFileSync(
    backupPath,
    JSON.stringify(
      {
        dryRun: !EXECUTE,
        at: now.toISOString(),
        defaultTrialDays: DEFAULT_TRIAL_DAYS,
        targetEmails: TARGET_EMAILS,
        backup,
        paymentsBefore,
      },
      null,
      2,
    ),
    "utf8",
  );

  const already = backup.filter(
    (b) =>
      b.before.plan === SubscriptionPlan.FREE &&
      b.before.status === SubscriptionStatus.TRIAL &&
      b.before.appAccessDetachedFromStripe === true &&
      b.before.stripeSubscriptionId,
  );
  const toMigrate = backup.filter((b) => !already.some((a) => a.id === b.id));

  console.log(
    JSON.stringify(
      {
        mode: EXECUTE ? "EXECUTE" : "DRY_RUN",
        backupPath,
        found: rows.length,
        toMigrate: toMigrate.map((t) => ({
          email: t.email,
          beforePlan: t.before.plan,
          beforeStatus: t.before.status,
          beforePlanCode: t.before.planCode,
          stripeSubscriptionId: t.before.stripeSubscriptionId,
        })),
        alreadyDetachedFree: already.map((a) => a.email),
        paymentCount: paymentsBefore.length,
      },
      null,
      2,
    ),
  );

  if (!EXECUTE) {
    console.log("\nDry-run only. Re-run with --execute to apply.");
    return;
  }

  for (const item of toMigrate) {
    if (item.role !== Role.USER) {
      throw new Error(`Refusing to migrate non-USER ${item.email} (${item.role})`);
    }
    if (!item.before.stripeSubscriptionId) {
      throw new Error(`Expected live Stripe id on ${item.email}`);
    }
  }

  let updated = 0;
  await prisma.$transaction(async (tx) => {
    for (const item of toMigrate) {
      await tx.subscription.update({
        where: { id: item.id },
        data: {
          plan: SubscriptionPlan.FREE,
          status: SubscriptionStatus.TRIAL,
          productFamily: SubscriptionProductFamily.MEMBER,
          planCode: null,
          amount: 0,
          billingCycle: null,
          startDate: now,
          // Keep Stripe period end visible for ops; trial access uses startDate + trialDaysTotal.
          renewalDate: item.before.renewalDate as Date | null,
          nextPayment: null,
          paymentMethod: null,
          trialDaysLeft: DEFAULT_TRIAL_DAYS,
          trialDaysTotal: DEFAULT_TRIAL_DAYS,
          checkoutSessionExpiresAt: null,
          stripeCheckoutSessionId: null,
          cancelAtPeriodEnd: false,
          appAccessDetachedFromStripe: true,
          // Preserve Stripe linkage exactly as audited.
          stripeCustomerId: item.before.stripeCustomerId as string | null,
          stripeSubscriptionId: item.before.stripeSubscriptionId as string | null,
          stripePriceId: item.before.stripePriceId as string | null,
          stripeStatus: item.before.stripeStatus as string | null,
        },
      });
      updated += 1;
    }
  });

  const after = await prisma.subscription.findMany({
    where: { user: { email: { in: TARGET_EMAILS } } },
    include: { user: { select: { email: true } } },
  });
  const paymentsAfter = await prisma.payment.count({
    where: { user: { email: { in: TARGET_EMAILS } } },
  });

  console.log(
    JSON.stringify(
      {
        updated,
        after: after.map((s) => ({
          email: s.user.email,
          plan: s.plan,
          status: s.status,
          planCode: s.planCode,
          amount: s.amount,
          trialDaysTotal: s.trialDaysTotal,
          appAccessDetachedFromStripe: s.appAccessDetachedFromStripe,
          stripeCustomerId: s.stripeCustomerId,
          stripeSubscriptionId: s.stripeSubscriptionId,
          stripeStatus: s.stripeStatus,
        })),
        paymentsBefore: paymentsBefore.length,
        paymentsAfter,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
