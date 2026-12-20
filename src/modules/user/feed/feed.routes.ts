import { Router } from "express";
import { authenticate } from "@/middleware/authenticate";
import { FEATURES, USAGE_METRICS, requireFeature, requireUsage } from "@/modules/entitlements";
import { validate } from "@/middleware/validate";
import { feedController } from "./feed.controller";
import {
  commentParamSchema,
  createCommentSchema,
  createPostSchema,
  feedListQuerySchema,
  feedAdsQuerySchema,
  postIdParamSchema,
  reactionListQuerySchema,
  reactionSchema,
  repostSchema,
  updateCommentSchema,
  updatePostSchema,
} from "./feed.validators";

const router = Router();

const read = requireFeature(FEATURES.FEED_READ);
const participate = requireFeature(FEATURES.FEED_PARTICIPATE);

router.use(authenticate);

router.get("/", read, validate({ query: feedListQuerySchema }), feedController.list);
router.get("/ads/active", read, validate({ query: feedAdsQuerySchema }), feedController.listAds);
router.post(
  "/",
  participate,
  requireUsage(USAGE_METRICS.FEED_POSTS),
  validate({ body: createPostSchema }),
  feedController.create,
);
router.get(
  "/:id",
  read,
  validate({ params: postIdParamSchema }),
  feedController.getById,
);
router.patch(
  "/:id",
  participate,
  validate({ params: postIdParamSchema, body: updatePostSchema }),
  feedController.update,
);
router.delete(
  "/:id",
  participate,
  validate({ params: postIdParamSchema }),
  feedController.remove,
);

router.post(
  "/:id/comments",
  participate,
  requireUsage(USAGE_METRICS.FEED_COMMENTS),
  validate({ params: postIdParamSchema, body: createCommentSchema }),
  feedController.addComment,
);
router.patch(
  "/:id/comments/:commentId",
  participate,
  validate({ params: commentParamSchema, body: updateCommentSchema }),
  feedController.updateComment,
);
router.delete(
  "/:id/comments/:commentId",
  participate,
  validate({ params: commentParamSchema }),
  feedController.removeComment,
);
router.post(
  "/:id/comments/:commentId/like",
  participate,
  validate({ params: commentParamSchema }),
  feedController.likeComment,
);

router.get(
  "/:id/reactions",
  read,
  validate({ params: postIdParamSchema, query: reactionListQuerySchema }),
  feedController.listReactions,
);
router.post(
  "/:id/reactions",
  participate,
  validate({ params: postIdParamSchema, body: reactionSchema }),
  feedController.react,
);

router.post(
  "/:id/repost",
  participate,
  validate({ params: postIdParamSchema, body: repostSchema }),
  feedController.repost,
);
router.delete(
  "/:id/repost",
  participate,
  validate({ params: postIdParamSchema }),
  feedController.undoRepost,
);

router.post(
  "/:id/share",
  participate,
  validate({ params: postIdParamSchema }),
  feedController.recordShare,
);

export const feedRoutes = router;
