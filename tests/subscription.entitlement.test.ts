import { beforeEach, describe, expect, it, vi } from "vitest";
import { EntitlementGrantKind, ProfileType, Role, SubscriptionStatus } from "@prisma/client";

vi.mock("@/infrastructure/prisma", async () => ({
  prisma: (await import("./helpers/billingMocks")).prismaMock,
  onNotificationsCreated: vi.fn(),
}));

import { billing, DAY, paidRow, prismaMock, resetBilling, subscriptionRow } from "./helpers/billingMocks";
import { FEATURES, requireFeature } from "@/modules/entitlements";
import { invalidateBillingSettings } from "@/modules/entitlements/entitlementSettings";
import { AppError } from "@/shared/errors/AppError";

const feedGate = requireFeature(FEATURES.FEED_READ);
const marketplaceGate = requireFeature(FEATURES.MARKETPLACE_BROWSE);

const runGate = async (user: { id: string; role: Role } | undefined, gate = feedGate, req = { user }) => {
  const next = vi.fn();
  await gate(req as never, {} as never, next);
  return next;
};

const denial = (next: ReturnType<typeof vi.fn>) => {
  const err = next.mock.calls[0][0] as AppError;
  expect(err).toBeInstanceOf(AppError);
  return { status: err.statusCode, details: err.details, message: err.message };
};

const member = { id: "u1", role: Role.USER };
const supplier = { id: "u1", role: Role.SUPPLIER };

beforeEach(() => {
  resetBilling();
  invalidateBillingSettings();
});

describe("requireFeature", () => {
  it("rejects unauthenticated requests", async () => {
    expect(denial(await runGate(undefined)).status).toBe(401);
  });

  it("lets ADMIN through without reading a subscription", async () => {
    const next = await runGate({ id: "a1", role: Role.ADMIN });
    expect(next).toHaveBeenCalledWith();
    expect(prismaMock.subscription.findUnique).not.toHaveBeenCalled();
  });

  it("lets a SUPPLIER through while supplier plans are not enforced", async () => {
    billing.subscription = null;
    expect(await runGate(supplier)).toHaveBeenCalledWith();
  });

  it("allows a USER on an unexpired trial without loading grants", async () => {
    expect(await runGate(member)).toHaveBeenCalledWith();
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
  });

  it("allows a USER with an active paid plan", async () => {
    billing.subscription = paidRow();
    expect(await runGate(member)).toHaveBeenCalledWith();
  });

  it("allows community features for an expired trial", async () => {
    billing.subscription = subscriptionRow({ startDate: new Date(Date.now() - 400 * DAY) });
    expect(await runGate(member)).toHaveBeenCalledWith();
    expect(await runGate(member, requireFeature(FEATURES.FEED_PARTICIPATE))).toHaveBeenCalledWith();
    expect(await runGate(member, requireFeature(FEATURES.CONTACTS_MANAGE))).toHaveBeenCalledWith();
    expect(await runGate(member, requireFeature(FEATURES.MESSAGING_USE))).toHaveBeenCalledWith();
  });

  it("blocks paid features for an expired trial with SUBSCRIPTION_REQUIRED", async () => {
    billing.subscription = subscriptionRow({ startDate: new Date(Date.now() - 400 * DAY) });
    expect(denial(await runGate(member, marketplaceGate))).toEqual({
      status: 403,
      message: "An active subscription is required to access this feature",
      details: { code: "SUBSCRIPTION_REQUIRED", feature: "marketplace.browse" },
    });
  });

  it("blocks paid features for a PAST_DUE USER", async () => {
    billing.subscription = paidRow({ status: SubscriptionStatus.PAST_DUE });
    expect(await runGate(member)).toHaveBeenCalledWith();
    expect(denial(await runGate(member, marketplaceGate)).status).toBe(403);
  });

  it("blocks paid features for a USER with no subscription row", async () => {
    billing.subscription = null;
    expect(await runGate(member)).toHaveBeenCalledWith();
    expect(denial(await runGate(member, marketplaceGate)).status).toBe(403);
  });

  it("loads grants only after a paid-feature denial and honours a complimentary grant", async () => {
    billing.subscription = null;
    billing.grants = [
      { kind: EntitlementGrantKind.COMPLIMENTARY, startsAt: new Date(Date.now() - DAY), expiresAt: null, revokedAt: null },
    ];
    expect(await runGate(member, marketplaceGate)).toHaveBeenCalledWith();
    expect(prismaMock.user.findUnique).toHaveBeenCalledTimes(1);
  });

  it("ignores a client-chosen PROFESSIONAL profile without a grant for paid features", async () => {
    billing.subscription = null;
    billing.user.profileType = ProfileType.PROFESSIONAL;
    billing.settings.set("subscription_entitlement_policy", {
      professionalFreeFeatures: ["marketplace.browse"],
    });
    expect(denial(await runGate(member, marketplaceGate)).status).toBe(403);
  });

  it("gives a granted professional the features the admin policy lists", async () => {
    billing.subscription = null;
    billing.user.profileType = ProfileType.PROFESSIONAL;
    billing.grants = [
      { kind: EntitlementGrantKind.PROFESSIONAL_FREE, startsAt: new Date(Date.now() - DAY), expiresAt: null, revokedAt: null },
    ];
    billing.settings.set("subscription_entitlement_policy", {
      professionalFreeFeatures: ["marketplace.browse"],
    });

    expect(await runGate(member, marketplaceGate)).toHaveBeenCalledWith();
    expect(denial(await runGate(member, requireFeature(FEATURES.MARKETPLACE_SELL))).status).toBe(403);
  });

  it("requires a supplier plan once enforcement is switched on", async () => {
    billing.subscription = null;
    billing.settings.set("subscription_entitlement_policy", { supplierPlanEnforcement: true });
    expect(denial(await runGate(supplier))).toMatchObject({
      status: 403,
      details: { code: "SUPPLIER_PLAN_REQUIRED" },
    });
  });

  it("reads the subscription once per request across several gates", async () => {
    const req = { user: member };
    await runGate(member, feedGate, req);
    await runGate(member, requireFeature(FEATURES.FEED_PARTICIPATE), req);
    expect(prismaMock.subscription.findUnique).toHaveBeenCalledTimes(1);
  });
});
