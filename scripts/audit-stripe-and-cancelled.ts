import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const stripe = await prisma.subscription.findMany({
    where: { stripeSubscriptionId: { not: null } },
    select: {
      status: true,
      plan: true,
      planCode: true,
      stripeSubscriptionId: true,
      stripeStatus: true,
      user: { select: { email: true, role: true } },
    },
  });
  const cancelled = await prisma.subscription.findMany({
    where: { status: "CANCELLED" },
    select: {
      status: true,
      plan: true,
      stripeSubscriptionId: true,
      cancelAtPeriodEnd: true,
      renewalDate: true,
      user: { select: { email: true, role: true } },
    },
  });
  console.log(JSON.stringify({ stripeCount: stripe.length, stripe, cancelled }, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
