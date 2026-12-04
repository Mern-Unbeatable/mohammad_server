import * as XLSX from "xlsx";
import {
  SurplusListingKind,
  SurplusPricingType,
} from "@prisma/client";
import { prisma } from "@/infrastructure/prisma";
import { BadRequestError } from "@/shared/errors/AppError";
import {
  isPastBrusselsExpiry,
  parseExpiresAtInput,
} from "./surplus.expiry";

export const SURPLUS_IMPORT_MAX_ROWS = 500;

export const SURPLUS_IMPORT_HEADERS = [
  "Supplier Reference",
  "Product Name",
  "Description",
  "Quantity",
  "Price",
  "Kind",
  "Expires At",
] as const;

type ImportErrorCode = "INVALID" | "DUPLICATE" | "EMPTY";

export type SurplusImportRowError = {
  row: number;
  code: ImportErrorCode;
  message: string;
  reference?: string;
};

export type SurplusImportReport = {
  created: number;
  skippedDuplicates: number;
  invalid: number;
  errors: SurplusImportRowError[];
};

const normalizeHeader = (value: unknown): string =>
  String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");

const HEADER_ALIASES: Record<string, string> = {
  "supplier reference": "supplierReference",
  supplierreference: "supplierReference",
  reference: "supplierReference",
  ref: "supplierReference",
  "product name": "title",
  product: "title",
  title: "title",
  name: "title",
  description: "description",
  qty: "quantity",
  quantity: "quantity",
  price: "price",
  "price eur": "price",
  kind: "kind",
  type: "kind",
  "listing type": "kind",
  "expires at": "expiresAt",
  expiry: "expiresAt",
  "expiry date": "expiresAt",
  expires: "expiresAt",
};

const cellString = (value: unknown): string => {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).trim();
};

const parseKind = (raw: string): SurplusListingKind => {
  const key = raw.trim().toUpperCase().replace(/\s+/g, "_");
  if (!key) return SurplusListingKind.OFFERING;
  if (key === "LOOKING_FOR" || key === "LOOKINGFOR" || key === "LOOKING") {
    return SurplusListingKind.LOOKING_FOR;
  }
  if (key === "OFFERING" || key === "OFFER") return SurplusListingKind.OFFERING;
  throw new Error("Kind must be OFFERING or LOOKING_FOR");
};

const parseExpiresAtOptional = (raw: string): Date | null => {
  if (!raw) return null;
  let normalized = raw;
  // Excel may give serial dates already converted by sheet_to_json with raw:false
  if (/^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}$/.test(raw)) {
    const parts = raw.split(/[/-]/).map(Number);
    // assume D/M/Y or M/D/Y — prefer ISO from template; try Y if 4-digit last
    if (parts[2] > 31) {
      const [a, b, y] = parts;
      normalized = `${y}-${String(a).padStart(2, "0")}-${String(b).padStart(2, "0")}`;
    }
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(normalized)) {
    normalized = normalized.slice(0, 10);
  }
  const parsed = parseExpiresAtInput(normalized);
  if (Number.isNaN(parsed.getTime())) throw new Error("Invalid expiry date");
  if (isPastBrusselsExpiry(parsed)) throw new Error("Expiry date cannot be in the past");
  return parsed;
};

const eurosToCents = (euros: number) => Math.round(euros * 100);

const mapRowsFromSheet = (rows: unknown[][]): Record<string, unknown>[] => {
  if (!rows.length) return [];
  const headerRow = rows[0] as unknown[];
  const keys = headerRow.map((cell) => {
    const alias = HEADER_ALIASES[normalizeHeader(cell)];
    return alias || null;
  });
  if (!keys.includes("supplierReference") || !keys.includes("title")) {
    throw new BadRequestError(
      "Import file must include Supplier Reference and Product Name columns",
    );
  }

  const mapped: Record<string, unknown>[] = [];
  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i] as unknown[];
    const obj: Record<string, unknown> = { __row: i + 1 };
    let any = false;
    keys.forEach((key, col) => {
      if (!key) return;
      const value = row?.[col];
      if (value != null && String(value).trim() !== "") any = true;
      obj[key] = value;
    });
    if (any) mapped.push(obj);
  }
  return mapped;
};

export const parseSurplusImportBuffer = (
  buffer: Buffer,
  filename: string,
): Record<string, unknown>[] => {
  const lower = filename.toLowerCase();
  if (!/\.(csv|xlsx|xls)$/.test(lower)) {
    throw new BadRequestError("Import file must be .csv or .xlsx");
  }

  const workbook = XLSX.read(buffer, {
    type: "buffer",
    cellDates: true,
    raw: false,
  });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) throw new BadRequestError("Import file has no sheets");
  const sheet = workbook.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    defval: "",
    raw: false,
  }) as unknown[][];

  const mapped = mapRowsFromSheet(rows);
  if (mapped.length > SURPLUS_IMPORT_MAX_ROWS) {
    throw new BadRequestError(
      `Import is limited to ${SURPLUS_IMPORT_MAX_ROWS} data rows`,
    );
  }
  return mapped;
};

export const buildSurplusImportTemplateCsv = (): string => {
  const sample = [
    SURPLUS_IMPORT_HEADERS.join(","),
    "LAB-ACN-001,Acetonitrile HPLC grade,Unopened bottle,2,,OFFERING,2027-06-30",
    "LAB-REQ-010,Pipette tips 200ul,Looking for box of tips,10,25.00,LOOKING_FOR,",
  ];
  return `${sample.join("\n")}\n`;
};

type PreparedRow = {
  row: number;
  supplierReference: string;
  kind: SurplusListingKind;
  title: string;
  description: string | null;
  quantity: number;
  expiresAt: Date | null;
  pricingType: SurplusPricingType;
  price: number | null;
};

const prepareRow = (raw: Record<string, unknown>): PreparedRow => {
  const row = Number(raw.__row) || 0;
  const supplierReference = cellString(raw.supplierReference);
  const title = cellString(raw.title);
  const description = cellString(raw.description) || null;
  const quantityRaw = cellString(raw.quantity);
  const priceRaw = cellString(raw.price);
  const kind = parseKind(cellString(raw.kind));
  const expiresAt = parseExpiresAtOptional(cellString(raw.expiresAt));

  if (!supplierReference) throw new Error("Supplier reference is required");
  if (supplierReference.length > 100) {
    throw new Error("Supplier reference must be 100 characters or less");
  }
  if (!title) throw new Error("Product name is required");
  if (title.length > 200) throw new Error("Product name must be 200 characters or less");
  if (description && description.length > 5000) {
    throw new Error("Description must be 5000 characters or less");
  }

  const quantity = Number(quantityRaw);
  if (!Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity < 1) {
    throw new Error("Quantity must be a whole number of at least 1");
  }

  let pricingType: SurplusPricingType = SurplusPricingType.FREE;
  let price: number | null = null;
  if (priceRaw) {
    const euros = Number(priceRaw);
    if (!Number.isFinite(euros) || euros <= 0) {
      throw new Error("Price must be a number greater than zero");
    }
    pricingType = SurplusPricingType.PAID;
    price = eurosToCents(euros);
  }

  return {
    row,
    supplierReference,
    kind,
    title,
    description,
    quantity,
    expiresAt,
    pricingType,
    price,
  };
};

/** Import rows for one owner: create valid rows; skip duplicates; collect errors. */
export const importSurplusRows = async (
  ownerId: string,
  rawRows: Record<string, unknown>[],
): Promise<SurplusImportReport> => {
  const errors: SurplusImportRowError[] = [];
  let created = 0;
  let skippedDuplicates = 0;
  let invalid = 0;

  const existing = await prisma.surplusListing.findMany({
    where: { ownerId, supplierReference: { not: null } },
    select: { supplierReference: true },
  });
  const known = new Set(
    existing
      .map((row) => row.supplierReference)
      .filter((ref): ref is string => Boolean(ref)),
  );
  const batchSeen = new Set<string>();

  for (const raw of rawRows) {
    const rowNum = Number(raw.__row) || 0;
    let prepared: PreparedRow;
    try {
      prepared = prepareRow(raw);
    } catch (err) {
      invalid += 1;
      errors.push({
        row: rowNum,
        code: "INVALID",
        message: err instanceof Error ? err.message : "Invalid row",
        reference: cellString(raw.supplierReference) || undefined,
      });
      continue;
    }

    if (known.has(prepared.supplierReference) || batchSeen.has(prepared.supplierReference)) {
      skippedDuplicates += 1;
      errors.push({
        row: prepared.row,
        code: "DUPLICATE",
        message: "Supplier reference already exists for this laboratory",
        reference: prepared.supplierReference,
      });
      continue;
    }

    try {
      await prisma.surplusListing.create({
        data: {
          ownerId,
          supplierReference: prepared.supplierReference,
          kind: prepared.kind,
          title: prepared.title,
          description: prepared.description,
          quantity: prepared.quantity,
          expiresAt: prepared.expiresAt,
          pricingType: prepared.pricingType,
          price: prepared.price,
        },
      });
      batchSeen.add(prepared.supplierReference);
      known.add(prepared.supplierReference);
      created += 1;
    } catch (err) {
      invalid += 1;
      errors.push({
        row: prepared.row,
        code: "INVALID",
        message: err instanceof Error ? err.message : "Failed to create listing",
        reference: prepared.supplierReference,
      });
    }
  }

  return { created, skippedDuplicates, invalid, errors };
};
