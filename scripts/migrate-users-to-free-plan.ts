/**
 * Migrate eligible MEMBER users onto the platform Basic Free plan
 * (local Subscription: plan FREE + status TRIAL, same shape as signup).
 *
 * Safety:
 * - Does not call Stripe or cancel remote subscriptions.
 * - Skips ADMIN, SUPPLIER, and rows with a live Stripe subscription
 *   (ACTIVE / PAST_DUE / CANCELLED-with-period-end still linked).
 * - Does not touch User, Profile, Payment, grants, posts, etc.
 *
 * Usage:
 *   npx tsx scripts/migrate-users-to-free-plan.ts           # dry-run
 *   npx tsx scripts/migrate-users-to-free-plan.ts --execute # apply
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

type BackupRow = {
  id: string;
  userId: string;
  email: string;
  role: Role;
  before: Record<string, unknown>;
};

function isLiveStripeBilling(row: {
  stripeSubscriptionId: string | null;
  status: SubscriptionStatus;
  cancelAtPeriodEnd: boolean;
}) {
  if (!row.stripeSubscriptionId) return false;
  if (row.status === SubscriptionStatus.ACTIVE) return true;
  if (row.status === SubscriptionStatus.PAST_DUE) return true;
  if (row.status === SubscriptionStatus.CANCELLED && row.cancelAtPeriodEnd) return true;
  // TRIAL linked to Stripe is unusual; treat as live billing.
  if (row.status === SubscriptionStatus.TRIAL) return true;
  return false;
}

function freeTrialPatch(now: Date) {
  return {
    plan: SubscriptionPlan.FREE,
    status: SubscriptionStatus.TRIAL,
    productFamily: SubscriptionProductFamily.MEMBER,
    planCode: null as string | null,
    amount: 0,
    billingCycle: null as string | null,
    startDate: now,
    renewalDate: null as Date | null,
    nextPayment: null as Date | null,
    paymentMethod: null as string | null,
    trialDaysLeft: DEFAULT_TRIAL_DAYS,
    trialDaysTotal: DEFAULT_TRIAL_DAYS,
    // Clear local Stripe linkage only when we are migrating a non-live row
    // (e.g. EXPIRED leftover id). Never run against live Stripe rows.
    stripeCustomerId: null as string | null,
    stripeSubscriptionId: null as string | null,
    stripePriceId: null as string | null,
    stripeCheckoutSessionId: null as string | null,
    checkoutSessionExpiresAt: null as Date | null,
    stripeStatus: null as string | null,
    cancelAtPeriodEnd: false,
  };
}

async function main() {
  const now = new Date();
  const all = await prisma.subscription.findMany({
    include: { user: { select: { id: true, email: true, role: true } } },
  });

  const skipped: { reason: string; email: string; status: string; stripe: string | null }[] = [];
  const alreadyFree: string[] = [];
  const toMigrate: BackupRow[] = [];

  for (const row of all) {
    const email = row.user.email;
    if (row.user.role === Role.ADMIN) {
      skipped.push({
        reason: "ADMIN excluded",
        email,
        status: row.status,
        stripe: row.stripeSubscriptionId,
      });
      continue;
    }
    if (row.user.role === Role.SUPPLIER || row.productFamily === SubscriptionProductFamily.SUPPLIER) {
      skipped.push({
        reason: "SUPPLIER excluded",
        email,
        status: row.status,
        stripe: row.stripeSubscriptionId,
      });
      continue;
    }
    if (isLiveStripeBilling(row)) {
      skipped.push({
        reason: "Live Stripe subscription — conflict, not overwritten",
        email,
        status: row.status,
        stripe: row.stripeSubscriptionId,
      });
      continue;
    }
    if (
      row.plan === SubscriptionPlan.FREE &&
      row.status === SubscriptionStatus.TRIAL &&
      !row.stripeSubscriptionId
    ) {
      alreadyFree.push(email);
      continue;
    }

    toMigrate.push({
      id: row.id,
      userId: row.userId,
      email,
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
      },
    });
  }

  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const backupDir = join(process.cwd(), "scripts", "backups");
  mkdirSync(backupDir, { recursive: true });
  const backupPath = join(backupDir, `free-plan-migration-${stamp}.json`);
  writeFileSync(
    backupPath,
    JSON.stringify(
      {
        dryRun: !EXECUTE,
        at: now.toISOString(),
        defaultTrialDays: DEFAULT_TRIAL_DAYS,
        toMigrate,
        alreadyFree,
        skipped,
      },
      null,
      2,
    ),
    "utf8",
  );

  console.log(
    JSON.stringify(
      {
        mode: EXECUTE ? "EXECUTE" : "DRY_RUN",
        backupPath,
        totals: {
          subscriptionsInspected: all.length,
          toMigrate: toMigrate.length,
          alreadyFreeTrial: alreadyFree.length,
          skipped: skipped.length,
        },
        skippedByReason: skipped.reduce<Record<string, number>>((acc, s) => {
          acc[s.reason] = (acc[s.reason] ?? 0) + 1;
          return acc;
        }, {}),
        migrateEmails: toMigrate.map((m) => m.email),
        stripeConflicts: skipped.filter((s) => s.reason.startsWith("Live Stripe")),
      },
      null,
      2,
    ),
  );

  if (!EXECUTE) {
    console.log("\nDry-run only. Re-run with --execute to apply.");
    return;
  }

  const patch = freeTrialPatch(now);
  let updated = 0;

  await prisma.$transaction(async (tx) => {
    for (const item of toMigrate) {
      await tx.subscription.update({
        where: { id: item.id },
        data: patch,
      });
      updated += 1;
    }
  });

  const after = await prisma.subscription.groupBy({
    by: ["status", "plan"],
    _count: true,
  });
  const memberFreeTrial = await prisma.subscription.count({
    where: {
      plan: SubscriptionPlan.FREE,
      status: SubscriptionStatus.TRIAL,
      productFamily: SubscriptionProductFamily.MEMBER,
      user: { role: Role.USER },
    },
  });
  const stillStripeActive = await prisma.subscription.count({
    where: {
      stripeSubscriptionId: { not: null },
      status: SubscriptionStatus.ACTIVE,
    },
  });

  console.log(
    JSON.stringify(
      {
        updated,
        afterGroupBy: after,
        memberFreeTrial,
        stillStripeActive,
        paymentsUnchanged: await prisma.payment.count(),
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
