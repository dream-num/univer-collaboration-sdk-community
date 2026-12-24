import type { ServerResponse } from "node:http";
import {
  ExchangeServiceError,
  type ExchangeServiceErrorCode,
  type ExchangeTaskError,
  type ExchangeTaskErrorCode,
} from "@univerjs-pro/collaboration-exchange-service";
import { FileError, type FileErrorCode } from "@univerjs-pro/collaboration-file-service";
import { CollabError, type CollabErrorCode } from "@univerjs-pro/collaboration-service";
import { NodeTransportError } from "@univerjs-pro/collaboration-transport-node";
import { ErrorCode, type IError } from "@univerjs/protocol";

export const OK_ERROR: IError = { code: ErrorCode.OK, message: "" };

// Maps a request-phase thrown error to a protocol IError. Unrecognized exceptions (including plain
// Errors thrown by middleware) become INTERNAL_ERROR while keeping their message.
export function protocolError(error: unknown): IError {
  return { code: protocolCode(error), message: error instanceof Error ? error.message : String(error) };
}

// Maps a normalized serializable ExchangeTaskError from a failed task to a protocol IError.
export function taskProtocolError(error: ExchangeTaskError): IError {
  return { code: TASK_CODES[error.code] ?? ErrorCode.INTERNAL_ERROR, message: error.message };
}

// All three routes return business errors with HTTP 200 and the code in error.code: the frontend
// HTTPService throws on non-2xx responses, and exchange-client then drops the error code.
export function writeJson(response: ServerResponse, body: object): void {
  if (response.writableEnded || response.destroyed) return;
  response.statusCode = 200;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}

const SERVICE_CODES: Readonly<Record<ExchangeServiceErrorCode, ErrorCode>> = {
  INVALID_REQUEST: ErrorCode.INVALID_ARGUMENT,
  UNAUTHENTICATED: ErrorCode.UNAUTHENTICATED,
  FILE_NOT_FOUND: ErrorCode.NOT_FOUND,
  TASK_NOT_FOUND: ErrorCode.NOT_FOUND,
  SERVICE_BUSY: ErrorCode.TOO_MANY_REQUESTS,
  SERVICE_DISPOSED: ErrorCode.INTERNAL_ERROR,
};

const TASK_CODES: Readonly<Record<ExchangeTaskErrorCode, ErrorCode>> = {
  INVALID_REQUEST: ErrorCode.INVALID_ARGUMENT,
  UNAUTHENTICATED: ErrorCode.UNAUTHENTICATED,
  FILE_NOT_FOUND: ErrorCode.NOT_FOUND,
  TASK_NOT_FOUND: ErrorCode.NOT_FOUND,
  SERVICE_BUSY: ErrorCode.TOO_MANY_REQUESTS,
  SERVICE_DISPOSED: ErrorCode.INTERNAL_ERROR,
  PERMISSION_DENIED: ErrorCode.PERMISSION_DENIED,
  UNIT_NOT_FOUND: ErrorCode.NOT_FOUND,
  PAYLOAD_TOO_LARGE: ErrorCode.INVALID_ARGUMENT,
  UNSUPPORTED_FORMAT: ErrorCode.INVALID_ARGUMENT,
  INVALID_FILE: ErrorCode.INVALID_ARGUMENT,
  INCOMPLETE_SNAPSHOT: ErrorCode.INVALID_ARGUMENT,
  CONVERSION_FAILED: ErrorCode.INTERNAL_ERROR,
  TASK_EXPIRED: ErrorCode.INTERNAL_ERROR,
  LICENSE_EXPORT_QUOTA_EXCEEDED: ErrorCode.LICENSE_EXPORT_QUOTA_EXCEEDED,
  LICENSE_INVALID: ErrorCode.LICENSE_INVALID,
  LICENSE_POLICY_INVALID: ErrorCode.LICENSE_POLICY_INVALID,
  LICENSE_NOT_YET_EFFECTIVE: ErrorCode.LICENSE_NOT_YET_EFFECTIVE,
  LICENSE_UNIT_TYPE_REJECTED: ErrorCode.LICENSE_UNIT_TYPE_REJECTED,
  LICENSE_VERSION_NOT_ALLOWED: ErrorCode.LICENSE_VERSION_NOT_ALLOWED,
  LICENSE_DOMAIN_REJECTED: ErrorCode.LICENSE_DOMAIN_REJECTED,
  LICENSE_CONCURRENCY_TIMEOUT: ErrorCode.LICENSE_CONCURRENCY_TIMEOUT,
  LICENSE_USAGE_STATE_INVALID: ErrorCode.LICENSE_USAGE_STATE_INVALID,
  LICENSE_USAGE_STORAGE_ERROR: ErrorCode.LICENSE_USAGE_STORAGE_ERROR,
  INTERNAL_ERROR: ErrorCode.INTERNAL_ERROR,
};

// Same mapping as the File Endpoint.
const FILE_CODES: Readonly<Record<FileErrorCode, ErrorCode>> = {
  INVALID_REQUEST: ErrorCode.INVALID_ARGUMENT,
  PAYLOAD_TOO_LARGE: ErrorCode.INVALID_ARGUMENT,
  UNAUTHENTICATED: ErrorCode.UNAUTHENTICATED,
  PERMISSION_DENIED: ErrorCode.PERMISSION_DENIED,
  FILE_NOT_FOUND: ErrorCode.NOT_FOUND,
  UPLOAD_TIMEOUT: ErrorCode.INTERNAL_ERROR,
  STORAGE_FAILURE: ErrorCode.INTERNAL_ERROR,
  SERVICE_DISPOSED: ErrorCode.INTERNAL_ERROR,
};

// Same mapping as the collaboration Endpoint uses for CollabError.
const COLLAB_CODES: Readonly<Record<CollabErrorCode, ErrorCode>> = {
  UNAUTHENTICATED: ErrorCode.UNAUTHENTICATED,
  INVALID_REQUEST: ErrorCode.INVALID_ARGUMENT,
  UNIT_NOT_FOUND: ErrorCode.NOT_FOUND,
  PERMISSION_DENIED: ErrorCode.PERMISSION_DENIED,
  OT_CONFLICT: ErrorCode.APPLY_REJECT,
  REVISION_MISMATCH: ErrorCode.CHANGESET_REVISION_CONFILICT,
  ADAPTER_FAILURE: ErrorCode.INTERNAL_ERROR,
  INTERNAL_ERROR: ErrorCode.INTERNAL_ERROR,
  LICENSE_INVALID: ErrorCode.LICENSE_INVALID,
  LICENSE_POLICY_INVALID: ErrorCode.LICENSE_POLICY_INVALID,
  LICENSE_VERSION_NOT_ALLOWED: ErrorCode.LICENSE_VERSION_NOT_ALLOWED,
  LICENSE_UNIT_TYPE_REJECTED: ErrorCode.LICENSE_UNIT_TYPE_REJECTED,
  LICENSE_DOMAIN_REJECTED: ErrorCode.LICENSE_DOMAIN_REJECTED,
};

function protocolCode(error: unknown): ErrorCode {
  if (error instanceof ExchangeServiceError) return SERVICE_CODES[error.code];
  if (error instanceof FileError) return FILE_CODES[error.code] ?? ErrorCode.INTERNAL_ERROR;
  if (error instanceof CollabError) return COLLAB_CODES[error.code] ?? ErrorCode.INTERNAL_ERROR;
  if (error instanceof NodeTransportError) {
    return error.code === "TRANSPORT_DISPOSED" ? ErrorCode.INTERNAL_ERROR : ErrorCode.INVALID_ARGUMENT;
  }
  return ErrorCode.INTERNAL_ERROR;
}
