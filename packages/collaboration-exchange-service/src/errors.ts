import { FileError, type FileErrorCode } from "@univerjs-pro/collaboration-file-service";
import { CollabError, type CollabErrorCode } from "@univerjs-pro/collaboration-service";

/**
 * Error codes returned on request calls by the Exchange Service or Endpoint
 * (as opposed to background task failures stored in `ExchangeTaskError`).
 * @public
 */
export type ExchangeServiceErrorCode =
  | "INVALID_REQUEST"
  | "UNAUTHENTICATED"
  | "FILE_NOT_FOUND"
  | "TASK_NOT_FOUND"
  | "SERVICE_BUSY"
  | "SERVICE_DISPOSED";

/**
 * Serializable error code stored inside a failed `ExchangeTask`.
 * Normalizes errors from Exchange, File, Collaboration, and `@univerjs-pro/exchange-node`
 * into stable string codes that survive cross-node persistence (PostgreSQL, Redis, etc.).
 * @public
 */
export type ExchangeTaskErrorCode =
  | ExchangeServiceErrorCode
  | "PERMISSION_DENIED"
  | "UNIT_NOT_FOUND"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_FORMAT"
  | "INVALID_FILE"
  | "INCOMPLETE_SNAPSHOT"
  | "CONVERSION_FAILED"
  | "TASK_EXPIRED"
  | "LICENSE_EXPORT_QUOTA_EXCEEDED"
  | "LICENSE_INVALID"
  | "LICENSE_POLICY_INVALID"
  | "LICENSE_NOT_YET_EFFECTIVE"
  | "LICENSE_UNIT_TYPE_REJECTED"
  | "LICENSE_VERSION_NOT_ALLOWED"
  | "LICENSE_DOMAIN_REJECTED"
  | "LICENSE_CONCURRENCY_TIMEOUT"
  | "LICENSE_USAGE_STATE_INVALID"
  | "LICENSE_USAGE_STORAGE_ERROR"
  | "INTERNAL_ERROR";

/**
 * Plain JSON-serializable failure recorded on a failed `ExchangeTask`.
 * @public
 */
export interface ExchangeTaskError {
  readonly code: ExchangeTaskErrorCode;
  readonly message: string;
}

/** @public */
export class ExchangeServiceError extends Error {
  readonly code: ExchangeServiceErrorCode;

  constructor(code: ExchangeServiceErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = "ExchangeServiceError";
    this.code = code;
  }
}

export function invalidRequest(message: string): ExchangeServiceError {
  return new ExchangeServiceError("INVALID_REQUEST", message);
}

// Missing files and files owned by another user report the same code so existence is not disclosed.
export function fileNotFound(fileID: string): ExchangeServiceError {
  return new ExchangeServiceError("FILE_NOT_FOUND", `File ${fileID} does not exist`);
}

// Missing tasks and tasks owned by another user report the same code so existence is not disclosed.
export function taskNotFound(taskID: string): ExchangeServiceError {
  return new ExchangeServiceError("TASK_NOT_FOUND", `Task ${taskID} does not exist`);
}

export function serviceBusy(message = "Exchange Service is busy; try again later"): ExchangeServiceError {
  return new ExchangeServiceError("SERVICE_BUSY", message);
}

export function serviceDisposed(): ExchangeServiceError {
  return new ExchangeServiceError("SERVICE_DISPOSED", "Exchange Service is disposed");
}

const FILE_ERROR_MAP: Readonly<Partial<Record<FileErrorCode, ExchangeTaskErrorCode>>> = {
  INVALID_REQUEST: "INVALID_REQUEST",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  UNAUTHENTICATED: "UNAUTHENTICATED",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  FILE_NOT_FOUND: "FILE_NOT_FOUND",
};

const COLLAB_ERROR_MAP: Readonly<Partial<Record<CollabErrorCode, ExchangeTaskErrorCode>>> = {
  UNAUTHENTICATED: "UNAUTHENTICATED",
  INVALID_REQUEST: "INVALID_REQUEST",
  UNIT_NOT_FOUND: "UNIT_NOT_FOUND",
  PERMISSION_DENIED: "PERMISSION_DENIED",
  LICENSE_INVALID: "LICENSE_INVALID",
  LICENSE_POLICY_INVALID: "LICENSE_POLICY_INVALID",
  LICENSE_VERSION_NOT_ALLOWED: "LICENSE_VERSION_NOT_ALLOWED",
  LICENSE_UNIT_TYPE_REJECTED: "LICENSE_UNIT_TYPE_REJECTED",
  LICENSE_DOMAIN_REJECTED: "LICENSE_DOMAIN_REJECTED",
};

const EXCHANGE_NODE_ERROR_MAP: Readonly<Record<string, ExchangeTaskErrorCode>> = {
  INVALID_ARGUMENT: "INVALID_REQUEST",
  UNSUPPORTED_FORMAT: "UNSUPPORTED_FORMAT",
  INVALID_FILE: "INVALID_FILE",
  INCOMPLETE_SNAPSHOT: "INCOMPLETE_SNAPSHOT",
  CONVERSION_FAILED: "CONVERSION_FAILED",
  LICENSE_EXPORT_QUOTA_EXCEEDED: "LICENSE_EXPORT_QUOTA_EXCEEDED",
  LICENSE_INVALID: "LICENSE_INVALID",
  LICENSE_POLICY_INVALID: "LICENSE_POLICY_INVALID",
  LICENSE_NOT_YET_EFFECTIVE: "LICENSE_NOT_YET_EFFECTIVE",
  LICENSE_UNIT_TYPE_REJECTED: "LICENSE_UNIT_TYPE_REJECTED",
  LICENSE_VERSION_NOT_ALLOWED: "LICENSE_VERSION_NOT_ALLOWED",
  LICENSE_CONCURRENCY_TIMEOUT: "LICENSE_CONCURRENCY_TIMEOUT",
  LICENSE_USAGE_STATE_INVALID: "LICENSE_USAGE_STATE_INVALID",
  LICENSE_USAGE_STORAGE_ERROR: "LICENSE_USAGE_STORAGE_ERROR",
};

// Normalizes any thrown error into a plain JSON-serializable ExchangeTaskError.
export function normalizeExchangeError(error: unknown): ExchangeTaskError {
  const message = error instanceof Error ? error.message : String(error);

  if (error instanceof ExchangeServiceError) {
    return { code: error.code, message };
  }
  if (error instanceof FileError) {
    return { code: FILE_ERROR_MAP[error.code] ?? "INTERNAL_ERROR", message };
  }
  if (error instanceof CollabError) {
    return { code: COLLAB_ERROR_MAP[error.code] ?? "INTERNAL_ERROR", message };
  }
  const nodeCode = readExchangeNodeErrorCode(error);
  if (nodeCode !== undefined) {
    return { code: EXCHANGE_NODE_ERROR_MAP[nodeCode] ?? "INTERNAL_ERROR", message };
  }
  return { code: "INTERNAL_ERROR", message };
}

// Duck-typed by name and string code so multiple installations of exchange-node still normalize cleanly.
function readExchangeNodeErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name !== "ExchangeError") {
    return undefined;
  }
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
