import compression from "compression";
import cors from "cors";
import helmet from "helmet";
import type { Application } from "express";
import { env } from "@/config/env";

/** Proxy trust, security headers, CORS, and response compression. */
export const applyHttpSecurity = (app: Application): void => {
  app.set("trust proxy", 1);
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    }),
  );
  app.use(
    cors({
      origin: env.corsOrigins.length ? env.corsOrigins : true,
      credentials: true,
    }),
  );
  app.use(compression());
};
