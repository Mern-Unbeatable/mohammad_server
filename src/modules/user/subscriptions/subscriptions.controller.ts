import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { sendSuccess } from "@/shared/http/apiResponse";
import { asyncHandler } from "@/shared/utils/asyncHandler";
import { subscriptionsService } from "./subscriptions.service";
import type { SubscribeInput } from "./subscriptions.validators";

export const subscriptionsController = {
  getPlans: asyncHandler(async (_req: Request, res: Response) => {
    sendSuccess(res, { data: await subscriptionsService.getPlans() });
  }),

  getMine: asyncHandler(async (req: Request, res: Response) => {
    const data = await subscriptionsService.getMine(req.user!.id);
    sendSuccess(res, { data });
  }),

  getEntitlements: asyncHandler(async (req: Request, res: Response) => {
    const data = await subscriptionsService.getEntitlements(req.user!);
    sendSuccess(res, { data });
  }),

  subscribe: asyncHandler(async (req: Request, res: Response) => {
    const result = await subscriptionsService.subscribe(
      req.user!.id,
      req.body as SubscribeInput,
    );
    sendSuccess(res, {
      data: result,
      message: "Redirect to Stripe Checkout to complete payment",
    });
  }),

  changePlan: asyncHandler(async (req: Request, res: Response) => {
    const data = await subscriptionsService.changePlan(req.user!.id, req.body.planCode);
    sendSuccess(res, {
      data,
      message:
        data.change.status === "payment_required"
          ? "Complete the payment to switch plans"
          : "Plan updated",
    });
  }),

  resume: asyncHandler(async (req: Request, res: Response) => {
    const data = await subscriptionsService.resume(req.user!.id);
    sendSuccess(res, { data, message: "Subscription resumed" });
  }),

  billingPortal: asyncHandler(async (req: Request, res: Response) => {
    const data = await subscriptionsService.createBillingPortalSession(req.user!.id);
    sendSuccess(res, { data });
  }),

  confirmCheckout: asyncHandler(async (req: Request, res: Response) => {
    const sessionId = String(req.body.sessionId || req.query.session_id || "");
    const data = await subscriptionsService.confirmCheckout(
      req.user!.id,
      sessionId,
    );
    sendSuccess(res, { data, message: "Checkout confirmed" });
  }),

  cancel: asyncHandler(async (req: Request, res: Response) => {
    const data = await subscriptionsService.cancel(req.user!.id);
    sendSuccess(res, { data, message: "Subscription cancelled" });
  }),

  /**
   * Stripe webhook — must receive the raw request body (see app.ts).
   */
  webhook: asyncHandler(async (req: Request, res: Response) => {
    const signature = req.headers["stripe-signature"];
    const rawBody = req.body as Buffer;
    const data = await subscriptionsService.handleStripeWebhook(
      rawBody,
      typeof signature === "string" ? signature : undefined,
    );
    res.status(StatusCodes.OK).json(data);
  }),
};
