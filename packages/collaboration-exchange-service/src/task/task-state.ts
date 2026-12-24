import type { ExchangeTask, ExportTaskResult, ImportTaskResult } from "../types.js";
import type { ExchangeTaskRecord } from "./task-store.js";

// Default retention for terminal (done / failed) tasks: 1 hour.
export const DEFAULT_TERMINAL_TASK_RETENTION_MS = 60 * 60 * 1000;

// Default maximum duration a task may stay `pending` before `getTask()` seals it as `TASK_EXPIRED`: 10 minutes.
export const DEFAULT_PENDING_TASK_TIMEOUT_MS = 10 * 60 * 1000;

export function isPendingExpired(record: ExchangeTaskRecord, now: number, pendingTimeoutMs: number): boolean {
  return record.status === "pending" && pendingTimeoutMs > 0 && record.createdAt + pendingTimeoutMs <= now;
}

export function isLeaseExpired(record: ExchangeTaskRecord, now: number): boolean {
  return record.status === "running" && record.lease !== undefined && record.lease.expiresAt <= now;
}

export function isRecordExpired(record: ExchangeTaskRecord, now: number): boolean {
  return (
    (record.status === "done" || record.status === "failed") &&
    record.expiresAt !== undefined &&
    record.expiresAt <= now
  );
}

// Projects an internal persistent record into the caller-facing ExchangeTask union.
// A corrupted `done` record missing its result surfaces explicitly as `failed` instead of hanging as `pending`.
export function toPublicExchangeTask(record: ExchangeTaskRecord): ExchangeTask {
  if (record.status === "done") {
    if (record.kind === "import" && isImportTaskResult(record.result)) {
      return {
        taskID: record.taskID,
        kind: "import",
        status: "done",
        result: record.result,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    }
    if (record.kind === "export" && isExportTaskResult(record.result)) {
      return {
        taskID: record.taskID,
        kind: "export",
        status: "done",
        result: record.result,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    }
    return {
      taskID: record.taskID,
      kind: record.kind,
      status: "failed",
      error: { code: "INTERNAL_ERROR", message: "Completed task is missing a valid result payload" },
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  if (record.status === "failed") {
    return {
      taskID: record.taskID,
      kind: record.kind,
      status: "failed",
      error: record.error ?? { code: "INTERNAL_ERROR", message: "Task failed without error details" },
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  return {
    taskID: record.taskID,
    kind: record.kind,
    status: record.status === "running" ? "running" : "pending",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function isImportTaskResult(value: ImportTaskResult | ExportTaskResult | undefined): value is ImportTaskResult {
  return value !== undefined && "outputType" in value;
}

function isExportTaskResult(value: ImportTaskResult | ExportTaskResult | undefined): value is ExportTaskResult {
  return value !== undefined && "fileID" in value;
}
