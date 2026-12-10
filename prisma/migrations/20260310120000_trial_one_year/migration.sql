-- One-year free period for new members (replaces 90-day trial default).
ALTER TABLE "Subscription" ALTER COLUMN "trialDaysTotal" SET DEFAULT 365;

-- Existing active trials keep access from their original start/registration date,
-- extended to a full year when they were still on the legacy 90-day total.
UPDATE "Subscription"
SET "trialDaysTotal" = 365,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "status" = 'TRIAL'
  AND "trialDaysTotal" < 365;
