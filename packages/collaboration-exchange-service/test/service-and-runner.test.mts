import { readFile } from "node:fs/promises";
import { MemoryDatabaseAdapter } from "@univerjs-pro/collaboration-database-memory";
import { MemoryFileBlobStore, MemoryFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-memory";
import { FileSource, UniverFileService, type FileContent } from "@univerjs-pro/collaboration-file-service";
import { CollabError, UniverCollabService, type CollabContext } from "@univerjs-pro/collaboration-service";
import { UniverType } from "@univerjs/protocol";
import { openWorkbook } from "ooxml-inspector";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InProcessJobDispatcher } from "../src/dispatch/in-process-dispatcher.js";
import {
  ExchangeJobRunner,
  ExchangeServiceError,
  MemoryExchangeTaskStore,
  UniverExchangeService,
  type ExchangeJob,
  type ExchangeTask,
  type IExchangeTaskStore,
} from "../src/index.js";

const alice: CollabContext = { userID: "alice" };
const bob: CollabContext = { userID: "bob" };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function* single(bytes: Uint8Array): FileContent {
  yield bytes;
}

async function uploadFixture(fileService: UniverFileService, name: string, user = alice): Promise<string> {
  const bytes = await readFile(new URL(`./fixtures/${name}`, import.meta.url));
  const record = await fileService.createFile(
    {
      name,
      contentType: "application/octet-stream",
      source: FileSource.HttpImport,
      assign: user.userID,
      content: single(bytes),
    },
    user
  );
  return record.fileID;
}

async function readStoredFile(fileService: UniverFileService, fileID: string, user = alice): Promise<Buffer> {
  const { content } = await fileService.openFile(fileID, user);
  const chunks: Uint8Array[] = [];
  for await (const chunk of content) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function waitForTerminal(
  service: UniverExchangeService,
  taskID: string,
  user = alice
): Promise<ExchangeTask> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const task = await service.getTask(taskID, user);
    if (task.status === "done" || task.status === "failed") {
      // Allow immediate post-commit temporary file cleanup to finish.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return task;
    }
    if (Date.now() > deadline) throw new Error(`Task ${taskID} did not finish in time`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function createSharedInfra() {
  const collabService = new UniverCollabService({
    dbAdapter: new MemoryDatabaseAdapter(),
    runtime: { execution: { mode: "in-process" } },
  });
  const fileService = new UniverFileService({
    database: new MemoryFileDatabaseAdapter(),
    blobStore: new MemoryFileBlobStore(),
    cleanup: false,
  });
  cleanups.push(async () => {
    await fileService.dispose();
    await collabService.dispose();
  });
  return { collabService, fileService };
}

describe("UniverExchangeService, ExchangeJobRunner, and horizontal scaling seams", () => {
  it("runs single-node import -> export end-to-end, enforces creator isolation, and cleans up uploads", async () => {
    const { collabService, fileService } = createSharedInfra();
    const service = new UniverExchangeService({
      collabService,
      fileService,
      runtime: { execution: { mode: "in-process" } },
    });
    cleanups.push(() => service.dispose());

    const uploadID = await uploadFixture(fileService, "seed.xlsx", alice);
    const importTaskID = await service.createImportTask(
      { type: UniverType.UNIVER_SHEET, outputType: 1, fileID: uploadID },
      alice
    );

    // Another user cannot see Alice's task.
    await expect(service.getTask(importTaskID, bob)).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });

    const importTask = await waitForTerminal(service, importTaskID, alice);
    expect(importTask).toMatchObject({ kind: "import", status: "done", result: { outputType: 1 } });
    if (importTask.status !== "done" || importTask.kind !== "import" || importTask.result.outputType !== 1) {
      throw new Error("Expected done unit import");
    }

    // Temporary upload was cleaned up after task finalized.
    expect(await fileService.getFile(uploadID, alice)).toBeNull();

    const exportTaskID = await service.createExportTask(
      { type: UniverType.UNIVER_SHEET, unitID: importTask.result.unitID, format: "xlsx" },
      alice
    );
    const exportTask = await waitForTerminal(service, exportTaskID, alice);
    expect(exportTask).toMatchObject({ kind: "export", status: "done" });
    if (exportTask.status !== "done" || exportTask.kind !== "export") {
      throw new Error("Expected done export");
    }

    const wb = openWorkbook(await readStoredFile(fileService, exportTask.result.fileID, alice));
    expect(wb.worksheets().length).toBeGreaterThan(0);
  });

  it("supports decoupled API node -> JSON queue -> standalone Worker node", async () => {
    const { collabService, fileService } = createSharedInfra();
    const sharedStore = new MemoryExchangeTaskStore();
    cleanups.push(() => sharedStore.dispose());

    // Simulated message broker (e.g. BullMQ / PG Queue / SQS) that forces JSON round-trip!
    const serializedQueue: string[] = [];

    // API node: notice NO collabService and NO UnitSnapshotMaterializer!
    const apiNode = new UniverExchangeService({
      fileService,
      taskStore: sharedStore,
      dispatcher: {
        dispatch: async (job) => {
          serializedQueue.push(JSON.stringify(job));
        },
      },
    });
    cleanups.push(() => apiNode.dispose());

    // Separate Worker node consuming the JSON queue.
    const workerNode = new ExchangeJobRunner({
      collabService,
      fileService,
      taskStore: sharedStore,
      runtime: { execution: { mode: "in-process" } },
      workerID: "worker-eu-1",
    });
    cleanups.push(() => workerNode.dispose());

    const uploadID = await uploadFixture(fileService, "seed.xlsx", alice);
    const taskID = await apiNode.createImportTask(
      { type: UniverType.UNIVER_SHEET, outputType: 1, fileID: uploadID },
      { userID: "alice", customData: { tenantId: "acme" } }
    );

    // Before worker consumes the queue, task is pending on any API node reading sharedStore.
    expect(await apiNode.getTask(taskID, alice)).toMatchObject({ taskID, status: "pending" });
    expect(serializedQueue).toHaveLength(1);

    // Verify the serialized job envelope crossed JSON boundaries cleanly.
    const dequeuedJob = JSON.parse(serializedQueue.shift()!) as ExchangeJob;
    expect(dequeuedJob.context).toEqual({ userID: "alice", customData: { tenantId: "acme" } });

    const outcome = await workerNode.run(dequeuedJob);
    expect(outcome).toEqual({ status: "completed" });

    // Any API node now sees the completed task from sharedStore.
    const done = await apiNode.getTask(taskID, alice);
    expect(done).toMatchObject({ taskID, kind: "import", status: "done", result: { outputType: 1 } });

    // A duplicate delivery of the same queue message is safely ignored (claim returns false).
    expect(await workerNode.run(dequeuedJob)).toEqual({ status: "skipped", reason: "not-claimed" });
  });

  it("enforces bounded concurrency and rejects with SERVICE_BUSY when queue is full", async () => {
    const releaseGates: Array<() => void> = [];
    const started: string[] = [];

    const dispatcher = new InProcessJobDispatcher(
      async (job) => {
        started.push(job.taskID);
        await new Promise<void>((resolve) => releaseGates.push(resolve));
      },
      { concurrency: 1, maxQueueSize: 1 }
    );

    const makeJob = (taskID: string): ExchangeJob => ({
      taskID,
      kind: "export",
      context: { userID: "alice" },
      type: UniverType.UNIVER_SHEET,
      format: "xlsx" as never,
      source: { kind: "unit", unitID: "u1" },
    });

    await dispatcher.dispatch(makeJob("j1")); // runs immediately
    await dispatcher.dispatch(makeJob("j2")); // queued (1/1)
    await expect(dispatcher.dispatch(makeJob("j3"))).rejects.toMatchObject({ code: "SERVICE_BUSY" });

    expect(started).toEqual(["j1"]);
    expect(dispatcher.activeCount).toBe(1);
    expect(dispatcher.queuedCount).toBe(1);

    // Complete j1 -> j2 starts automatically.
    releaseGates.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual(["j1", "j2"]);

    releaseGates.shift()!();
    await dispatcher.dispose({ waitForInFlight: true });
  });

  it("handles rejecting execute callbacks in InProcessJobDispatcher without unhandled rejections", async () => {
    const seen: string[] = [];
    let finishSecond!: () => void;
    const secondDone = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    const dispatcher = new InProcessJobDispatcher(
      async (job) => {
        seen.push(job.taskID);
        if (job.taskID === "boom") throw new Error("unexpected executor error");
        finishSecond();
      },
      { concurrency: 1 }
    );
    const makeJob = (taskID: string): ExchangeJob => ({
      taskID,
      kind: "export",
      context: { userID: "alice" },
      type: UniverType.UNIVER_SHEET,
      format: "xlsx" as never,
      source: { kind: "unit", unitID: "u1" },
    });

    await dispatcher.dispatch(makeJob("boom"));
    await dispatcher.dispatch(makeJob("after-boom"));
    await secondDone;
    await dispatcher.dispose({ waitForInFlight: true });
    expect(seen).toEqual(["boom", "after-boom"]);
    expect(dispatcher.activeCount).toBe(0);
  });

  it("rejects middleware failures synchronously without creating a task", async () => {
    const { collabService, fileService } = createSharedInfra();
    const store = new MemoryExchangeTaskStore();
    cleanups.push(() => store.dispose());
    const service = new UniverExchangeService({
      collabService,
      fileService,
      taskStore: store,
      runtime: { execution: { mode: "in-process" } },
    });
    cleanups.push(() => service.dispose());

    service.use("export", () => {
      throw new CollabError("PERMISSION_DENIED", "No read permission");
    });

    await expect(
      service.createExportTask({ type: UniverType.UNIVER_SHEET, unitID: "u-secret", format: "xlsx" }, alice)
    ).rejects.toThrow("No read permission");
  });

  it("lazily seals crashed worker tasks as TASK_EXPIRED when lease expires on getTask", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { fileService } = createSharedInfra();
    const store = new MemoryExchangeTaskStore();
    cleanups.push(() => store.dispose());

    const apiNode = new UniverExchangeService({
      fileService,
      taskStore: store,
      dispatcher: { dispatch: async () => undefined },
    });
    cleanups.push(() => apiNode.dispose());

    const taskID = await apiNode.createExportTask(
      { type: UniverType.UNIVER_SHEET, unitID: "u1", format: "xlsx" },
      alice
    );
    // Simulate a worker claiming the task with a 60s lease, then crashing (OOM / SIGKILL).
    await store.claim({ taskID, owner: "dead-worker", now: 10_000, leaseExpiresAt: 70_000 });
    expect(await apiNode.getTask(taskID, alice)).toMatchObject({ taskID, status: "running" });

    // Advance clock past lease expiry -> getTask lazily seals it to failed (TASK_EXPIRED).
    vi.setSystemTime(70_001);
    const expired = await apiNode.getTask(taskID, alice);
    expect(expired).toMatchObject({
      taskID,
      status: "failed",
      error: { code: "TASK_EXPIRED" },
    });
  });

  it("does not call fail() when taskStore.complete() throws after conversion succeeded", async () => {
    const { collabService, fileService } = createSharedInfra();
    const backing = new MemoryExchangeTaskStore();
    cleanups.push(() => backing.dispose());
    const failSpy = vi.fn(backing.fail.bind(backing));
    const flakyStore: IExchangeTaskStore = {
      create: (r) => backing.create(r),
      get: (id) => backing.get(id),
      claim: (i) => backing.claim(i),
      renewLease: (i) => backing.renewLease(i),
      complete: async () => {
        throw new Error("transient DB outage on complete");
      },
      fail: failSpy,
    };

    const worker = new ExchangeJobRunner({
      collabService,
      fileService,
      taskStore: flakyStore,
      runtime: { execution: { mode: "in-process" } },
      leaseRenewIntervalMs: 0,
    });
    cleanups.push(() => worker.dispose());

    const uploadID = await uploadFixture(fileService, "seed.xlsx", alice);
    await backing.create({
      taskID: "t-complete-err",
      kind: "import",
      userID: alice.userID,
      status: "pending",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    await expect(
      worker.run({
        taskID: "t-complete-err",
        kind: "import",
        context: { userID: alice.userID },
        type: UniverType.UNIVER_SHEET,
        format: "xlsx",
        outputType: 1,
        source: { kind: "upload", fileID: uploadID },
        fileName: "seed.xlsx",
      })
    ).rejects.toThrow("transient DB outage on complete");

    expect(failSpy).not.toHaveBeenCalled();
    expect((await backing.get("t-complete-err"))?.status).toBe("running");
  });

  it("validates leaseDurationMs and leaseRenewIntervalMs bounds", () => {
    const { collabService, fileService } = createSharedInfra();
    const store = new MemoryExchangeTaskStore();
    cleanups.push(() => store.dispose());

    // Short lease without explicit renew interval auto-derives renewInterval < leaseDurationMs (no error).
    const okRunner = new ExchangeJobRunner({
      collabService,
      fileService,
      taskStore: store,
      runtime: { execution: { mode: "in-process" } },
      leaseDurationMs: 10_000,
    });
    cleanups.push(() => okRunner.dispose());

    expect(
      () =>
        new ExchangeJobRunner({
          collabService,
          fileService,
          taskStore: store,
          leaseDurationMs: 10_000,
          leaseRenewIntervalMs: 10_000,
        })
    ).toThrow(RangeError);
  });

  it("propagates worker collabService readUnitData permission errors as serializable failed tasks", async () => {
    const { collabService, fileService } = createSharedInfra();
    collabService.use("readUnitData", () => {
      throw new CollabError("PERMISSION_DENIED", "Revoked before worker ran");
    });

    const service = new UniverExchangeService({
      collabService,
      fileService,
      runtime: { execution: { mode: "in-process" } },
    });
    cleanups.push(() => service.dispose());

    const taskID = await service.createExportTask(
      { type: UniverType.UNIVER_SHEET, unitID: "u-revoked", format: "xlsx" },
      alice
    );
    const task = await waitForTerminal(service, taskID, alice);
    expect(task).toEqual(
      expect.objectContaining({
        taskID,
        kind: "export",
        status: "failed",
        error: { code: "PERMISSION_DENIED", message: "Revoked before worker ran" },
      })
    );
    expect(new ExchangeServiceError("SERVICE_BUSY", "busy").code).toBe("SERVICE_BUSY");
  });

  it("preserves exact customData reference in embedded mode and enforces strict JSON serialization across process boundaries", async () => {
    const { fileService } = createSharedInfra();
    let observedEmbeddedCustomData: Record<string, unknown> | undefined;
    const collabSpy = {
      createUnitFromSnapshot: async () => ({ status: "created" as const, unitID: "u1" }),
      getUnitLoadDataWithBlocks: async (_req: unknown, ctx: CollabContext) => {
        observedEmbeddedCustomData = ctx.customData;
        throw new CollabError("UNIT_NOT_FOUND", "not found");
      },
    };

    // 1. Embedded mode (default, no explicit contextCodec): forwards caller's exact customData reference,
    // even when it contains non-JSON values (e.g. BigInt or circular references).
    const embeddedService = new UniverExchangeService({
      collabService: collabSpy,
      fileService,
      runtime: { execution: { mode: "in-process" } },
    });
    cleanups.push(() => embeddedService.dispose());

    const callerCustomData: Record<string, unknown> = { tenantId: "acme", seq: 42n };
    callerCustomData.self = callerCustomData;
    const embeddedTaskID = await embeddedService.createExportTask(
      { type: UniverType.UNIVER_SHEET, unitID: "u-missing", format: "xlsx" },
      { userID: "alice", customData: callerCustomData }
    );
    await waitForTerminal(embeddedService, embeddedTaskID, alice);
    expect(observedEmbeddedCustomData).toBe(callerCustomData);

    // 2. Dispatched (cross-process) mode with default codec: strict JSON copy, fails fast on unserializable values.
    const store = new MemoryExchangeTaskStore();
    cleanups.push(() => store.dispose());
    const dispatched: ExchangeJob[] = [];
    const apiNode = new UniverExchangeService({
      fileService,
      taskStore: store,
      dispatcher: {
        dispatch: async (job) => {
          dispatched.push(JSON.parse(JSON.stringify(job)) as ExchangeJob);
        },
      },
    });
    cleanups.push(() => apiNode.dispose());

    await expect(
      apiNode.createExportTask(
        { type: UniverType.UNIVER_SHEET, unitID: "u1", format: "xlsx" },
        { userID: "alice", customData: callerCustomData }
      )
    ).rejects.toThrow(TypeError);
    expect(dispatched).toHaveLength(0);

    const okTaskID = await apiNode.createExportTask(
      { type: UniverType.UNIVER_SHEET, unitID: "u1", format: "xlsx" },
      { userID: "alice", customData: { tenantId: "acme", traceId: "tr-1", ignoredFn: () => undefined } }
    );
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.context).toEqual({
      userID: "alice",
      customData: { tenantId: "acme", traceId: "tr-1" },
    });

    // Worker restores customData as a null-prototype object.
    let observedWorkerCustomData: Record<string, unknown> | undefined;
    const worker = new ExchangeJobRunner({
      collabService: {
        createUnitFromSnapshot: collabSpy.createUnitFromSnapshot,
        getUnitLoadDataWithBlocks: async (_req, ctx) => {
          observedWorkerCustomData = ctx.customData;
          throw new CollabError("UNIT_NOT_FOUND", "not found");
        },
      },
      fileService,
      taskStore: store,
      runtime: { execution: { mode: "in-process" } },
    });
    cleanups.push(() => worker.dispose());
    await worker.run(dispatched[0]!);
    expect(observedWorkerCustomData).toEqual({ tenantId: "acme", traceId: "tr-1" });
    expect(Object.getPrototypeOf(observedWorkerCustomData)).toBeNull();
    expect((await apiNode.getTask(okTaskID, alice)).status).toBe("failed");

    // 3. Dispatched mode with explicit contextCodec whitelists fields even if caller customData has circular refs.
    const filteredDispatched: ExchangeJob[] = [];
    const filteredApi = new UniverExchangeService({
      fileService,
      taskStore: store,
      dispatcher: {
        dispatch: async (job) => {
          filteredDispatched.push(job);
        },
      },
      contextCodec: {
        serialize: (ctx) => ({
          userID: ctx.userID,
          customData: { tenantId: ctx.customData?.tenantId },
        }),
        deserialize: (s) => ({
          userID: s.userID,
          customData: Object.assign(Object.create(null), s.customData),
        }),
      },
    });
    cleanups.push(() => filteredApi.dispose());

    await filteredApi.createExportTask(
      { type: UniverType.UNIVER_SHEET, unitID: "u1", format: "xlsx" },
      { userID: "alice", customData: callerCustomData }
    );
    expect(filteredDispatched[0]!.context).toEqual({
      userID: "alice",
      customData: { tenantId: "acme" },
    });
  });

  it("fences a stale attempt after lease expiry and ignores duplicate job redelivery", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { fileService } = createSharedInfra();
    const store = new MemoryExchangeTaskStore();
    cleanups.push(() => store.dispose());

    let releaseAttempt!: () => void;
    let notifyEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseAttempt = resolve;
    });

    const runner = new ExchangeJobRunner({
      collabService: {
        createUnitFromSnapshot: async () => ({ status: "created", unitID: "u1" }),
        getUnitLoadDataWithBlocks: async () => {
          notifyEntered();
          await gate;
          throw new CollabError("PERMISSION_DENIED", "stale attempt error");
        },
      },
      fileService,
      taskStore: store,
      runtime: { execution: { mode: "in-process" } },
      workerID: "same-worker",
      leaseDurationMs: 1_000,
      leaseRenewIntervalMs: 0,
    });
    cleanups.push(() => runner.dispose());

    const job: ExchangeJob = {
      taskID: "t-stale-attempt",
      kind: "export",
      context: { userID: "alice" },
      type: UniverType.UNIVER_SHEET,
      format: "xlsx",
      source: { kind: "unit", unitID: "u1" },
    };
    await store.create({
      taskID: job.taskID,
      kind: "export",
      userID: "alice",
      status: "pending",
      createdAt: 10_000,
      updatedAt: 10_000,
    });

    const attempt = runner.run(job);
    await entered;
    const leaseOwner = (await store.get(job.taskID))?.lease?.owner;
    expect(leaseOwner).toMatch(/^same-worker:/);

    // Expire lease: redelivery is skipped (at-most-once) and sealing marks TASK_EXPIRED.
    vi.setSystemTime(12_000);
    expect(await runner.run(job)).toEqual({ status: "skipped", reason: "not-claimed" });
    expect(
      await store.fail({
        taskID: job.taskID,
        expectedOwner: leaseOwner!,
        onlyIfLeaseExpired: true,
        now: 12_000,
        expiresAt: 12_000 + 60_000,
        error: { code: "TASK_EXPIRED", message: "Task execution lease expired" },
      })
    ).toBe(true);

    // Unblock the stale attempt: it must be fenced out without overwriting TASK_EXPIRED.
    releaseAttempt();
    expect(await attempt).toEqual({ status: "fenced" });
    expect(await store.get(job.taskID)).toMatchObject({
      status: "failed",
      error: { code: "TASK_EXPIRED" },
    });
  });

  it("stops lease heartbeats and fails the task when contextCodec.deserialize throws", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000);
    const { collabService, fileService } = createSharedInfra();
    const backing = new MemoryExchangeTaskStore();
    cleanups.push(() => backing.dispose());
    const renewSpy = vi.fn(backing.renewLease.bind(backing));
    const spyStore: IExchangeTaskStore = {
      create: (r) => backing.create(r),
      get: (id) => backing.get(id),
      claim: (i) => backing.claim(i),
      renewLease: renewSpy,
      complete: (i) => backing.complete(i),
      fail: (i) => backing.fail(i),
    };

    const runner = new ExchangeJobRunner({
      collabService,
      fileService,
      taskStore: spyStore,
      runtime: { execution: { mode: "in-process" } },
      leaseDurationMs: 3_000,
      leaseRenewIntervalMs: 500,
      contextCodec: {
        serialize: (ctx) => ({ userID: ctx.userID }),
        deserialize: () => {
          throw new Error("corrupted context payload");
        },
      },
    });
    cleanups.push(() => runner.dispose());

    await backing.create({
      taskID: "t-bad-codec",
      kind: "export",
      userID: "alice",
      status: "pending",
      createdAt: 20_000,
      updatedAt: 20_000,
    });

    const outcome = await runner.run({
      taskID: "t-bad-codec",
      kind: "export",
      context: { userID: "alice" },
      type: UniverType.UNIVER_SHEET,
      format: "xlsx",
      source: { kind: "unit", unitID: "u1" },
    });

    expect(outcome).toEqual({
      status: "failed",
      error: { code: "INTERNAL_ERROR", message: "corrupted context payload" },
    });
    expect(await backing.get("t-bad-codec")).toMatchObject({
      status: "failed",
      error: { code: "INTERNAL_ERROR", message: "corrupted context payload" },
    });

    // Advance well past multiple heartbeat intervals: heartbeat must already be stopped.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(renewSpy).not.toHaveBeenCalled();
  });

  it("lazily seals pending tasks as TASK_EXPIRED after pendingTimeoutMs and supports disabling with 0", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { fileService } = createSharedInfra();
    const store = new MemoryExchangeTaskStore();
    cleanups.push(() => store.dispose());

    expect(
      () =>
        new UniverExchangeService({
          fileService,
          taskStore: store,
          dispatcher: { dispatch: async () => undefined },
          pendingTimeoutMs: -1,
        })
    ).toThrow(RangeError);

    const timedService = new UniverExchangeService({
      fileService,
      taskStore: store,
      dispatcher: { dispatch: async () => undefined },
      pendingTimeoutMs: 5_000,
    });
    cleanups.push(() => timedService.dispose());

    const taskID = await timedService.createExportTask(
      { type: UniverType.UNIVER_SHEET, unitID: "u1", format: "xlsx" },
      alice
    );

    vi.setSystemTime(14_999);
    expect(await timedService.getTask(taskID, alice)).toMatchObject({ taskID, status: "pending" });

    vi.setSystemTime(15_000);
    expect(await timedService.getTask(taskID, alice)).toMatchObject({
      taskID,
      status: "failed",
      error: { code: "TASK_EXPIRED" },
    });
    expect(await store.get(taskID)).toMatchObject({
      status: "failed",
      error: { code: "TASK_EXPIRED" },
    });

    // Setting pendingTimeoutMs = 0 disables lazy pending expiry.
    const disabledService = new UniverExchangeService({
      fileService,
      taskStore: store,
      dispatcher: { dispatch: async () => undefined },
      pendingTimeoutMs: 0,
    });
    cleanups.push(() => disabledService.dispose());

    const persistentTaskID = await disabledService.createExportTask(
      { type: UniverType.UNIVER_SHEET, unitID: "u1", format: "xlsx" },
      alice
    );
    vi.setSystemTime(15_000 + 3_600_000);
    expect(await disabledService.getTask(persistentTaskID, alice)).toMatchObject({
      taskID: persistentTaskID,
      status: "pending",
    });
  });

  it("logs and fails pending tasks when in-process runner.run throws on claim()", async () => {
    const { collabService, fileService } = createSharedInfra();
    const backing = new MemoryExchangeTaskStore();
    cleanups.push(() => backing.dispose());
    const errorLogs: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const flakyStore: IExchangeTaskStore = {
      create: (r) => backing.create(r),
      get: (id) => backing.get(id),
      claim: async () => {
        throw new Error("transient DB outage on claim");
      },
      renewLease: (i) => backing.renewLease(i),
      complete: (i) => backing.complete(i),
      fail: (i) => backing.fail(i),
    };

    const service = new UniverExchangeService({
      collabService,
      fileService,
      taskStore: flakyStore,
      runtime: { execution: { mode: "in-process" } },
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: (message, fields) => {
          errorLogs.push({ message, fields });
        },
      },
    });
    cleanups.push(() => service.dispose());

    const taskID = await service.createExportTask(
      { type: UniverType.UNIVER_SHEET, unitID: "u1", format: "xlsx" },
      alice
    );
    const task = await waitForTerminal(service, taskID, alice);
    expect(task).toMatchObject({
      taskID,
      status: "failed",
      error: { code: "INTERNAL_ERROR", message: "transient DB outage on claim" },
    });
    expect(errorLogs).toEqual([
      expect.objectContaining({
        fields: expect.objectContaining({
          taskID,
          error: "transient DB outage on claim",
        }),
      }),
    ]);
  });

  it("bounds dispose({ timeoutMs }) even when taskStore.fail hangs for queued tasks", async () => {
    vi.useFakeTimers();
    const { fileService } = createSharedInfra();
    const backing = new MemoryExchangeTaskStore();
    cleanups.push(() => backing.dispose());

    let notifyFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });
    const neverResolves = new Promise<never>(() => undefined);

    const hangingStore: IExchangeTaskStore = {
      create: (r) => backing.create(r),
      get: (id) => backing.get(id),
      claim: (i) => backing.claim(i),
      renewLease: (i) => backing.renewLease(i),
      complete: (i) => backing.complete(i),
      fail: () => neverResolves,
    };

    const service = new UniverExchangeService({
      collabService: {
        createUnitFromSnapshot: async () => ({ status: "created", unitID: "u1" }),
        getUnitLoadDataWithBlocks: async () => {
          notifyFirstStarted();
          return neverResolves;
        },
      },
      fileService,
      taskStore: hangingStore,
      concurrency: 1,
      maxQueueSize: 5,
      runtime: { execution: { mode: "in-process" } },
      leaseRenewIntervalMs: 0,
    });

    await service.createExportTask({ type: UniverType.UNIVER_SHEET, unitID: "u1", format: "xlsx" }, alice);
    await firstStarted;
    // Second task stays queued so dispose() invokes onDropQueued -> hangingStore.fail().
    await service.createExportTask({ type: UniverType.UNIVER_SHEET, unitID: "u2", format: "xlsx" }, alice);

    let settled = false;
    const disposing = service.dispose({ timeoutMs: 200 }).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(199);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await disposing;
    expect(settled).toBe(true);
  });

  it("stops active lease heartbeats when dispose({ timeoutMs }) times out on a hung conversion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { fileService } = createSharedInfra();
    const backing = new MemoryExchangeTaskStore();
    cleanups.push(() => backing.dispose());
    const renewSpy = vi.fn(backing.renewLease.bind(backing));
    const spyStore: IExchangeTaskStore = {
      create: (r) => backing.create(r),
      get: (id) => backing.get(id),
      claim: (i) => backing.claim(i),
      renewLease: renewSpy,
      complete: (i) => backing.complete(i),
      fail: (i) => backing.fail(i),
    };

    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const neverResolves = new Promise<never>(() => undefined);

    const node1 = new UniverExchangeService({
      collabService: {
        createUnitFromSnapshot: async () => ({ status: "created", unitID: "u1" }),
        getUnitLoadDataWithBlocks: async () => {
          notifyStarted();
          return neverResolves;
        },
      },
      fileService,
      taskStore: spyStore,
      runtime: { execution: { mode: "in-process" } },
      leaseDurationMs: 1_000,
      leaseRenewIntervalMs: 200,
    });
    const node2 = new UniverExchangeService({
      fileService,
      taskStore: spyStore,
      dispatcher: { dispatch: async () => undefined },
    });
    cleanups.push(() => node2.dispose());

    const taskID = await node1.createExportTask(
      { type: UniverType.UNIVER_SHEET, unitID: "u-hung", format: "xlsx" },
      alice
    );
    await started;

    // Heartbeat renews lease while node1 is running.
    await vi.advanceTimersByTimeAsync(250);
    expect(renewSpy).toHaveBeenCalledTimes(1);

    // Force-dispose node1 with a short timeout while conversion stays hung.
    const disposing = node1.dispose({ timeoutMs: 200 });
    await vi.advanceTimersByTimeAsync(200);
    await disposing;

    const renewalsAtDispose = renewSpy.mock.calls.length;

    // Advance well past leaseDurationMs: no further renewals may fire, and node2 seals TASK_EXPIRED.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(renewSpy).toHaveBeenCalledTimes(renewalsAtDispose);
    expect(await node2.getTask(taskID, alice)).toMatchObject({
      taskID,
      status: "failed",
      error: { code: "TASK_EXPIRED" },
    });
  });
});
