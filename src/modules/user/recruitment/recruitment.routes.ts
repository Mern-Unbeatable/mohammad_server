import { Router } from "express";
import { authenticate } from "@/middleware/authenticate";
import { uploadRateLimiter } from "@/middleware/rateLimit";
import { validate } from "@/middleware/validate";
import { FEATURES, USAGE_METRICS, requireFeature, requireUsage } from "@/modules/entitlements";
import { cvUpload } from "@/shared/cv/cvStorage";
import { recruitmentController } from "./recruitment.controller";
import {
  applyJobSchema,
  createJobSchema,
  jobIdParamSchema,
  jobListQuerySchema,
  myApplicationsQuerySchema,
  updateJobSchema,
} from "./recruitment.validators";

const router = Router();

const browse = requireFeature(FEATURES.RECRUITMENT_BROWSE);
const apply = requireFeature(FEATURES.RECRUITMENT_APPLY);
const post = requireFeature(FEATURES.RECRUITMENT_POST);

router.use(authenticate);

router.get(
  "/",
  browse,
  validate({ query: jobListQuerySchema }),
  recruitmentController.list,
);
router.post(
  "/",
  post,
  requireUsage(USAGE_METRICS.RECRUITMENT_JOBS),
  validate({ body: createJobSchema }),
  recruitmentController.create,
);
// Must be registered before `/:id` so "applications" is not captured as an id.
router.get(
  "/applications/me",
  apply,
  validate({ query: myApplicationsQuerySchema }),
  recruitmentController.listMyApplications,
);
router.get(
  "/applications/new-count",
  post,
  recruitmentController.newApplicationCounts,
);
router.get(
  "/:id",
  browse,
  validate({ params: jobIdParamSchema }),
  recruitmentController.getById,
);
router.patch(
  "/:id",
  post,
  validate({ params: jobIdParamSchema, body: updateJobSchema }),
  recruitmentController.update,
);
router.delete(
  "/:id",
  post,
  validate({ params: jobIdParamSchema }),
  recruitmentController.remove,
);
router.post(
  "/:id/apply",
  apply,
  requireUsage(USAGE_METRICS.RECRUITMENT_APPLICATIONS),
  uploadRateLimiter,
  validate({ params: jobIdParamSchema }),
  ...cvUpload.single("cv"),
  validate({ body: applyJobSchema }),
  recruitmentController.apply,
);
router.delete(
  "/:id/apply",
  apply,
  validate({ params: jobIdParamSchema }),
  recruitmentController.withdraw,
);
router.get(
  "/:id/applications",
  post,
  validate({ params: jobIdParamSchema }),
  recruitmentController.listApplications,
);

export const recruitmentRoutes = router;
