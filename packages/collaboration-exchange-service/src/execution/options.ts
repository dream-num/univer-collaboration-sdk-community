import type {
  BaseExportMode,
  BaseFormulaPolicy,
  BaseImportMode,
  BufferImportOptions,
  DocxCompatibilityMode,
  ExchangeFormat,
  ExportOptions,
  IExportFilesOptions,
  IExportOleOptions,
  IImportedFile,
  IImportFilesOptions,
} from "@univerjs-pro/exchange-node";
import { UniverType } from "@univerjs/protocol";
import { supportsExternalFilesOnExport, supportsExternalFilesOnImport } from "../domain/formats.js";
import { normalizeExportOptions, normalizeImportOptions } from "../domain/options.js";
import type {
  ExchangeBaseFormulaPolicy,
  ExchangeExportFormat,
  ExchangeExportOptions,
  ExchangeImportFormat,
  ExchangeImportOptions,
} from "../types.js";

// Exclusive translation boundary from Exchange's domain types + runtime callbacks into
// `@univerjs-pro/exchange-node` options. Keeping exchange-node field mapping (`worksheetId`,
// `convertThenValues`, `compatibilityMode`, `mode`, `formulaPolicy`, `unitId`) and format quirks
// (Base/CSV omitting `files`, PDF keeping fonts inline) here decouples public APIs and queued
// ExchangeJob payloads from exchange-node internals.

// Zero-runtime compile-time guard: fails `tsc` if upstream exchange-node renames any enum value
// that this boundary passes through directly as a string literal.
type AssertSubset<T extends U, U> = T;
export type ExchangeNodeEnumValueGuard = [
  AssertSubset<ExchangeImportFormat, `${ExchangeFormat}`>,
  AssertSubset<ExchangeExportFormat, `${ExchangeFormat}`>,
  AssertSubset<"auto" | "tables" | "sheets" | "hybrid", `${BaseImportMode}`>,
  AssertSubset<"tables" | "ranges", `${BaseExportMode}`>,
  AssertSubset<"modern" | "traditional", `${DocxCompatibilityMode}`>,
  AssertSubset<"convertThenValues" | "values" | "text" | "fail", `${BaseFormulaPolicy}`>,
];

export interface BuildImportOptionsInput {
  readonly type: UniverType;
  readonly format: ExchangeImportFormat;
  readonly fileName: string;
  readonly unitID?: string;
  readonly options?: ExchangeImportOptions;
  readonly storeFile?: IImportFilesOptions["store"];
}

export function buildImportOptions(input: BuildImportOptionsInput): BufferImportOptions {
  const normalized = normalizeImportOptions(input.type, input.options);
  const store =
    input.storeFile && supportsExternalFilesOnImport(input.type)
      ? wrapImportStoreForType(input.type, input.storeFile)
      : undefined;

  const result: Record<string, unknown> = {
    type: input.type,
    format: input.format,
    fileName: input.fileName,
  };

  if (input.unitID !== undefined) {
    result.unitId = input.unitID;
  }
  if (store) {
    result.files = { store };
  }

  // Sheet XLSX import intentionally omits `formulaCalculation` to keep exchange-node's default FORCED.
  if (input.type === UniverType.UNIVER_SHEET && normalized?.sheet) {
    if (normalized.sheet.minSheetRowCount !== undefined) {
      result.minSheetRowCount = normalized.sheet.minSheetRowCount;
    }
    if (normalized.sheet.minSheetColumnCount !== undefined) {
      result.minSheetColumnCount = normalized.sheet.minSheetColumnCount;
    }
  } else if (input.type === UniverType.UNIVER_BASE && normalized?.base?.xlsx) {
    const { baseMode, baseFormulaPolicy } = normalized.base.xlsx;
    if (baseMode !== undefined) {
      result.mode = baseMode;
    }
    if (baseFormulaPolicy !== undefined) {
      result.formulaPolicy = toBaseFormulaPolicy(baseFormulaPolicy);
    }
  } else if (input.type === UniverType.UNIVER_DOC && normalized?.doc?.docType !== undefined) {
    result.compatibilityMode = normalized.doc.docType;
  }

  return result as unknown as BufferImportOptions;
}

export type OnlineUnitLoader = Extract<IExportOleOptions, { attachmentSource: "online" }>["loadOnlineUnit"];

export interface BuildExportOptionsInput {
  readonly type: UniverType;
  readonly format: ExchangeExportFormat;
  readonly options?: ExchangeExportOptions;
  readonly loadFile?: IExportFilesOptions["load"];
  readonly loadOnlineUnit?: OnlineUnitLoader;
}

export function buildExportOptions(input: BuildExportOptionsInput): ExportOptions {
  const normalized = normalizeExportOptions(input.type, input.format, input.options);
  const acceptsExternalFiles = supportsExternalFilesOnExport(input.type, input.format);

  const result: Record<string, unknown> = {
    type: input.type,
    format: input.format,
  };

  if (acceptsExternalFiles && input.loadFile) {
    result.files = { load: input.loadFile };
  }
  if (acceptsExternalFiles && normalized?.oleAttachmentSource === "online" && input.loadOnlineUnit) {
    result.ole = {
      attachmentSource: "online",
      loadOnlineUnit: input.loadOnlineUnit,
    } satisfies IExportOleOptions;
  }

  const isCsv = input.format === "csv" || input.format === "tsv";
  // Sheet exports omit `formulaCalculation` to keep default FORCED (recalculating dynamic array spills).
  if (input.type === UniverType.UNIVER_SHEET && isCsv && normalized?.sheet?.csv?.sheetId) {
    result.csv = { worksheetId: normalized.sheet.csv.sheetId };
  } else if (input.type === UniverType.UNIVER_BASE) {
    if (isCsv && normalized?.base?.csv?.tableId) {
      result.csv = { tableId: normalized.base.csv.tableId };
    } else if (normalized?.base?.xlsx) {
      const { baseExportMode, baseFormulaPolicy } = normalized.base.xlsx;
      if (baseExportMode !== undefined) {
        result.mode = baseExportMode;
      }
      if (baseFormulaPolicy !== undefined) {
        result.formulaPolicy = toBaseFormulaPolicy(baseFormulaPolicy);
      }
    }
  }

  return result as unknown as ExportOptions;
}

function toBaseFormulaPolicy(policy: ExchangeBaseFormulaPolicy): string {
  return policy === "convert-then-values" ? "convertThenValues" : policy;
}

// SDK 1.4.0 workaround: externally stored PDF subset fonts drop some CJK glyphs in the PDF editor.
function wrapImportStoreForType(
  type: UniverType,
  store: IImportFilesOptions["store"]
): IImportFilesOptions["store"] {
  if (type !== UniverType.UNIVER_PDF) {
    return store;
  }
  return (file: IImportedFile) =>
    file.mimeType.startsWith("font/") ? Promise.resolve({ mode: "inline" }) : store(file);
}
