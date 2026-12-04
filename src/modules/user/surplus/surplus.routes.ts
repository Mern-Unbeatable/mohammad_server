import { Router } from "express";
import { authenticate } from "@/middleware/authenticate";
import { requireActiveUser } from "@/middleware/requireActiveUser";
import { requireEntitlement } from "@/middleware/requireEntitlement";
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

router.use(authenticate, requireActiveUser);

router.get(
  "/",
  validate({ query: surplusListQuerySchema }),
  surplusController.list,
);

router.get(
  "/import/template",
  requireEntitlement,
  surplusController.importTemplate,
);
router.post(
  "/import",
  requireEntitlement,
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
  requireEntitlement,
  validate({ body: createSurplusSchema }),
  surplusController.create,
);
router.patch(
  "/:id",
  requireEntitlement,
  validate({ params: surplusIdParamSchema, body: updateSurplusSchema }),
  surplusController.update,
);
router.delete(
  "/:id/permanent",
  validate({ params: surplusIdParamSchema }),
  surplusController.purge,
);
router.delete(
  "/:id",
  validate({ params: surplusIdParamSchema }),
  surplusController.remove,
);
router.post(
  "/:id/save",
  validate({ params: surplusIdParamSchema }),
  surplusController.toggleSave,
);
router.post(
  "/:id/enquire",
  validate({ params: surplusIdParamSchema, body: enquireSurplusSchema }),
  surplusController.enquire,
);

export const surplusRoutes = router;
