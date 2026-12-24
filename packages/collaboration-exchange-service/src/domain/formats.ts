import { UniverType } from "@univerjs/protocol";
import { invalidRequest } from "../errors.js";
import type { ExchangeExportFormat, ExchangeImportFormat } from "../types.js";

interface UnitExchangeCapability {
  readonly importFormats: readonly ExchangeImportFormat[];
  readonly exportFormats: readonly ExchangeExportFormat[];
  // Whether images and attachments can be externalized through FileService (CSV/TSV exports always exclude files).
  readonly externalFiles: boolean;
}

// Single capability table for supported Office/PDF/Board conversions.
// Board currently supports PPTX export; Mermaid -> Board JSON import uses a separate draft protocol.
const UNIT_CAPABILITIES: ReadonlyMap<UniverType, UnitExchangeCapability> = new Map([
  [UniverType.UNIVER_SHEET, { importFormats: ["xls", "xlsx", "csv", "tsv"], exportFormats: ["xlsx", "csv", "tsv"], externalFiles: true }],
  [UniverType.UNIVER_DOC, { importFormats: ["doc", "docx"], exportFormats: ["docx"], externalFiles: true }],
  [UniverType.UNIVER_SLIDE, { importFormats: ["ppt", "pptx"], exportFormats: ["pptx"], externalFiles: true }],
  [UniverType.UNIVER_BASE, { importFormats: ["xls", "xlsx", "csv", "tsv"], exportFormats: ["xlsx", "csv", "tsv"], externalFiles: false }],
  [UniverType.UNIVER_BOARD, { importFormats: [], exportFormats: ["pptx"], externalFiles: true }],
  [UniverType.UNIVER_PDF, { importFormats: ["pdf"], exportFormats: ["pdf"], externalFiles: true }],
]);

const EXPORT_CONTENT_TYPES: Readonly<Record<ExchangeExportFormat, string>> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
};

export function requireSupportedImportType(type: unknown): UniverType {
  if (typeof type === "number" && (UNIT_CAPABILITIES.get(type)?.importFormats.length ?? 0) > 0) {
    return type;
  }
  throw invalidRequest(`Unsupported import Unit type ${String(type)}`);
}

export function requireSupportedExportType(type: unknown): UniverType {
  if (typeof type === "number" && (UNIT_CAPABILITIES.get(type)?.exportFormats.length ?? 0) > 0) {
    return type;
  }
  throw invalidRequest(`Unsupported export Unit type ${String(type)}`);
}

export function resolveImportFormat(type: UniverType, fileName: string): ExchangeImportFormat {
  const dot = fileName.lastIndexOf(".");
  const extension = dot < 0 ? "" : fileName.slice(dot + 1).toLowerCase();
  const format = UNIT_CAPABILITIES.get(type)?.importFormats.find((candidate) => candidate === extension);
  if (!format) {
    throw invalidRequest(`Cannot import "${fileName}" as Unit type ${type}`);
  }
  return format;
}

export function resolveExportFormat(type: UniverType, format: unknown): ExchangeExportFormat {
  const resolved = UNIT_CAPABILITIES.get(type)?.exportFormats.find((candidate) => candidate === format);
  if (!resolved) {
    throw invalidRequest(`Cannot export Unit type ${type} as ${String(format)}`);
  }
  return resolved;
}

export function exportContentType(format: ExchangeExportFormat): string {
  return EXPORT_CONTENT_TYPES[format];
}

export function exportFileName(unitName: string | undefined, unitID: string, format: ExchangeExportFormat): string {
  const base = unitName?.trim() || unitID;
  return base.toLowerCase().endsWith(`.${format}`) ? base : `${base}.${format}`;
}

export function supportsExternalFilesOnImport(type: UniverType): boolean {
  return UNIT_CAPABILITIES.get(type)?.externalFiles ?? false;
}

export function supportsExternalFilesOnExport(type: UniverType, format: ExchangeExportFormat): boolean {
  return (UNIT_CAPABILITIES.get(type)?.externalFiles ?? false) && format !== "csv" && format !== "tsv";
}
