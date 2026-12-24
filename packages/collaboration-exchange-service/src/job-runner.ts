import { randomUUID } from "node:crypto";
import type { IUniverFileService } from "@univerjs-pro/collaboration-file-service";
import { UnitSnapshotMaterializer, type ILogger } from "@univerjs-pro/collaboration-service";
import { deleteFileQuietly } from "./common/files.js";
import { CONSOLE_LOGGER, waitWithTimeout } from "./common/runtime.js";
import {
  DEFAULT_EXCHANGE_CONTEXT_CODEC,
  type ExchangeContextCodec,
  type ExchangeJob,
  type ExportExchangeJob,
  type ImportExchangeJob,
} from "./dispatch/job-dispatcher.js";
import { normalizeExchangeError, serviceDisposed, type ExchangeTaskError } from "./errors.js";
import { exportSnapshotJson, exportUnit } from "./execution/export.js";
import { importSnapshotJson, importUnit } from "./execution/import.js";
import { DEFAULT_TERMINAL_TASK_RETENTION_MS } from "./task/task-state.js";
import type { IExchangeTaskStore } from "./task/task-store.js";
import {
  IMPORT_OUTPUT_TYPE,
  type ExchangeDisposeOptions,
  type ExchangeRuntimeConfig,
  type ExportTaskResult,
  type IExchangeCollabService,
  type ImportTaskResult,
} from "./types.js";

// Default worker execution lease duration: 60 seconds.
const DEFAULT_TASK_LEASE_MS = 60_000;

/** @public */
export interface ExchangeJobRunnerOptions {
  /** Creates imported Units and reads exported Units; its middleware runs unchanged. */
  readonly collabService: IExchangeCollabService;
  /** Reads source uploads, stores/loads UnitEmbedded assets, and writes HttpExport results. */
  readonly fileService: IUniverFileService;
  /** Shared task store updated with claim, lease heartbeats, and terminal outcomes. */
  readonly taskStore: IExchangeTaskStore;
  /** Runtime config for the internal `UnitSnapshotMaterializer`. */
  readonly runtime?: ExchangeRuntimeConfig;
  /** Optional logger for background warnings (failed cleanup, lost leases). Defaults to console. */
  readonly logger?: ILogger;
  /** Context codec used to restore `CollabContext` from serialized job payloads. */
  readonly contextCodec?: ExchangeContextCodec;
  /**
   * Unique identifier prefix for this worker instance (each execution appends a per-attempt token
   * to form the opaque lease owner). Defaults to a random UUID.
   */
  readonly workerID?: string;
  /** Lease duration in milliseconds while executing a task. Defaults to `60_000`. */
  readonly leaseDurationMs?: number;
  /**
   * Heartbeat renewal interval in milliseconds. Must be less than `leaseDurationMs` (`0` disables heartbeats).
   * Defaults to one-third of `leaseDurationMs`.
   */
  readonly leaseRenewIntervalMs?: number;
  /** Retention duration in milliseconds for terminal (`done` / `failed`) records. Defaults to 1 hour. */
  readonly terminalRetentionMs?: number;
}

/**
 * Outcome returned by `ExchangeJobRunner.run(job)` for queue worker logging and observability.
 * @public
 */
export type ExchangeJobRunOutcome =
  | { readonly status: "completed" }
  | { readonly status: "failed"; readonly error: ExchangeTaskError }
  | { readonly status: "fenced" }
  | { readonly status: "skipped"; readonly reason: "disposed" | "not-claimed" };

type ExecutionAttempt =
  | { readonly ok: true; readonly result: ImportTaskResult | ExportTaskResult }
  | { readonly ok: false; readonly error: unknown };

/**
 * Executes `ExchangeJob` envelopes on a worker node (or inside the same process via the Service's
 * built-in queue). Owns task claiming, lease heartbeats, CAS result reporting, temporary input
 * cleanup, and graceful shutdown.
 * @public
 */
export class ExchangeJobRunner {
  private readonly _collabService: IExchangeCollabService;
  private readonly _fileService: IUniverFileService;
  private readonly _materializer: UnitSnapshotMaterializer;
  private readonly _taskStore: IExchangeTaskStore;
  private readonly _logger: ILogger;
  private readonly _contextCodec: ExchangeContextCodec;
  private readonly _workerID: string;
  private readonly _leaseDurationMs: number;
  private readonly _leaseRenewIntervalMs: number;
  private readonly _terminalRetentionMs: number;
  private readonly _inFlight = new Set<Promise<unknown>>();
  private readonly _activeHeartbeats = new Set<() => void>();
  private _accepting = true;
  private _aborted = false;
  private _disposePromise: Promise<void> | undefined;

  constructor(options: ExchangeJobRunnerOptions) {
    if (!options?.collabService) throw new TypeError("ExchangeJobRunner requires a collabService");
    if (!options?.fileService) throw new TypeError("ExchangeJobRunner requires a fileService");
    if (!options?.taskStore) throw new TypeError("ExchangeJobRunner requires a taskStore");

    const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_TASK_LEASE_MS;
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs < 1) {
      throw new RangeError("leaseDurationMs must be a positive integer");
    }
    const leaseRenewIntervalMs =
      options.leaseRenewIntervalMs ?? Math.max(1, Math.floor(leaseDurationMs / 3));
    if (
      !Number.isSafeInteger(leaseRenewIntervalMs) ||
      leaseRenewIntervalMs < 0 ||
      leaseRenewIntervalMs >= leaseDurationMs
    ) {
      throw new RangeError("leaseRenewIntervalMs must be an integer >= 0 and < leaseDurationMs");
    }

    this._collabService = options.collabService;
    this._fileService = options.fileService;
    this._materializer = new UnitSnapshotMaterializer(options.runtime);
    this._logger = options.logger ?? CONSOLE_LOGGER;
    this._taskStore = options.taskStore;
    this._contextCodec = options.contextCodec ?? DEFAULT_EXCHANGE_CONTEXT_CODEC;
    this._workerID = options.workerID ?? randomUUID();
    this._leaseDurationMs = leaseDurationMs;
    this._leaseRenewIntervalMs = leaseRenewIntervalMs;
    this._terminalRetentionMs = options.terminalRetentionMs ?? DEFAULT_TERMINAL_TASK_RETENTION_MS;
  }

  /**
   * Claims and executes one `ExchangeJob`. Safe to call from any external queue consumer
   * (BullMQ, PostgreSQL queue, SQS, etc.) as well as the Service's in-process queue.
   */
  run(job: ExchangeJob): Promise<ExchangeJobRunOutcome> {
    if (!this._accepting) {
      return Promise.resolve({ status: "skipped", reason: "disposed" });
    }
    const execution = this._executeJob(job);
    this._inFlight.add(execution);
    void execution.finally(() => this._inFlight.delete(execution)).catch(() => undefined);
    return execution;
  }

  /**
   * Stops claiming new jobs, optionally waits up to `timeoutMs` for in-flight jobs to finish
   * gracefully, then aborts remaining uncommitted work and disposes the internal materializer.
   */
  dispose(options: ExchangeDisposeOptions = {}): Promise<void> {
    if (this._disposePromise) {
      return this._disposePromise;
    }
    this._accepting = false;
    const timeoutMs = options.timeoutMs ?? 0;
    this._disposePromise = (async () => {
      if (timeoutMs > 0 && this._inFlight.size > 0) {
        await waitWithTimeout(Promise.allSettled([...this._inFlight]), timeoutMs);
      }
      this._aborted = true;
      for (const stopHeartbeat of [...this._activeHeartbeats]) {
        stopHeartbeat();
      }
      await this._materializer.dispose();
    })();
    return this._disposePromise;
  }

  private async _executeJob(job: ExchangeJob): Promise<ExchangeJobRunOutcome> {
    const startNow = Date.now();
    // Unique per-attempt lease token ensures a stale attempt cannot renew or commit after the same
    // runner reclaims an expired lease.
    const leaseOwner = `${this._workerID}:${randomUUID()}`;
    const claimed = await this._taskStore.claim({
      taskID: job.taskID,
      owner: leaseOwner,
      now: startNow,
      leaseExpiresAt: startNow + this._leaseDurationMs,
    });
    if (!claimed) {
      return { status: "skipped", reason: "not-claimed" };
    }
    if (this._aborted) {
      return { status: "fenced" };
    }

    let leaseLost = false;
    const heartbeat = this._startHeartbeat(job.taskID, leaseOwner, () => {
      leaseLost = true;
    });
    const assertActive = () => {
      if (this._aborted) {
        throw serviceDisposed();
      }
      if (leaseLost) {
        throw new Error(`Task ${job.taskID} lease lost`);
      }
    };

    // Phase A: run context deserialization and conversion isolated from taskStore commit errors so
    // any failure stops the heartbeat and a transient `complete()` error never falls back to `fail()`.
    let context: ReturnType<ExchangeContextCodec["deserialize"]> | undefined;
    let attempt: ExecutionAttempt;
    try {
      context = this._contextCodec.deserialize(job.context);
      const result =
        job.kind === "import"
          ? await this._runImport(job, context, assertActive)
          : await this._runExport(job, context, assertActive);
      assertActive();
      attempt = { ok: true, result };
    } catch (error) {
      attempt = { ok: false, error };
    } finally {
      heartbeat.stop();
    }

    // Phase B: commit terminal state with CAS fencing.
    let outcome: ExchangeJobRunOutcome;
    if (this._aborted || leaseLost) {
      outcome = { status: "fenced" };
    } else if (attempt.ok) {
      const finishedAt = Date.now();
      const committed = await this._taskStore.complete({
        taskID: job.taskID,
        owner: leaseOwner,
        now: finishedAt,
        expiresAt: finishedAt + this._terminalRetentionMs,
        result: attempt.result,
      });
      if (!committed) {
        this._logger.warn("Exchange job completion fenced out (lease lost or task already terminal)", {
          taskID: job.taskID,
          workerID: this._workerID,
          leaseOwner,
        });
        outcome = { status: "fenced" };
      } else {
        outcome = { status: "completed" };
      }
    } else {
      const failedAt = Date.now();
      const normalizedError = normalizeExchangeError(attempt.error);
      const committed = await this._taskStore.fail({
        taskID: job.taskID,
        expectedOwner: leaseOwner,
        now: failedAt,
        expiresAt: failedAt + this._terminalRetentionMs,
        error: normalizedError,
      });
      outcome = committed ? { status: "failed", error: normalizedError } : { status: "fenced" };
    }

    // Delete temporary input files (uploads / jsonID) once this worker finalized the task.
    // Attachments and collaborative Units are never deleted; File Service TTL covers crash cases.
    if (outcome.status === "completed" || outcome.status === "failed") {
      const temporaryFileID = temporaryInputFileOf(job);
      if (temporaryFileID !== undefined && context !== undefined && !this._aborted) {
        await deleteFileQuietly(this._fileService, temporaryFileID, context, this._logger);
      }
    }

    return outcome;
  }

  private async _runImport(
    job: ImportExchangeJob,
    context: ReturnType<ExchangeContextCodec["deserialize"]>,
    assertActive: () => void
  ): Promise<ImportTaskResult> {
    const input = {
      type: job.type,
      format: job.format,
      fileID: job.source.fileID,
      fileName: job.fileName,
      ...(job.options !== undefined ? { options: job.options } : {}),
    };

    if (job.outputType === IMPORT_OUTPUT_TYPE.Json) {
      const result = await importSnapshotJson(input, context, {
        fileService: this._fileService,
        assertActive,
      });
      return { outputType: IMPORT_OUTPUT_TYPE.Json, jsonID: result.jsonID };
    }

    const result = await importUnit(input, context, {
      collabService: this._collabService,
      fileService: this._fileService,
      logger: this._logger,
      assertActive,
    });
    return { outputType: IMPORT_OUTPUT_TYPE.Unit, unitID: result.unitID };
  }

  private async _runExport(
    job: ExportExchangeJob,
    context: ReturnType<ExchangeContextCodec["deserialize"]>,
    assertActive: () => void
  ): Promise<ExportTaskResult> {
    if (job.source.kind === "json") {
      return exportSnapshotJson(
        {
          type: job.type,
          format: job.format,
          jsonID: job.source.jsonID,
          ...(job.options !== undefined ? { options: job.options } : {}),
        },
        context,
        {
          collabService: this._collabService,
          fileService: this._fileService,
          materializer: this._materializer,
          assertActive,
        }
      );
    }

    return exportUnit(
      {
        type: job.type,
        format: job.format,
        unitID: job.source.unitID,
        ...(job.options !== undefined ? { options: job.options } : {}),
      },
      context,
      {
        collabService: this._collabService,
        fileService: this._fileService,
        materializer: this._materializer,
        assertActive,
      }
    );
  }

  private _startHeartbeat(taskID: string, leaseOwner: string, onLost: () => void): { stop(): void } {
    if (this._leaseRenewIntervalMs <= 0) {
      return { stop: () => undefined };
    }
    let stopped = false;
    let inProgress = false;
    const timer = setInterval(() => {
      if (stopped || inProgress || this._aborted) return;
      inProgress = true;
      const now = Date.now();
      void this._taskStore
        .renewLease({
          taskID,
          owner: leaseOwner,
          now,
          leaseExpiresAt: now + this._leaseDurationMs,
        })
        .then((renewed) => {
          if (!renewed && !stopped) {
            onLost();
            stop();
          }
        })
        .catch((error) => {
          this._logger.warn("Exchange lease renewal failed", {
            taskID,
            workerID: this._workerID,
            leaseOwner,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          inProgress = false;
        });
    }, this._leaseRenewIntervalMs);
    timer.unref?.();

    const stop = () => {
      if (stopped) return;
      stopped = true;
      this._activeHeartbeats.delete(stop);
      clearInterval(timer);
    };
    this._activeHeartbeats.add(stop);
    return { stop };
  }
}

function temporaryInputFileOf(job: ExchangeJob): string | undefined {
  if (job.kind === "import") {
    return job.source.kind === "upload" ? job.source.fileID : undefined;
  }
  return job.source.kind === "json" ? job.source.jsonID : undefined;
}
