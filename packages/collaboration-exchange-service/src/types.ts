import type {
  CustomData,
  IUniverCollabService,
  UnitRuntimeConfig,
} from "@univerjs-pro/collaboration-service";
import type { ISheetBlock, ISnapshot, UniverType } from "@univerjs/protocol";
import type { ExchangeTaskError } from "./errors.js";

/**
 * The collaboration Service methods Exchange relies on. `UniverCollabService` satisfies this
 * directly; any custom wrapper must preserve the caller context unchanged.
 * @public
 */
export type IExchangeCollabService = Pick<
  IUniverCollabService,
  "createUnitFromSnapshot" | "getUnitLoadDataWithBlocks"
>;

/**
 * Runtime execution configuration for materializing Unit snapshots during exports.
 * Only `execution` applies because the materializer releases each Unit immediately after use.
 * @public
 */
export type ExchangeRuntimeConfig = Pick<UnitRuntimeConfig, "execution">;

/**
 * Graceful shutdown options shared by `UniverExchangeService.dispose` and `ExchangeJobRunner.dispose`.
 * @public
 */
export interface ExchangeDisposeOptions {
  /**
   * Optional grace period in milliseconds to wait for in-flight jobs before aborting uncommitted
   * work. Defaults to `0` (immediate abort of uncommitted work).
   */
  readonly timeoutMs?: number;
}

/** Supported source formats for Exchange imports. @public */
export type ExchangeImportFormat = "xls" | "xlsx" | "csv" | "tsv" | "doc" | "docx" | "ppt" | "pptx" | "pdf";

/** Supported target formats for Exchange exports. @public */
export type ExchangeExportFormat = "xlsx" | "csv" | "tsv" | "docx" | "pptx" | "pdf";

/** Protocol `outputType`: `1` creates a collaborative Unit, `2` writes snapshot JSON to a file. @public */
export type ImportOutputType = 1 | 2;

/**
 * Named constants for `ImportOutputType`.
 * @public
 */
export const IMPORT_OUTPUT_TYPE = {
  Unit: 1,
  Json: 2,
} as const satisfies Record<string, ImportOutputType>;

/** @public */
export type ExchangeTaskKind = "import" | "export";

/**
 * Task lifecycle states:
 * `pending` (queued) -> `running` (claimed by a worker with a lease) -> `done` | `failed` (terminal).
 * @public
 */
export type ExchangeTaskStatus = "pending" | "running" | "done" | "failed";

/** @public */
export type ImportTaskResult =
  | { readonly outputType: 1; readonly unitID: string }
  | { readonly outputType: 2; readonly jsonID: string };

/** `fileID` is an `HttpExport` file owned by the task creator. @public */
export interface ExportTaskResult {
  readonly fileID: string;
}

/**
 * Task view returned by `UniverExchangeService.getTask`.
 * @public
 */
export type ExchangeTask =
  | {
      readonly taskID: string;
      readonly kind: ExchangeTaskKind;
      readonly status: "pending" | "running";
      readonly createdAt: number;
      readonly updatedAt: number;
    }
  | {
      readonly taskID: string;
      readonly kind: "import";
      readonly status: "done";
      readonly result: ImportTaskResult;
      readonly createdAt: number;
      readonly updatedAt: number;
    }
  | {
      readonly taskID: string;
      readonly kind: "export";
      readonly status: "done";
      readonly result: ExportTaskResult;
      readonly createdAt: number;
      readonly updatedAt: number;
    }
  | {
      readonly taskID: string;
      readonly kind: ExchangeTaskKind;
      readonly status: "failed";
      readonly error: ExchangeTaskError;
      readonly createdAt: number;
      readonly updatedAt: number;
    };

/** Formula handling policy for Base XLSX import and export. @public */
export type ExchangeBaseFormulaPolicy = "convert-then-values" | "values" | "text" | "fail";

/** Optional per-type import settings validated before task creation. @public */
export interface ExchangeImportOptions {
  readonly sheet?: {
    /** Minimum row count for imported worksheets (non-negative safe integer). */
    readonly minSheetRowCount?: number;
    /** Minimum column count for imported worksheets (non-negative safe integer). */
    readonly minSheetColumnCount?: number;
  };
  readonly base?: {
    readonly xlsx?: {
      readonly baseMode?: "auto" | "tables" | "sheets" | "hybrid";
      readonly baseFormulaPolicy?: ExchangeBaseFormulaPolicy;
    };
  };
  readonly doc?: {
    /** Word layout compatibility mode for DOC/DOCX imports. */
    readonly docType?: "modern" | "traditional";
  };
}

/**
 * Optional per-type export settings validated before task creation.
 * CSV/TSV exports require `sheet.csv.sheetId` (Sheet) or `base.csv.tableId` (Base).
 * @public
 */
export interface ExchangeExportOptions {
  /**
   * Which version of converted OLE attachments to embed: `"original"` (default) or `"online"`.
   * `"online"` is supported only on exports that load external files (rejected for Base and CSV/TSV).
   */
  readonly oleAttachmentSource?: "original" | "online";
  readonly sheet?: {
    /** Accepted for protocol compatibility and ignored (URL images always export as placeholder). */
    readonly useImageUrl?: boolean;
    /** Required for Sheet CSV/TSV exports; identifies the worksheet to export. */
    readonly csv?: { readonly sheetId?: string };
  };
  readonly base?: {
    /** Required for Base CSV/TSV exports; identifies the table to export. */
    readonly csv?: { readonly tableId?: string };
    readonly xlsx?: {
      readonly baseExportMode?: "tables" | "ranges";
      readonly baseFormulaPolicy?: ExchangeBaseFormulaPolicy;
    };
  };
}

/** @public */
export interface ImportInput {
  readonly type: UniverType;
  readonly outputType: ImportOutputType;
  readonly fileID: string;
  readonly sourceUnitID?: string;
  readonly options?: ExchangeImportOptions;
}

/** Read-only view of an import request seen by middleware. @public */
export interface ImportRequest {
  readonly type: UniverType;
  readonly outputType: ImportOutputType;
  readonly fileID: string;
  readonly sourceUnitID?: string;
  readonly options?: ExchangeImportOptions;
}

/** Exactly one of `unitID` and `jsonID` must be set. @public */
export type ExportInput =
  | {
      readonly type: UniverType;
      readonly unitID: string;
      readonly jsonID?: undefined;
      readonly format: ExchangeExportFormat;
      readonly options?: ExchangeExportOptions;
    }
  | {
      readonly type: UniverType;
      readonly unitID?: undefined;
      readonly jsonID: string;
      readonly format: ExchangeExportFormat;
      readonly options?: ExchangeExportOptions;
    };

/** Read-only view of an export request seen by middleware. @public */
export type ExportRequest =
  | {
      readonly type: UniverType;
      readonly unitID: string;
      readonly format: ExchangeExportFormat;
      readonly options?: ExchangeExportOptions;
    }
  | {
      readonly type: UniverType;
      readonly jsonID: string;
      readonly format: ExchangeExportFormat;
      readonly options?: ExchangeExportOptions;
    };

/** @public */
export type ExchangeRequest = ImportRequest | ExportRequest;

/** @public */
export interface ExchangeContext<TRequest extends ExchangeRequest = ExchangeRequest> {
  readonly userID: string;
  readonly customData: CustomData;
  readonly request: TRequest;
}

/** Decoded snapshot aggregate passed to `export` middleware for `jsonID` exports. @public */
export interface ExchangeSnapshot {
  readonly snapshot: Readonly<ISnapshot>;
  readonly sheetBlocks: readonly ISheetBlock[];
}
