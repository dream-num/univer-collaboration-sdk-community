import type { CollabContext } from "@univerjs-pro/collaboration-service";
import type { UniverType } from "@univerjs/protocol";
import { invalidRequest } from "../errors.js";
import type {
  ExchangeExportFormat,
  ExchangeExportOptions,
  ExchangeImportFormat,
  ExchangeImportOptions,
  ImportOutputType,
} from "../types.js";

/**
 * Plain JSON-serializable caller context embedded inside an `ExchangeJob`.
 * @public
 */
export interface SerializedExchangeContext {
  readonly userID: string;
  readonly customData?: Readonly<Record<string, unknown>>;
}

/**
 * Converts `CollabContext` across process/queue boundaries when Exchange Service and Exchange Workers are separated.
 *
 * When omitted:
 * - Embedded (in-process) mode forwards the caller's `customData` reference as-is.
 * - Dispatched (cross-process) mode serializes `customData` with `JSON.stringify` / `JSON.parse`:
 *   JSON-incompatible values (`undefined`, functions) are omitted, and unserializable values
 *   (circular references, `BigInt`) fail immediately on task creation. Provide a custom codec
 *   to whitelist fields or strip sensitive request-local entries before enqueueing.
 * @public
 */
export interface ExchangeContextCodec {
  serialize(context: CollabContext): SerializedExchangeContext;
  deserialize(serialized: SerializedExchangeContext): CollabContext;
}

// In-process passthrough codec used by embedded mode when no custom contextCodec is configured.
// Preserves the caller's customData reference without JSON round-tripping.
export const PASSTHROUGH_EXCHANGE_CONTEXT_CODEC: ExchangeContextCodec = {
  serialize: (context) => context,
  deserialize: (serialized) => serialized as CollabContext,
};

// Default cross-process context codec: copies userID and strictly JSON-clones customData
// (mirroring RedisSessionTicketStore), restoring a null-prototype object on the worker side.
export const DEFAULT_EXCHANGE_CONTEXT_CODEC: ExchangeContextCodec = {
  serialize(context) {
    if (!context.customData || Object.keys(context.customData).length === 0) {
      return { userID: context.userID };
    }
    const parsed = JSON.parse(JSON.stringify(context.customData)) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw invalidRequest("context.customData must serialize to a JSON object");
    }
    const customData = parsed as Record<string, unknown>;
    if (Object.keys(customData).length === 0) {
      return { userID: context.userID };
    }
    return {
      userID: context.userID,
      customData,
    };
  },
  deserialize(serialized) {
    const customData: Record<string, unknown> = Object.create(null);
    if (serialized.customData) {
      Object.assign(customData, serialized.customData);
    }
    return { userID: serialized.userID, customData };
  },
};

/** @public */
export type ImportJobSource =
  | { readonly kind: "upload"; readonly fileID: string }
  | { readonly kind: "attachment"; readonly fileID: string; readonly unitID: string };

/**
 * Claim-Check payload for an import task. Contains only lightweight references and validated
 * domain options so it can travel through any JSON message queue independently of underlying
 * conversion engine internals.
 * @public
 */
export interface ImportExchangeJob {
  readonly taskID: string;
  readonly kind: "import";
  readonly context: SerializedExchangeContext;
  readonly type: UniverType;
  readonly format: ExchangeImportFormat;
  readonly outputType: ImportOutputType;
  readonly source: ImportJobSource;
  readonly fileName: string;
  readonly options?: ExchangeImportOptions;
}

/** @public */
export type ExportJobSource =
  | { readonly kind: "unit"; readonly unitID: string }
  | { readonly kind: "json"; readonly jsonID: string };

/**
 * Claim-Check payload for an export task. Contains only lightweight references and validated
 * domain options so it can travel through any JSON message queue independently of underlying
 * conversion engine internals.
 * @public
 */
export interface ExportExchangeJob {
  readonly taskID: string;
  readonly kind: "export";
  readonly context: SerializedExchangeContext;
  readonly type: UniverType;
  readonly format: ExchangeExportFormat;
  readonly source: ExportJobSource;
  readonly options?: ExchangeExportOptions;
}

/**
 * Pure JSON-serializable job envelope passed from `UniverExchangeService` to `IExchangeJobDispatcher`
 * and executed by `ExchangeJobRunner.run(job)`.
 * @public
 */
export type ExchangeJob = ImportExchangeJob | ExportExchangeJob;

/**
 * Dispatch seam for Exchange jobs.
 * Single-node and multi-node shared-store deployments use the built-in bounded in-process queue;
 * decoupled service-and-worker deployments plug in an external queue (BullMQ, PostgreSQL queue, SQS, etc.)
 * whose workers call `ExchangeJobRunner.run`.
 * @public
 */
export interface IExchangeJobDispatcher {
  dispatch(job: ExchangeJob): Promise<void>;
  dispose?(): Promise<void>;
}
