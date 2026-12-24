import { randomUUID } from "node:crypto";
import type { IUniverFileService } from "@univerjs-pro/collaboration-file-service";
import type { CollabContext, Disposable, ILogger } from "@univerjs-pro/collaboration-service";
import { readFileBytes, requireAttachmentFile, requireUploadFile } from "./common/files.js";
import { CONSOLE_LOGGER } from "./common/runtime.js";
import { decodeSnapshotJson } from "./common/snapshot-json.js";
import { InProcessJobDispatcher } from "./dispatch/in-process-dispatcher.js";
import {
  DEFAULT_EXCHANGE_CONTEXT_CODEC,
  PASSTHROUGH_EXCHANGE_CONTEXT_CODEC,
  type ExchangeContextCodec,
  type ExchangeJob,
  type ExportExchangeJob,
  type ExportJobSource,
  type IExchangeJobDispatcher,
  type ImportExchangeJob,
  type ImportJobSource,
} from "./dispatch/job-dispatcher.js";
import { resolveImportFormat } from "./domain/formats.js";
import { parseExportRequest, parseImportRequest, resolveContext } from "./domain/request.js";
import { invalidRequest, normalizeExchangeError, serviceDisposed, taskNotFound } from "./errors.js";
import { ExchangeJobRunner } from "./job-runner.js";
import {
  ExchangeMiddlewareRegistry,
  type ExchangeMiddlewareAction,
  type ExchangeMiddlewareMap,
} from "./middleware.js";
import { MemoryExchangeTaskStore } from "./task/memory-task-store.js";
import {
  DEFAULT_PENDING_TASK_TIMEOUT_MS,
  DEFAULT_TERMINAL_TASK_RETENTION_MS,
  isLeaseExpired,
  isPendingExpired,
  toPublicExchangeTask,
} from "./task/task-state.js";
import type { ExchangeTaskRecord, IExchangeTaskStore } from "./task/task-store.js";
import {
  type ExchangeDisposeOptions,
  type ExchangeRuntimeConfig,
  type ExchangeSnapshot,
  type ExchangeTask,
  type ExportInput,
  type IExchangeCollabService,
  type ImportInput,
} from "./types.js";

/** Common options shared across embedded and dispatched modes. @public */
export interface UniverExchangeServiceCommonOptions {
  /** Source uploads and result files are verified and stored through this File Service. */
  readonly fileService: IUniverFileService;
  /** Optional logger for swallowed background failures. Defaults to console. */
  readonly logger?: ILogger;
  /** Context codec used to serialize `CollabContext` into `ExchangeJob`. */
  readonly contextCodec?: ExchangeContextCodec;
  /** Retention duration in milliseconds for terminal (`done` / `failed`) tasks. Defaults to 1 hour. */
  readonly terminalRetentionMs?: number;
  /**
   * Maximum duration in milliseconds a task may stay `pending` before `getTask()` lazily seals it
   * as failed (`TASK_EXPIRED`). Set to `0` to disable pending timeout. Defaults to 10 minutes.
   */
  readonly pendingTimeoutMs?: number;
}

/**
 * Embedded execution mode (single-node or multi-node with shared store):
 * the Service runs jobs in-process through an owned `ExchangeJobRunner` and bounded in-process queue.
 * Provide a shared `taskStore` (PostgreSQL / Redis) to share task status across identical nodes.
 * @public
 */
export interface UniverExchangeServiceEmbeddedOptions extends UniverExchangeServiceCommonOptions {
  /** Required in embedded mode so the internal `ExchangeJobRunner` can create and read Units. */
  readonly collabService: IExchangeCollabService;
  readonly dispatcher?: undefined;
  /** Optional shared task store. Defaults to an owned `MemoryExchangeTaskStore`. */
  readonly taskStore?: IExchangeTaskStore;
  /** Maximum concurrent in-process conversions. Defaults to `2`. */
  readonly concurrency?: number;
  /** Maximum queued jobs waiting for an in-process slot. Defaults to `100`. */
  readonly maxQueueSize?: number;
  /** Runtime config for the internal `UnitSnapshotMaterializer`. */
  readonly runtime?: ExchangeRuntimeConfig;
  /** Lease duration in milliseconds for the internal worker. Defaults to `60_000`. */
  readonly leaseDurationMs?: number;
  /** Heartbeat renewal interval in milliseconds for the internal worker. Defaults to one-third of `leaseDurationMs`. */
  readonly leaseRenewIntervalMs?: number;
}

/**
 * Dispatched execution mode (decoupled Exchange Service):
 * the Service only validates, authorizes, records `pending` tasks, and dispatches pure JSON
 * `ExchangeJob` envelopes to an external queue consumed by standalone `ExchangeJobRunner` workers.
 * @public
 */
export interface UniverExchangeServiceDispatchedOptions extends UniverExchangeServiceCommonOptions {
  readonly collabService?: undefined;
  /** Required in dispatched mode so Exchange Service and Exchange Workers share task state. */
  readonly taskStore: IExchangeTaskStore;
  /** Required external queue dispatcher (BullMQ, PostgreSQL queue, SQS, etc.). */
  readonly dispatcher: IExchangeJobDispatcher;
}

/** @public */
export type UniverExchangeServiceOptions =
  | UniverExchangeServiceEmbeddedOptions
  | UniverExchangeServiceDispatchedOptions;

/**
 * The Exchange Service contract: validates, authorizes, creates tasks, dispatches pure JSON jobs,
 * and serves creator-scoped task queries.
 * @public
 */
export interface IUniverExchangeService {
  /** Registers a middleware on `"import"` or `"export"` and returns a handle that unregisters it. */
  use<K extends ExchangeMiddlewareAction>(action: K, middleware: ExchangeMiddlewareMap[K]): Disposable;
  /**
   * Validates the input and source file ownership, runs `"import"` middleware, persists a pending
   * task, and dispatches it. Rejects without creating a task on validation or middleware failure,
   * and rejects with `SERVICE_BUSY` if the in-process queue is full.
   */
  createImportTask(input: ImportInput, context: CollabContext): Promise<string>;
  /**
   * Validates the input, runs `"export"` middleware, persists a pending task, and dispatches it.
   * Rejects without creating a task on validation or middleware failure, and rejects with
   * `SERVICE_BUSY` if the in-process queue is full.
   */
  createExportTask(input: ExportInput, context: CollabContext): Promise<string>;
  /** Returns the task only to its creator; missing tasks and other callers receive `TASK_NOT_FOUND`. */
  getTask(taskID: string, context: CollabContext): Promise<ExchangeTask>;
  /**
   * Stops accepting new requests and disposes owned internal components (default memory store,
   * in-process dispatcher, and embedded runner). Does not dispose caller-supplied dependencies.
   * Defaults to `timeoutMs = 0` (aborting uncommitted work immediately).
   */
  dispose(options?: ExchangeDisposeOptions): Promise<void>;
}

/**
 * Intake and query orchestrator for Office/PDF/Board import and export.
 * Supports single-node out of the box, multi-node with a shared `IExchangeTaskStore`, and
 * decoupled service-and-worker deployments via `IExchangeJobDispatcher` + `ExchangeJobRunner`.
 * @public
 */
export class UniverExchangeService implements IUniverExchangeService {
  private readonly _fileService: IUniverFileService;
  private readonly _taskStore: IExchangeTaskStore;
  private readonly _ownsTaskStore: boolean;
  private readonly _dispatcher: IExchangeJobDispatcher;
  private readonly _ownedDispatcher: InProcessJobDispatcher | undefined;
  private readonly _ownedRunner: ExchangeJobRunner | undefined;
  private readonly _middleware = new ExchangeMiddlewareRegistry();
  private readonly _contextCodec: ExchangeContextCodec;
  private readonly _terminalRetentionMs: number;
  private readonly _pendingTimeoutMs: number;
  private _disposePromise: Promise<void> | undefined;

  constructor(options: UniverExchangeServiceOptions) {
    if (!options?.fileService) {
      throw new TypeError("UniverExchangeService requires a fileService");
    }

    const pendingTimeoutMs = options.pendingTimeoutMs ?? DEFAULT_PENDING_TASK_TIMEOUT_MS;
    if (!Number.isSafeInteger(pendingTimeoutMs) || pendingTimeoutMs < 0) {
      throw new RangeError("pendingTimeoutMs must be a non-negative integer");
    }

    const logger = options.logger ?? CONSOLE_LOGGER;
    this._fileService = options.fileService;
    this._terminalRetentionMs = options.terminalRetentionMs ?? DEFAULT_TERMINAL_TASK_RETENTION_MS;
    this._pendingTimeoutMs = pendingTimeoutMs;

    if (options.dispatcher) {
      if (!options.taskStore) {
        throw new TypeError("UniverExchangeService requires a taskStore when dispatcher is provided");
      }
      this._contextCodec = options.contextCodec ?? DEFAULT_EXCHANGE_CONTEXT_CODEC;
      this._taskStore = options.taskStore;
      this._ownsTaskStore = false;
      this._dispatcher = options.dispatcher;
      this._ownedDispatcher = undefined;
      this._ownedRunner = undefined;
      return;
    }

    if (!options.collabService) {
      throw new TypeError("UniverExchangeService requires a collabService when no dispatcher is provided");
    }

    // In embedded mode without an explicit contextCodec, pass CollabContext through by reference
    // to match collaboration-service and file-service in-process semantics.
    this._contextCodec = options.contextCodec ?? PASSTHROUGH_EXCHANGE_CONTEXT_CODEC;

    if (options.taskStore) {
      this._taskStore = options.taskStore;
      this._ownsTaskStore = false;
    } else {
      this._taskStore = new MemoryExchangeTaskStore();
      this._ownsTaskStore = true;
    }

    const runner = new ExchangeJobRunner({
      collabService: options.collabService,
      fileService: options.fileService,
      taskStore: this._taskStore,
      logger,
      contextCodec: this._contextCodec,
      terminalRetentionMs: this._terminalRetentionMs,
      ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
      ...(options.leaseDurationMs !== undefined ? { leaseDurationMs: options.leaseDurationMs } : {}),
      ...(options.leaseRenewIntervalMs !== undefined ? { leaseRenewIntervalMs: options.leaseRenewIntervalMs } : {}),
    });

    const dispatcher = new InProcessJobDispatcher(
      async (job) => {
        try {
          await runner.run(job);
        } catch (error) {
          logger.error("In-process Exchange job failed unexpectedly", {
            taskID: job.taskID,
            error: error instanceof Error ? error.message : String(error),
          });
          // Best-effort ownerless fail: transitions `pending` -> `failed` when `claim()` threw,
          // and is a safe no-op if the task was already claimed (`running`) or finalized.
          const failedAt = Date.now();
          await this._taskStore
            .fail({
              taskID: job.taskID,
              now: failedAt,
              expiresAt: failedAt + this._terminalRetentionMs,
              error: normalizeExchangeError(error),
            })
            .catch((failError) => {
              logger.warn("Failed to mark errored pending Exchange task as failed", {
                taskID: job.taskID,
                error: failError instanceof Error ? failError.message : String(failError),
              });
            });
        }
      },
      {
        ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
        ...(options.maxQueueSize !== undefined ? { maxQueueSize: options.maxQueueSize } : {}),
        onDropQueued: async (job) => {
          const now = Date.now();
          await this._taskStore.fail({
            taskID: job.taskID,
            now,
            expiresAt: now + this._terminalRetentionMs,
            error: { code: "SERVICE_DISPOSED", message: "Exchange Service stopped before task started" },
          });
        },
      }
    );

    this._ownedRunner = runner;
    this._ownedDispatcher = dispatcher;
    this._dispatcher = dispatcher;
  }

  use<K extends ExchangeMiddlewareAction>(action: K, middleware: ExchangeMiddlewareMap[K]): Disposable {
    this._assertRunning();
    return this._middleware.use(action, middleware);
  }

  createImportTask(input: ImportInput, context: CollabContext): Promise<string> {
    return this._call(async () => {
      const ctx = resolveContext(context);
      const request = parseImportRequest(input);

      let source: ImportJobSource;
      let fileName: string;
      if (request.sourceUnitID !== undefined) {
        const attachment = await requireAttachmentFile(
          this._fileService,
          request.fileID,
          request.sourceUnitID,
          ctx
        );
        source = { kind: "attachment", fileID: request.fileID, unitID: request.sourceUnitID };
        fileName = attachment.name;
      } else {
        const uploaded = await requireUploadFile(this._fileService, request.fileID, ctx);
        source = { kind: "upload", fileID: request.fileID };
        fileName = uploaded.name;
      }

      const format = resolveImportFormat(request.type, fileName);
      await this._middleware.run("import", { ...ctx, request });
      this._assertRunning();

      const taskID = randomUUID();
      const job: ImportExchangeJob = {
        taskID,
        kind: "import",
        context: this._contextCodec.serialize(ctx),
        type: request.type,
        format,
        outputType: request.outputType,
        source,
        fileName,
        ...(request.options !== undefined ? { options: request.options } : {}),
      };
      await this._enqueueTask(job, ctx.userID);
      return taskID;
    });
  }

  createExportTask(input: ExportInput, context: CollabContext): Promise<string> {
    return this._call(async () => {
      const ctx = resolveContext(context);
      const { request, format } = parseExportRequest(input);

      let source: ExportJobSource;
      let snapshot: ExchangeSnapshot | undefined;
      if ("jsonID" in request) {
        await requireUploadFile(this._fileService, request.jsonID, ctx);
        const decoded = decodeSnapshotJson(await readFileBytes(this._fileService, request.jsonID, ctx));
        if (decoded.snapshot.type !== request.type) {
          throw invalidRequest(
            `Snapshot type ${decoded.snapshot.type} does not match Unit type ${request.type}`
          );
        }
        snapshot = decoded;
        source = { kind: "json", jsonID: request.jsonID };
      } else {
        source = { kind: "unit", unitID: request.unitID };
      }

      await this._middleware.run("export", {
        ...ctx,
        request,
        ...(snapshot !== undefined ? { snapshot } : {}),
      });
      this._assertRunning();

      const taskID = randomUUID();
      const job: ExportExchangeJob = {
        taskID,
        kind: "export",
        context: this._contextCodec.serialize(ctx),
        type: request.type,
        format,
        source,
        ...(request.options !== undefined ? { options: request.options } : {}),
      };
      await this._enqueueTask(job, ctx.userID);
      return taskID;
    });
  }

  getTask(taskID: string, context: CollabContext): Promise<ExchangeTask> {
    return this._call(async () => {
      const ctx = resolveContext(context);
      if (typeof taskID !== "string" || taskID.length === 0) {
        throw taskNotFound(String(taskID));
      }
      let record = await this._taskStore.get(taskID);
      if (!record || record.userID !== ctx.userID) {
        throw taskNotFound(taskID);
      }

      // Lazy expiry detection:
      // 1. A `pending` task that waited past `pendingTimeoutMs` without being claimed.
      // 2. A `running` task whose worker died and stopped renewing its execution lease.
      // Both seal atomically via CAS and re-read so a concurrent claim, renewal, or commit wins.
      const now = Date.now();
      let sealed = false;
      if (isPendingExpired(record, now, this._pendingTimeoutMs)) {
        await this._taskStore.fail({
          taskID: record.taskID,
          now,
          expiresAt: now + this._terminalRetentionMs,
          error: { code: "TASK_EXPIRED", message: "Pending task timed out before a worker claimed it" },
        });
        sealed = true;
      } else if (isLeaseExpired(record, now) && record.lease) {
        await this._taskStore.fail({
          taskID: record.taskID,
          expectedOwner: record.lease.owner,
          onlyIfLeaseExpired: true,
          now,
          expiresAt: now + this._terminalRetentionMs,
          error: { code: "TASK_EXPIRED", message: "Task execution lease expired" },
        });
        sealed = true;
      }
      if (sealed) {
        record = await this._taskStore.get(taskID);
        if (!record || record.userID !== ctx.userID) {
          throw taskNotFound(taskID);
        }
      }

      return toPublicExchangeTask(record);
    });
  }

  dispose(options: ExchangeDisposeOptions = {}): Promise<void> {
    if (this._disposePromise) {
      return this._disposePromise;
    }
    this._disposePromise = (async () => {
      this._middleware.clear();
      // Share one shutdown timeout budget across dropping queued jobs and draining in-flight runner work.
      // Both dispose() calls flip their accepting/disposed flags synchronously before any await.
      const timeoutMs = Math.max(0, options.timeoutMs ?? 0);
      const pending: Promise<void>[] = [];
      if (this._ownedDispatcher) {
        pending.push(this._ownedDispatcher.dispose({ waitForInFlight: false, timeoutMs }));
      }
      if (this._ownedRunner) {
        pending.push(this._ownedRunner.dispose({ timeoutMs }));
      }
      if (pending.length > 0) {
        await Promise.all(pending);
      }
      if (this._ownsTaskStore) {
        await this._taskStore.dispose?.();
      }
    })();
    return this._disposePromise;
  }

  // Persists the pending record first so fast workers can claim it immediately on dispatch.
  // If dispatch fails (e.g. SERVICE_BUSY or queue outage), marks the pending task failed before rethrowing.
  private async _enqueueTask(job: ExchangeJob, userID: string): Promise<void> {
    const now = Date.now();
    const record: ExchangeTaskRecord = {
      taskID: job.taskID,
      kind: job.kind,
      userID,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    await this._taskStore.create(record);
    try {
      await this._dispatcher.dispatch(job);
    } catch (error) {
      const failedAt = Date.now();
      await this._taskStore
        .fail({
          taskID: job.taskID,
          now: failedAt,
          expiresAt: failedAt + this._terminalRetentionMs,
          error: normalizeExchangeError(error),
        })
        .catch(() => undefined);
      throw error;
    }
  }

  private _call<T>(work: () => Promise<T>): Promise<T> {
    try {
      this._assertRunning();
      return work();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private _assertRunning(): void {
    if (this._disposePromise) {
      throw serviceDisposed();
    }
  }
}
