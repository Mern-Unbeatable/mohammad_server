import { Router } from "express";
import { Role } from "@prisma/client";
import { authenticate } from "@/middleware/authenticate";
import { authorize } from "@/middleware/authorize";
import { validate } from "@/middleware/validate";
import { adminSubscriptionsController as controller } from "./subscriptions.controller";
import {
  createGrantSchema,
  grandfatherSuppliersSchema,
  grantParamSchema,
  planAvailabilitySchema,
  planCodeParamSchema,
  revokeGrantSchema,
  updatePolicySchema,
  updateUsageLimitsSchema,
  userIdParamSchema,
} from "./subscriptions.validators";

const router = Router();

router.use(authenticate, authorize(Role.ADMIN));

router.get("/plans", controller.listPlans);
router.patch(
  "/plans/:code",
  validate({ params: planCodeParamSchema, body: planAvailabilitySchema }),
  controller.setPlanAvailability,
);

router.get("/policy", controller.getPolicy);
router.put("/policy", validate({ body: updatePolicySchema }), controller.updatePolicy);

router.get("/usage-limits", controller.getUsageLimits);
router.put(
  "/usage-limits",
  validate({ body: updateUsageLimitsSchema }),
  controller.updateUsageLimits,
);

router.get("/issues", controller.listIssues);

router.post(
  "/suppliers/grandfather",
  validate({ body: grandfatherSuppliersSchema }),
  controller.grandfatherSuppliers,
);

router.get("/users/:userId", validate({ params: userIdParamSchema }), controller.getUserBilling);
router.post(
  "/users/:userId/grants",
  validate({ params: userIdParamSchema, body: createGrantSchema }),
  controller.createGrant,
);
router.post(
  "/users/:userId/grants/:grantId/revoke",
  validate({ params: grantParamSchema, body: revokeGrantSchema }),
  controller.revokeGrant,
);
router.post(
  "/users/:userId/reconcile",
  validate({ params: userIdParamSchema }),
  controller.reconcile,
);

export const adminSubscriptionsRoutes = router;
