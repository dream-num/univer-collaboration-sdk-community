import type { ExchangeTaskError } from "../errors.js";
import type {
  ExchangeTaskKind,
  ExchangeTaskStatus,
  ExportTaskResult,
  ImportTaskResult,
} from "../types.js";

/**
 * Execution lease held by a worker while a task is `running`.
 * Used to detect crashed workers and fence stale completions.
 * @public
 */
export interface ExchangeTaskLease {
  readonly owner: string;
  readonly expiresAt: number;
}

/**
 * Persistent task record stored by `IExchangeTaskStore`.
 * Every field is plain JSON-serializable for cross-node storage.
 * @public
 */
export interface ExchangeTaskRecord {
  readonly taskID: string;
  readonly kind: ExchangeTaskKind;
  readonly userID: string;
  readonly status: ExchangeTaskStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lease?: ExchangeTaskLease;
  readonly result?: ImportTaskResult | ExportTaskResult;
  readonly error?: ExchangeTaskError;
  /** Unix ms timestamp after which a terminal (`done` / `failed`) record may be discarded. */
  readonly expiresAt?: number;
}

/** @public */
export interface ClaimExchangeTaskInput {
  readonly taskID: string;
  readonly owner: string;
  readonly now: number;
  readonly leaseExpiresAt: number;
}

/** @public */
export interface RenewExchangeTaskLeaseInput {
  readonly taskID: string;
  readonly owner: string;
  readonly now: number;
  readonly leaseExpiresAt: number;
}

/** @public */
export interface CompleteExchangeTaskInput {
  readonly taskID: string;
  readonly owner: string;
  readonly now: number;
  readonly expiresAt: number;
  readonly result: ImportTaskResult | ExportTaskResult;
}

/** @public */
export interface FailExchangeTaskInput {
  readonly taskID: string;
  readonly now: number;
  readonly expiresAt: number;
  readonly error: ExchangeTaskError;
  /** When set, requires the task to be `running` and owned by this worker. */
  readonly expectedOwner?: string;
  /** When true (together with `expectedOwner`), fails only if the owner's lease has expired at `now`. */
  readonly onlyIfLeaseExpired?: boolean;
}

/**
 * Persistence seam for Exchange task state.
 * Implementations must enforce atomic compare-and-swap (CAS) transitions so multiple nodes and
 * competing workers can safely share task state without overwriting terminal results or live leases.
 * @public
 */
export interface IExchangeTaskStore {
  /** Persists a new `pending` task record. Throws if `taskID` already exists. */
  create(record: ExchangeTaskRecord): Promise<void>;
  /** Returns the record for `taskID`, or `null` if missing or expired. */
  get(taskID: string): Promise<ExchangeTaskRecord | null>;
  /**
   * Atomically transitions `pending` -> `running` and records the worker lease.
   * Returns `false` if the task does not exist or is no longer `pending`.
   */
  claim(input: ClaimExchangeTaskInput): Promise<boolean>;
  /**
   * Atomically extends the lease while `status === "running"`, `lease.owner === owner`, and the
   * current lease has not yet expired at `now`. Returns `false` if the lease was lost.
   */
  renewLease(input: RenewExchangeTaskLeaseInput): Promise<boolean>;
  /**
   * Atomically transitions `running` -> `done` only when `lease.owner === owner`.
   * Returns `false` if the task already finished or was taken over by another owner.
   */
  complete(input: CompleteExchangeTaskInput): Promise<boolean>;
  /**
   * Atomically transitions a non-terminal task to `failed`:
   * - Without `expectedOwner`: transitions `pending` -> `failed` (e.g. dispatch failure).
   * - With `expectedOwner`: transitions `running` -> `failed` only if owned by `expectedOwner`.
   * - With `onlyIfLeaseExpired: true`: additionally requires `lease.expiresAt <= now`.
   */
  fail(input: FailExchangeTaskInput): Promise<boolean>;
  /** Releases resources created by this store (timers, internal buffers). */
  dispose?(): Promise<void>;
}
