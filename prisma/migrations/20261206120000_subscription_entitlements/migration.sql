-- Subscription product families, plan codes, entitlement grants and billing audit trail.
-- Additive only: existing subscriptions, payments and webhook rows are preserved.

-- CreateEnum
CREATE TYPE "SubscriptionProductFamily" AS ENUM ('MEMBER', 'SUPPLIER');

-- CreateEnum
CREATE TYPE "EntitlementGrantKind" AS ENUM ('PROFESSIONAL_FREE', 'COMPLIMENTARY', 'SUPPLIER_GRANDFATHERED');

-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "planCode" TEXT,
ADD COLUMN     "productFamily" "SubscriptionProductFamily" NOT NULL DEFAULT 'MEMBER',
ADD COLUMN     "stripeStatus" TEXT;

-- AlterTable
ALTER TABLE "StripeWebhookEvent" ADD COLUMN     "lastAttemptAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "EntitlementGrant" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "EntitlementGrantKind" NOT NULL,
    "reason" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "grantedById" TEXT,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "revokeReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EntitlementGrant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingAuditLog" (
    "id" TEXT NOT NULL,
    "actorId" TEXT,
    "userId" TEXT,
    "action" TEXT NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EntitlementGrant_userId_kind_idx" ON "EntitlementGrant"("userId", "kind");

-- CreateIndex
CREATE INDEX "EntitlementGrant_kind_revokedAt_idx" ON "EntitlementGrant"("kind", "revokedAt");

-- CreateIndex
CREATE INDEX "BillingAuditLog_userId_createdAt_idx" ON "BillingAuditLog"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "BillingAuditLog_action_createdAt_idx" ON "BillingAuditLog"("action", "createdAt");

-- CreateIndex
CREATE INDEX "Subscription_productFamily_status_idx" ON "Subscription"("productFamily", "status");

-- CreateIndex
CREATE INDEX "StripeWebhookEvent_processingStatus_idx" ON "StripeWebhookEvent"("processingStatus");

-- AddForeignKey
ALTER TABLE "EntitlementGrant" ADD CONSTRAINT "EntitlementGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: legacy individual plans get their catalogue code.
UPDATE "Subscription" SET "planCode" = 'MEMBER_MONTHLY' WHERE "plan" = 'MONTHLY' AND "planCode" IS NULL;
UPDATE "Subscription" SET "planCode" = 'MEMBER_YEARLY' WHERE "plan" = 'YEARLY' AND "planCode" IS NULL;

-- Backfill: supplier accounts' unbilled rows belong to the supplier family. Rows linked to a
-- paid Stripe subscription keep MEMBER so an existing paid membership is not reinterpreted.
UPDATE "Subscription" s SET "productFamily" = 'SUPPLIER'
FROM "User" u
WHERE s."userId" = u."id" AND u."role" = 'SUPPLIER' AND s."stripeSubscriptionId" IS NULL;
