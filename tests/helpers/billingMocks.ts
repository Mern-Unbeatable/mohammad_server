import { vi } from "vitest";
import type Stripe from "stripe";
import {
  ProfileType,
  Role,
  SubscriptionPlan,
  SubscriptionProductFamily,
  SubscriptionStatus,
} from "@prisma/client";

/**
 * In-memory stand-ins for Prisma (one account) and Stripe used by the billing
 * tests. Wire them up from a test file with:
 *
 *   vi.mock("@/infrastructure/prisma", async () => ({
 *     prisma: (await import("./helpers/billingMocks")).prismaMock,
 *     onNotificationsCreated: vi.fn(),
 *   }));
 *   vi.mock("@/modules/user/subscriptions/stripeClient", async (importOriginal) => {
 *     const { stripeMock } = await import("./helpers/billingMocks");
 *     return { ...(await importOriginal<object>()), getStripe: () => stripeMock };
 *   });
 *
 * Price ids used here: price_m, price_y, price_std, price_prem, price_std_y, price_prem_y.
 */

export const DAY = 86_400_000;
export const nowSeconds = () => Math.floor(Date.now() / 1000);

type Row = Record<string, any>;

export const PRICE_AMOUNTS: Record<string, number> = {
  price_m: 1999,
  price_y: 23988,
  price_std: 2999,
  price_prem: 3999,
  price_std_y: 35988,
  price_prem_y: 47988,
};

/** Billing interval of each fake price (anything not listed is monthly). */
export const PRICE_INTERVALS: Record<string, "month" | "year"> = {
  price_y: "year",
  price_std_y: "year",
  price_prem_y: "year",
};

let invoiceCounter = 0;

export const billing = {
  subscription: null as Row | null,
  user: {} as Row,
  grants: [] as Row[],
  /** Accounts returned by the supplier query used for grandfathering. */
  supplierIds: [] as string[],
  /** Other members' subscription rows, returned (filtered) by `subscription.findMany`. */
  memberRows: [] as Row[],
  settings: new Map<string, unknown>(),
  audit: [] as Row[],
};

/** Fake Stripe account state: subscriptions by id. */
export const stripeState = {
  subscriptions: new Map<string, Stripe.Subscription>(),
};

export function subscriptionRow(overrides: Row = {}): Row {
  return {
    id: "s1",
    userId: "u1",
    plan: SubscriptionPlan.FREE,
    planCode: null,
    productFamily: SubscriptionProductFamily.MEMBER,
    status: SubscriptionStatus.TRIAL,
    amount: 0,
    billingCycle: null,
    startDate: new Date(Date.now() - 5 * DAY),
    renewalDate: null,
    nextPayment: null,
    paymentMethod: null,
    trialDaysLeft: 85,
    trialDaysTotal: 365,
    stripeCustomerId: "cus_1",
    stripeSubscriptionId: null,
    stripePriceId: null,
    stripeStatus: null,
    cancelAtPeriodEnd: false,
    appAccessDetachedFromStripe: false,
    stripeCheckoutSessionId: null,
    checkoutSessionExpiresAt: null,
    createdAt: new Date(Date.now() - 5 * DAY),
    updatedAt: new Date(),
    ...overrides,
  };
}

/** A paid, Stripe-linked member subscription row. */
export function paidRow(overrides: Row = {}): Row {
  return subscriptionRow({
    plan: SubscriptionPlan.MONTHLY,
    planCode: "MEMBER_MONTHLY",
    status: SubscriptionStatus.ACTIVE,
    amount: 1999,
    billingCycle: "Monthly",
    renewalDate: new Date(Date.now() + 20 * DAY),
    trialDaysLeft: 0,
    stripeSubscriptionId: "sub_1",
    stripePriceId: "price_m",
    stripeStatus: "active",
    ...overrides,
  });
}

export function stripeSubscription(
  overrides: {
    id?: string;
    status?: Stripe.Subscription.Status;
    customer?: string;
    price?: string;
    metadata?: Record<string, string>;
    cancelAtPeriodEnd?: boolean;
    cancelAt?: number | null;
    endedAt?: number | null;
    canceledAt?: number | null;
    created?: number;
    periodEnd?: number;
  } = {},
): Stripe.Subscription {
  const price = overrides.price ?? "price_m";
  return {
    id: overrides.id ?? "sub_1",
    object: "subscription",
    status: overrides.status ?? "active",
    customer: overrides.customer ?? "cus_1",
    cancel_at_period_end: overrides.cancelAtPeriodEnd ?? false,
    cancel_at: overrides.cancelAt ?? null,
    canceled_at: overrides.canceledAt ?? null,
    ended_at: overrides.endedAt ?? null,
    created: overrides.created ?? nowSeconds() - 10 * 86_400,
    metadata: overrides.metadata ?? { userId: "u1" },
    pending_update: null,
    latest_invoice: null,
    items: {
      object: "list",
      data: [
        {
          id: "si_1",
          current_period_start: nowSeconds() - 10 * 86_400,
          current_period_end: overrides.periodEnd ?? nowSeconds() + 20 * 86_400,
          price: { id: price, unit_amount: PRICE_AMOUNTS[price] ?? null },
        },
      ],
    },
  } as unknown as Stripe.Subscription;
}

/** Store a subscription in the fake Stripe account and return it. */
export function putStripeSubscription(sub: Stripe.Subscription) {
  stripeState.subscriptions.set(sub.id, sub);
  return sub;
}

const missing = (what: string) =>
  Object.assign(new Error(`No such ${what}`), { code: "resource_missing" });

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, expected]) => {
    if (key === "OR") return (expected as Row[]).some((clause) => matches(row, clause));
    const actual = row[key];
    if (expected === null) return actual == null;
    if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime();
    if (typeof expected === "object") {
      if ("lte" in expected) return actual != null && actual <= expected.lte;
      if ("not" in expected) return actual !== expected.not;
      if ("in" in expected) return expected.in.includes(actual);
    }
    return actual === expected;
  });

const currentRow = (where: Row) =>
  billing.subscription && matches(billing.subscription, where) ? billing.subscription : null;

export const prismaMock: Row = {
  subscription: {
    findUnique: vi.fn(async ({ where }: { where: Row }) => {
      const row = currentRow(where);
      return row ? { ...row } : null;
    }),
    findFirst: vi.fn(async ({ where }: { where: Row }) => {
      const row = currentRow(where);
      return row ? { ...row } : null;
    }),
    update: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
      const row = currentRow(where);
      if (!row) throw new Error("Record to update not found");
      Object.assign(row, data, { updatedAt: new Date() });
      return { ...row };
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
      const row = currentRow(where);
      if (!row) return { count: 0 };
      Object.assign(row, data, { updatedAt: new Date() });
      return { count: 1 };
    }),
    groupBy: vi.fn(async () => []),
    // The `user` relation filter is not modelled: rows are assumed to belong to members.
    findMany: vi.fn(async ({ where }: { where: Row }) => {
      const { user: _user, ...own } = where;
      return billing.memberRows.filter((row) => matches(row, own)).map((row) => ({ ...row }));
    }),
  },
  user: {
    findUnique: vi.fn(async () => ({
      ...billing.user,
      subscription: billing.subscription ? { ...billing.subscription } : null,
      entitlementGrants: billing.grants.filter((grant) => !grant.revokedAt),
    })),
    findMany: vi.fn(async () => billing.supplierIds.map((id) => ({ id }))),
  },
  entitlementGrant: {
    findMany: vi.fn(async ({ where }: { where?: Row } = {}) =>
      billing.grants.filter((grant) => !where || matches(grant, where)).map((grant) => ({ ...grant })),
    ),
    findFirst: vi.fn(async ({ where }: { where: Row }) => {
      const grant = billing.grants.find((item) => matches(item, where));
      return grant ? { ...grant } : null;
    }),
    create: vi.fn(async ({ data }: { data: Row }) => {
      const grant = {
        id: `g${billing.grants.length + 1}`,
        startsAt: new Date(),
        expiresAt: null,
        revokedAt: null,
        revokedById: null,
        revokeReason: null,
        createdAt: new Date(),
        ...data,
      };
      billing.grants.push(grant);
      return { ...grant };
    }),
    createMany: vi.fn(async ({ data }: { data: Row[] }) => {
      for (const item of data) await prismaMock.entitlementGrant.create({ data: item });
      return { count: data.length };
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Row }) => {
      const grant = billing.grants.find((item) => item.id === where.id);
      if (!grant) throw new Error("Record to update not found");
      Object.assign(grant, data);
      return { ...grant };
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
      const hits = billing.grants.filter((item) => matches(item, where));
      hits.forEach((grant) => Object.assign(grant, data));
      return { count: hits.length };
    }),
  },
  appSetting: {
    findUnique: vi.fn(async ({ where }: { where: { key: string } }) =>
      billing.settings.has(where.key)
        ? { key: where.key, value: billing.settings.get(where.key) }
        : null,
    ),
    upsert: vi.fn(async ({ where, update }: { where: { key: string }; update: { value: unknown } }) => {
      billing.settings.set(where.key, update.value);
      return { key: where.key, value: update.value };
    }),
  },
  billingAuditLog: {
    create: vi.fn(async ({ data }: { data: Row }) => {
      billing.audit.push(data);
      return data;
    }),
  },
  $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prismaMock)),
};

export const stripeMock = {
  customers: {
    retrieve: vi.fn(async (id: string) => ({ id })),
    create: vi.fn(async () => ({ id: "cus_new" })),
  },
  checkout: {
    sessions: {
      create: vi.fn(async () => ({
        id: "cs_new",
        url: "https://checkout.stripe.test/cs_new",
        status: "open",
      })),
      retrieve: vi.fn(),
      expire: vi.fn(async () => ({})),
    },
  },
  subscriptions: {
    list: vi.fn(async ({ customer }: { customer: string }) => ({
      data: [...stripeState.subscriptions.values()].filter((sub) => sub.customer === customer),
    })),
    retrieve: vi.fn(async (id: string) => {
      const sub = stripeState.subscriptions.get(id);
      if (!sub) throw missing("subscription");
      return structuredClone(sub);
    }),
    update: vi.fn(async (id: string, params: Row) => {
      const sub = stripeState.subscriptions.get(id);
      if (!sub) throw missing("subscription");
      if (params.items) {
        const price = params.items[0].price as string;
        const before = sub.items.data[0].price;
        const intervalChanged = (PRICE_INTERVALS[before.id] ?? "month") !== (PRICE_INTERVALS[price] ?? "month");
        sub.items.data[0].price = { id: price, unit_amount: PRICE_AMOUNTS[price] ?? null } as never;
        // Stripe raises an invoice when the billing interval changes (whatever the proration
        // setting) or when the caller asks for `always_invoice`; otherwise the proration is
        // left on the next invoice. Amounts are a fixed fake: half of the old price is credited.
        if (intervalChanged || params.proration_behavior === "always_invoice") {
          const charge = (PRICE_AMOUNTS[price] ?? 0) - Math.round((PRICE_AMOUNTS[before.id] ?? 0) / 2);
          invoiceCounter += 1;
          const invoice = {
            id: `in_change_${invoiceCounter}`,
            amount_due: Math.max(0, charge),
            currency: "eur",
            ending_balance: charge < 0 ? charge : 0,
            hosted_invoice_url: `https://invoice.stripe.test/in_change_${invoiceCounter}`,
          };
          sub.latest_invoice = (params.expand?.includes("latest_invoice") ? invoice : invoice.id) as never;
        }
      }
      if ("cancel_at_period_end" in params) sub.cancel_at_period_end = params.cancel_at_period_end;
      if (params.cancel_at === "") sub.cancel_at = null;
      return structuredClone(sub);
    }),
  },
  billingPortal: {
    sessions: { create: vi.fn(async () => ({ url: "https://billing.stripe.test/session" })) },
  },
  webhooks: { constructEvent: vi.fn() },
};

/** Reset state between tests: one USER account on a fresh trial. */
export function resetBilling(
  options: { subscription?: Row | null; user?: Row } = {},
) {
  vi.clearAllMocks();
  billing.subscription = options.subscription === undefined ? subscriptionRow() : options.subscription;
  billing.user = {
    id: "u1",
    email: "u1@test.example",
    role: Role.USER,
    profileType: ProfileType.LABORATORY,
    status: "ACTIVE",
    profile: { firstName: "A", lastName: "B" },
    ...options.user,
  };
  billing.grants = [];
  billing.supplierIds = [];
  billing.memberRows = [];
  billing.settings.clear();
  billing.audit = [];
  stripeState.subscriptions.clear();
}
