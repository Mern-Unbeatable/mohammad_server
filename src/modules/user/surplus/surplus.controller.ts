import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { sendSuccess } from "@/shared/http/apiResponse";
import { asyncHandler } from "@/shared/utils/asyncHandler";
import { surplusService } from "./surplus.service";

export const surplusController = {
  list: asyncHandler(async (req: Request, res: Response) => {
    const result = await surplusService.list(
      req.user!.id,
      req.user!.role,
      req.query as never,
    );
    sendSuccess(res, { data: result.data, meta: result.meta });
  }),

  getById: asyncHandler(async (req: Request, res: Response) => {
    const data = await surplusService.getById(req.user!.id, req.params.id);
    sendSuccess(res, { data });
  }),

  create: asyncHandler(async (req: Request, res: Response) => {
    const data = await surplusService.create(req.user!.id, req.body);
    sendSuccess(res, { statusCode: StatusCodes.CREATED, data });
  }),

  update: asyncHandler(async (req: Request, res: Response) => {
    const data = await surplusService.update(
      req.user!.id,
      req.user!.role,
      req.params.id,
      req.body,
    );
    sendSuccess(res, { data });
  }),

  remove: asyncHandler(async (req: Request, res: Response) => {
    const data = await surplusService.remove(
      req.user!.id,
      req.user!.role,
      req.params.id,
    );
    sendSuccess(res, { data });
  }),

  purge: asyncHandler(async (req: Request, res: Response) => {
    const data = await surplusService.purge(
      req.user!.id,
      req.user!.role,
      req.params.id,
    );
    sendSuccess(res, { data });
  }),

  toggleSave: asyncHandler(async (req: Request, res: Response) => {
    const data = await surplusService.toggleSave(req.user!.id, req.params.id);
    sendSuccess(res, { data });
  }),

  enquire: asyncHandler(async (req: Request, res: Response) => {
    const data = await surplusService.enquire(
      req.user!.id,
      req.params.id,
      req.body.message,
    );
    sendSuccess(res, {
      statusCode: StatusCodes.CREATED,
      data,
      message: "Enquiry sent",
    });
  }),

  importListings: asyncHandler(async (req: Request, res: Response) => {
    const data = await surplusService.importFromFile(req.user!.id, req.file);
    sendSuccess(res, { data, message: "Import completed" });
  }),

  importTemplate: asyncHandler(async (_req: Request, res: Response) => {
    const csv = surplusService.importTemplateCsv();
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="surplus-import-template.csv"',
    );
    res.status(StatusCodes.OK).send(csv);
  }),
};
