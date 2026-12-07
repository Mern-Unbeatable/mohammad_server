import { beforeEach, describe, expect, it, vi } from "vitest";
import { EntitlementGrantKind, Role, SubscriptionPlan, SubscriptionStatus } from "@prisma/client";

vi.hoisted(() => {
  process.env.STRIPE_PRICE_MEMBER_BASIC_MONTHLY = "price_m";
  process.env.STRIPE_PRICE_MEMBER_BASIC_YEARLY = "price_y";
  process.env.STRIPE_PRICE_MEMBER_STANDARD_MONTHLY = "price_std";
  process.env.STRIPE_PRICE_MEMBER_PREMIUM_MONTHLY = "price_prem";
  process.env.STRIPE_PRICE_MEMBER_STANDARD_YEARLY = "price_std_y";
  process.env.STRIPE_PRICE_MEMBER_PREMIUM_YEARLY = "price_prem_y";
});

const UPGRADE_PLANS = [
  "MEMBER_STANDARD_MONTHLY",
  "MEMBER_STANDARD_YEARLY",
  "MEMBER_PREMIUM_MONTHLY",
  "MEMBER_PREMIUM_YEARLY",
];
/** Availability that withdraws every plan above Basic except `keep`. */
const onlyOnSale = (...keep: string[]) =>
  Object.fromEntries(UPGRADE_PLANS.filter((code) => !keep.includes(code)).map((code) => [code, false]));

vi.mock("@/infrastructure/prisma", async () => ({
  prisma: (await import("./helpers/billingMocks")).prismaMock,
  onNotificationsCreated: vi.fn(),
}));

import {
  billing,
  DAY,
  paidRow,
  prismaMock,
  resetBilling,
  subscriptionRow,
} from "./helpers/billingMocks";
import { invalidateBillingSettings } from "@/modules/entitlements/entitlementSettings";
import { requireUsage, USAGE_METRICS, describeUsage } from "@/modules/entitlements";
import {
  APPROVED_USAGE_LIMITS,
  cappedTier,
  evaluateUsage,
  normalizeUsageConfig,
  usageLimitFor,
  usageWindow,
} from "@/modules/entitlements/usagePolicy";
import { USAGE_METRIC_CATALOG } from "@/modules/entitlements/usageCatalog";
import { adminSubscriptionsService } from "@/modules/admin/subscriptions/subscriptions.service";
import { updateUsageLimitsSchema } from "@/modules/admin/subscriptions/subscriptions.validators";
import { AppError } from "@/shared/errors/AppError";
import { FEATURES } from "@/modules/entitlements";

const SETTING = "subscription_usage_limits";

/** Per-model counters the usage service reads; each returns `counts[model]`. */
const counts: Record<string, number> = {};
for (const model of ["feedPost", "feedComment", "listing", "job", "jobApplication", "surplusListing", "generalPost"]) {
  prismaMock[model] = { count: vi.fn(async () => counts[model] ?? 0) };
}

const member = { id: "u1", role: Role.USER };
const feedPosts = requireUsage(USAGE_METRICS.FEED_POSTS);

const run = async (user: { id: string; role: Role } | undefined, gate = feedPosts) => {
  const next = vi.fn();
  await gate({ user } as never, {} as never, next);
  return next;
};

const denial = (next: ReturnType<typeof vi.fn>) => {
  const err = next.mock.calls[0][0] as AppError;
  expect(err).toBeInstanceOf(AppError);
  return { status: err.statusCode, details: err.details as Record<string, unknown>, message: err.message };
};

const enforce = (limits: unknown, enforced = true) => billing.settings.set(SETTING, { enforced, limits });

const active = (kind: EntitlementGrantKind) => ({
  kind,
  startsAt: new Date(Date.now() - DAY),
  expiresAt: null,
  revokedAt: null,
});

beforeEach(() => {
  resetBilling({ subscription: paidRow() });
  invalidateBillingSettings();
  for (const key of Object.keys(counts)) delete counts[key];
});

describe("usage policy (pure)", () => {
  it("is off by default and starts from the approved limits", () => {
    expect(normalizeUsageConfig(undefined)).toEqual({
      enforced: false,
      limits: APPROVED_USAGE_LIMITS,
      grandfatheredAt: null,
    });
    expect(normalizeUsageConfig({ limits: { BASIC: { "feed.posts": 5 } } }).enforced).toBe(false);
  });

  it("keeps the approved Basic and Standard limits, with Standard higher on every metric and Premium uncapped", () => {
    expect(APPROVED_USAGE_LIMITS).toEqual({
      BASIC: {
        "feed.posts": 30,
        "feed.comments": 150,
        "marketplace.listings": 5,
        "recruitment.jobs": 2,
        "recruitment.applications": 20,
        "surplus.listings": 5,
        "general.posts": 3,
      },
      STANDARD: {
        "feed.posts": 100,
        "feed.comments": 500,
        "marketplace.listings": 20,
        "recruitment.jobs": 10,
        "recruitment.applications": 60,
        "surplus.listings": 25,
        "general.posts": 15,
      },
    });
    for (const metric of USAGE_METRIC_CATALOG) {
      expect(APPROVED_USAGE_LIMITS.STANDARD![metric.key]!).toBeGreaterThan(APPROVED_USAGE_LIMITS.BASIC![metric.key]!);
    }
    expect(APPROVED_USAGE_LIMITS.PREMIUM).toBeUndefined();
  });

  it("uses saved limits as a whole once an admin has saved any, even none", () => {
    expect(normalizeUsageConfig({ enforced: true, limits: {} }).limits).toEqual({});
    expect(normalizeUsageConfig({ limits: { BASIC: { "feed.posts": 5 } } }).limits).toEqual({ BASIC: { "feed.posts": 5 } });
    expect(normalizeUsageConfig({ grandfatheredAt: "2026-12-06T00:00:00.000Z" }).grandfatheredAt).toBe(
      "2026-12-06T00:00:00.000Z",
    );
  });

  it("keeps only known tiers and metrics with a whole non-negative limit", () => {
    expect(
      normalizeUsageConfig({
        enforced: true,
        limits: {
          BASIC: { "feed.posts": 5, "feed.comments": -1, "nope.metric": 3, "job.posts": 1.5, "general.posts": 0 },
          GOLD: { "feed.posts": 9 },
          PREMIUM: { "feed.posts": "9" },
        },
      }),
    ).toEqual({ enforced: true, limits: { BASIC: { "feed.posts": 5, "general.posts": 0 } }, grandfatheredAt: null });
  });

  it("treats a missing tier or metric as unlimited and 0 as a hard stop", () => {
    const config = normalizeUsageConfig({ enforced: true, limits: { BASIC: { "feed.posts": 0 } } });
    expect(usageLimitFor(config, "BASIC", "feed.posts")).toBe(0);
    expect(usageLimitFor(config, "BASIC", "feed.comments")).toBeNull();
    expect(usageLimitFor(config, "PREMIUM", "feed.posts")).toBeNull();
  });

  it("counts a UTC calendar month and renews on the 1st", () => {
    const { start, resetsAt } = usageWindow(new Date("2026-12-31T23:59:59Z"));
    expect(start.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(resetsAt.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("allows while below the cap and refuses at it", () => {
    const resetsAt = new Date();
    expect(evaluateUsage("feed.posts", 3, 2, resetsAt)).toEqual({ allowed: true });
    expect(evaluateUsage("feed.posts", 3, 3, resetsAt)).toMatchObject({ allowed: false, limit: 3, used: 3 });
    expect(evaluateUsage("feed.posts", null, 999, resetsAt)).toEqual({ allowed: true });
  });

  it("caps only members with a live plan", () => {
    const complimentary = [active(EntitlementGrantKind.COMPLIMENTARY)];
    expect(cappedTier({ role: Role.USER, subscription: paidRow() as never })).toBe("BASIC");
    expect(cappedTier({ role: Role.USER, subscription: subscriptionRow() as never })).toBe("BASIC"); // trial
    expect(cappedTier({ role: Role.USER, subscription: paidRow() as never, grants: complimentary })).toBeNull();
    expect(cappedTier({ role: Role.ADMIN, subscription: null })).toBeNull();
    expect(cappedTier({ role: Role.SUPPLIER, subscription: null })).toBeNull();
    expect(cappedTier({ role: Role.USER, subscription: null })).toBeNull();
    expect(
      cappedTier({ role: Role.USER, subscription: paidRow({ status: SubscriptionStatus.PAST_DUE }) as never }),
    ).toBeNull();
  });

  it("caps a grandfathered Basic subscriber as Standard, but never a trial", () => {
    const grants = [active(EntitlementGrantKind.MEMBER_GRANDFATHERED)];
    expect(cappedTier({ role: Role.USER, subscription: paidRow() as never, grants })).toBe("STANDARD");
    expect(
      cappedTier({ role: Role.USER, subscription: paidRow({ planCode: "MEMBER_YEARLY", plan: SubscriptionPlan.YEARLY }) as never, grants }),
    ).toBe("STANDARD");
    expect(cappedTier({ role: Role.USER, subscription: subscriptionRow() as never, grants })).toBe("BASIC");
    expect(
      cappedTier({ role: Role.USER, subscription: paidRow({ planCode: "MEMBER_PREMIUM_MONTHLY" }) as never, grants }),
    ).toBe("PREMIUM");
    expect(
      cappedTier({
        role: Role.USER,
        subscription: paidRow() as never,
        grants: [{ ...active(EntitlementGrantKind.MEMBER_GRANDFATHERED), revokedAt: new Date() }],
      }),
    ).toBe("BASIC");
  });
});

describe("requireUsage", () => {
  it("rejects unauthenticated requests", async () => {
    expect(denial(await run(undefined)).status).toBe(401);
  });

  it("changes nothing by default: no caps, no counting", async () => {
    expect(await run(member)).toHaveBeenCalledWith();
    expect(prismaMock.feedPost.count).not.toHaveBeenCalled();
  });

  it("ignores prepared limits while enforcement is off", async () => {
    enforce({ BASIC: { "feed.posts": 0 } }, false);
    counts.feedPost = 50;
    expect(await run(member)).toHaveBeenCalledWith();
    expect(prismaMock.feedPost.count).not.toHaveBeenCalled();
  });

  it("allows use below the cap and counts this month's original posts only", async () => {
    enforce({ BASIC: { "feed.posts": 3 } });
    counts.feedPost = 2;
    expect(await run(member)).toHaveBeenCalledWith();
    const where = prismaMock.feedPost.count.mock.calls[0][0].where;
    expect(where).toMatchObject({ authorId: "u1", isRepost: false });
    expect(where.createdAt.gte.getUTCDate()).toBe(1);
    expect(where.createdAt.lt.getTime()).toBeGreaterThan(Date.now());
  });

  it("refuses at the cap with the USAGE_LIMIT_REACHED contract", async () => {
    enforce({ BASIC: { "feed.posts": 3 } });
    counts.feedPost = 3;
    const result = denial(await run(member));
    expect(result.status).toBe(403);
    expect(result.details).toMatchObject({
      code: "USAGE_LIMIT_REACHED",
      metric: "feed.posts",
      feature: FEATURES.FEED_PARTICIPATE,
      limit: 3,
      used: 3,
    });
    expect(typeof result.details.resetsAt).toBe("string");
    expect(result.message).toContain("monthly limit (3)");
  });

  it("treats a 0 cap as no allowance", async () => {
    enforce({ BASIC: { "feed.posts": 0 } });
    expect(denial(await run(member)).details).toMatchObject({ limit: 0, used: 0 });
  });

  it("applies the cap of the member's own tier only", async () => {
    enforce({ BASIC: { "feed.posts": 1 }, STANDARD: { "feed.posts": 10 } });
    billing.subscription = paidRow({ planCode: "MEMBER_STANDARD_MONTHLY", stripePriceId: "price_std" });
    counts.feedPost = 5;
    expect(await run(member)).toHaveBeenCalledWith();
    billing.subscription = paidRow();
    expect(denial(await run(member)).status).toBe(403);
  });

  it("does not count when the tier has no cap on the metric", async () => {
    enforce({ BASIC: { "feed.comments": 1 } });
    expect(await run(member)).toHaveBeenCalledWith();
    expect(prismaMock.feedPost.count).not.toHaveBeenCalled();
  });

  it("caps a trial member as the Basic tier", async () => {
    enforce({ BASIC: { "feed.posts": 1 } });
    billing.subscription = subscriptionRow();
    counts.feedPost = 1;
    expect(denial(await run(member)).status).toBe(403);
  });

  it.each([
    ["an admin", { id: "a1", role: Role.ADMIN }],
    ["a supplier", { id: "u1", role: Role.SUPPLIER }],
  ])("never caps %s", async (_label, user) => {
    enforce({ BASIC: { "feed.posts": 0 } });
    counts.feedPost = 99;
    expect(await run(user)).toHaveBeenCalledWith();
    expect(prismaMock.feedPost.count).not.toHaveBeenCalled();
  });

  it("exempts a member with an active complimentary grant, reading grants only when a cap exists", async () => {
    enforce({ BASIC: { "feed.posts": 0 } });
    billing.grants = [
      { kind: EntitlementGrantKind.COMPLIMENTARY, startsAt: new Date(Date.now() - DAY), expiresAt: null, revokedAt: null },
    ];
    expect(await run(member)).toHaveBeenCalledWith();
    expect(prismaMock.feedPost.count).not.toHaveBeenCalled();
    expect(prismaMock.user.findUnique).toHaveBeenCalledTimes(1);
  });

  it("does not read grants when no cap applies to the action", async () => {
    enforce({ BASIC: { "feed.comments": 1 } });
    await run(member);
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
  });

  it("holds a grandfathered Basic subscriber to the Standard cap", async () => {
    enforce(APPROVED_USAGE_LIMITS);
    billing.grants = [active(EntitlementGrantKind.MEMBER_GRANDFATHERED)];
    counts.feedPost = 30;
    expect(await run(member)).toHaveBeenCalledWith();
    counts.feedPost = 100;
    expect(denial(await run(member)).details).toMatchObject({ code: "USAGE_LIMIT_REACHED", limit: 100, used: 100 });
  });

  it("applies the Standard cap to a grandfathered subscriber even when Basic has no cap on the action", async () => {
    enforce({ STANDARD: { "feed.posts": 2 } });
    billing.grants = [active(EntitlementGrantKind.MEMBER_GRANDFATHERED)];
    counts.feedPost = 2;
    expect(denial(await run(member)).details).toMatchObject({ limit: 2 });
  });

  it("enforces the approved Basic and Standard limits", async () => {
    enforce(APPROVED_USAGE_LIMITS);
    counts.listing = 5;
    const listings = requireUsage(USAGE_METRICS.MARKETPLACE_LISTINGS);
    expect(denial(await run(member, listings)).details).toMatchObject({ limit: 5, used: 5 });
    billing.subscription = paidRow({ planCode: "MEMBER_STANDARD_MONTHLY", stripePriceId: "price_std" });
    expect(await run(member, listings)).toHaveBeenCalledWith();
    counts.listing = 20;
    expect(denial(await run(member, listings)).details).toMatchObject({ limit: 20 });
  });

  it("meters each creating action against its own table", async () => {
    enforce({
      BASIC: {
        "marketplace.listings": 1,
        "recruitment.jobs": 1,
        "recruitment.applications": 1,
        "surplus.listings": 1,
        "general.posts": 1,
        "feed.comments": 1,
      },
    });
    const tables: [string, string][] = [
      [USAGE_METRICS.MARKETPLACE_LISTINGS, "listing"],
      [USAGE_METRICS.RECRUITMENT_JOBS, "job"],
      [USAGE_METRICS.RECRUITMENT_APPLICATIONS, "jobApplication"],
      [USAGE_METRICS.SURPLUS_LISTINGS, "surplusListing"],
      [USAGE_METRICS.GENERAL_POSTS, "generalPost"],
      [USAGE_METRICS.FEED_COMMENTS, "feedComment"],
    ];
    for (const [metric, model] of tables) {
      counts[model] = 1;
      expect(denial(await run(member, requireUsage(metric as never))).details.metric).toBe(metric);
      expect(prismaMock[model].count).toHaveBeenCalled();
    }
  });
});

describe("describeUsage", () => {
  it("reports nothing while enforcement is off", async () => {
    expect(await describeUsage(member)).toEqual({ enforced: false, period: "month", tier: null, resetsAt: null, metrics: [] });
    expect(prismaMock.feedPost.count).not.toHaveBeenCalled();
  });

  it("lists every metric with limit, use and remaining when enforced", async () => {
    enforce({ BASIC: { "feed.posts": 5 } });
    counts.feedPost = 2;
    const usage = await describeUsage(member);
    expect(usage.enforced).toBe(true);
    expect(usage.tier).toBe("BASIC");
    expect(usage.metrics).toHaveLength(USAGE_METRIC_CATALOG.length);
    expect(usage.metrics.find((m) => m.key === "feed.posts")).toMatchObject({ limit: 5, used: 2, remaining: 3 });
    expect(usage.metrics.find((m) => m.key === "feed.comments")).toMatchObject({ limit: null, used: null, remaining: null });
  });

  it("reports the Standard tier and limits for a grandfathered Basic subscriber", async () => {
    enforce(APPROVED_USAGE_LIMITS);
    billing.grants = [active(EntitlementGrantKind.MEMBER_GRANDFATHERED)];
    const usage = await describeUsage(member);
    expect(usage.tier).toBe("STANDARD");
    expect(usage.metrics.find((m) => m.key === "general.posts")).toMatchObject({ limit: 15 });
  });

  it("reports nothing for exempt accounts", async () => {
    enforce({ BASIC: { "feed.posts": 5 } });
    expect((await describeUsage({ id: "u1", role: Role.SUPPLIER })).metrics).toEqual([]);
  });
});

describe("admin usage limits", () => {
  const startEmpty = () => billing.settings.set(SETTING, { enforced: false, limits: {} });

  it("starts off, with the approved limits ready and an upgrade plan on sale", async () => {
    expect(await adminSubscriptionsService.getUsageLimits()).toMatchObject({
      enforced: false,
      limits: APPROVED_USAGE_LIMITS,
      grandfatheredAt: null,
      upgradePlanAvailable: true,
      period: "month",
    });
  });

  it("merges caps per tier and metric, removes a cap with null, and audits the change", async () => {
    startEmpty();
    await adminSubscriptionsService.updateUsageLimits({ limits: { BASIC: { "feed.posts": 5, "feed.comments": 20 } } }, "admin1");
    const after = await adminSubscriptionsService.updateUsageLimits(
      { limits: { BASIC: { "feed.comments": null }, STANDARD: { "feed.posts": 50 } } },
      "admin1",
    );
    expect(after.limits).toEqual({ BASIC: { "feed.posts": 5 }, STANDARD: { "feed.posts": 50 } });
    expect(after.enforced).toBe(false);
    expect(billing.audit.at(-1)).toMatchObject({ action: "POLICY_CHANGED", actorId: "admin1" });
  });

  it("drops a tier whose last cap was removed", async () => {
    startEmpty();
    await adminSubscriptionsService.updateUsageLimits({ limits: { PREMIUM: { "feed.posts": 9 } } }, "admin1");
    expect((await adminSubscriptionsService.updateUsageLimits({ limits: { PREMIUM: { "feed.posts": null } } }, "admin1")).limits).toEqual({});
  });

  it("switches enforcement on and off without touching the caps", async () => {
    startEmpty();
    await adminSubscriptionsService.updateUsageLimits({ limits: { BASIC: { "feed.posts": 5 } } }, "admin1");
    expect((await adminSubscriptionsService.updateUsageLimits({ enforced: true }, "admin1")).enforced).toBe(true);
    const off = await adminSubscriptionsService.updateUsageLimits({ enforced: false }, "admin1");
    expect(off).toMatchObject({ enforced: false, limits: { BASIC: { "feed.posts": 5 } } });
  });

  it("takes effect for the next gated request", async () => {
    await adminSubscriptionsService.updateUsageLimits({ enforced: true, limits: { BASIC: { "feed.posts": 1 } } }, "admin1");
    counts.feedPost = 1;
    expect(denial(await run(member)).details.code).toBe("USAGE_LIMIT_REACHED");
  });

  describe("switching on", () => {
    const AVAILABILITY = "subscription_plan_availability";
    const withdrawUpgrades = () => billing.settings.set(AVAILABILITY, onlyOnSale());
    const conflictCode = async (promise: Promise<unknown>) => {
      const err = (await promise.catch((e) => e)) as AppError;
      expect(err).toBeInstanceOf(AppError);
      expect(err.statusCode).toBe(409);
      return (err.details as { code?: string }).code;
    };

    it("is refused while no plan above Basic is on sale, and nothing is saved", async () => {
      withdrawUpgrades();
      expect(await conflictCode(adminSubscriptionsService.updateUsageLimits({ enforced: true }, "admin1"))).toBe(
        "UPGRADE_PLAN_UNAVAILABLE",
      );
      expect(billing.settings.has(SETTING)).toBe(false);
      expect(billing.grants).toHaveLength(0);
      expect((await adminSubscriptionsService.getUsageLimits()).upgradePlanAvailable).toBe(false);
    });

    it("is allowed with only Premium on sale", async () => {
      billing.settings.set(AVAILABILITY, onlyOnSale("MEMBER_PREMIUM_MONTHLY"));
      expect((await adminSubscriptionsService.updateUsageLimits({ enforced: true }, "admin1")).enforced).toBe(true);
    });

    it("still lets limits be prepared, and switched off, without an upgrade plan", async () => {
      withdrawUpgrades();
      const saved = await adminSubscriptionsService.updateUsageLimits({ limits: { BASIC: { "feed.posts": 7 } } }, "admin1");
      expect(saved.limits.BASIC?.["feed.posts"]).toBe(7);
      expect((await adminSubscriptionsService.updateUsageLimits({ enforced: false }, "admin1")).enforced).toBe(false);
    });

    it("grandfathers every billed Basic subscriber the first time, and only them", async () => {
      billing.memberRows = [
        paidRow({ userId: "basic-active" }),
        paidRow({ userId: "basic-yearly-cancelling", planCode: "MEMBER_YEARLY", plan: SubscriptionPlan.YEARLY, status: SubscriptionStatus.CANCELLED }),
        paidRow({ userId: "basic-past-due", status: SubscriptionStatus.PAST_DUE }),
        paidRow({ userId: "basic-legacy", planCode: null }),
        paidRow({ userId: "standard", planCode: "MEMBER_STANDARD_MONTHLY", stripePriceId: "price_std" }),
        paidRow({ userId: "basic-expired", status: SubscriptionStatus.EXPIRED }),
        subscriptionRow({ userId: "trial" }),
        paidRow({ userId: "already" }),
      ];
      billing.grants = [{ id: "g0", userId: "already", ...active(EntitlementGrantKind.MEMBER_GRANDFATHERED) }];

      const result = await adminSubscriptionsService.updateUsageLimits({ enforced: true }, "admin1");

      expect(result.grandfathered).toBe(4);
      expect(result.grandfatheredAt).toEqual(expect.any(String));
      const granted = billing.grants.filter((g) => g.id !== "g0");
      expect(granted.map((g) => g.userId).sort()).toEqual(
        ["basic-active", "basic-legacy", "basic-past-due", "basic-yearly-cancelling"],
      );
      expect(granted.every((g) => g.kind === EntitlementGrantKind.MEMBER_GRANDFATHERED && g.grantedById === "admin1")).toBe(true);
      expect(billing.audit.find((entry) => entry.action === "MEMBERS_GRANDFATHERED")).toMatchObject({
        actorId: "admin1",
        details: { count: 4 },
      });
    });

    it("never grandfathers again after limits were switched off and on", async () => {
      billing.memberRows = [paidRow({ userId: "early" })];
      await adminSubscriptionsService.updateUsageLimits({ enforced: true }, "admin1");
      await adminSubscriptionsService.updateUsageLimits({ enforced: false }, "admin1");
      billing.memberRows.push(paidRow({ userId: "late" }));

      const again = await adminSubscriptionsService.updateUsageLimits({ enforced: true }, "admin1");

      expect(again.grandfathered).toBe(0);
      expect(billing.grants.map((g) => g.userId)).toEqual(["early"]);
    });
  });

  describe("withdrawing plans while limits are on", () => {
    it("refuses to withdraw the last plan above Basic", async () => {
      billing.settings.set("subscription_plan_availability", onlyOnSale("MEMBER_STANDARD_MONTHLY"));
      await adminSubscriptionsService.updateUsageLimits({ enforced: true }, "admin1");
      const err = (await adminSubscriptionsService
        .setPlanAvailability("MEMBER_STANDARD_MONTHLY", false, "admin1")
        .catch((e) => e)) as AppError;
      expect(err.statusCode).toBe(409);
      expect((err.details as { code: string }).code).toBe("UPGRADE_PLAN_UNAVAILABLE");
    });

    it("allows it while another upgrade plan stays on sale, or once limits are off", async () => {
      await adminSubscriptionsService.updateUsageLimits({ enforced: true }, "admin1");
      expect((await adminSubscriptionsService.setPlanAvailability("MEMBER_PREMIUM_MONTHLY", false, "admin1")).enabled).toBe(false);
      await adminSubscriptionsService.updateUsageLimits({ enforced: false }, "admin1");
      expect((await adminSubscriptionsService.setPlanAvailability("MEMBER_STANDARD_MONTHLY", false, "admin1")).enabled).toBe(false);
    });
  });

  it.each([
    ["an unknown metric", { limits: { BASIC: { "chat.messages": 5 } } }],
    ["an unknown tier", { limits: { GOLD: { "feed.posts": 5 } } }],
    ["a negative cap", { limits: { BASIC: { "feed.posts": -1 } } }],
    ["a fractional cap", { limits: { BASIC: { "feed.posts": 1.5 } } }],
    ["a cap above the maximum", { limits: { BASIC: { "feed.posts": 1_000_001 } } }],
    ["an empty update", {}],
    ["an unexpected field", { enforced: true, extra: 1 }],
  ])("rejects %s", (_label, body) => {
    expect(updateUsageLimitsSchema.safeParse(body).success).toBe(false);
  });
});
