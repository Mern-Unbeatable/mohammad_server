import { describe, expect, it } from "vitest";
import {
  buildSurplusImportTemplateCsv,
  parseSurplusImportBuffer,
  SURPLUS_IMPORT_HEADERS,
} from "@/modules/user/surplus/surplus.import";

describe("surplus.import parsing", () => {
  it("builds a CSV template with required headers", () => {
    const csv = buildSurplusImportTemplateCsv();
    for (const header of SURPLUS_IMPORT_HEADERS) {
      expect(csv).toContain(header);
    }
    expect(csv).toContain("LAB-ACN-001");
  });

  it("parses CSV rows with flexible headers and defaults kind", () => {
    const csv = [
      "Supplier Reference,Product Name,Quantity,Price",
      "REF-1,Acetonitrile,3,",
      "REF-2,Tips,1,12.5",
    ].join("\n");
    const rows = parseSurplusImportBuffer(Buffer.from(csv, "utf8"), "sample.csv");
    expect(rows).toHaveLength(2);
    expect(rows[0].supplierReference).toBe("REF-1");
    expect(rows[0].title).toBe("Acetonitrile");
    expect(rows[1].price).toBe("12.5");
  });

  it("rejects files over the row cap", () => {
    const lines = ["Supplier Reference,Product Name,Quantity"];
    for (let i = 0; i < 501; i += 1) {
      lines.push(`R${i},Product ${i},1`);
    }
    expect(() =>
      parseSurplusImportBuffer(Buffer.from(lines.join("\n"), "utf8"), "big.csv"),
    ).toThrow(/500/);
  });

  it("requires supplier reference and product name columns", () => {
    const csv = "Name,Qty\nFoo,1\n";
    expect(() =>
      parseSurplusImportBuffer(Buffer.from(csv, "utf8"), "bad.csv"),
    ).toThrow(/Supplier Reference/);
  });
});
