import { FileError } from "@univerjs-pro/collaboration-file-service";
import { CollabError } from "@univerjs-pro/collaboration-service";
import { ExchangeError, ExchangeErrorCode } from "@univerjs-pro/exchange-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExchangeServiceError, normalizeExchangeError } from "../src/errors.js";
import { MemoryExchangeTaskStore } from "../src/task/memory-task-store.js";
import { isLeaseExpired, toPublicExchangeTask } from "../src/task/task-state.js";
import type { ExchangeTaskRecord } from "../src/task/task-store.js";

afterEach(() => {
  vi.useRealTimers();
});

function pendingRecord(taskID: string, kind: "import" | "export" = "import", now = 1_000): ExchangeTaskRecord {
  return {
    taskID,
    kind,
    userID: "alice",
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };
}

describe("error normalization", () => {
  it("normalizes Exchange, File, Collab, exchange-node, and unknown errors into plain JSON codes", () => {
    expect(normalizeExchangeError(new ExchangeServiceError("FILE_NOT_FOUND", "missing"))).toEqual({
      code: "FILE_NOT_FOUND",
      message: "missing",
    });
    expect(normalizeExchangeError(new FileError("PAYLOAD_TOO_LARGE", "too big"))).toEqual({
      code: "PAYLOAD_TOO_LARGE",
      message: "too big",
    });
    expect(normalizeExchangeError(new CollabError("PERMISSION_DENIED", "forbidden"))).toEqual({
      code: "PERMISSION_DENIED",
      message: "forbidden",
    });
    expect(normalizeExchangeError(new ExchangeError(ExchangeErrorCode.INVALID_FILE, "corrupt zip"))).toEqual({
      code: "INVALID_FILE",
      message: "corrupt zip",
    });
    expect(normalizeExchangeError(new ExchangeError(ExchangeErrorCode.LICENSE_EXPORT_QUOTA_EXCEEDED, "quota"))).toEqual({
      code: "LICENSE_EXPORT_QUOTA_EXCEEDED",
      message: "quota",
    });
    expect(normalizeExchangeError(new Error("boom"))).toEqual({
      code: "INTERNAL_ERROR",
      message: "boom",
    });
  });
});

describe("MemoryExchangeTaskStore state machine, leases, and CAS fencing", () => {
  it("runs the normal lifecycle pending -> running -> renew -> done", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const store = new MemoryExchangeTaskStore();
    await store.create(pendingRecord("t1", "import", 1_000));

    expect(await store.claim({ taskID: "t1", owner: "w1", now: 1_100, leaseExpiresAt: 61_100 })).toBe(true);
    expect(await store.claim({ taskID: "t1", owner: "w2", now: 1_200, leaseExpiresAt: 61_200 })).toBe(false);

    const runningRecord = await store.get("t1");
    expect(runningRecord?.status).toBe("running");
    expect(toPublicExchangeTask(runningRecord!)).toEqual({
      taskID: "t1",
      kind: "import",
      status: "running",
      createdAt: 1_000,
      updatedAt: 1_100,
    });

    expect(await store.renewLease({ taskID: "t1", owner: "w1", now: 20_000, leaseExpiresAt: 80_000 })).toBe(true);
    expect(await store.renewLease({ taskID: "t1", owner: "w2", now: 20_000, leaseExpiresAt: 80_000 })).toBe(false);

    expect(
      await store.complete({
        taskID: "t1",
        owner: "w2",
        now: 25_000,
        expiresAt: 3_625_000,
        result: { outputType: 1, unitID: "u-wrong" },
      })
    ).toBe(false);

    expect(
      await store.complete({
        taskID: "t1",
        owner: "w1",
        now: 25_000,
        expiresAt: 3_625_000,
        result: { outputType: 1, unitID: "u-1" },
      })
    ).toBe(true);

    const stored = await store.get("t1");
    expect(stored).not.toBeNull();
    expect(toPublicExchangeTask(stored!)).toEqual({
      taskID: "t1",
      kind: "import",
      status: "done",
      result: { outputType: 1, unitID: "u-1" },
      createdAt: 1_000,
      updatedAt: 25_000,
    });

    // Terminal state is immutable.
    expect(
      await store.fail({
        taskID: "t1",
        expectedOwner: "w1",
        now: 26_000,
        expiresAt: 3_626_000,
        error: { code: "INTERNAL_ERROR", message: "late error" },
      })
    ).toBe(false);

    // Record disappears after terminal expiresAt.
    vi.setSystemTime(3_625_000);
    expect(await store.get("t1")).toBeNull();
    await store.dispose();
  });

  it("seals expired leases safely with CAS and blocks stale workers from completing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const store = new MemoryExchangeTaskStore();
    await store.create(pendingRecord("t2", "export", 1_000));
    await store.claim({ taskID: "t2", owner: "w1", now: 1_000, leaseExpiresAt: 61_000 });

    const beforeExpiry = await store.get("t2");
    expect(isLeaseExpired(beforeExpiry!, 60_999)).toBe(false);
    expect(isLeaseExpired(beforeExpiry!, 61_000)).toBe(true);

    expect(
      await store.fail({
        taskID: "t2",
        expectedOwner: "w1",
        onlyIfLeaseExpired: true,
        now: 50_000,
        expiresAt: 3_650_000,
        error: { code: "TASK_EXPIRED", message: "lease expired" },
      })
    ).toBe(false);

    expect(
      await store.fail({
        taskID: "t2",
        expectedOwner: "w1",
        onlyIfLeaseExpired: true,
        now: 61_000,
        expiresAt: 3_661_000,
        error: { code: "TASK_EXPIRED", message: "lease expired" },
      })
    ).toBe(true);

    expect(
      await store.complete({
        taskID: "t2",
        owner: "w1",
        now: 62_000,
        expiresAt: 3_662_000,
        result: { fileID: "f-late" },
      })
    ).toBe(false);

    const stored = await store.get("t2");
    expect(toPublicExchangeTask(stored!)).toMatchObject({
      taskID: "t2",
      status: "failed",
      error: { code: "TASK_EXPIRED" },
    });
    await store.dispose();
  });

  it("refuses to re-claim a running task even after its lease has expired (at-most-once)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const store = new MemoryExchangeTaskStore();
    await store.create(pendingRecord("t3", "export", 1_000));
    expect(await store.claim({ taskID: "t3", owner: "w1", now: 1_000, leaseExpiresAt: 61_000 })).toBe(true);

    expect(
      await store.claim({
        taskID: "t3",
        owner: "w2",
        now: 61_000,
        leaseExpiresAt: 121_000,
      })
    ).toBe(false);
    await store.dispose();
  });

  it("allows failing a pending task on dispatch error without an owner", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const store = new MemoryExchangeTaskStore();
    await store.create(pendingRecord("t4", "import", 1_000));

    expect(
      await store.fail({
        taskID: "t4",
        now: 1_010,
        expiresAt: 3_601_010,
        error: { code: "INTERNAL_ERROR", message: "queue unreachable" },
      })
    ).toBe(true);

    const stored = await store.get("t4");
    expect(stored?.status).toBe("failed");
    await store.dispose();
  });

  it("projects a corrupted done record without result as failed instead of pending", () => {
    const corrupted: ExchangeTaskRecord = {
      taskID: "t-corrupt",
      kind: "import",
      userID: "alice",
      status: "done",
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    expect(toPublicExchangeTask(corrupted)).toEqual({
      taskID: "t-corrupt",
      kind: "import",
      status: "failed",
      error: { code: "INTERNAL_ERROR", message: "Completed task is missing a valid result payload" },
      createdAt: 1_000,
      updatedAt: 2_000,
    });
  });
});
