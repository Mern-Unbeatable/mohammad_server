import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Role } from "@prisma/client";
import { startTestApp, tokenFor } from "./helpers/httpApp";

vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test";
  process.env.STRIPE_PRICE_MEMBER_BASIC_MONTHLY = "price_m";
  process.env.STRIPE_PRICE_MEMBER_BASIC_YEARLY = "price_y";
  // Tier plans stay unconfigured whatever the local .env holds (dotenv never overrides a set variable).
  for (const tier of ["STANDARD", "PREMIUM"]) {
    for (const interval of ["MONTHLY", "YEARLY"]) process.env[`STRIPE_PRICE_MEMBER_${tier}_${interval}`] = "";
  }
});

vi.mock("@/infrastructure/prisma", async () => ({
  prisma: (await import("./helpers/billingMocks")).prismaMock,
  onNotificationsCreated: vi.fn(),
}));

import { billing, DAY, resetBilling, subscriptionRow } from "./helpers/billingMocks";
import { invalidateBillingSettings } from "@/modules/entitlements/entitlementSettings";

let app: Awaited<ReturnType<typeof startTestApp>>;

beforeAll(async () => {
  app = await startTestApp();
});
afterAll(() => app.close());
beforeEach(() => {
  resetBilling();
  invalidateBillingSettings();
});

const expireTrial = () => {
  billing.subscription = subscriptionRow({ startDate: new Date(Date.now() - 400 * DAY) });
};

const ID = "11111111-1111-4111-8111-111111111111";

describe("feature gates on routes", () => {
  it.each([
    ["GET", "/marketplace", "marketplace.browse"],
    ["POST", "/marketplace", "marketplace.sell"],
    ["GET", "/recruitment", "recruitment.browse"],
    ["POST", "/recruitment", "recruitment.post"],
    ["GET", "/search?q=pipette", "search.global"],
    ["POST", "/general", "general.publish"],
    ["POST", "/surplus", "surplus.publish"],
    ["POST", `/surplus/${ID}/enquire`, "surplus.contact"],
    ["DELETE", `/surplus/${ID}`, "surplus.publish"],
    ["DELETE", `/surplus/${ID}/permanent`, "surplus.publish"],
    ["POST", `/surplus/${ID}/save`, "surplus.contact"],
  ])("%s %s is denied to an expired USER (%s)", async (method, path, feature) => {
    expireTrial();

    const res = await app.request(method, path, {
      token: tokenFor("u1", Role.USER),
      body: method === "GET" ? undefined : {},
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error.code).toBe("FORBIDDEN");
    expect(body.error.details).toEqual({ code: "SUBSCRIPTION_REQUIRED", feature });
  });

  it.each([
    ["GET", "/feed"],
    ["POST", "/feed"],
    ["GET", "/messages"],
    ["GET", "/contacts"],
  ])("keeps community %s %s open to an expired USER", async (method, path) => {
    expireTrial();
    const res = await app.request(method, path, {
      token: tokenFor("u1", Role.USER),
      body: method === "GET" ? undefined : {},
    });
    expect(res.status).not.toBe(403);
  });

  it("lets a trial USER past the gate", async () => {
    const res = await app.request("GET", "/feed", { token: tokenFor("u1", Role.USER) });
    // The feed controller may fail on the mocked database, but never with the gate's 403.
    expect(res.status).not.toBe(403);
  });

  it.each([
    ["DELETE", `/surplus/${ID}`],
    ["DELETE", `/surplus/${ID}/permanent`],
    ["POST", `/surplus/${ID}/save`],
  ])("lets a trial USER past the surplus gate on %s %s", async (method, path) => {
    const res = await app.request(method, path, { token: tokenFor("u1", Role.USER) });
    expect(res.status).not.toBe(403);
  });

  it("keeps surplus browsing open to an expired USER", async () => {
    expireTrial();
    const res = await app.request("GET", "/surplus", { token: tokenFor("u1", Role.USER) });
    expect(res.status).not.toBe(403);
  });

  it("keeps public General reads open to guests", async () => {
    const res = await app.request("GET", "/general");
    expect(res.status).not.toBe(403);
    expect(res.status).not.toBe(401);
  });
});

describe("account billing endpoints stay open to an expired USER", () => {
  it("GET /subscriptions/me", async () => {
    expireTrial();
    const res = await app.request("GET", "/subscriptions/me", { token: tokenFor("u1", Role.USER) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ status: "EXPIRED", isActive: false });
  });

  it("GET /subscriptions/entitlements allows community features and denies paid ones", async () => {
    expireTrial();
    const res = await app.request("GET", "/subscriptions/entitlements", {
      token: tokenFor("u1", Role.USER),
    });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.subscription).toMatchObject({ status: "EXPIRED", isActive: false });
    const byKey = Object.fromEntries(
      data.features.map((f: { key: string; allowed: boolean; source?: string; code?: string }) => [f.key, f]),
    );
    for (const key of ["feed.read", "feed.participate", "contacts.manage", "messaging.use"]) {
      expect(byKey[key]).toMatchObject({ allowed: true, source: "COMMUNITY_BASE" });
    }
    for (const key of [
      "marketplace.browse",
      "recruitment.browse",
      "search.global",
      "general.publish",
      "surplus.publish",
    ]) {
      expect(byKey[key]).toMatchObject({ allowed: false, code: "SUBSCRIPTION_REQUIRED" });
    }
  });

  it("GET /subscriptions/plans keeps the legacy shape and adds the catalogue", async () => {
    const res = await app.request("GET", "/subscriptions/plans");
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.plans.map((p: { id: string }) => p.id)).toEqual(["monthly", "yearly"]);
    expect(data.plans[0]).toMatchObject({ price: 19.99, code: "MEMBER_MONTHLY" });
    // Plans without a configured Stripe Price are listed but not purchasable.
    const premium = data.catalogue.find((p: { code: string }) => p.code === "MEMBER_PREMIUM_MONTHLY");
    expect(premium).toMatchObject({ price: 39.99, available: false });
    expect(JSON.stringify(data)).not.toMatch(/price_m|sk_test/);
  });

  it("GET /subscriptions/plans publishes VAT, the feature matrix and no limits while they are off", async () => {
    const res = await app.request("GET", "/subscriptions/plans");
    const { data } = await res.json();

    const byCode = (code: string) => data.catalogue.find((p: { code: string }) => p.code === code);
    // Prices exclude 21% VAT, rounded per invoice line as Stripe Tax does.
    expect(byCode("MEMBER_MONTHLY")).toMatchObject({ tier: "BASIC", price: 19.99, vat: "EXCLUSIVE", vatRatePercent: 21, priceInclVat: 24.19 });
    expect(byCode("MEMBER_STANDARD_MONTHLY")).toMatchObject({ tier: "STANDARD", price: 29.99, vat: "EXCLUSIVE", priceInclVat: 36.29 });
    expect(byCode("MEMBER_PREMIUM_MONTHLY")).toMatchObject({ tier: "PREMIUM", price: 39.99, vat: "EXCLUSIVE", priceInclVat: 48.39 });
    // Yearly plans cost twelve monthly payments, also excluding VAT.
    expect(byCode("MEMBER_YEARLY")).toMatchObject({ tier: "BASIC", price: 239.88, vat: "EXCLUSIVE", priceInclVat: 290.25 });
    expect(byCode("MEMBER_STANDARD_YEARLY")).toMatchObject({ tier: "STANDARD", period: "year", price: 359.88, vat: "EXCLUSIVE", priceInclVat: 435.45 });
    expect(byCode("MEMBER_PREMIUM_YEARLY")).toMatchObject({ tier: "PREMIUM", period: "year", price: 479.88, vat: "EXCLUSIVE", priceInclVat: 580.65 });
    expect(data.tax).toEqual({ automatic: expect.any(Boolean), ratePercent: 21 });

    expect(data.featureMatrix).toHaveLength(14);
    expect(data.featureMatrix[0]).toEqual({ key: "feed.read", label: expect.any(String), minimumTier: "BASIC" });
    expect(data.usageLimits).toEqual({ enforced: false, period: "month", metrics: [] });
  });

  it("GET /subscriptions/plans publishes per-tier limits once an admin enforces them", async () => {
    billing.settings.set("subscription_usage_limits", {
      enforced: true,
      limits: { BASIC: { "marketplace.listings": 5 }, STANDARD: { "marketplace.listings": 20 } },
    });
    const { data } = await (await app.request("GET", "/subscriptions/plans")).json();

    const listings = data.usageLimits.metrics.find((m: { key: string }) => m.key === "marketplace.listings");
    expect(data.usageLimits.enforced).toBe(true);
    expect(listings.limits).toEqual({ BASIC: 5, STANDARD: 20, PREMIUM: null });
  });
});

describe("admin billing routes", () => {
  it("are admin-only", async () => {
    const res = await app.request("GET", "/admin/subscriptions/plans", {
      token: tokenFor("u1", Role.USER),
    });
    expect(res.status).toBe(403);
  });

  it("list plans with configuration state but no Price IDs", async () => {
    billing.user.role = Role.ADMIN;
    const res = await app.request("GET", "/admin/subscriptions/plans", {
      token: tokenFor("u1", Role.ADMIN),
    });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.find((p: { code: string }) => p.code === "MEMBER_MONTHLY")).toMatchObject({
      stripePriceConfigured: true,
      enabled: true,
      priceEnvKey: "STRIPE_PRICE_MEMBER_BASIC_MONTHLY",
    });
    expect(JSON.stringify(data)).not.toContain("price_m");
  });

  it("refuse to enforce supplier plans while none can be bought", async () => {
    billing.user.role = Role.ADMIN;
    const res = await app.request("PUT", "/admin/subscriptions/policy", {
      token: tokenFor("u1", Role.ADMIN),
      body: { supplierPlanEnforcement: true },
    });
    expect(res.status).toBe(409);
    expect((await res.json()).error.details).toMatchObject({ code: "SUPPLIER_PLANS_UNAVAILABLE" });
    expect(billing.settings.has("subscription_entitlement_policy")).toBe(false);
  });

  it("save the professional free-feature list with an audit entry", async () => {
    billing.user.role = Role.ADMIN;
    const res = await app.request("PUT", "/admin/subscriptions/policy", {
      token: tokenFor("u1", Role.ADMIN),
      body: { professionalFreeFeatures: ["feed.read"] },
    });
    expect(res.status).toBe(200);
    expect(billing.settings.get("subscription_entitlement_policy")).toEqual({
      professionalFreeFeatures: ["feed.read"],
      supplierPlanEnforcement: false,
    });
    expect(billing.audit).toEqual([expect.objectContaining({ action: "POLICY_CHANGED", actorId: "u1" })]);
  });

  it("disable a plan for new purchases with an audit entry", async () => {
    billing.user.role = Role.ADMIN;
    const res = await app.request("PATCH", "/admin/subscriptions/plans/MEMBER_YEARLY", {
      token: tokenFor("u1", Role.ADMIN),
      body: { enabled: false },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ code: "MEMBER_YEARLY", enabled: false, purchasable: false });
    expect(billing.audit[0]).toMatchObject({ action: "PLAN_AVAILABILITY_CHANGED" });
  });

  it("serve membership prices from the plan catalogue and refuse edits that would not change billing", async () => {
    billing.user.role = Role.ADMIN;
    // A value saved before the setting became read-only must not be shown as if it applied.
    billing.settings.set("subscription_pricing", { monthly: 9.99, yearly: 99 });

    const read = await app.request("GET", "/admin/settings/subscription_pricing", {
      token: tokenFor("u1", Role.ADMIN),
    });
    expect((await read.json()).data).toEqual({ monthly: 19.99, yearly: 239.88 });

    const write = await app.request("PUT", "/admin/settings/subscription_pricing", {
      token: tokenFor("u1", Role.ADMIN),
      body: { value: { monthly: 5, yearly: 50 } },
    });
    expect(write.status).toBe(400);
    expect((await write.json()).error.details).toMatchObject({ code: "SUBSCRIPTION_PRICING_READ_ONLY" });
    expect(billing.settings.get("subscription_pricing")).toEqual({ monthly: 9.99, yearly: 99 });
  });

  it("block billing keys on the generic settings endpoint", async () => {
    billing.user.role = Role.ADMIN;
    const res = await app.request("PUT", "/admin/settings/subscription_entitlement_policy", {
      token: tokenFor("u1", Role.ADMIN),
      body: { value: { supplierPlanEnforcement: true } },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.details).toMatchObject({ code: "RESERVED_SETTING_KEY" });
  });
});
