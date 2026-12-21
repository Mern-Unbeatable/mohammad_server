import { Router } from "express";
import { authenticate, optionalAuthenticate } from "@/middleware/authenticate";
import { FEATURES, USAGE_METRICS, requireFeature, requireUsage } from "@/modules/entitlements";
import { validate } from "@/middleware/validate";
import { generalController } from "./general.controller";
import {
  clampGuestGeneralListQuery,
  enforceGuestGeneralViewLimit,
} from "./general.guestLimit";
import {
  createGeneralPostSchema,
  generalIdParamSchema,
  generalListQuerySchema,
  updateGeneralPostSchema,
} from "./general.validators";

const router = Router();

const publish = requireFeature(FEATURES.GENERAL_PUBLISH);

// Public / optional-auth reads (SEO + guest browsing). Mutations stay gated below.
router.get(
  "/",
  optionalAuthenticate,
  clampGuestGeneralListQuery,
  validate({ query: generalListQuerySchema }),
  generalController.list,
);
// Unclamped public catalog for sitemap and pre-render. Guest browsing stays on GET /.
router.get(
  "/catalog",
  validate({ query: generalListQuerySchema }),
  generalController.list,
);
router.get(
  "/:id",
  optionalAuthenticate,
  validate({ params: generalIdParamSchema }),
  enforceGuestGeneralViewLimit,
  generalController.getById,
);

router.post(
  "/",
  authenticate,
  publish,
  requireUsage(USAGE_METRICS.GENERAL_POSTS),
  validate({ body: createGeneralPostSchema }),
  generalController.create,
);
router.patch(
  "/:id",
  authenticate,
  publish,
  validate({ params: generalIdParamSchema, body: updateGeneralPostSchema }),
  generalController.update,
);
router.delete(
  "/:id",
  authenticate,
  publish,
  validate({ params: generalIdParamSchema }),
  generalController.remove,
);

export const generalRoutes = router;
