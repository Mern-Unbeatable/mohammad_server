import { Router } from "express";
import { authenticate } from "@/middleware/authenticate";
import { FEATURES, requireFeature } from "@/modules/entitlements";
import { validate } from "@/middleware/validate";
import { searchController } from "./search.controller";
import { searchQuerySchema } from "./search.validators";

const router = Router();

router.use(authenticate, requireFeature(FEATURES.SEARCH_GLOBAL));

router.get("/", validate({ query: searchQuerySchema }), searchController.search);

export const searchRoutes = router;
