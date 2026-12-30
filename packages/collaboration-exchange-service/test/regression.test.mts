import { readFile } from "node:fs/promises";
import { MemoryDatabaseAdapter } from "@univerjs-pro/collaboration-database-memory";
import { MemoryFileBlobStore, MemoryFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-memory";
import {
  FileError,
  FileSource,
  UniverFileService,
  type FileContent,
  type IUniverFileService,
} from "@univerjs-pro/collaboration-file-service";
import {
  UniverCollabService,
  type CollabContext,
  type ILogger,
  type SnapshotPolicy,
} from "@univerjs-pro/collaboration-service";
import { UniverType } from "@univerjs/protocol";
import { openPresentation, openWorkbook } from "ooxml-inspector";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileBytes } from "../src/common/files.js";
import { encodeSnapshotJson } from "../src/common/snapshot-json.js";
import { createUnitEmbeddedLoader, createUnitEmbeddedStore } from "../src/execution/embedded-files.js";
import {
  MemoryExchangeTaskStore,
  UniverExchangeService,
  type ExchangeTask,
  type IExchangeCollabService,
} from "../src/index.js";

const alice: CollabContext = { userID: "alice" };
const bob: CollabContext = { userID: "bob" };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function* single(bytes: Uint8Array): FileContent {
  yield bytes;
}

async function storeUpload(
  fileService: UniverFileService,
  bytes: Uint8Array,
  name: string,
  user = alice
): Promise<string> {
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

async function uploadFixture(fileService: UniverFileService, name: string, user = alice): Promise<string> {
  const bytes = await readFile(new URL(`./fixtures/${name}`, import.meta.url));
  return storeUpload(fileService, bytes, name, user);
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
      await new Promise((resolve) => setTimeout(resolve, 20));
      return task;
    }
    if (Date.now() > deadline) throw new Error(`Task ${taskID} did not finish in time`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function createHost(options?: {
  snapshotPolicy?: SnapshotPolicy;
  concurrency?: number;
  maxQueueSize?: number;
  collabOverride?: IExchangeCollabService;
}) {
  const collabService = new UniverCollabService({
    dbAdapter: new MemoryDatabaseAdapter(),
    runtime: { execution: { mode: "in-process" } },
    ...(options?.snapshotPolicy !== undefined ? { snapshotPolicy: options.snapshotPolicy } : {}),
  });
  const fileService = new UniverFileService({
    database: new MemoryFileDatabaseAdapter(),
    blobStore: new MemoryFileBlobStore(),
    cleanup: false,
  });
  const taskStore = new MemoryExchangeTaskStore();
  const logger: ILogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new UniverExchangeService({
    collabService: options?.collabOverride ?? collabService,
    fileService,
    taskStore,
    logger,
    runtime: { execution: { mode: "in-process" } },
    ...(options?.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    ...(options?.maxQueueSize !== undefined ? { maxQueueSize: options.maxQueueSize } : {}),
  });
  cleanups.push(async () => {
    await service.dispose();
    await taskStore.dispose();
    await fileService.dispose();
    await collabService.dispose();
  });
  return { collabService, fileService, taskStore, logger, service };
}

describe("legacy formats, CSV export, and dynamic array regression", () => {
  it.each([
    ["seed.xls", UniverType.UNIVER_SHEET],
    ["seed.doc", UniverType.UNIVER_DOC],
    ["seed.pptx", UniverType.UNIVER_SLIDE],
  ] as const)("imports %s into a collaborative Unit and deletes the upload", async (name, type) => {
    const { service, collabService, fileService } = createHost();
    const fileID = await uploadFixture(fileService, name);

    const taskID = await service.createImportTask({ type, outputType: 1, fileID }, alice);
    const task = await waitForTerminal(service, taskID);
    expect(task).toMatchObject({ kind: "import", status: "done", result: { outputType: 1 } });
    if (task.status !== "done" || task.kind !== "import" || task.result.outputType !== 1) {
      throw new Error(`Expected done Unit import for ${name}`);
    }

    const loaded = await collabService.getUnitLoadDataWithBlocks(
      { unitID: task.result.unitID, type, revision: 0 },
      alice
    );
    expect(loaded.snapshot).toMatchObject({ unitID: task.result.unitID, type, rev: 1 });
    expect(await fileService.getFile(fileID, alice)).toBeNull();
  });

  it("fails with INVALID_FILE and deletes the upload when file bytes do not match the claimed format", async () => {
    const { service, fileService } = createHost();
    const fileID = await storeUpload(fileService, Buffer.from("not a workbook"), "broken.xlsx");

    const taskID = await service.createImportTask(
      { type: UniverType.UNIVER_SHEET, outputType: 1, fileID },
      alice
    );
    const task = await waitForTerminal(service, taskID);
    expect(task).toMatchObject({
      kind: "import",
      status: "failed",
      error: { code: "INVALID_FILE" },
    });
    expect(await fileService.getFile(fileID, alice)).toBeNull();
    expect((await fileService.listFiles({ source: FileSource.HttpExport, limit: 10 }, alice)).records).toEqual([]);
  });

  it("exports a Sheet worksheet as CSV using the requested sheetId", async () => {
    const { service, collabService, fileService } = createHost();
    const uploadID = await uploadFixture(fileService, "seed.xlsx");
    const importTask = await waitForTerminal(
      service,
      await service.createImportTask({ type: UniverType.UNIVER_SHEET, outputType: 1, fileID: uploadID }, alice)
    );
    if (importTask.status !== "done" || importTask.kind !== "import" || importTask.result.outputType !== 1) {
      throw new Error("Expected done Sheet import");
    }

    const loaded = await collabService.getUnitLoadDataWithBlocks(
      { unitID: importTask.result.unitID, type: UniverType.UNIVER_SHEET, revision: 0 },
      alice
    );
    const sheetId = loaded.snapshot.workbook!.sheetOrder[0]!;

    const exportTask = await waitForTerminal(
      service,
      await service.createExportTask(
        {
          type: UniverType.UNIVER_SHEET,
          unitID: importTask.result.unitID,
          format: "csv",
          options: { sheet: { csv: { sheetId } } },
        },
        alice
      )
    );
    if (exportTask.status !== "done" || exportTask.kind !== "export") {
      throw new Error("Expected done CSV export");
    }
    const record = await fileService.getFile(exportTask.result.fileID, alice);
    expect(record).toMatchObject({
      source: FileSource.HttpExport,
      assign: alice.userID,
      contentType: "text/csv; charset=utf-8",
    });
    const csvText = (await readFileBytes(fileService, exportTask.result.fileID, alice)).toString("utf8");
    expect(csvText.trim().length).toBeGreaterThan(0);
  });

  it("exports dynamic array formulas before, at, and after an auto-snapshot", async () => {
    const host = createHost({
      snapshotPolicy: { shouldCreate: ({ revisionsSinceLastSnapshot }) => revisionsSinceLastSnapshot >= 2 },
    });
    const unitID = "array-spill-export";
    const ctx = { userID: alice.userID, memberID: alice.userID };

    await host.collabService.createUnitFromData(
      {
        type: UniverType.UNIVER_SHEET,
        data: {
          id: unitID,
          name: "Array Spill Export",
          rev: 1,
          appVersion: "1.0.3",
          locale: "enUS",
          styles: {},
          sheetOrder: ["s1"],
          sheets: {
            s1: { id: "s1", name: "Sheet1", rowCount: 20, columnCount: 10, cellData: {} },
          },
        },
      } as never,
      ctx
    );

    const commit = async (baseRev: number, cellValue: Record<number, Record<number, unknown>>) => {
      const committed = await host.collabService.submitChangeset(
        {
          changeset: {
            unitID,
            type: UniverType.UNIVER_SHEET,
            baseRev,
            revision: baseRev + 1,
            sid: unitID,
            reqId: baseRev,
            userID: ctx.userID,
            memberID: ctx.memberID,
            mutations: [
              {
                id: "sheet.mutation.set-range-values",
                data: JSON.stringify({ unitId: unitID, subUnitId: "s1", cellValue }),
              },
            ],
          },
        },
        ctx
      );
      expect(committed.status).toBe("committed");
    };

    const expectDynamicArrayExport = async (count: number) => {
      const xlsxTask = await waitForTerminal(
        host.service,
        await host.service.createExportTask({ type: UniverType.UNIVER_SHEET, unitID, format: "xlsx" }, alice)
      );
      if (xlsxTask.status !== "done" || xlsxTask.kind !== "export") {
        throw new Error(`xlsx export failed: ${JSON.stringify(xlsxTask)}`);
      }
      const xlsxBytes = await readFileBytes(host.fileService, xlsxTask.result.fileID, alice);
      // Inspect the exported XLSX via ooxml-inspector to verify dynamic array metadata (XLDAPR),
      // formula spill range, cached values, and absence of stale cells in sheet1.xml.
      const sheet = openWorkbook(xlsxBytes).worksheetAt(0);
      expect(sheet).toBeDefined();
      expect(sheet!.cell("A1").value).toBe(count);
      expect(sheet!.cell("B1").value).toBe(count * 10);

      const c1Formula = sheet!.cell("C1").formula();
      expect(c1Formula).toBeDefined();
      expect(c1Formula).toMatchObject({
        type: "array",
        isMaster: true,
        isDynamic: true,
      });
      expect(c1Formula!.range?.ref).toBe(`C1:C${count}`);
      expect(c1Formula!.text).toContain("SEQUENCE(A1)");

      for (let row = 1; row <= count; row += 1) {
        expect(sheet!.cell(`C${row}`).value).toBe(row);
      }
      for (let row = count + 1; row <= 4; row += 1) {
        expect(sheet!.cell(`C${row}`).exists).toBe(false);
      }

      const csvTask = await waitForTerminal(
        host.service,
        await host.service.createExportTask(
          { type: UniverType.UNIVER_SHEET, unitID, format: "csv", options: { sheet: { csv: { sheetId: "s1" } } } },
          alice
        )
      );
      if (csvTask.status !== "done" || csvTask.kind !== "export") {
        throw new Error(`csv export failed: ${JSON.stringify(csvTask)}`);
      }
      const csvText = (await readFileBytes(host.fileService, csvTask.result.fileID, alice)).toString("utf8");
      const rows = csvText
        .trim()
        .split(/\r?\n/u)
        .map((line) => line.split(",").map((cell) => (cell === "" ? "" : Number(cell))))
        .filter((row) => row.some((cell) => cell !== ""));
      const expectedRows = Array.from({ length: count }, (_, index) =>
        index === 0 ? [count, count * 10, 1] : ["", "", index + 1]
      );
      expect(rows).toEqual(expectedRows);
    };

    // 1. Before auto-snapshot (rev 2, changesets.length = 1): materialized from initial snapshot + 1 changeset.
    await commit(1, { 0: { 0: { v: 3 }, 1: { f: "=A1*10" }, 2: { f: "=SEQUENCE(A1)" } } });
    const beforeAutoSnapshot = await host.collabService.getUnitLoadDataWithBlocks(
      { unitID, type: UniverType.UNIVER_SHEET, revision: 0 },
      ctx
    );
    expect(beforeAutoSnapshot.snapshot.rev).toBe(1);
    expect(beforeAutoSnapshot.changesets).toHaveLength(1);
    await expectDynamicArrayExport(3);

    // 2. At auto-snapshot (rev 3, changesets.length = 0 fast-path): export stored snapshot directly.
    await commit(2, { 0: { 0: { v: 4 } } });
    await vi.waitFor(
      async () => {
        const atAutoSnapshot = await host.collabService.getUnitLoadDataWithBlocks(
          { unitID, type: UniverType.UNIVER_SHEET, revision: 0 },
          ctx
        );
        expect(atAutoSnapshot.snapshot.rev).toBe(3);
        expect(atAutoSnapshot.changesets).toHaveLength(0);
      },
      { timeout: 10_000 }
    );
    await expectDynamicArrayExport(4);

    // 3. After auto-snapshot (rev 4, changesets.length = 1): shrink SEQUENCE(A1) from 4 to 2.
    await commit(3, { 0: { 0: { v: 2 } } });
    const afterAutoSnapshot = await host.collabService.getUnitLoadDataWithBlocks(
      { unitID, type: UniverType.UNIVER_SHEET, revision: 0 },
      ctx
    );
    expect(afterAutoSnapshot.snapshot.rev).toBe(3);
    expect(afterAutoSnapshot.changesets).toHaveLength(1);
    await expectDynamicArrayExport(2);
  });

  it("recalculates stale and uncached Sheet XLSX formulas on import into a collaborative Unit", async () => {
    const host = createHost();
    const fixtureBytes = await readFile(new URL("./fixtures/stale-formulas.xlsx", import.meta.url));
    const sourceSheet = openWorkbook(fixtureBytes).worksheetAt(0);
    expect(sourceSheet?.cell("A1").value).toBe(10);
    expect(sourceSheet?.cell("B1").value).toBe(999);
    expect(sourceSheet?.cell("C1").value).toBeNull();
    expect(sourceSheet?.cell("D1").value).toBe(777);
    expect(sourceSheet?.cell("D2").value).toBe(888);

    const fileID = await storeUpload(host.fileService, fixtureBytes, "stale-formulas.xlsx");

    const importTask = await waitForTerminal(
      host.service,
      await host.service.createImportTask({ type: UniverType.UNIVER_SHEET, outputType: 1, fileID }, alice)
    );
    expect(importTask.status).toBe("done");
    if (importTask.status !== "done" || importTask.kind !== "import" || importTask.result.outputType !== 1) {
      throw new Error(`Expected Unit import result, got ${JSON.stringify(importTask)}`);
    }

    const loadData = await host.collabService.getUnitLoadDataWithBlocks(
      { unitID: importTask.result.unitID, type: UniverType.UNIVER_SHEET, revision: 0 },
      alice
    );
    const cellData: Record<string, Record<string, { f?: string; v?: unknown }>> = {};
    for (const block of loadData.sheetBlocks) {
      const parsed = JSON.parse(Buffer.from(block.data).toString("utf8")) as Record<
        string,
        Record<string, { f?: string; v?: unknown }>
      >;
      for (const [rowKey, cols] of Object.entries(parsed)) {
        cellData[rowKey] = { ...cellData[rowKey], ...cols };
      }
    }
    expect(Number(cellData["0"]?.["0"]?.v)).toBe(10);
    expect(Number(cellData["0"]?.["1"]?.v)).toBe(30);
    expect(Number(cellData["0"]?.["2"]?.v)).toBe(40);
    expect(cellData["0"]?.["3"]?.f).toContain("SEQUENCE(2)");
    expect(Number(cellData["0"]?.["3"]?.v)).toBe(1);
    expect(Number(cellData["1"]?.["3"]?.v)).toBe(2);

    const exportTask = await waitForTerminal(
      host.service,
      await host.service.createExportTask(
        { type: UniverType.UNIVER_SHEET, unitID: importTask.result.unitID, format: "xlsx" },
        alice
      )
    );
    if (exportTask.status !== "done" || exportTask.kind !== "export") {
      throw new Error(`Expected XLSX export result, got ${JSON.stringify(exportTask)}`);
    }
    const exportedBytes = await readFileBytes(host.fileService, exportTask.result.fileID, alice);
    const sheet = openWorkbook(exportedBytes).worksheetAt(0);
    expect(sheet).toBeDefined();
    expect(sheet!.cell("A1").value).toBe(10);
    expect(sheet!.cell("B1").value).toBe(30);
    expect(sheet!.cell("C1").value).toBe(40);
    const d1Formula = sheet!.cell("D1").formula();
    expect(d1Formula).toMatchObject({ type: "array", isMaster: true, isDynamic: true });
    expect(d1Formula?.range?.ref).toBe("D1:D2");
    expect(d1Formula?.text).toContain("SEQUENCE(2)");
    expect(sheet!.cell("D1").value).toBe(1);
    expect(sheet!.cell("D2").value).toBe(2);
  });
});

describe("Board PPTX and Base TSV exports", () => {
  it("exports a Board Unit to PPTX via both unitID and jsonID", async () => {
    const { service, collabService, fileService } = createHost();
    const unitID = "board-export-unit";
    const page = {
      id: "p1",
      name: "Board Page 1",
      pageType: "page",
      width: 960,
      height: 540,
      elementOrder: ["e1"],
      elements: {
        e1: {
          id: "e1",
          type: "shape",
          transform: { left: 40, top: 40, width: 200, height: 80 },
          shapeData: { shapeType: "rect" },
        },
      },
    };
    await collabService.createUnitFromData(
      {
        type: UniverType.UNIVER_BOARD,
        data: {
          id: unitID,
          title: "Quarterly Board",
          rev: 1,
          activePageId: "p1",
          pageOrder: ["p1"],
          pages: { p1: page },
          activeSlideId: "p1",
          slideOrder: ["p1"],
          slides: { p1: page },
          resources: [],
        },
      } as never,
      { userID: alice.userID, memberID: alice.userID }
    );

    const unitExport = await waitForTerminal(
      service,
      await service.createExportTask({ type: UniverType.UNIVER_BOARD, unitID, format: "pptx" }, alice)
    );
    if (unitExport.status !== "done" || unitExport.kind !== "export") {
      throw new Error(`Board unitID export failed: ${JSON.stringify(unitExport)}`);
    }
    const unitRecord = await fileService.getFile(unitExport.result.fileID, alice);
    expect(unitRecord).toMatchObject({
      source: FileSource.HttpExport,
      assign: alice.userID,
      contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    const unitPptx = openPresentation(await readFileBytes(fileService, unitExport.result.fileID, alice));
    expect(unitPptx.slides().length).toBeGreaterThan(0);

    // Export the same Board snapshot via jsonID and confirm upload cleanup.
    const loaded = await collabService.getUnitLoadDataWithBlocks(
      { unitID, type: UniverType.UNIVER_BOARD, revision: 0 },
      alice
    );
    const jsonID = await storeUpload(
      fileService,
      encodeSnapshotJson({ snapshot: loaded.snapshot, sheetBlocks: [] }),
      "board.json"
    );
    const jsonExport = await waitForTerminal(
      service,
      await service.createExportTask({ type: UniverType.UNIVER_BOARD, jsonID, format: "pptx" }, alice)
    );
    if (jsonExport.status !== "done" || jsonExport.kind !== "export") {
      throw new Error(`Board jsonID export failed: ${JSON.stringify(jsonExport)}`);
    }
    const jsonPptx = openPresentation(await readFileBytes(fileService, jsonExport.result.fileID, alice));
    expect(jsonPptx.slides().length).toBeGreaterThan(0);
    expect(await fileService.getFile(jsonID, alice)).toBeNull();
  });

  it("exports an imported Base Unit table as TSV", async () => {
    const { service, collabService, fileService } = createHost();
    const uploadID = await uploadFixture(fileService, "seed.xlsx");
    const importTask = await waitForTerminal(
      service,
      await service.createImportTask({ type: UniverType.UNIVER_BASE, outputType: 1, fileID: uploadID }, alice)
    );
    if (importTask.status !== "done" || importTask.kind !== "import" || importTask.result.outputType !== 1) {
      throw new Error(`Base import failed: ${JSON.stringify(importTask)}`);
    }

    const loaded = await collabService.getUnitLoadDataWithBlocks(
      { unitID: importTask.result.unitID, type: UniverType.UNIVER_BASE, revision: 0 },
      alice
    );
    const metaBytes = loaded.snapshot.workbook?.originalMeta;
    const meta = metaBytes ? (JSON.parse(Buffer.from(metaBytes).toString("utf8")) as Record<string, unknown>) : {};
    const tableIds =
      (Array.isArray(meta.tableOrder) ? (meta.tableOrder as string[]) : undefined) ??
      (meta.tables && typeof meta.tables === "object" ? Object.keys(meta.tables as Record<string, unknown>) : undefined) ??
      loaded.snapshot.workbook?.sheetOrder ??
      [];
    const tableId = tableIds[0];
    expect(tableId).toBeTruthy();

    const exportTask = await waitForTerminal(
      service,
      await service.createExportTask(
        {
          type: UniverType.UNIVER_BASE,
          unitID: importTask.result.unitID,
          format: "tsv",
          options: { base: { csv: { tableId: tableId! } } },
        },
        alice
      )
    );
    if (exportTask.status !== "done" || exportTask.kind !== "export") {
      throw new Error(`Base TSV export failed: ${JSON.stringify(exportTask)}`);
    }
    const record = await fileService.getFile(exportTask.result.fileID, alice);
    expect(record).toMatchObject({
      source: FileSource.HttpExport,
      assign: alice.userID,
      contentType: "text/tab-separated-values; charset=utf-8",
    });
    const tsvText = (await readFileBytes(fileService, exportTask.result.fileID, alice)).toString("utf8");
    expect(tsvText.trim().length).toBeGreaterThan(0);
    expect(tsvText).toContain("\t");
  });
});

describe("request guards, middleware isolation, storage errors, and graceful dispose", () => {
  it("requires userID, validates upload ownership, freezes middleware request, and supports unregister", async () => {
    const { service, fileService } = createHost();

    await expect(
      service.createExportTask({ type: UniverType.UNIVER_SHEET, unitID: "u1", format: "xlsx" }, { userID: "" })
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(service.getTask("t", { userID: "" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    // Missing or foreign upload fails synchronously before creating a task.
    await expect(
      service.createImportTask({ type: UniverType.UNIVER_SHEET, outputType: 1, fileID: "missing" }, alice)
    ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });

    const bobUpload = await uploadFixture(fileService, "seed.xlsx", bob);
    await expect(
      service.createImportTask({ type: UniverType.UNIVER_SHEET, outputType: 1, fileID: bobUpload }, alice)
    ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });

    // Middleware observes frozen request + customData and can be unregistered via its Disposable.
    const observed: Array<{ frozen: boolean; tenant: unknown }> = [];
    const registration = service.use("import", (ctx, next) => {
      observed.push({ frozen: Object.isFrozen(ctx.request), tenant: ctx.customData?.tenant });
      return next();
    });

    const upload1 = await uploadFixture(fileService, "seed.xlsx", alice);
    const task1 = await service.createImportTask(
      { type: UniverType.UNIVER_SHEET, outputType: 1, fileID: upload1 },
      { userID: "alice", customData: { tenant: "acme" } }
    );
    await waitForTerminal(service, task1);
    expect(observed).toEqual([{ frozen: true, tenant: "acme" }]);

    registration.dispose();
    const upload2 = await uploadFixture(fileService, "seed.xlsx", alice);
    const task2 = await service.createImportTask(
      { type: UniverType.UNIVER_SHEET, outputType: 1, fileID: upload2 },
      { userID: "alice", customData: { tenant: "beta" } }
    );
    await waitForTerminal(service, task2);
    expect(observed).toHaveLength(1);
  });

  it("propagates file storage errors in placeholder mode and continues best-effort rollback when one delete fails", async () => {
    const storageFailure = new FileError("INTERNAL_ERROR", "blob backend unavailable");
    const brokenFileService = {
      getFile: vi.fn(async () => {
        throw storageFailure;
      }),
    } as unknown as IUniverFileService;

    const loader = createUnitEmbeddedLoader(brokenFileService, "u-client", alice, {
      missingRootFile: "placeholder",
    });
    await expect(
      loader.load({ sourceType: "UUID", source: "f-1", unitId: "u-client" })
    ).rejects.toBe(storageFailure);

    // Best-effort rollback: if deleting the first stored file fails, warn and still delete the second.
    const { fileService, logger } = createHost();
    const store = createUnitEmbeddedStore(fileService, "u-rollback", alice, logger);
    const first = await store.store({ name: "a.png", mimeType: "image/png", bytes: new Uint8Array([1]) });
    const second = await store.store({ name: "b.png", mimeType: "image/png", bytes: new Uint8Array([2]) });

    const originalDelete = fileService.deleteFile.bind(fileService);
    vi.spyOn(fileService, "deleteFile").mockImplementation(async (fileID, ctx) => {
      if (fileID === first.source) throw new Error("transient delete failure");
      return originalDelete(fileID, ctx);
    });

    await store.rollback();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(await fileService.getFile(first.source, alice)).not.toBeNull();
    expect(await fileService.getFile(second.source, alice)).toBeNull();
  });

  it("gracefully finishes in-flight tasks and fails queued tasks on dispose({ timeoutMs })", async () => {
    let releaseFirst!: () => void;
    let notifyFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      notifyFirstStarted = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const realCollab = new UniverCollabService({
      dbAdapter: new MemoryDatabaseAdapter(),
      runtime: { execution: { mode: "in-process" } },
    });
    cleanups.push(() => realCollab.dispose());

    const gatedCollab: IExchangeCollabService = {
      createUnitFromSnapshot: async (req, ctx) => {
        notifyFirstStarted();
        await firstGate;
        return realCollab.createUnitFromSnapshot(req, ctx);
      },
      getUnitLoadDataWithBlocks: (req, ctx) => realCollab.getUnitLoadDataWithBlocks(req, ctx),
    };

    const { service, fileService, taskStore } = createHost({
      concurrency: 1,
      collabOverride: gatedCollab,
    });

    const upload1 = await uploadFixture(fileService, "seed.xlsx", alice);
    const upload2 = await uploadFixture(fileService, "seed.xlsx", alice);
    const task1 = await service.createImportTask({ type: UniverType.UNIVER_SHEET, outputType: 1, fileID: upload1 }, alice);
    const task2 = await service.createImportTask({ type: UniverType.UNIVER_SHEET, outputType: 1, fileID: upload2 }, alice);

    await firstStarted;
    const disposing = service.dispose({ timeoutMs: 5_000 });

    // New requests are rejected immediately once dispose begins.
    await expect(
      service.createExportTask({ type: UniverType.UNIVER_SHEET, unitID: "u1", format: "xlsx" }, alice)
    ).rejects.toMatchObject({ code: "SERVICE_DISPOSED" });

    // Unblock the in-flight task so graceful shutdown completes cleanly.
    releaseFirst();
    await disposing;

    // Inspect persisted state through shared taskStore (service itself is disposed).
    expect((await taskStore.get(task1))?.status).toBe("done");
    expect(await taskStore.get(task2)).toMatchObject({
      taskID: task2,
      status: "failed",
      error: { code: "SERVICE_DISPOSED" },
    });
  });

  it("rejects all calls after immediate dispose() and fences in-flight completion", async () => {
    let releaseWork!: () => void;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });

    const realCollab = new UniverCollabService({
      dbAdapter: new MemoryDatabaseAdapter(),
      runtime: { execution: { mode: "in-process" } },
    });
    cleanups.push(() => realCollab.dispose());

    const gatedCollab: IExchangeCollabService = {
      createUnitFromSnapshot: async (req, ctx) => {
        notifyStarted();
        await gate;
        return realCollab.createUnitFromSnapshot(req, ctx);
      },
      getUnitLoadDataWithBlocks: (req, ctx) => realCollab.getUnitLoadDataWithBlocks(req, ctx),
    };

    const { service, fileService, taskStore } = createHost({ collabOverride: gatedCollab });
    const uploadID = await uploadFixture(fileService, "seed.xlsx", alice);
    const taskID = await service.createImportTask(
      { type: UniverType.UNIVER_SHEET, outputType: 1, fileID: uploadID },
      alice
    );
    await started;

    // Immediate dispose (default timeoutMs = 0) aborts runner without waiting for gate.
    await service.dispose();

    expect(() => service.use("import", () => undefined)).toThrow(/disposed/i);
    await expect(service.getTask(taskID, alice)).rejects.toMatchObject({ code: "SERVICE_DISPOSED" });
    await expect(
      service.createImportTask({ type: UniverType.UNIVER_SHEET, outputType: 1, fileID: uploadID }, alice)
    ).rejects.toMatchObject({ code: "SERVICE_DISPOSED" });

    // Even when the underlying work resolves later, the fenced runner must not mark the task done.
    releaseWork();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await taskStore.get(taskID))?.status).toBe("running");
  });
});
