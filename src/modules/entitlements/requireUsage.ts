import { NextFunction, Request, Response } from "express";
import { ForbiddenError, UnauthenticatedError } from "@/shared/errors/AppError";
import { subjectFor } from "./requireFeature";
import { usageMetricDefinition, type UsageMetricKey } from "./usageCatalog";
import { decideUsage } from "./usageService";

/**
 * Monthly allowance gate for one creating action. Must run after `authenticate`
 * and the feature's `requireFeature` (access is decided there; this only
 * counts). While usage enforcement is off, the default, it passes every
 * request after one cached settings read.
 *
 * A refusal answers 403 with `details.code` `USAGE_LIMIT_REACHED`, the metric,
 * the cap, the current use and when the allowance renews. The count and the
 * create are separate steps, so a burst of parallel requests can overshoot a
 * cap by a few; the cap is a plan limit, not a security boundary.
 */
export const requireUsage =
  (metric: UsageMetricKey) =>
  async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.user) throw new UnauthenticatedError();
      const decision = await decideUsage(req.user, metric, await subjectFor(req));
      if (!decision.allowed) {
        throw new ForbiddenError(
          `You have reached your monthly limit (${decision.limit}) for: ${usageMetricDefinition(metric).label.toLowerCase()}`,
          {
            code: "USAGE_LIMIT_REACHED",
            metric,
            feature: usageMetricDefinition(metric).feature,
            limit: decision.limit,
            used: decision.used,
            resetsAt: decision.resetsAt.toISOString(),
          },
        );
      }
      next();
    } catch (error) {
      next(error);
    }
  };
