import { Router } from "express";
import { authenticate } from "@/middleware/authenticate";
import { validate } from "@/middleware/validate";
import { subscriptionsController } from "./subscriptions.controller";
import {
  changePlanSchema,
  confirmCheckoutSchema,
  subscribeSchema,
} from "./subscriptions.validators";

const router = Router();

router.get("/plans", subscriptionsController.getPlans);

// Billing endpoints stay open to lapsed accounts so they can pay or resume.
router.use(authenticate);
router.get("/me", subscriptionsController.getMine);
router.get("/entitlements", subscriptionsController.getEntitlements);
router.post(
  "/subscribe",
  validate({ body: subscribeSchema }),
  subscriptionsController.subscribe,
);
router.post(
  "/change-plan",
  validate({ body: changePlanSchema }),
  subscriptionsController.changePlan,
);
router.post("/resume", subscriptionsController.resume);
router.post("/billing-portal", subscriptionsController.billingPortal);
router.post(
  "/confirm-checkout",
  validate({ body: confirmCheckoutSchema }),
  subscriptionsController.confirmCheckout,
);
router.post("/cancel", subscriptionsController.cancel);

export const subscriptionsRoutes = router;
