import { UniverType } from "@univerjs/protocol";
import { invalidRequest } from "../errors.js";
import type {
  ExchangeBaseFormulaPolicy,
  ExchangeExportFormat,
  ExchangeExportOptions,
  ExchangeImportOptions,
} from "../types.js";
import { supportsExternalFilesOnExport } from "./formats.js";

// Pure domain validation and whitelist sanitization for frontend import/export options.
// Produces clean, plain-JSON ExchangeImportOptions / ExchangeExportOptions independent of
// `@univerjs-pro/exchange-node` parameter naming; translation to exchange-node happens exclusively
// in `execution/options.ts`.

const BASE_IMPORT_MODES = ["auto", "tables", "sheets", "hybrid"] as const;
const BASE_EXPORT_MODES = ["tables", "ranges"] as const;
const BASE_FORMULA_POLICIES: readonly ExchangeBaseFormulaPolicy[] = [
  "convert-then-values",
  "values",
  "text",
  "fail",
];
const DOC_TYPES = ["modern", "traditional"] as const;
const OLE_ATTACHMENT_SOURCES = ["original", "online"] as const;

export function normalizeImportOptions(
  type: UniverType,
  options: unknown
): ExchangeImportOptions | undefined {
  const root = optionalObject(options, "options");
  if (!root) {
    return undefined;
  }

  if (type === UniverType.UNIVER_SHEET) {
    const sheet = optionalObject(root.sheet, "options.sheet");
    const minSheetRowCount = optionalCount(sheet?.minSheetRowCount, "options.sheet.minSheetRowCount");
    const minSheetColumnCount = optionalCount(sheet?.minSheetColumnCount, "options.sheet.minSheetColumnCount");
    if (minSheetRowCount === undefined && minSheetColumnCount === undefined) {
      return undefined;
    }
    return {
      sheet: {
        ...(minSheetRowCount !== undefined ? { minSheetRowCount } : {}),
        ...(minSheetColumnCount !== undefined ? { minSheetColumnCount } : {}),
      },
    };
  }

  if (type === UniverType.UNIVER_BASE) {
    const base = optionalObject(root.base, "options.base");
    const xlsx = optionalObject(base?.xlsx, "options.base.xlsx");
    const baseMode = optionalOneOf(xlsx?.baseMode, BASE_IMPORT_MODES, "options.base.xlsx.baseMode");
    const baseFormulaPolicy = optionalOneOf(
      xlsx?.baseFormulaPolicy,
      BASE_FORMULA_POLICIES,
      "options.base.xlsx.baseFormulaPolicy"
    );
    if (baseMode === undefined && baseFormulaPolicy === undefined) {
      return undefined;
    }
    return {
      base: {
        xlsx: {
          ...(baseMode !== undefined ? { baseMode } : {}),
          ...(baseFormulaPolicy !== undefined ? { baseFormulaPolicy } : {}),
        },
      },
    };
  }

  if (type === UniverType.UNIVER_DOC) {
    const doc = optionalObject(root.doc, "options.doc");
    const docType = optionalOneOf(doc?.docType, DOC_TYPES, "options.doc.docType");
    return docType === undefined ? undefined : { doc: { docType } };
  }

  return undefined;
}

export function normalizeExportOptions(
  type: UniverType,
  format: ExchangeExportFormat,
  options: unknown
): ExchangeExportOptions | undefined {
  const root = optionalObject(options, "options");

  const oleAttachmentSource = optionalOneOf(
    root?.oleAttachmentSource,
    OLE_ATTACHMENT_SOURCES,
    "options.oleAttachmentSource"
  );
  if (oleAttachmentSource === "online" && !supportsExternalFilesOnExport(type, format)) {
    throw invalidRequest(`options.oleAttachmentSource "online" is not supported for this export`);
  }

  const isCsv = format === "csv" || format === "tsv";
  let sheetOptions: ExchangeExportOptions["sheet"];
  let baseOptions: ExchangeExportOptions["base"];

  if (type === UniverType.UNIVER_SHEET && isCsv) {
    // options.sheet.useImageUrl is intentionally ignored (URL images always export as placeholder).
    const sheet = optionalObject(root?.sheet, "options.sheet");
    const csv = optionalObject(sheet?.csv, "options.sheet.csv");
    const sheetId = requiredSelector(csv?.sheetId, "options.sheet.csv.sheetId");
    sheetOptions = { csv: { sheetId } };
  } else if (type === UniverType.UNIVER_BASE) {
    const base = optionalObject(root?.base, "options.base");
    if (isCsv) {
      const csv = optionalObject(base?.csv, "options.base.csv");
      const tableId = requiredSelector(csv?.tableId, "options.base.csv.tableId");
      baseOptions = { csv: { tableId } };
    } else {
      const xlsx = optionalObject(base?.xlsx, "options.base.xlsx");
      const baseExportMode = optionalOneOf(
        xlsx?.baseExportMode,
        BASE_EXPORT_MODES,
        "options.base.xlsx.baseExportMode"
      );
      const baseFormulaPolicy = optionalOneOf(
        xlsx?.baseFormulaPolicy,
        BASE_FORMULA_POLICIES,
        "options.base.xlsx.baseFormulaPolicy"
      );
      if (baseExportMode !== undefined || baseFormulaPolicy !== undefined) {
        baseOptions = {
          xlsx: {
            ...(baseExportMode !== undefined ? { baseExportMode } : {}),
            ...(baseFormulaPolicy !== undefined ? { baseFormulaPolicy } : {}),
          },
        };
      }
    }
  }

  if (oleAttachmentSource === undefined && sheetOptions === undefined && baseOptions === undefined) {
    return undefined;
  }

  return {
    ...(oleAttachmentSource !== undefined ? { oleAttachmentSource } : {}),
    ...(sheetOptions !== undefined ? { sheet: sheetOptions } : {}),
    ...(baseOptions !== undefined ? { base: baseOptions } : {}),
  };
}

function optionalObject(value: unknown, name: string): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw invalidRequest(`${name} must be an object`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function optionalCount(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw invalidRequest(`${name} must be a non-negative integer`);
  }
  return value as number;
}

function optionalOneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw invalidRequest(`${name} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

// exchange-node requires an explicit CSV/TSV selector; it never defaults to the first sheet or table.
function requiredSelector(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidRequest(`${name} is required for CSV/TSV export`);
  }
  return value;
}
