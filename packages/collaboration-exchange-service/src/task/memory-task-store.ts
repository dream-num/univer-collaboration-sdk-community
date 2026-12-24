import { invalidRequest } from "../errors.js";
import type {
  ClaimExchangeTaskInput,
  CompleteExchangeTaskInput,
  ExchangeTaskRecord,
  FailExchangeTaskInput,
  IExchangeTaskStore,
  RenewExchangeTaskLeaseInput,
} from "./task-store.js";
import { isLeaseExpired, isRecordExpired } from "./task-state.js";

interface StoredEntry {
  record: ExchangeTaskRecord;
  expiryTimer?: ReturnType<typeof setTimeout>;
}

/**
 * In-memory implementation of `IExchangeTaskStore` for single-node deployments and tests.
 * Enforces the exact same CAS and lease invariants as distributed stores.
 * @public
 */
export class MemoryExchangeTaskStore implements IExchangeTaskStore {
  private readonly _entries = new Map<string, StoredEntry>();

  async create(record: ExchangeTaskRecord): Promise<void> {
    if (this._entries.has(record.taskID)) {
      throw invalidRequest(`Task ${record.taskID} already exists`);
    }
    this._entries.set(record.taskID, { record: cloneRecord(record) });
  }

  async get(taskID: string): Promise<ExchangeTaskRecord | null> {
    const entry = this._entries.get(taskID);
    if (!entry) {
      return null;
    }
    if (isRecordExpired(entry.record, Date.now())) {
      this._deleteEntry(taskID, entry);
      return null;
    }
    return cloneRecord(entry.record);
  }

  async claim(input: ClaimExchangeTaskInput): Promise<boolean> {
    const entry = this._entries.get(input.taskID);
    if (!entry) {
      return false;
    }
    const { record } = entry;
    if (record.status !== "pending") {
      return false;
    }
    entry.record = {
      taskID: record.taskID,
      kind: record.kind,
      userID: record.userID,
      status: "running",
      createdAt: record.createdAt,
      updatedAt: input.now,
      lease: { owner: input.owner, expiresAt: input.leaseExpiresAt },
    };
    return true;
  }

  async renewLease(input: RenewExchangeTaskLeaseInput): Promise<boolean> {
    const entry = this._entries.get(input.taskID);
    if (!entry) {
      return false;
    }
    const { record } = entry;
    if (
      record.status !== "running" ||
      record.lease?.owner !== input.owner ||
      record.lease.expiresAt <= input.now
    ) {
      return false;
    }
    entry.record = {
      ...record,
      updatedAt: input.now,
      lease: { owner: input.owner, expiresAt: input.leaseExpiresAt },
    };
    return true;
  }

  async complete(input: CompleteExchangeTaskInput): Promise<boolean> {
    const entry = this._entries.get(input.taskID);
    if (!entry) {
      return false;
    }
    const { record } = entry;
    if (record.status !== "running" || record.lease?.owner !== input.owner) {
      return false;
    }
    const next: ExchangeTaskRecord = {
      taskID: record.taskID,
      kind: record.kind,
      userID: record.userID,
      status: "done",
      createdAt: record.createdAt,
      updatedAt: input.now,
      result: { ...input.result },
      expiresAt: input.expiresAt,
    };
    this._setTerminal(entry, next, input.now);
    return true;
  }

  async fail(input: FailExchangeTaskInput): Promise<boolean> {
    const entry = this._entries.get(input.taskID);
    if (!entry) {
      return false;
    }
    const { record } = entry;
    if (record.status === "done" || record.status === "failed") {
      return false;
    }

    if (input.expectedOwner !== undefined) {
      if (record.status !== "running" || record.lease?.owner !== input.expectedOwner) {
        return false;
      }
      if (input.onlyIfLeaseExpired && !isLeaseExpired(record, input.now)) {
        return false;
      }
    } else if (record.status !== "pending") {
      return false;
    }

    const next: ExchangeTaskRecord = {
      taskID: record.taskID,
      kind: record.kind,
      userID: record.userID,
      status: "failed",
      createdAt: record.createdAt,
      updatedAt: input.now,
      error: { code: input.error.code, message: input.error.message },
      expiresAt: input.expiresAt,
    };
    this._setTerminal(entry, next, input.now);
    return true;
  }

  async dispose(): Promise<void> {
    for (const entry of this._entries.values()) {
      if (entry.expiryTimer) {
        clearTimeout(entry.expiryTimer);
      }
    }
    this._entries.clear();
  }

  private _setTerminal(entry: StoredEntry, next: ExchangeTaskRecord, now: number): void {
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
    }
    entry.record = next;
    const delayMs = Math.max(0, (next.expiresAt ?? now) - now);
    const timer = setTimeout(() => {
      if (this._entries.get(next.taskID) === entry) {
        this._entries.delete(next.taskID);
      }
    }, delayMs);
    timer.unref?.();
    entry.expiryTimer = timer;
  }

  private _deleteEntry(taskID: string, entry: StoredEntry): void {
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
    }
    this._entries.delete(taskID);
  }
}

// Defensive plain-JSON copy to guarantee no caller mutates stored state through shared references.
function cloneRecord(record: ExchangeTaskRecord): ExchangeTaskRecord {
  return {
    ...record,
    ...(record.lease ? { lease: { ...record.lease } } : {}),
    ...(record.result ? { result: { ...record.result } } : {}),
    ...(record.error ? { error: { ...record.error } } : {}),
  };
}
