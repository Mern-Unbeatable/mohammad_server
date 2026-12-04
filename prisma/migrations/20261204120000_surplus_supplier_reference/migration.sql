-- AlterTable
ALTER TABLE "SurplusListing" ADD COLUMN "supplierReference" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "SurplusListing_ownerId_supplierReference_key" ON "SurplusListing"("ownerId", "supplierReference");
