import type { CollabContext, CustomData } from "@univerjs-pro/collaboration-service";
import { invalidRequest } from "../errors.js";
import {
  IMPORT_OUTPUT_TYPE,
  type ExchangeExportFormat,
  type ExportInput,
  type ExportRequest,
  type ImportInput,
  type ImportOutputType,
  type ImportRequest,
} from "../types.js";
import {
  requireSupportedExportType,
  requireSupportedImportType,
  resolveExportFormat,
} from "./formats.js";
import { normalizeExportOptions, normalizeImportOptions } from "./options.js";

export interface ResolvedContext {
  readonly userID: string;
  readonly customData: CustomData;
}

export interface ParsedExportRequest {
  readonly request: ExportRequest;
  readonly format: ExchangeExportFormat;
}

export function resolveContext(context: CollabContext): ResolvedContext {
  if (typeof context?.userID !== "string" || context.userID.length === 0) {
    throw invalidRequest("context.userID is required");
  }
  return { userID: context.userID, customData: context.customData ?? Object.create(null) };
}

export function parseImportRequest(input: ImportInput): ImportRequest {
  const type = requireSupportedImportType(input?.type);
  if (input.outputType !== IMPORT_OUTPUT_TYPE.Unit && input.outputType !== IMPORT_OUTPUT_TYPE.Json) {
    throw invalidRequest("outputType must be 1 or 2");
  }
  const outputType: ImportOutputType = input.outputType;
  const fileID = requireID(input.fileID, "fileID");
  const sourceUnitID = optionalID(input.sourceUnitID, "sourceUnitID");
  if (sourceUnitID !== undefined && outputType !== IMPORT_OUTPUT_TYPE.Unit) {
    throw invalidRequest("sourceUnitID requires outputType 1");
  }
  const options = normalizeImportOptions(type, input.options);
  return Object.freeze({
    type,
    outputType,
    fileID,
    ...(sourceUnitID === undefined ? {} : { sourceUnitID }),
    ...(options === undefined ? {} : { options }),
  });
}

export function parseExportRequest(input: ExportInput): ParsedExportRequest {
  const type = requireSupportedExportType(input?.type);
  const format = resolveExportFormat(type, input?.format);
  const unitID = optionalID(input?.unitID, "unitID");
  const jsonID = optionalID(input?.jsonID, "jsonID");
  if ((unitID === undefined) === (jsonID === undefined)) {
    throw invalidRequest("Exactly one of unitID and jsonID is required");
  }
  const options = normalizeExportOptions(type, format, input.options);
  const optional = options === undefined ? {} : { options };
  const request: ExportRequest =
    unitID !== undefined
      ? Object.freeze({ type, unitID, format, ...optional })
      : Object.freeze({ type, jsonID: jsonID!, format, ...optional });
  return { request, format };
}

function requireID(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidRequest(`${name} must be a non-empty string`);
  }
  return value;
}

// Absent IDs may arrive from HTTP JSON as undefined, null, or "".
function optionalID(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  return requireID(value, name);
}
