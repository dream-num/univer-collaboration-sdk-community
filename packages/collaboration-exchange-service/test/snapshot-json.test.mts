import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { MemoryDatabaseAdapter } from "@univerjs-pro/collaboration-database-memory";
import { MemoryFileBlobStore, MemoryFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-memory";
import { FileSource, UniverFileService, type FileContent } from "@univerjs-pro/collaboration-file-service";
import { CollabError, UniverCollabService, type CollabContext } from "@univerjs-pro/collaboration-service";
import { UniverType } from "@univerjs/protocol";
import { openPresentation, openWorkbook } from "ooxml-inspector";
import { afterEach, describe, expect, it } from "vitest";
import { readFileBytes } from "../src/common/files.js";
import { decodeSnapshotJson, encodeSnapshotJson } from "../src/common/snapshot-json.js";
import { createUnitEmbeddedLoader } from "../src/execution/embedded-files.js";
import {
  ExchangeServiceError,
  IMPORT_OUTPUT_TYPE,
  UniverExchangeService,
  type ExchangeSnapshot,
  type ExchangeTask,
} from "../src/index.js";

const alice: CollabContext = { userID: "alice" };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function* single(bytes: Uint8Array): FileContent {
  yield bytes;
}

async function uploadBytes(fileService: UniverFileService, name: string, bytes: Uint8Array): Promise<string> {
  const record = await fileService.createFile(
    {
      name,
      contentType: "application/octet-stream",
      source: FileSource.HttpImport,
      assign: alice.userID,
      content: single(bytes),
    },
    alice
  );
  return record.fileID;
}

async function uploadFixture(fileService: UniverFileService, name: string): Promise<string> {
  const bytes = await readFile(new URL(`./fixtures/${name}`, import.meta.url));
  return uploadBytes(fileService, name, bytes);
}

async function waitForTerminal(service: UniverExchangeService, taskID: string): Promise<ExchangeTask> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const task = await service.getTask(taskID, alice);
    if (task.status === "done" || task.status === "failed") {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return task;
    }
    if (Date.now() > deadline) throw new Error(`Task ${taskID} did not finish in time`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function createService() {
  const collabService = new UniverCollabService({
    dbAdapter: new MemoryDatabaseAdapter(),
    runtime: { execution: { mode: "in-process" } },
  });
  const fileService = new UniverFileService({
    database: new MemoryFileDatabaseAdapter(),
    blobStore: new MemoryFileBlobStore(),
    cleanup: false,
  });
  const service = new UniverExchangeService({
    collabService,
    fileService,
    runtime: { execution: { mode: "in-process" } },
  });
  cleanups.push(async () => {
    await service.dispose();
    await fileService.dispose();
    await collabService.dispose();
  });
  return { collabService, fileService, service };
}

describe("snapshot JSON codec", () => {
  it("round-trips binary originalMeta and sheetBlocks, treating empty {} meta objects as undefined", () => {
    const rawJson = JSON.stringify({
      snapshot: {
        id: "snap-1",
        unitID: "u-sheet",
        type: UniverType.UNIVER_SHEET,
        rev: 3,
        workbook: {
          unitID: "u-sheet",
          name: "Demo",
          sheetOrder: ["s1"],
          originalMeta: Buffer.from("wb-meta").toString("base64"),
          sheets: {
            s1: {
              id: "s1",
              name: "Sheet1",
              originalMeta: Buffer.from("sheet-meta").toString("base64"),
            },
          },
        },
        doc: {},
        board: {},
      },
      sheetBlocks: {
        b1: {
          id: "b1",
          startRow: 0,
          endRow: 5,
          data: Buffer.from("block-bytes").toString("base64"),
        },
      },
    });

    const decoded = decodeSnapshotJson(Buffer.from(rawJson, "utf8"));
    expect(decoded.snapshot.doc).toBeUndefined();
    expect(decoded.snapshot.board).toBeUndefined();
    expect(Buffer.from(decoded.snapshot.workbook!.originalMeta).toString("utf8")).toBe("wb-meta");
    expect(Buffer.from(decoded.snapshot.workbook!.sheets.s1!.originalMeta).toString("utf8")).toBe("sheet-meta");
    expect(decoded.sheetBlocks).toHaveLength(1);
    expect(Buffer.from(decoded.sheetBlocks[0]!.data).toString("utf8")).toBe("block-bytes");

    const redecoded = decodeSnapshotJson(encodeSnapshotJson(decoded));
    expect(redecoded.snapshot.unitID).toBe("u-sheet");
    expect(redecoded.sheetBlocks).toHaveLength(1);
    expect(Buffer.from(redecoded.sheetBlocks[0]!.data).toString("utf8")).toBe("block-bytes");
  });

  it("rejects malformed JSON, missing fields, and non-base64 binary payloads with INVALID_REQUEST", () => {
    expect(() => decodeSnapshotJson(Buffer.from("{not-json", "utf8"))).toThrow(ExchangeServiceError);
    expect(() => decodeSnapshotJson(Buffer.from(JSON.stringify({ snapshot: {} }), "utf8"))).toThrow(
      ExchangeServiceError
    );
    expect(() =>
      decodeSnapshotJson(
        Buffer.from(
          JSON.stringify({ snapshot: { unitID: "u1", type: "2", rev: 1 } }),
          "utf8"
        )
      )
    ).toThrow(ExchangeServiceError);
    expect(() =>
      decodeSnapshotJson(
        Buffer.from(
          JSON.stringify({
            snapshot: { unitID: "u1", type: 2, rev: 1, workbook: { originalMeta: 123 } },
          }),
          "utf8"
        )
      )
    ).toThrow(ExchangeServiceError);
    expect(() =>
      decodeSnapshotJson(
        Buffer.from(
          JSON.stringify({
            snapshot: { unitID: "u1", type: 2, rev: 1 },
            sheetBlocks: { b1: { data: "AA==" } },
          }),
          "utf8"
        )
      )
    ).toThrow(ExchangeServiceError);
  });
});

describe("snapshot JSON import (outputType: 2) and export (jsonID)", () => {
  it("imports seed.xlsx to inline snapshot JSON and exports it back via jsonID with middleware inspection", async () => {
    const { fileService, service } = createService();
    const uploadID = await uploadFixture(fileService, "seed.xlsx");

    const importTaskID = await service.createImportTask(
      { type: UniverType.UNIVER_SHEET, outputType: IMPORT_OUTPUT_TYPE.Json, fileID: uploadID },
      alice
    );
    const importTask = await waitForTerminal(service, importTaskID);
    expect(importTask).toMatchObject({
      kind: "import",
      status: "done",
      result: { outputType: 2 },
    });
    if (importTask.status !== "done" || importTask.kind !== "import" || importTask.result.outputType !== 2) {
      throw new Error("Expected done JSON import");
    }

    const jsonRecord = await fileService.getFile(importTask.result.jsonID, alice);
    expect(jsonRecord?.source).toBe(FileSource.HttpExport);
    expect(jsonRecord?.name).toBe("seed.json");
    expect(jsonRecord?.contentType).toBe("application/json");

    // Inline JSON import must not create UnitEmbedded files.
    const embedded = await fileService.listFiles({ source: FileSource.UnitEmbedded, limit: 100 }, alice);
    expect(embedded.records).toHaveLength(0);

    // Re-upload snapshot JSON as HttpImport and export back to XLSX.
    const jsonBytes = await readFileBytes(fileService, importTask.result.jsonID, alice);
    const jsonUploadID = await uploadBytes(fileService, "seed.json", jsonBytes);

    let middlewareSnapshot: ExchangeSnapshot | undefined;
    service.use("export", async (ctx, next) => {
      middlewareSnapshot = ctx.snapshot;
      await next();
    });

    const exportTaskID = await service.createExportTask(
      { type: UniverType.UNIVER_SHEET, jsonID: jsonUploadID, format: "xlsx" },
      alice
    );
    expect(middlewareSnapshot?.snapshot.type).toBe(UniverType.UNIVER_SHEET);

    const exportTask = await waitForTerminal(service, exportTaskID);
    expect(exportTask).toMatchObject({ kind: "export", status: "done" });
    if (exportTask.status !== "done" || exportTask.kind !== "export") {
      throw new Error("Expected done jsonID export");
    }

    const sourceWorkbook = openWorkbook(await readFile(new URL("./fixtures/seed.xlsx", import.meta.url)));
    const exportedWorkbook = openWorkbook(await readFileBytes(fileService, exportTask.result.fileID, alice));
    expect(exportedWorkbook.worksheetAt(0)?.cell("A1").value).toBe(sourceWorkbook.worksheetAt(0)?.cell("A1").value);

    // Temporary uploaded jsonID is deleted after task finishes.
    expect(await fileService.getFile(jsonUploadID, alice)).toBeNull();
  });

  it("imports nested-ole.pptx with outputType: 2 keeping assets inline and exports via jsonID", async () => {
    const { fileService, service } = createService();
    const uploadID = await uploadFixture(fileService, "nested-ole.pptx");

    const importTaskID = await service.createImportTask(
      { type: UniverType.UNIVER_SLIDE, outputType: IMPORT_OUTPUT_TYPE.Json, fileID: uploadID },
      alice
    );
    const importTask = await waitForTerminal(service, importTaskID);
    if (importTask.status !== "done" || importTask.kind !== "import" || importTask.result.outputType !== 2) {
      throw new Error("Expected done PPTX JSON import");
    }

    const embedded = await fileService.listFiles({ source: FileSource.UnitEmbedded, limit: 100 }, alice);
    expect(embedded.records).toHaveLength(0);

    const jsonUploadID = await uploadBytes(
      fileService,
      "nested-ole.json",
      await readFileBytes(fileService, importTask.result.jsonID, alice)
    );
    const exportTaskID = await service.createExportTask(
      { type: UniverType.UNIVER_SLIDE, jsonID: jsonUploadID, format: "pptx" },
      alice
    );
    const exportTask = await waitForTerminal(service, exportTaskID);
    if (exportTask.status !== "done" || exportTask.kind !== "export") {
      throw new Error("Expected done PPTX jsonID export");
    }

    const presentation = openPresentation(await readFileBytes(fileService, exportTask.result.fileID, alice));
    expect(presentation.slides().length).toBeGreaterThan(0);
  });

  it("rejects mismatched snapshot.type and lets export middleware reject based on ctx.snapshot", async () => {
    const { fileService, service } = createService();
    const sheetSnapshotBytes = Buffer.from(
      JSON.stringify({
        snapshot: { id: "s1", unitID: "u-secret", type: UniverType.UNIVER_SHEET, rev: 1 },
        sheetBlocks: {},
      }),
      "utf8"
    );
    const jsonID = await uploadBytes(fileService, "sheet.json", sheetSnapshotBytes);

    // Type mismatch rejects before creating a task.
    await expect(
      service.createExportTask(
        { type: UniverType.UNIVER_DOC, jsonID, format: "docx" },
        alice
      )
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    // Middleware can reject based on ctx.snapshot.snapshot.unitID.
    service.use("export", async (ctx, next) => {
      if (ctx.snapshot?.snapshot.unitID === "u-secret") {
        throw new CollabError("PERMISSION_DENIED", "Forbidden snapshot unit");
      }
      await next();
    });

    await expect(
      service.createExportTask(
        { type: UniverType.UNIVER_SHEET, jsonID, format: "xlsx" },
        alice
      )
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("degrades missing/cross-Unit root files to placeholder PNG in placeholder mode while keeping child Units strict", async () => {
    const { fileService } = createService();
    const otherFile = await fileService.createFile(
      {
        name: "other.png",
        contentType: "image/png",
        source: FileSource.UnitEmbedded,
        assign: "u-other",
        content: single(new Uint8Array([9, 8, 7])),
      },
      alice
    );

    const loader = createUnitEmbeddedLoader(fileService, "u-client-root", alice, {
      missingRootFile: "placeholder",
    });

    // Cross-Unit reference in untrusted client snapshot degrades to 1x1 transparent PNG instead of leaking.
    const crossUnit = await loader.load({
      sourceType: "UUID",
      source: otherFile.fileID,
      unitId: "u-other",
    });
    expect(crossUnit.bytes[0]).toBe(0x89); // PNG header
    expect(Array.from(crossUnit.bytes)).not.toEqual([9, 8, 7]);

    // Missing file on an authorized online child Unit still throws strictly.
    loader.allowChildUnit("u-child");
    await expect(
      loader.load({
        sourceType: "UUID",
        source: "missing-child-file",
        unitId: "u-child",
      })
    ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
  });
});
