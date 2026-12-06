-- Persist Stripe's scheduled cancellation so it survives statuses that hide it (PAST_DUE).
-- Additive only: existing rows default to false and are corrected by the next Stripe sync.

-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false;
