import { createApp } from "@/app";
import { env } from "@/config/env";
import { logger } from "@/config/logger";
import { connectDatabase, disconnectDatabase } from "@/infrastructure/prisma";
import { verifyMailer } from "@/infrastructure/mailer";
import { closeRealtime, initRealtime } from "@/realtime/socket";
import { advertisementsService } from "@/modules/supplier/advertisements/advertisements.service";
import { surplusService } from "@/modules/user/surplus";
import { assertBillingConfiguration } from "@/modules/user/subscriptions/stripeClient";

/** How often expired advertisements / surplus listings are swept to EXPIRED. */
const AD_EXPIRY_SWEEP_MS = 60 * 60 * 1000;

const bootstrap = async (): Promise<void> => {
  assertBillingConfiguration();
  await connectDatabase();

  const app = createApp();
  const server = app.listen(env.port, () => {
    const localUrl = `http://localhost:${env.port}`;
    logger.info(`${localUrl} (${env.nodeEnv})`);
    logger.info(`API base: ${localUrl}${env.apiPrefix}`);
    // logger.info(`Uploads: ${env.upload.publicUrl}/${env.upload.dir} -> ${publicUploadRoot}`);
    if (
      env.isProduction &&
      !/^https:\/\/(?!localhost|127\.)/.test(env.upload.publicUrl)
    ) {
      logger.warn(
        `PUBLIC_URL is "${env.upload.publicUrl}". Uploaded images will get unreachable or mixed-content links; set it to this API's public https origin.`,
      );
    }
  });
  initRealtime(server);
  void verifyMailer();

  // Transition advertisements / surplus listings past their window to EXPIRED.
  void advertisementsService.expireStaleAds();
  void surplusService.expireStaleSurplusListings();
  const adExpirySweep = setInterval(() => {
    void advertisementsService.expireStaleAds();
    void surplusService.expireStaleSurplusListings();
  }, AD_EXPIRY_SWEEP_MS);
  adExpirySweep.unref();

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`${signal} received, shutting down gracefully`);
    clearInterval(adExpirySweep);
    await closeRealtime();
    server.close(async () => {
      await disconnectDatabase();
      process.exit(0);
    });
    // Force-exit if graceful shutdown stalls.
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
};

bootstrap().catch((error) => {
  logger.error({ err: error }, "Failed to start server");
  process.exit(1);
});
