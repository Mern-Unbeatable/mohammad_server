import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const rows = await prisma.subscription.findMany({
    select: {
      id: true,
      userId: true,
      status: true,
      plan: true,
      planCode: true,
      productFamily: true,
      stripeSubscriptionId: true,
      stripeStatus: true,
      amount: true,
      trialDaysLeft: true,
      trialDaysTotal: true,
      startDate: true,
      renewalDate: true,
      cancelAtPeriodEnd: true,
      user: { select: { email: true, role: true } },
    },
    orderBy: [{ status: "asc" }, { plan: "asc" }],
  });

  const buckets: Record<string, typeof rows> = {
    skip_admin: [],
    skip_supplier: [],
    skip_stripe_active: [],
    already_free_trial: [],
    migrate_expired: [],
    migrate_cancelled_local: [],
    migrate_active_local_no_stripe: [],
    migrate_other: [],
  };

  for (const row of rows) {
    if (row.user.role === "ADMIN") {
      buckets.skip_admin.push(row);
      continue;
    }
    if (row.user.role === "SUPPLIER" || row.productFamily === "SUPPLIER") {
      buckets.skip_supplier.push(row);
      continue;
    }
    if (row.stripeSubscriptionId && ["ACTIVE", "PAST_DUE", "CANCELLED", "TRIAL"].includes(row.status)) {
      // Live or grace Stripe billing — do not overwrite locally.
      if (row.status === "ACTIVE" || row.status === "PAST_DUE" || (row.status === "CANCELLED" && row.cancelAtPeriodEnd)) {
        buckets.skip_stripe_active.push(row);
        continue;
      }
    }
    if (row.plan === "FREE" && row.status === "TRIAL" && !row.stripeSubscriptionId) {
      buckets.already_free_trial.push(row);
      continue;
    }
    if (row.status === "EXPIRED") {
      buckets.migrate_expired.push(row);
      continue;
    }
    if (row.status === "CANCELLED" && !row.stripeSubscriptionId) {
      buckets.migrate_cancelled_local.push(row);
      continue;
    }
    if (
      (row.status === "ACTIVE" || row.status === "CANCELLED") &&
      !row.stripeSubscriptionId
    ) {
      buckets.migrate_active_local_no_stripe.push(row);
      continue;
    }
    buckets.migrate_other.push(row);
  }

  const summary = Object.fromEntries(
    Object.entries(buckets).map(([k, v]) => [
      k,
      {
        count: v.length,
        sample: v.slice(0, 5).map((r) => ({
          email: r.user.email,
          role: r.user.role,
          status: r.status,
          plan: r.plan,
          planCode: r.planCode,
          stripe: r.stripeSubscriptionId,
          family: r.productFamily,
        })),
      },
    ]),
  );

  console.log(JSON.stringify(summary, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
