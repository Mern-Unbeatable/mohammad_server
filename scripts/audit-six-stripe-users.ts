import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const emails = [
  "omar.dubois@demo.labunity.test",
  "karim.lambert@demo.labunity.test",
  "gangsn490@gmail.com",
  "premium.labs@gmail.com",
  "user.lab@gmail.com",
  "standerd.lab@gmail.com",
];

async function main() {
  const rows = await prisma.subscription.findMany({
    where: { user: { email: { in: emails } } },
    include: { user: { select: { email: true, role: true } } },
  });
  const payments = await prisma.payment.findMany({
    where: { user: { email: { in: emails } } },
    select: {
      id: true,
      userId: true,
      amount: true,
      status: true,
      stripeInvoiceId: true,
      stripeCustomerId: true,
      createdAt: true,
      user: { select: { email: true } },
    },
  });
  console.log(
    JSON.stringify(
      {
        found: rows.length,
        rows: rows.map((s) => ({
          email: s.user.email,
          role: s.user.role,
          plan: s.plan,
          status: s.status,
          planCode: s.planCode,
          amount: s.amount,
          stripeCustomerId: s.stripeCustomerId,
          stripeSubscriptionId: s.stripeSubscriptionId,
          stripePriceId: s.stripePriceId,
          stripeStatus: s.stripeStatus,
          cancelAtPeriodEnd: s.cancelAtPeriodEnd,
          trialDaysLeft: s.trialDaysLeft,
          trialDaysTotal: s.trialDaysTotal,
          productFamily: s.productFamily,
          renewalDate: s.renewalDate,
        })),
        paymentCount: payments.length,
        payments: payments.map((p) => ({
          email: p.user.email,
          id: p.id,
          amount: p.amount,
          status: p.status,
          stripeInvoiceId: p.stripeInvoiceId,
          stripeCustomerId: p.stripeCustomerId,
        })),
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
