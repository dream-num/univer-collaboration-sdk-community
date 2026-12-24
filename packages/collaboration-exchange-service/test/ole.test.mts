import { readFile } from "node:fs/promises";
import { MemoryDatabaseAdapter } from "@univerjs-pro/collaboration-database-memory";
import { MemoryFileBlobStore, MemoryFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-memory";
import { FileSource, UniverFileService, type FileContent } from "@univerjs-pro/collaboration-file-service";
import {
  CollabError,
  UnitSnapshotMaterializer,
  UniverCollabService,
  type CollabContext,
  type ISnapshotWithBlocks,
} from "@univerjs-pro/collaboration-service";
import { UniverType } from "@univerjs/protocol";
import { openPresentation } from "ooxml-inspector";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileBytes } from "../src/common/files.js";
import { encodeSnapshotJson } from "../src/common/snapshot-json.js";
import { IMPORT_OUTPUT_TYPE, UniverExchangeService, type ExchangeTask } from "../src/index.js";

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

function createHost() {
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

async function importSlideFixture(host: ReturnType<typeof createHost>): Promise<string> {
  const uploadID = await uploadFixture(host.fileService, "nested-ole.pptx");
  const taskID = await host.service.createImportTask(
    { type: UniverType.UNIVER_SLIDE, outputType: IMPORT_OUTPUT_TYPE.Unit, fileID: uploadID },
    alice
  );
  const task = await waitForTerminal(host.service, taskID);
  if (task.status !== "done" || task.kind !== "import" || task.result.outputType !== 1) {
    throw new Error("Failed to import nested-ole.pptx");
  }
  return task.result.unitID;
}

async function linkFirstOleAttachment(
  host: ReturnType<typeof createHost>,
  hostUnitID: string,
  childUnitID: string
): Promise<ISnapshotWithBlocks> {
  const materializer = new UnitSnapshotMaterializer({ execution: { mode: "in-process" } });
  cleanups.push(() => materializer.dispose());

  const loadData = await host.collabService.getUnitLoadDataWithBlocks(
    { unitID: hostUnitID, type: UniverType.UNIVER_SLIDE, revision: 0 },
    alice
  );
  const head = await materializer.materializeSnapshot(loadData);
  const slide = JSON.parse(new TextDecoder().decode(head.snapshot.slide!.originalMeta));
  const element = Object.values<Record<string, unknown>>(slide.slides["slide-1"].elements).find(
    (candidate) => candidate.oleAttachmentId
  );
  if (!element) {
    throw new Error("Fixture nested-ole.pptx has no OLE element");
  }
  element.oleOnlineUnit = { unitId: childUnitID, type: UniverType.UNIVER_DOC };

  return {
    ...head,
    snapshot: {
      ...head.snapshot,
      slide: {
        ...head.snapshot.slide!,
        originalMeta: new TextEncoder().encode(JSON.stringify(slide)),
      },
    },
  };
}

describe("OLE bidirectional attachment support", () => {
  it("converts a stored UnitEmbedded attachment via sourceUnitID into an online Unit and keeps the original attachment", async () => {
    const host = createHost();
    const hostUnitID = await importSlideFixture(host);

    const embedded = await host.fileService.listFiles(
      { source: FileSource.UnitEmbedded, assign: hostUnitID, limit: 100 },
      alice
    );
    const docxAttachment = embedded.records.find((record) => record.name.endsWith(".docx"));
    if (!docxAttachment) {
      throw new Error("Fixture nested-ole.pptx has no embedded .docx attachment");
    }

    let seenSourceUnitID: string | undefined;
    host.service.use("import", async (ctx, next) => {
      seenSourceUnitID = ctx.request.sourceUnitID;
      await next();
    });

    const taskID = await host.service.createImportTask(
      {
        type: UniverType.UNIVER_DOC,
        outputType: IMPORT_OUTPUT_TYPE.Unit,
        fileID: docxAttachment.fileID,
        sourceUnitID: hostUnitID,
      },
      alice
    );
    expect(seenSourceUnitID).toBe(hostUnitID);

    const task = await waitForTerminal(host.service, taskID);
    expect(task).toMatchObject({ kind: "import", status: "done", result: { outputType: 1 } });
    if (task.status !== "done" || task.kind !== "import" || task.result.outputType !== 1) {
      throw new Error("Expected done attachment import");
    }

    // New collaborative Doc Unit exists at rev 1.
    const child = await host.collabService.getUnitLoadData(
      { unitID: task.result.unitID, type: UniverType.UNIVER_DOC, revision: 0 },
      alice
    );
    expect(child.snapshot).toMatchObject({
      unitID: task.result.unitID,
      type: UniverType.UNIVER_DOC,
      rev: 1,
    });

    // Original attachment stays intact with its host Unit (never deleted).
    expect(await host.fileService.getFile(docxAttachment.fileID, alice)).toMatchObject({
      source: FileSource.UnitEmbedded,
      assign: hostUnitID,
    });
  });

  it("rejects mismatched sourceUnitID ownership, HttpImport files, and middleware denials", async () => {
    const host = createHost();
    const hostUnitID = await importSlideFixture(host);
    const embedded = await host.fileService.listFiles(
      { source: FileSource.UnitEmbedded, assign: hostUnitID, limit: 100 },
      alice
    );
    const docxAttachment = embedded.records.find((record) => record.name.endsWith(".docx"))!;
    const regularUploadID = await uploadFixture(host.fileService, "seed.docx");

    // Wrong sourceUnitID -> FILE_NOT_FOUND
    await expect(
      host.service.createImportTask(
        {
          type: UniverType.UNIVER_DOC,
          outputType: 1,
          fileID: docxAttachment.fileID,
          sourceUnitID: "different-unit",
        },
        alice
      )
    ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });

    // HttpImport file passed with sourceUnitID -> FILE_NOT_FOUND
    await expect(
      host.service.createImportTask(
        {
          type: UniverType.UNIVER_DOC,
          outputType: 1,
          fileID: regularUploadID,
          sourceUnitID: hostUnitID,
        },
        alice
      )
    ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });

    // Middleware can reject sourceUnitID access before task creation
    host.service.use("import", async (ctx, next) => {
      if (ctx.request.sourceUnitID === hostUnitID) {
        throw new CollabError("PERMISSION_DENIED", "No read permission on host Unit");
      }
      await next();
    });
    await expect(
      host.service.createImportTask(
        {
          type: UniverType.UNIVER_DOC,
          outputType: 1,
          fileID: docxAttachment.fileID,
          sourceUnitID: hostUnitID,
        },
        alice
      )
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("embeds online child Units when oleAttachmentSource is 'online' and fails if child readUnitData is denied", async () => {
    const host = createHost();
    const hostUnitID = await importSlideFixture(host);
    const embedded = await host.fileService.listFiles(
      { source: FileSource.UnitEmbedded, assign: hostUnitID, limit: 100 },
      alice
    );
    const docxAttachment = embedded.records.find((record) => record.name.endsWith(".docx"))!;

    const convertTaskID = await host.service.createImportTask(
      {
        type: UniverType.UNIVER_DOC,
        outputType: 1,
        fileID: docxAttachment.fileID,
        sourceUnitID: hostUnitID,
      },
      alice
    );
    const convertTask = await waitForTerminal(host.service, convertTaskID);
    if (convertTask.status !== "done" || convertTask.kind !== "import" || convertTask.result.outputType !== 1) {
      throw new Error("Expected done conversion");
    }
    const childUnitID = convertTask.result.unitID;

    const linkedSnapshot = await linkFirstOleAttachment(host, hostUnitID, childUnitID);
    const jsonID = await uploadBytes(host.fileService, "linked.json", encodeSnapshotJson(linkedSnapshot));

    const readSpy = vi.spyOn(host.collabService, "getUnitLoadDataWithBlocks");
    const exportTaskID = await host.service.createExportTask(
      {
        type: UniverType.UNIVER_SLIDE,
        jsonID,
        format: "pptx",
        options: { oleAttachmentSource: "online" },
      },
      alice
    );
    const exportTask = await waitForTerminal(host.service, exportTaskID);
    expect(exportTask).toMatchObject({ kind: "export", status: "done" });
    if (exportTask.status !== "done" || exportTask.kind !== "export") {
      throw new Error("Expected done online OLE export");
    }

    expect(readSpy).toHaveBeenCalledWith(
      expect.objectContaining({ unitID: childUnitID, type: UniverType.UNIVER_DOC }),
      expect.objectContaining({ userID: "alice" })
    );
    const presentation = openPresentation(await readFileBytes(host.fileService, exportTask.result.fileID, alice));
    expect(presentation.slides().length).toBeGreaterThan(0);

    // Denying readUnitData on the child Unit must fail the entire export (never fall back to original bytes).
    host.collabService.use("readUnitData", async (ctx, next) => {
      if (ctx.request.unitID === childUnitID) {
        throw new CollabError("PERMISSION_DENIED", "Child Unit access revoked");
      }
      await next();
    });

    const deniedJsonID = await uploadBytes(host.fileService, "linked-denied.json", encodeSnapshotJson(linkedSnapshot));
    const deniedTaskID = await host.service.createExportTask(
      {
        type: UniverType.UNIVER_SLIDE,
        jsonID: deniedJsonID,
        format: "pptx",
        options: { oleAttachmentSource: "online" },
      },
      alice
    );
    const deniedTask = await waitForTerminal(host.service, deniedTaskID);
    expect(deniedTask).toMatchObject({
      kind: "export",
      status: "failed",
      error: { code: "PERMISSION_DENIED", message: "Child Unit access revoked" },
    });
  });

  it("fails a forged jsonID export whose stored OLE attachments belong to another Unit", async () => {
    const host = createHost();
    const realUnitID = await importSlideFixture(host);

    const loadData = await host.collabService.getUnitLoadDataWithBlocks(
      { unitID: realUnitID, type: UniverType.UNIVER_SLIDE, revision: 0 },
      alice
    );
    const forged: ISnapshotWithBlocks = {
      snapshot: { ...loadData.snapshot, unitID: "forged-unit-id" },
      sheetBlocks: [...loadData.sheetBlocks],
    };
    const jsonID = await uploadBytes(host.fileService, "forged.json", encodeSnapshotJson(forged));

    const taskID = await host.service.createExportTask(
      { type: UniverType.UNIVER_SLIDE, jsonID, format: "pptx" },
      alice
    );
    const task = await waitForTerminal(host.service, taskID);
    expect(task).toMatchObject({
      kind: "export",
      status: "failed",
      error: { code: "INVALID_FILE" },
    });
    if (task.status === "failed") {
      expect(task.error.message).toContain("integrity mismatch");
    }
  });
});
