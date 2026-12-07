import { NextFunction, Request, Response } from "express";
import { ForbiddenError, UnauthenticatedError } from "@/shared/errors/AppError";
import type { FeatureKey } from "./featureCatalog";
import type { DenialCode, EntitlementSubject } from "./entitlementPolicy";
import { decideFeature, loadSubject } from "./entitlementService";

const DENIAL_MESSAGES: Record<DenialCode, string> = {
  SUBSCRIPTION_REQUIRED: "An active subscription is required to access this feature",
  SUPPLIER_PLAN_REQUIRED: "An active supplier plan is required to access this feature",
  PLAN_UPGRADE_REQUIRED: "Your current plan does not include this feature",
};

/** One subject per request, shared by every gate the request passes. */
const subjects = new WeakMap<Request, Promise<EntitlementSubject>>();

export const subjectFor = (req: Request) => {
  let subject = subjects.get(req);
  if (!subject) {
    subject = loadSubject(req.user!);
    subjects.set(req, subject);
  }
  return subject;
};

/**
 * Subscription gate for one feature. Must run after `authenticate`. Denials
 * answer 403 with `details.code` (SUBSCRIPTION_REQUIRED, SUPPLIER_PLAN_REQUIRED
 * or PLAN_UPGRADE_REQUIRED) and the feature key.
 */
export const requireFeature =
  (feature: FeatureKey) =>
  async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) throw new UnauthenticatedError();
      const decision = await decideFeature(req.user, feature, await subjectFor(req));
      if (!decision.allowed) {
        throw new ForbiddenError(DENIAL_MESSAGES[decision.code], {
          code: decision.code,
          feature,
        });
      }
      next();
    } catch (error) {
      next(error);
    }
  };
