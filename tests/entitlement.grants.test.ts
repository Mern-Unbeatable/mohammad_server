import { beforeEach, describe, expect, it, vi } from "vitest";
import { EntitlementGrantKind, ProfileType, Role } from "@prisma/client";

vi.mock("@/infrastructure/prisma", async () => ({
  prisma: (await import("./helpers/billingMocks")).prismaMock,
  onNotificationsCreated: vi.fn(),
}));

import { billing, DAY, resetBilling } from "./helpers/billingMocks";
import { entitlementGrantsService } from "@/modules/entitlements";
import { adminSubscriptionsService } from "@/modules/admin/subscriptions";
import { decideFeature } from "@/modules/entitlements/entitlementService";
import { FEATURES } from "@/modules/entitlements/featureCatalog";
import { invalidateBillingSettings } from "@/modules/entitlements/entitlementSettings";

const reason = "Verified professional (diploma checked)";

beforeEach(() => {
  resetBilling({ subscription: null, user: { profileType: ProfileType.PROFESSIONAL } });
  invalidateBillingSettings();
});

describe("issuing grants", () => {
  it("records who granted what, and why", async () => {
    const grant = await entitlementGrantsService.grant(
      "u1",
      { kind: EntitlementGrantKind.PROFESSIONAL_FREE, reason },
      "admin1",
    );

    expect(grant).toMatchObject({ kind: "PROFESSIONAL_FREE", grantedById: "admin1", reason });
    expect(billing.audit).toEqual([
      expect.objectContaining({ action: "GRANT_CREATED", actorId: "admin1", userId: "u1" }),
    ]);
  });

  it("keeps one open grant per kind by superseding the previous one", async () => {
    await entitlementGrantsService.grant("u1", { kind: EntitlementGrantKind.COMPLIMENTARY, reason }, "admin1");
    await entitlementGrantsService.grant("u1", { kind: EntitlementGrantKind.COMPLIMENTARY, reason }, "admin1");

    expect(billing.grants.filter((g) => !g.revokedAt)).toHaveLength(1);
    expect(billing.grants[0]).toMatchObject({ revokeReason: "Superseded by a new grant" });
  });

  it("only gives professional free access to PROFESSIONAL member accounts", async () => {
    billing.user.profileType = ProfileType.LABORATORY;
    await expect(
      entitlementGrantsService.grant("u1", { kind: EntitlementGrantKind.PROFESSIONAL_FREE, reason }, "admin1"),
    ).rejects.toMatchObject({ statusCode: 400 });

    billing.user = { ...billing.user, role: Role.SUPPLIER, profileType: ProfileType.PROFESSIONAL };
    await expect(
      entitlementGrantsService.grant("u1", { kind: EntitlementGrantKind.PROFESSIONAL_FREE, reason }, "admin1"),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(billing.grants).toHaveLength(0);
  });

  it("only grandfathers supplier accounts", async () => {
    await expect(
      entitlementGrantsService.grant("u1", { kind: EntitlementGrantKind.SUPPLIER_GRANDFATHERED, reason }, "admin1"),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("only gives member grandfathering to member accounts", async () => {
    billing.user = { ...billing.user, role: Role.SUPPLIER };
    await expect(
      entitlementGrantsService.grant("u1", { kind: EntitlementGrantKind.MEMBER_GRANDFATHERED, reason }, "admin1"),
    ).rejects.toMatchObject({ statusCode: 400 });

    billing.user = { ...billing.user, role: Role.USER };
    const grant = await entitlementGrantsService.grant(
      "u1",
      { kind: EntitlementGrantKind.MEMBER_GRANDFATHERED, reason },
      "admin1",
    );
    expect(grant).toMatchObject({ kind: "MEMBER_GRANDFATHERED", grantedById: "admin1" });
  });

  it("rejects an expiry in the past", async () => {
    await expect(
      entitlementGrantsService.grant(
        "u1",
        { kind: EntitlementGrantKind.COMPLIMENTARY, reason, expiresAt: new Date(Date.now() - DAY) },
        "admin1",
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("revoking grants", () => {
  it("revokes with an audit entry and removes the access it gave", async () => {
    billing.settings.set("subscription_entitlement_policy", {
      professionalFreeFeatures: ["marketplace.browse"],
    });
    const grant = await entitlementGrantsService.grant(
      "u1",
      { kind: EntitlementGrantKind.PROFESSIONAL_FREE, reason },
      "admin1",
    );
    const user = { id: "u1", role: Role.USER };
    expect((await decideFeature(user, FEATURES.MARKETPLACE_BROWSE)).allowed).toBe(true);

    await entitlementGrantsService.revoke("u1", grant.id, "Left the profession", "admin2");

    expect((await decideFeature(user, FEATURES.MARKETPLACE_BROWSE)).allowed).toBe(false);
    // Community wall stays available without a grant.
    expect((await decideFeature(user, FEATURES.FEED_READ)).allowed).toBe(true);
    expect(billing.grants[0]).toMatchObject({ revokedById: "admin2", revokeReason: "Left the profession" });
    expect(billing.audit.map((entry) => entry.action)).toEqual(["GRANT_CREATED", "GRANT_REVOKED"]);
  });

  it("refuses to revoke twice or across accounts", async () => {
    const grant = await entitlementGrantsService.grant("u1", { kind: EntitlementGrantKind.COMPLIMENTARY, reason }, "a");
    await expect(entitlementGrantsService.revoke("u2", grant.id, "x", "a")).rejects.toMatchObject({ statusCode: 404 });
    await entitlementGrantsService.revoke("u1", grant.id, "done", "a");
    await expect(entitlementGrantsService.revoke("u1", grant.id, "again", "a")).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

describe("grandfathering suppliers", () => {
  it("grants every listed supplier in one audited batch", async () => {
    billing.supplierIds = ["sup1", "sup2"];

    const result = await adminSubscriptionsService.grandfatherSuppliers(
      { reason: "Supplier-plan launch" },
      "admin1",
    );

    expect(result).toEqual({ granted: 2 });
    expect(billing.grants.map((g) => [g.userId, g.kind])).toEqual([
      ["sup1", "SUPPLIER_GRANDFATHERED"],
      ["sup2", "SUPPLIER_GRANDFATHERED"],
    ]);
    expect(billing.audit).toEqual([
      expect.objectContaining({ action: "SUPPLIERS_GRANDFATHERED", details: expect.objectContaining({ count: 2 }) }),
    ]);
  });

  it("does nothing when every supplier is already covered", async () => {
    expect(await adminSubscriptionsService.grandfatherSuppliers({ reason: "again" }, "admin1")).toEqual({
      granted: 0,
    });
    expect(billing.audit).toHaveLength(0);
  });
});
