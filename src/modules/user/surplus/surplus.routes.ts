import { Router } from "express";
import { authenticate } from "@/middleware/authenticate";
import { requireActiveUser } from "@/middleware/requireActiveUser";
import { FEATURES, USAGE_METRICS, requireFeature, requireUsage } from "@/modules/entitlements";
import { validate } from "@/middleware/validate";
import { surplusController } from "./surplus.controller";
import { surplusImportUpload } from "./surplus.importUpload";
import {
  createSurplusSchema,
  enquireSurplusSchema,
  surplusIdParamSchema,
  surplusListQuerySchema,
  updateSurplusSchema,
} from "./surplus.validators";

const router = Router();

const publish = requireFeature(FEATURES.SURPLUS_PUBLISH);
const contact = requireFeature(FEATURES.SURPLUS_CONTACT);

router.use(authenticate, requireActiveUser);

router.get(
  "/",
  validate({ query: surplusListQuerySchema }),
  surplusController.list,
);

router.get(
  "/import/template",
  publish,
  surplusController.importTemplate,
);
router.post(
  "/import",
  publish,
  surplusImportUpload,
  surplusController.importListings,
);

router.get(
  "/:id",
  validate({ params: surplusIdParamSchema }),
  surplusController.getById,
);

router.post(
  "/",
  publish,
  requireUsage(USAGE_METRICS.SURPLUS_LISTINGS),
  validate({ body: createSurplusSchema }),
  surplusController.create,
);
router.patch(
  "/:id",
  publish,
  validate({ params: surplusIdParamSchema, body: updateSurplusSchema }),
  surplusController.update,
);
router.delete(
  "/:id/permanent",
  publish,
  validate({ params: surplusIdParamSchema }),
  surplusController.purge,
);
router.delete(
  "/:id",
  publish,
  validate({ params: surplusIdParamSchema }),
  surplusController.remove,
);
// Saving is a buyer-side action like an enquiry; browsing stays open.
router.post(
  "/:id/save",
  contact,
  validate({ params: surplusIdParamSchema }),
  surplusController.toggleSave,
);
router.post(
  "/:id/enquire",
  contact,
  validate({ params: surplusIdParamSchema, body: enquireSurplusSchema }),
  surplusController.enquire,
);

export const surplusRoutes = router;
