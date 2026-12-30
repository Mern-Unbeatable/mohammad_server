import path from "node:path";
import express, { type Application } from "express";
import { env } from "@/config/env";
import { attachmentDownloadRateLimiter } from "@/middleware/rateLimit";
import { ATTACHMENT_ROUTE_BASE } from "@/shared/chat/attachments";
import { chatAttachmentDownloadRoutes } from "@/shared/chat/attachmentRoutes";
import { CV_ROUTE_BASE } from "@/shared/cv/cvStorage";
import { cvDownloadRoutes } from "@/shared/cv/cvRoutes";
import { setUploadSecurityHeaders } from "@/shared/files/serveHeaders";

/** Static uploads plus authenticated attachment and CV downloads. */
export const registerFileRoutes = (app: Application): void => {
  // Older uploads were named from the client's extension, so nothing here
  // may be rendered as active content.
  app.use(
    `/${env.upload.dir}`,
    express.static(path.resolve(process.cwd(), env.upload.dir), {
      dotfiles: "ignore",
      index: false,
      redirect: false,
      setHeaders: (res, filePath) => setUploadSecurityHeaders(res, filePath),
    }),
  );

  app.use(ATTACHMENT_ROUTE_BASE, attachmentDownloadRateLimiter, chatAttachmentDownloadRoutes);
  app.use(CV_ROUTE_BASE, attachmentDownloadRateLimiter, cvDownloadRoutes);
};
