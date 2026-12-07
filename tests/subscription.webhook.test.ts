import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  process.env.STRIPE_SECRET_KEY = "sk_test";
  process.env.STRIPE_PRICE_MEMBER_BASIC_MONTHLY = "price_m";
  process.env.STRIPE_PRICE_MEMBER_BASIC_YEARLY = "price_y";
});

const { prismaMock, stripeMock, event } = vi.hoisted(() => {
  const event = {
    id: "evt_1",
    type: "customer.updated", // unhandled → no-op branch
    created: 1_700_000_000,
    data: { object: {} as Record<string, unknown> },
  };
  return {
    event,
    prismaMock: {
      stripeWebhookEvent: {
        findUnique: vi.fn(),
        create: vi.fn(async () => ({})),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    },
    stripeMock: {
      webhooks: { constructEvent: vi.fn(() => event) },
      subscriptions: { retrieve: vi.fn() },
    },
  };
});

vi.mock("@/infrastructure/prisma", () => ({
  prisma: prismaMock,
  onNotificationsCreated: vi.fn(),
}));
vi.mock("@/modules/user/subscriptions/stripeClient", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getStripe: () => stripeMock,
}));

import { subscriptionsService } from "@/modules/user/subscriptions/subscriptions.service";

const raw = Buffer.from("{}");

const statusUpdates = () =>
  prismaMock.stripeWebhookEvent.update.mock.calls.map(
    ([args]) => (args as { data: { processingStatus: string } }).data.processingStatus,
  );

beforeEach(() => {
  event.type = "customer.updated";
  event.data.object = {};
  stripeMock.webhooks.constructEvent.mockReturnValue(event);
});
afterEach(() => vi.clearAllMocks());

describe("handleStripeWebhook — signature", () => {
  it("rejects a missing signature before touching the ledger", async () => {
    await expect(subscriptionsService.handleStripeWebhook(raw, undefined)).rejects.toThrow();
    expect(prismaMock.stripeWebhookEvent.findUnique).not.toHaveBeenCalled();
  });

  it("rejects an invalid signature before touching the ledger", async () => {
    stripeMock.webhooks.constructEvent.mockImplementationOnce(() => {
      throw new Error("bad signature");
    });
    await expect(subscriptionsService.handleStripeWebhook(raw, "sig")).rejects.toThrow(
      "Invalid Stripe webhook signature",
    );
    expect(prismaMock.stripeWebhookEvent.create).not.toHaveBeenCalled();
  });

  it("verifies against the configured webhook secret", async () => {
    prismaMock.stripeWebhookEvent.findUnique.mockResolvedValue(null);
    await subscriptionsService.handleStripeWebhook(raw, "sig");
    expect(stripeMock.webhooks.constructEvent).toHaveBeenCalledWith(raw, "sig", "whsec_test");
  });
});

describe("handleStripeWebhook — idempotency", () => {
  it("processes a new event once and records it PROCESSED", async () => {
    prismaMock.stripeWebhookEvent.findUnique.mockResolvedValue(null);

    const result = await subscriptionsService.handleStripeWebhook(raw, "sig");

    expect(result).toEqual({ received: true });
    expect(prismaMock.stripeWebhookEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        stripeEventId: "evt_1",
        processingStatus: "PROCESSING",
        lastAttemptAt: expect.any(Date),
      }),
    });
    expect(statusUpdates()).toEqual(["PROCESSED"]);
  });

  it("acknowledges an already-processed event without reprocessing", async () => {
    prismaMock.stripeWebhookEvent.findUnique.mockResolvedValue({
      stripeEventId: "evt_1",
      processingStatus: "PROCESSED",
    });

    const result = await subscriptionsService.handleStripeWebhook(raw, "sig");

    expect(result).toEqual({ received: true, duplicate: true });
    expect(prismaMock.stripeWebhookEvent.create).not.toHaveBeenCalled();
    expect(prismaMock.stripeWebhookEvent.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.stripeWebhookEvent.update).not.toHaveBeenCalled();
  });

  it("treats a unique-constraint race on insert as a duplicate", async () => {
    prismaMock.stripeWebhookEvent.findUnique.mockResolvedValue(null);
    prismaMock.stripeWebhookEvent.create.mockRejectedValueOnce(new Error("Unique constraint failed"));

    const result = await subscriptionsService.handleStripeWebhook(raw, "sig");

    expect(result).toEqual({ received: true, duplicate: true });
    expect(prismaMock.stripeWebhookEvent.update).not.toHaveBeenCalled();
  });

  it("acknowledges a delivery while another one is still processing the event", async () => {
    prismaMock.stripeWebhookEvent.findUnique.mockResolvedValue({
      stripeEventId: "evt_1",
      processingStatus: "PROCESSING",
      lastAttemptAt: new Date(),
    });
    prismaMock.stripeWebhookEvent.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await subscriptionsService.handleStripeWebhook(raw, "sig");

    expect(result).toEqual({ received: true, duplicate: true });
    expect(prismaMock.stripeWebhookEvent.update).not.toHaveBeenCalled();
  });

  it("reclaims a failed or stale claim and processes it again", async () => {
    prismaMock.stripeWebhookEvent.findUnique.mockResolvedValue({
      stripeEventId: "evt_1",
      processingStatus: "PROCESSING",
      lastAttemptAt: new Date(Date.now() - 60 * 60_000),
    });

    const result = await subscriptionsService.handleStripeWebhook(raw, "sig");

    expect(result).toEqual({ received: true });
    const [{ where, data }] = prismaMock.stripeWebhookEvent.updateMany.mock.calls[0] as unknown as [
      { where: { OR: Record<string, unknown>[] }; data: Record<string, unknown> },
    ];
    expect(where.OR).toEqual(
      expect.arrayContaining([
        { processingStatus: { in: ["FAILED", "RECEIVED"] } },
        { processingStatus: "PROCESSING", lastAttemptAt: { lt: expect.any(Date) } },
      ]),
    );
    expect(data).toMatchObject({ processingStatus: "PROCESSING", attemptCount: { increment: 1 } });
    expect(statusUpdates()).toEqual(["PROCESSED"]);
  });

  it("marks the event FAILED and rethrows so Stripe retries", async () => {
    prismaMock.stripeWebhookEvent.findUnique.mockResolvedValue(null);
    event.type = "customer.subscription.updated";
    event.data.object = { id: "sub_1" };
    stripeMock.subscriptions.retrieve.mockRejectedValueOnce(new Error("Stripe unavailable"));

    await expect(subscriptionsService.handleStripeWebhook(raw, "sig")).rejects.toThrow(
      "Stripe unavailable",
    );
    expect(statusUpdates()).toEqual(["FAILED"]);
  });
});
