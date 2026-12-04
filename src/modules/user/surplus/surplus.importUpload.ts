import multer from "multer";
import { BadRequestError } from "@/shared/errors/AppError";

const ALLOWED_EXT = /\.(csv|xlsx|xls)$/i;

/** Memory upload for surplus spreadsheet import (not public file store). */
export const surplusImportUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_EXT.test(file.originalname)) {
      cb(new BadRequestError("Import file must be .csv or .xlsx"));
      return;
    }
    cb(null, true);
  },
}).single("file");
