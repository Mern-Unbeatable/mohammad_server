-- Grant kind for Basic subscribers who joined before monthly usage limits started.
-- Additive only: no existing rows change.

-- AlterEnum
ALTER TYPE "EntitlementGrantKind" ADD VALUE 'MEMBER_GRANDFATHERED';
