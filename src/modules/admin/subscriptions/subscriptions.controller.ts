import { Request, Response } from "express";
import { sendSuccess } from "@/shared/http/apiResponse";
import { asyncHandler } from "@/shared/utils/asyncHandler";
import { adminSubscriptionsService } from "./subscriptions.service";

export const adminSubscriptionsController = {
  listPlans: asyncHandler(async (_req: Request, res: Response) => {
    sendSuccess(res, { data: await adminSubscriptionsService.listPlans() });
  }),

  setPlanAvailability: asyncHandler(async (req: Request, res: Response) => {
    const data = await adminSubscriptionsService.setPlanAvailability(
      req.params.code,
      req.body.enabled,
      req.user!.id,
    );
    sendSuccess(res, { data, message: data.enabled ? "Plan enabled" : "Plan disabled" });
  }),

  getPolicy: asyncHandler(async (_req: Request, res: Response) => {
    sendSuccess(res, { data: await adminSubscriptionsService.getPolicy() });
  }),

  updatePolicy: asyncHandler(async (req: Request, res: Response) => {
    const data = await adminSubscriptionsService.updatePolicy(req.body, req.user!.id);
    sendSuccess(res, { data, message: "Entitlement policy updated" });
  }),

  getUsageLimits: asyncHandler(async (_req: Request, res: Response) => {
    sendSuccess(res, { data: await adminSubscriptionsService.getUsageLimits() });
  }),

  updateUsageLimits: asyncHandler(async (req: Request, res: Response) => {
    const data = await adminSubscriptionsService.updateUsageLimits(req.body, req.user!.id);
    sendSuccess(res, { data, message: "Usage limits updated" });
  }),

  getUserBilling: asyncHandler(async (req: Request, res: Response) => {
    sendSuccess(res, { data: await adminSubscriptionsService.getUserBilling(req.params.userId) });
  }),

  createGrant: asyncHandler(async (req: Request, res: Response) => {
    const data = await adminSubscriptionsService.grant(
      req.params.userId,
      req.body,
      req.user!.id,
    );
    sendSuccess(res, { data, message: "Access granted", statusCode: 201 });
  }),

  revokeGrant: asyncHandler(async (req: Request, res: Response) => {
    const data = await adminSubscriptionsService.revokeGrant(
      req.params.userId,
      req.params.grantId,
      req.body.reason,
      req.user!.id,
    );
    sendSuccess(res, { data, message: "Access revoked" });
  }),

  grandfatherSuppliers: asyncHandler(async (req: Request, res: Response) => {
    const data = await adminSubscriptionsService.grandfatherSuppliers(req.body, req.user!.id);
    sendSuccess(res, { data, message: `${data.granted} supplier(s) grandfathered` });
  }),

  reconcile: asyncHandler(async (req: Request, res: Response) => {
    const data = await adminSubscriptionsService.reconcile(req.params.userId, req.user!.id);
    sendSuccess(res, { data, message: "Subscription reconciled with Stripe" });
  }),

  listIssues: asyncHandler(async (_req: Request, res: Response) => {
    sendSuccess(res, { data: await adminSubscriptionsService.listIssues() });
  }),
};
