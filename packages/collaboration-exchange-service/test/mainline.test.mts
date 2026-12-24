import { readFile } from "node:fs/promises";
import { MemoryDatabaseAdapter } from "@univerjs-pro/collaboration-database-memory";
import { MemoryFileBlobStore, MemoryFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-memory";
import { FileSource, UniverFileService, type FileContent } from "@univerjs-pro/collaboration-file-service";
import {
  UnitSnapshotMaterializer,
  UniverCollabService,
  type CollabContext,
  type ILogger,
} from "@univerjs-pro/collaboration-service";
import { UniverType } from "@univerjs/protocol";
import { openPresentation, openWorkbook } from "ooxml-inspector";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExchangeServiceError } from "../src/errors.js";
import { createUnitEmbeddedLoader } from "../src/execution/embedded-files.js";
import { exportUnit } from "../src/execution/export.js";
import { importUnit } from "../src/execution/import.js";
import { readFileBytes } from "../src/common/files.js";
import type { IExchangeCollabService } from "../src/types.js";

const alice: CollabContext = { userID: "alice" };
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function createMainlineHost(collabOverride?: IExchangeCollabService) {
  const collabService = new UniverCollabService({
    dbAdapter: new MemoryDatabaseAdapter(),
    runtime: { execution: { mode: "in-process" } },
  });
  const fileService = new UniverFileService({
    database: new MemoryFileDatabaseAdapter(),
    blobStore: new MemoryFileBlobStore(),
    cleanup: false,
  });
  const materializer = new UnitSnapshotMaterializer({ execution: { mode: "in-process" } });
  const logger: ILogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  cleanups.push(async () => {
    await materializer.dispose();
    await fileService.dispose();
    await collabService.dispose();
  });

  return {
    collabService: collabOverride ?? collabService,
    realCollabService: collabService,
    fileService,
    materializer,
    logger,
  };
}

async function* single(bytes: Uint8Array): FileContent {
  yield bytes;
}

async function uploadFixture(fileService: UniverFileService, name: string): Promise<string> {
  const bytes = await readFile(new URL(`./fixtures/${name}`, import.meta.url));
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

describe("core collaborative Unit import/export mainline (real exchange-node)", () => {
  it("imports seed.xlsx into a collaborative Sheet Unit and exports a valid XLSX inspected by ooxml-inspector", async () => {
    const { collabService, realCollabService, fileService, materializer, logger } = createMainlineHost();
    const uploadID = await uploadFixture(fileService, "seed.xlsx");

    const imported = await importUnit(
      { type: UniverType.UNIVER_SHEET, format: "xlsx", fileID: uploadID, fileName: "seed.xlsx" },
      alice,
      { collabService, fileService, logger }
    );

    const loaded = await realCollabService.getUnitLoadDataWithBlocks(
      { unitID: imported.unitID, type: UniverType.UNIVER_SHEET, revision: 0 },
      alice
    );
    expect(loaded.snapshot.unitID).toBe(imported.unitID);
    expect(loaded.snapshot.rev).toBe(1);

    const exported = await exportUnit(
      { type: UniverType.UNIVER_SHEET, format: "xlsx", unitID: imported.unitID },
      alice,
      { collabService, fileService, materializer }
    );

    const exportedRecord = await fileService.getFile(exported.fileID, alice);
    expect(exportedRecord?.source).toBe(FileSource.HttpExport);
    expect(exportedRecord?.assign).toBe(alice.userID);
    expect(exportedRecord?.name.endsWith(".xlsx")).toBe(true);

    const sourceWorkbook = openWorkbook(await readFile(new URL("./fixtures/seed.xlsx", import.meta.url)));
    const exportedWorkbook = openWorkbook(await readFileBytes(fileService, exported.fileID, alice));
    expect(exportedWorkbook.worksheetAt(0)?.name).toBe(sourceWorkbook.worksheetAt(0)?.name);
    expect(exportedWorkbook.worksheetAt(0)?.cell("A1").value).toBe(sourceWorkbook.worksheetAt(0)?.cell("A1").value);
  });

  it("imports nested-ole.pptx (storing UnitEmbedded assets) and exports a valid PPTX inspected by ooxml-inspector", async () => {
    const { collabService, fileService, materializer, logger } = createMainlineHost();
    const uploadID = await uploadFixture(fileService, "nested-ole.pptx");

    const imported = await importUnit(
      { type: UniverType.UNIVER_SLIDE, format: "pptx", fileID: uploadID, fileName: "nested-ole.pptx" },
      alice,
      { collabService, fileService, logger }
    );

    const embedded = await fileService.listFiles(
      { source: FileSource.UnitEmbedded, assign: imported.unitID, limit: 100 },
      alice
    );
    expect(embedded.records.length).toBeGreaterThan(0);

    const exported = await exportUnit(
      { type: UniverType.UNIVER_SLIDE, format: "pptx", unitID: imported.unitID },
      alice,
      { collabService, fileService, materializer }
    );

    const presentation = openPresentation(await readFileBytes(fileService, exported.fileID, alice));
    expect(presentation.slides().length).toBeGreaterThan(0);
  });

  it("imports seed.docx and exports a valid DOCX archive", async () => {
    const { collabService, fileService, materializer, logger } = createMainlineHost();
    const uploadID = await uploadFixture(fileService, "seed.docx");

    const imported = await importUnit(
      { type: UniverType.UNIVER_DOC, format: "docx", fileID: uploadID, fileName: "seed.docx" },
      alice,
      { collabService, fileService, logger }
    );

    const exported = await exportUnit(
      { type: UniverType.UNIVER_DOC, format: "docx", unitID: imported.unitID },
      alice,
      { collabService, fileService, materializer }
    );

    const bytes = await readFileBytes(fileService, exported.fileID, alice);
    expect(bytes.subarray(0, 2).toString("utf8")).toBe("PK");
  });

  it("imports seed.xlsx into a collaborative Base Unit and exports a valid XLSX", async () => {
    const { collabService, realCollabService, fileService, materializer, logger } = createMainlineHost();
    const uploadID = await uploadFixture(fileService, "seed.xlsx");

    const imported = await importUnit(
      { type: UniverType.UNIVER_BASE, format: "xlsx", fileID: uploadID, fileName: "seed.xlsx" },
      alice,
      { collabService, fileService, logger }
    );

    const loaded = await realCollabService.getUnitLoadDataWithBlocks(
      { unitID: imported.unitID, type: UniverType.UNIVER_BASE, revision: 0 },
      alice
    );
    expect(loaded.snapshot.unitID).toBe(imported.unitID);
    expect(loaded.snapshot.type).toBe(UniverType.UNIVER_BASE);
    expect(loaded.snapshot.rev).toBe(1);

    const exported = await exportUnit(
      { type: UniverType.UNIVER_BASE, format: "xlsx", unitID: imported.unitID },
      alice,
      { collabService, fileService, materializer }
    );

    const exportedWorkbook = openWorkbook(await readFileBytes(fileService, exported.fileID, alice));
    expect(exportedWorkbook.worksheets().length).toBeGreaterThan(0);
  });

  it("rolls back all stored UnitEmbedded files when Unit creation fails", async () => {
    const failingCollab: IExchangeCollabService = {
      createUnitFromSnapshot: async () => {
        throw new Error("simulated database failure");
      },
      getUnitLoadDataWithBlocks: async () => {
        throw new Error("not used");
      },
    };
    const { collabService, fileService, logger } = createMainlineHost(failingCollab);
    const uploadID = await uploadFixture(fileService, "nested-ole.pptx");

    await expect(
      importUnit(
        { type: UniverType.UNIVER_SLIDE, format: "pptx", fileID: uploadID, fileName: "nested-ole.pptx" },
        alice,
        { collabService, fileService, logger }
      )
    ).rejects.toThrow("simulated database failure");

    const remaining = await fileService.listFiles({ source: FileSource.UnitEmbedded, limit: 100 }, alice);
    expect(remaining.records).toHaveLength(0);
  });

  it("blocks cross-Unit file access and returns transparent PNG placeholder for URL images", async () => {
    const { fileService } = createMainlineHost();
    const otherUnitFile = await fileService.createFile(
      {
        name: "secret.png",
        contentType: "image/png",
        source: FileSource.UnitEmbedded,
        assign: "other-unit",
        content: single(new Uint8Array([1, 2, 3])),
      },
      alice
    );

    const loader = createUnitEmbeddedLoader(fileService, "host-unit", alice, { missingRootFile: "throw" });

    const urlResult = await loader.load({
      source: "http://169.254.169.254/latest/meta-data/",
      sourceType: "URL",
      unitId: "host-unit",
    });
    expect(urlResult.bytes[0]).toBe(0x89); // PNG magic byte

    await expect(
      loader.load({
        source: otherUnitFile.fileID,
        sourceType: "UUID",
        unitId: "other-unit",
      })
    ).rejects.toBeInstanceOf(ExchangeServiceError);

    loader.allowChildUnit("other-unit");
    const allowedResult = await loader.load({
      source: otherUnitFile.fileID,
      sourceType: "UUID",
      unitId: "other-unit",
    });
    expect(Array.from(allowedResult.bytes)).toEqual([1, 2, 3]);
  });
});
