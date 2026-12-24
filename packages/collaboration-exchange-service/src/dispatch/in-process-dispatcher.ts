import { serviceBusy, serviceDisposed } from "../errors.js";
import { waitWithTimeout } from "../common/runtime.js";
import type { ExchangeJob, IExchangeJobDispatcher } from "./job-dispatcher.js";

// Default maximum concurrent conversions inside one process.
export const DEFAULT_IN_PROCESS_CONCURRENCY = 2;

// Default maximum queued jobs waiting behind active conversions in one process.
export const DEFAULT_IN_PROCESS_MAX_QUEUE_SIZE = 100;

export interface InProcessJobDispatcherOptions {
  readonly concurrency?: number;
  readonly maxQueueSize?: number;
  readonly onDropQueued?: (job: ExchangeJob) => void | Promise<void>;
}

// Internal bounded in-process dispatcher with concurrency control and load shedding (SERVICE_BUSY).
export class InProcessJobDispatcher implements IExchangeJobDispatcher {
  private readonly _concurrency: number;
  private readonly _maxQueueSize: number;
  private readonly _onDropQueued: ((job: ExchangeJob) => void | Promise<void>) | undefined;
  private readonly _queue: ExchangeJob[] = [];
  private readonly _inFlight = new Set<Promise<void>>();
  private _active = 0;
  private _disposed = false;

  constructor(
    private readonly _execute: (job: ExchangeJob) => Promise<void>,
    options: InProcessJobDispatcherOptions = {}
  ) {
    const concurrency = options.concurrency ?? DEFAULT_IN_PROCESS_CONCURRENCY;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw new RangeError("concurrency must be a positive integer");
    }
    const maxQueueSize = options.maxQueueSize ?? DEFAULT_IN_PROCESS_MAX_QUEUE_SIZE;
    if (!Number.isSafeInteger(maxQueueSize) || maxQueueSize < 0) {
      throw new RangeError("maxQueueSize must be a non-negative integer");
    }
    this._concurrency = concurrency;
    this._maxQueueSize = maxQueueSize;
    this._onDropQueued = options.onDropQueued;
  }

  async dispatch(job: ExchangeJob): Promise<void> {
    if (this._disposed) {
      throw serviceDisposed();
    }
    if (this._active < this._concurrency) {
      this._launch(job);
      return;
    }
    if (this._queue.length < this._maxQueueSize) {
      this._queue.push(job);
      return;
    }
    throw serviceBusy();
  }

  get activeCount(): number {
    return this._active;
  }

  get queuedCount(): number {
    return this._queue.length;
  }

  // Stops accepting new jobs and drops queued (unstarted) jobs within a single timeout budget.
  // Optional waitForInFlight is for standalone usage; UniverExchangeService delegates waiting to ExchangeJobRunner.
  async dispose(options: { readonly waitForInFlight?: boolean; readonly timeoutMs?: number } = {}): Promise<void> {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    const deadline = options.timeoutMs !== undefined ? Date.now() + Math.max(0, options.timeoutMs) : undefined;
    const remaining = () => (deadline === undefined ? undefined : Math.max(0, deadline - Date.now()));

    const dropped = this._queue.splice(0);
    if (this._onDropQueued && dropped.length > 0) {
      const dropAll = Promise.allSettled(dropped.map((job) => this._onDropQueued!(job)));
      await waitWithTimeout(dropAll, remaining());
    }
    if (options.waitForInFlight && this._inFlight.size > 0) {
      await waitWithTimeout(Promise.allSettled([...this._inFlight]), remaining());
    }
  }

  private _launch(job: ExchangeJob): void {
    this._active += 1;
    const runPromise = Promise.resolve()
      .then(() => this._execute(job))
      .catch(() => undefined)
      .finally(() => {
        this._active -= 1;
        this._inFlight.delete(runPromise);
        this._drainNext();
      });
    this._inFlight.add(runPromise);
  }

  private _drainNext(): void {
    if (this._disposed || this._active >= this._concurrency) {
      return;
    }
    const next = this._queue.shift();
    if (next) {
      this._launch(next);
    }
  }
}
