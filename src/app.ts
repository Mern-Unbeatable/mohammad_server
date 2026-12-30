import express, { type Application } from "express";
import { env } from "@/config/env";
import { errorHandler } from "@/middleware/errorHandler";
import { applyHttpSecurity } from "@/middleware/httpSecurity";
import { notFoundHandler } from "@/middleware/notFound";
import { globalRateLimiter } from "@/middleware/rateLimit";
import { requestLogger } from "@/middleware/requestLogger";
import { subscriptionsController } from "@/modules/user/subscriptions/subscriptions.controller";
import { apiRouter } from "@/routes";
import { registerFileRoutes } from "@/routes/files.routes";
import { rootRoutes } from "@/routes/root.routes";

export const createApp = (): Application => {
  const app = express();

  applyHttpSecurity(app);

  // Stripe webhooks require the raw body for signature verification.
  app.post(
    `${env.apiPrefix}/subscriptions/webhook`,
    express.raw({ type: "application/json" }),
    subscriptionsController.webhook,
  );

  app.use(express.json({ limit: "2mb" }));
  app.use(express.urlencoded({ extended: true }));
  app.use(requestLogger);

  app.use(rootRoutes);
  registerFileRoutes(app);
  app.use(env.apiPrefix, globalRateLimiter, apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
};
