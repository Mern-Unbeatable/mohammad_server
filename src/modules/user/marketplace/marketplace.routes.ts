import { Router } from "express";
import { authenticate } from "@/middleware/authenticate";
import { validate } from "@/middleware/validate";
import { FEATURES, USAGE_METRICS, requireFeature, requireUsage } from "@/modules/entitlements";
import { marketplaceController } from "./marketplace.controller";
import {
  createListingSchema,
  enquireListingSchema,
  listingIdParamSchema,
  listingListQuerySchema,
  updateListingSchema,
} from "./marketplace.validators";

const router = Router();

const browse = requireFeature(FEATURES.MARKETPLACE_BROWSE);
const sell = requireFeature(FEATURES.MARKETPLACE_SELL);
const contact = requireFeature(FEATURES.MARKETPLACE_CONTACT);

router.use(authenticate);

router.get(
  "/",
  browse,
  validate({ query: listingListQuerySchema }),
  marketplaceController.list,
);
router.post(
  "/",
  sell,
  requireUsage(USAGE_METRICS.MARKETPLACE_LISTINGS),
  validate({ body: createListingSchema }),
  marketplaceController.create,
);
router.get(
  "/:id",
  browse,
  validate({ params: listingIdParamSchema }),
  marketplaceController.getById,
);
router.patch(
  "/:id",
  sell,
  validate({ params: listingIdParamSchema, body: updateListingSchema }),
  marketplaceController.update,
);
router.delete(
  "/:id",
  sell,
  validate({ params: listingIdParamSchema }),
  marketplaceController.remove,
);
router.post(
  "/:id/save",
  browse,
  validate({ params: listingIdParamSchema }),
  marketplaceController.toggleSave,
);
router.post(
  "/:id/enquire",
  contact,
  validate({ params: listingIdParamSchema, body: enquireListingSchema }),
  marketplaceController.enquire,
);

export const marketplaceRoutes = router;
