-- CreateEnum
CREATE TYPE "SurplusListingKind" AS ENUM ('OFFERING', 'LOOKING_FOR');

-- CreateEnum
CREATE TYPE "SurplusPricingType" AS ENUM ('FREE', 'PAID');

-- CreateEnum
CREATE TYPE "SurplusListingStatus" AS ENUM ('ACTIVE', 'EXPIRED', 'FULFILLED', 'REMOVED');

-- AlterEnum
ALTER TYPE "ReportTargetType" ADD VALUE 'SURPLUS_LISTING';

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'SURPLUS_ENQUIRY';

-- CreateTable
CREATE TABLE "SurplusListing" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "kind" "SurplusListingKind" NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "quantity" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "pricingType" "SurplusPricingType" NOT NULL DEFAULT 'FREE',
    "price" INTEGER,
    "imageUrl" TEXT,
    "status" "SurplusListingStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SurplusListing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SavedSurplusListing" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SavedSurplusListing_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "Message" ADD COLUMN "surplusListingId" TEXT;

-- CreateIndex
CREATE INDEX "SurplusListing_status_expiresAt_idx" ON "SurplusListing"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "SurplusListing_kind_status_idx" ON "SurplusListing"("kind", "status");

-- CreateIndex
CREATE INDEX "SurplusListing_pricingType_status_idx" ON "SurplusListing"("pricingType", "status");

-- CreateIndex
CREATE INDEX "SurplusListing_ownerId_idx" ON "SurplusListing"("ownerId");

-- CreateIndex
CREATE INDEX "SurplusListing_createdAt_idx" ON "SurplusListing"("createdAt");

-- CreateIndex
CREATE INDEX "SavedSurplusListing_userId_idx" ON "SavedSurplusListing"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "SavedSurplusListing_userId_listingId_key" ON "SavedSurplusListing"("userId", "listingId");

-- CreateIndex
CREATE INDEX "Message_surplusListingId_idx" ON "Message"("surplusListingId");

-- AddForeignKey
ALTER TABLE "SurplusListing" ADD CONSTRAINT "SurplusListing_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedSurplusListing" ADD CONSTRAINT "SavedSurplusListing_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SavedSurplusListing" ADD CONSTRAINT "SavedSurplusListing_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "SurplusListing"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_surplusListingId_fkey" FOREIGN KEY ("surplusListingId") REFERENCES "SurplusListing"("id") ON DELETE SET NULL ON UPDATE CASCADE;
