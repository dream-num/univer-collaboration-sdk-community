/** Public API manifest of this package; symbols not listed here are internal. */

// --- API: Service & Worker ---
export { UniverExchangeService } from "./service.js";
export type {
  IUniverExchangeService,
  UniverExchangeServiceCommonOptions,
  UniverExchangeServiceDispatchedOptions,
  UniverExchangeServiceEmbeddedOptions,
  UniverExchangeServiceOptions,
} from "./service.js";
export { ExchangeJobRunner } from "./job-runner.js";
export type { ExchangeJobRunOutcome, ExchangeJobRunnerOptions } from "./job-runner.js";

// --- API: Requests, Tasks, Middleware & Errors ---
export { IMPORT_OUTPUT_TYPE } from "./types.js";
export type {
  ExchangeBaseFormulaPolicy,
  ExchangeContext,
  ExchangeDisposeOptions,
  ExchangeExportFormat,
  ExchangeExportOptions,
  ExchangeImportFormat,
  ExchangeImportOptions,
  ExchangeRequest,
  ExchangeRuntimeConfig,
  ExchangeSnapshot,
  ExchangeTask,
  ExchangeTaskKind,
  ExchangeTaskStatus,
  ExportInput,
  ExportRequest,
  ExportTaskResult,
  IExchangeCollabService,
  ImportInput,
  ImportOutputType,
  ImportRequest,
  ImportTaskResult,
} from "./types.js";
export type {
  ExchangeMiddleware,
  ExchangeMiddlewareAction,
  ExchangeMiddlewareMap,
  ExchangeMiddlewareNext,
  ExportMiddlewareContext,
  ImportMiddlewareContext,
} from "./middleware.js";
export { ExchangeServiceError } from "./errors.js";
export type { ExchangeServiceErrorCode, ExchangeTaskError, ExchangeTaskErrorCode } from "./errors.js";

// --- SPI: Task Persistence ---
export type {
  ClaimExchangeTaskInput,
  CompleteExchangeTaskInput,
  ExchangeTaskLease,
  ExchangeTaskRecord,
  FailExchangeTaskInput,
  IExchangeTaskStore,
  RenewExchangeTaskLeaseInput,
} from "./task/task-store.js";
export { MemoryExchangeTaskStore } from "./task/memory-task-store.js";

// --- SPI: Job Dispatch & Context Serialization ---
export type {
  ExchangeContextCodec,
  ExchangeJob,
  ExportExchangeJob,
  ExportJobSource,
  IExchangeJobDispatcher,
  ImportExchangeJob,
  ImportJobSource,
  SerializedExchangeContext,
} from "./dispatch/job-dispatcher.js";
