import { describe, expect, it, vi } from "vitest";

vi.mock("@/infrastructure/prisma", async () => ({
  prisma: (await import("./helpers/billingMocks")).prismaMock,
  onNotificationsCreated: vi.fn(),
}));

import {
  EntitlementGrantKind,
  ProfileType,
  Role,
  SubscriptionProductFamily,
  SubscriptionStatus,
  type Subscription,
} from "@prisma/client";
import {
  DEFAULT_POLICY_CONFIG,
  evaluateFeatureAccess,
  memberAccess,
  subscriptionAccess,
  summarizeEntitlements,
  type EntitlementSubject,
  type GrantSnapshot,
} from "@/modules/entitlements/entitlementPolicy";
import { FEATURES } from "@/modules/entitlements/featureCatalog";
import { normalizePolicyConfig, normalizePlanAvailability } from "@/modules/entitlements/entitlementSettings";
import { DAY, paidRow, subscriptionRow } from "./helpers/billingMocks";

const sub = (row: Record<string, unknown>) => row as unknown as Subscription;
const trial = () => sub(subscriptionRow());
const expiredTrial = () => sub(subscriptionRow({ startDate: new Date(Date.now() - 200 * DAY) }));
const paid = (overrides: Record<string, unknown> = {}) => sub(paidRow(overrides));

const grant = (kind: EntitlementGrantKind, overrides: Partial<GrantSnapshot> = {}): GrantSnapshot => ({
  kind,
  startsAt: new Date(Date.now() - DAY),
  expiresAt: null,
  revokedAt: null,
  ...overrides,
});

const enforce = { ...DEFAULT_POLICY_CONFIG, supplierPlanEnforcement: true };
const decide = (
  subject: EntitlementSubject,
  config = DEFAULT_POLICY_CONFIG,
  feature: (typeof FEATURES)[keyof typeof FEATURES] = FEATURES.FEED_READ,
) => evaluateFeatureAccess(subject, feature, config);

describe("members (Role.USER)", () => {
  it("allows an unexpired trial", () => {
    expect(decide({ role: Role.USER, subscription: trial() })).toEqual({ allowed: true, source: "TRIAL" });
  });

  it("allows an active paid plan", () => {
    expect(decide({ role: Role.USER, subscription: paid() })).toEqual({
      allowed: true,
      source: "SUBSCRIPTION",
    });
  });

  it("allows a cancelled plan until the paid period ends", () => {
    const active = paid({ status: SubscriptionStatus.CANCELLED, renewalDate: new Date(Date.now() + DAY) });
    const ended = paid({ status: SubscriptionStatus.CANCELLED, renewalDate: new Date(Date.now() - DAY) });
    expect(decide({ role: Role.USER, subscription: active }).allowed).toBe(true);
    expect(decide({ role: Role.USER, subscription: ended })).toEqual({
      allowed: false,
      code: "SUBSCRIPTION_REQUIRED",
    });
  });

  it.each([
    ["an expired trial", expiredTrial()],
    ["a past-due plan", paid({ status: SubscriptionStatus.PAST_DUE })],
    ["an expired plan", paid({ status: SubscriptionStatus.EXPIRED })],
    ["no subscription row", null],
  ])("denies %s with SUBSCRIPTION_REQUIRED", (_label, subscription) => {
    expect(decide({ role: Role.USER, subscription, grants: [] })).toEqual({
      allowed: false,
      code: "SUBSCRIPTION_REQUIRED",
    });
  });

  it("does not give member access from a supplier-family row", () => {
    const supplierRow = paid({ productFamily: SubscriptionProductFamily.SUPPLIER });
    expect(decide({ role: Role.USER, subscription: supplierRow }).allowed).toBe(false);
  });

  it("allows a complimentary grant without a subscription", () => {
    expect(
      decide({
        role: Role.USER,
        subscription: expiredTrial(),
        grants: [grant(EntitlementGrantKind.COMPLIMENTARY)],
      }),
    ).toEqual({ allowed: true, source: "COMPLIMENTARY_GRANT" });
  });

  it.each([
    ["revoked", { revokedAt: new Date() }],
    ["expired", { expiresAt: new Date(Date.now() - 1000) }],
    ["not yet started", { startsAt: new Date(Date.now() + DAY) }],
  ])("ignores a %s grant", (_label, overrides) => {
    expect(
      decide({
        role: Role.USER,
        subscription: null,
        grants: [grant(EntitlementGrantKind.COMPLIMENTARY, overrides)],
      }).allowed,
    ).toBe(false);
  });

  it("reports the plan tier of the stored subscription", () => {
    expect(subscriptionAccess(paid({ planCode: "MEMBER_PREMIUM_MONTHLY" }), SubscriptionProductFamily.MEMBER))
      .toEqual({ tier: "PREMIUM", source: "SUBSCRIPTION" });
    expect(subscriptionAccess(paid({ planCode: null, plan: "YEARLY" }), SubscriptionProductFamily.MEMBER))
      .toEqual({ tier: "BASIC", source: "SUBSCRIPTION" });
  });

  describe("member grandfathering", () => {
    const grandfathered = [grant(EntitlementGrantKind.MEMBER_GRANDFATHERED)];

    it("counts a paid Basic plan as Standard", () => {
      expect(memberAccess({ role: Role.USER, subscription: paid(), grants: grandfathered }))
        .toEqual({ tier: "STANDARD", source: "SUBSCRIPTION" });
      expect(memberAccess({ role: Role.USER, subscription: paid() }))
        .toEqual({ tier: "BASIC", source: "SUBSCRIPTION" });
    });

    it("never lifts a trial, a higher plan or a lapsed plan", () => {
      expect(memberAccess({ role: Role.USER, subscription: trial(), grants: grandfathered })?.tier).toBe("BASIC");
      expect(
        memberAccess({ role: Role.USER, subscription: paid({ planCode: "MEMBER_PREMIUM_MONTHLY" }), grants: grandfathered })?.tier,
      ).toBe("PREMIUM");
      expect(
        memberAccess({ role: Role.USER, subscription: paid({ status: SubscriptionStatus.EXPIRED }), grants: grandfathered }),
      ).toBeNull();
    });

    it("gives no access on its own", () => {
      expect(decide({ role: Role.USER, subscription: null, grants: grandfathered })).toEqual({
        allowed: false,
        code: "SUBSCRIPTION_REQUIRED",
      });
    });
  });
});

describe("professionals", () => {
  const config = { ...DEFAULT_POLICY_CONFIG, professionalFreeFeatures: [FEATURES.FEED_READ] };
  const professional = (grants: GrantSnapshot[], profileType: ProfileType = ProfileType.PROFESSIONAL) => ({
    role: Role.USER,
    profileType,
    subscription: expiredTrial(),
    grants,
  });

  it("gets the listed free features with an admin-issued grant", () => {
    expect(decide(professional([grant(EntitlementGrantKind.PROFESSIONAL_FREE)]), config)).toEqual({
      allowed: true,
      source: "PROFESSIONAL_GRANT",
    });
  });

  it("gets nothing from the profile type alone (it is self-declared)", () => {
    expect(decide(professional([]), config).allowed).toBe(false);
  });

  it("gets nothing while the free feature list is unconfirmed (empty)", () => {
    expect(decide(professional([grant(EntitlementGrantKind.PROFESSIONAL_FREE)])).allowed).toBe(false);
  });

  it("gets only the listed features", () => {
    expect(
      decide(professional([grant(EntitlementGrantKind.PROFESSIONAL_FREE)]), config, FEATURES.MARKETPLACE_SELL)
        .allowed,
    ).toBe(false);
  });

  it("loses free access when the profile is no longer PROFESSIONAL", () => {
    expect(
      decide(professional([grant(EntitlementGrantKind.PROFESSIONAL_FREE)], ProfileType.LABORATORY), config)
        .allowed,
    ).toBe(false);
  });

  it("loses free access when the grant is revoked", () => {
    expect(
      decide(professional([grant(EntitlementGrantKind.PROFESSIONAL_FREE, { revokedAt: new Date() })]), config)
        .allowed,
    ).toBe(false);
  });

  it("keeps a paid subscription's access regardless of grants", () => {
    expect(decide({ ...professional([]), subscription: paid() }, config).allowed).toBe(true);
  });
});

describe("suppliers", () => {
  it("keep the historical bypass while supplier plans are not enforced", () => {
    expect(decide({ role: Role.SUPPLIER, subscription: null })).toEqual({
      allowed: true,
      source: "SUPPLIER_ROLE",
    });
  });

  it("need a supplier plan once enforcement is on", () => {
    expect(decide({ role: Role.SUPPLIER, subscription: null, grants: [] }, enforce)).toEqual({
      allowed: false,
      code: "SUPPLIER_PLAN_REQUIRED",
    });
  });

  it("are not covered by a member trial or member plan", () => {
    expect(decide({ role: Role.SUPPLIER, subscription: trial(), grants: [] }, enforce).allowed).toBe(false);
    expect(decide({ role: Role.SUPPLIER, subscription: paid(), grants: [] }, enforce).allowed).toBe(false);
  });

  it("are allowed by an active supplier-family plan", () => {
    const supplierPlan = paid({ productFamily: SubscriptionProductFamily.SUPPLIER, planCode: null });
    expect(decide({ role: Role.SUPPLIER, subscription: supplierPlan, grants: [] }, enforce)).toEqual({
      allowed: true,
      source: "SUPPLIER_PLAN",
    });
  });

  it("are allowed while grandfathered", () => {
    expect(
      decide(
        { role: Role.SUPPLIER, subscription: null, grants: [grant(EntitlementGrantKind.SUPPLIER_GRANDFATHERED)] },
        enforce,
      ),
    ).toEqual({ allowed: true, source: "SUPPLIER_GRANDFATHERED" });
  });

  it("lose access when grandfathering expires", () => {
    const lapsed = grant(EntitlementGrantKind.SUPPLIER_GRANDFATHERED, {
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(decide({ role: Role.SUPPLIER, subscription: null, grants: [lapsed] }, enforce).allowed).toBe(false);
  });
});

describe("admins", () => {
  it("bypass every feature", () => {
    const decisions = summarizeEntitlements({ role: Role.ADMIN, subscription: null }, enforce);
    expect(Object.values(decisions).every((d) => d.allowed)).toBe(true);
  });
});

describe("policy settings", () => {
  it("drops unknown feature keys and defaults enforcement to off", () => {
    expect(normalizePolicyConfig({ professionalFreeFeatures: ["feed.read", "nope", "feed.read"] })).toEqual({
      professionalFreeFeatures: ["feed.read"],
      supplierPlanEnforcement: false,
    });
    expect(normalizePolicyConfig(null)).toEqual(DEFAULT_POLICY_CONFIG);
  });

  it("treats plans missing from the availability setting as enabled", () => {
    const availability = normalizePlanAvailability({ MEMBER_PREMIUM_MONTHLY: false });
    expect(availability.MEMBER_MONTHLY).toBe(true);
    expect(availability.MEMBER_PREMIUM_MONTHLY).toBe(false);
  });
});
