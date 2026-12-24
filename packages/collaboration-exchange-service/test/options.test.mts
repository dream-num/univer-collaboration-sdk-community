import { readFile } from "node:fs/promises";
import { MemoryDatabaseAdapter } from "@univerjs-pro/collaboration-database-memory";
import { MemoryFileBlobStore, MemoryFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-memory";
import { FileSource, UniverFileService, type FileContent } from "@univerjs-pro/collaboration-file-service";
import { UniverCollabService, type CollabContext } from "@univerjs-pro/collaboration-service";
import {
  BaseExportMode,
  BaseFormulaPolicy,
  BaseImportMode,
  DocxCompatibilityMode,
  ExchangeFormat,
} from "@univerjs-pro/exchange-node";
import { UniverType } from "@univerjs/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeExportOptions, normalizeImportOptions } from "../src/domain/options.js";
import { buildExportOptions, buildImportOptions } from "../src/execution/options.js";
import {
  ExchangeJobRunner,
  ExchangeServiceError,
  MemoryExchangeTaskStore,
  UniverExchangeService,
  type ExchangeJob,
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

async function readStoredText(fileService: UniverFileService, fileID: string): Promise<string> {
  const { content } = await fileService.openFile(fileID, alice);
  const chunks: Uint8Array[] = [];
  for await (const chunk of content) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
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

describe("domain option validation and sanitization", () => {
  it("validates and strips unknown fields for Sheet, Base, and Doc imports", () => {
    expect(
      normalizeImportOptions(UniverType.UNIVER_SHEET, {
        sheet: { minSheetRowCount: 500, minSheetColumnCount: 20, extra: true },
        ignored: "drop",
      })
    ).toEqual({ sheet: { minSheetRowCount: 500, minSheetColumnCount: 20 } });

    expect(
      normalizeImportOptions(UniverType.UNIVER_BASE, {
        base: { xlsx: { baseMode: "hybrid", baseFormulaPolicy: "convert-then-values" } },
      })
    ).toEqual({
      base: { xlsx: { baseMode: "hybrid", baseFormulaPolicy: "convert-then-values" } },
    });

    expect(
      normalizeImportOptions(UniverType.UNIVER_DOC, {
        doc: { docType: "traditional" },
      })
    ).toEqual({ doc: { docType: "traditional" } });

    expect(normalizeImportOptions(UniverType.UNIVER_SLIDE, {})).toBeUndefined();
  });

  it("rejects malformed import options with INVALID_REQUEST", () => {
    expect(() => normalizeImportOptions(UniverType.UNIVER_SHEET, "bad")).toThrow(ExchangeServiceError);
    expect(() =>
      normalizeImportOptions(UniverType.UNIVER_SHEET, { sheet: { minSheetRowCount: -1 } })
    ).toThrow(ExchangeServiceError);
    expect(() =>
      normalizeImportOptions(UniverType.UNIVER_SHEET, { sheet: { minSheetColumnCount: 1.5 } })
    ).toThrow(ExchangeServiceError);
    expect(() =>
      normalizeImportOptions(UniverType.UNIVER_BASE, { base: { xlsx: { baseMode: "unknown" } } })
    ).toThrow(ExchangeServiceError);
    expect(() =>
      normalizeImportOptions(UniverType.UNIVER_BASE, { base: { xlsx: { baseFormulaPolicy: "convertThenValues" } } })
    ).toThrow(ExchangeServiceError);
    expect(() =>
      normalizeImportOptions(UniverType.UNIVER_DOC, { doc: { docType: "legacy" } })
    ).toThrow(ExchangeServiceError);
  });

  it("validates export options, required CSV/TSV selectors, and oleAttachmentSource support", () => {
    expect(
      normalizeExportOptions(UniverType.UNIVER_SHEET, "csv", {
        sheet: { csv: { sheetId: "sheet-1" } },
      })
    ).toEqual({ sheet: { csv: { sheetId: "sheet-1" } } });

    expect(
      normalizeExportOptions(UniverType.UNIVER_BASE, "tsv", {
        base: { csv: { tableId: "tbl-1" } },
      })
    ).toEqual({ base: { csv: { tableId: "tbl-1" } } });

    expect(
      normalizeExportOptions(UniverType.UNIVER_BASE, "xlsx", {
        base: { xlsx: { baseExportMode: "ranges", baseFormulaPolicy: "text" } },
      })
    ).toEqual({ base: { xlsx: { baseExportMode: "ranges", baseFormulaPolicy: "text" } } });

    // useImageUrl is accepted for protocol compatibility and stripped from sanitized options.
    expect(
      normalizeExportOptions(UniverType.UNIVER_SHEET, "xlsx", {
        sheet: { useImageUrl: true },
      })
    ).toBeUndefined();

    // oleAttachmentSource "online" is accepted for Sheet/Doc/Slide/Board/PDF exports.
    expect(
      normalizeExportOptions(UniverType.UNIVER_SLIDE, "pptx", { oleAttachmentSource: "online" })
    ).toEqual({ oleAttachmentSource: "online" });
    expect(
      normalizeExportOptions(UniverType.UNIVER_BOARD, "pptx", { oleAttachmentSource: "online" })
    ).toEqual({ oleAttachmentSource: "online" });

    // Missing CSV/TSV selectors and unsupported online OLE targets fail synchronously.
    expect(() => normalizeExportOptions(UniverType.UNIVER_SHEET, "csv", undefined)).toThrow(ExchangeServiceError);
    expect(() => normalizeExportOptions(UniverType.UNIVER_SHEET, "tsv", { sheet: { csv: { sheetId: "" } } })).toThrow(
      ExchangeServiceError
    );
    expect(() => normalizeExportOptions(UniverType.UNIVER_BASE, "csv", undefined)).toThrow(ExchangeServiceError);
    expect(() =>
      normalizeExportOptions(UniverType.UNIVER_BASE, "xlsx", { oleAttachmentSource: "online" })
    ).toThrow(ExchangeServiceError);
    expect(() =>
      normalizeExportOptions(UniverType.UNIVER_SHEET, "csv", {
        oleAttachmentSource: "online",
        sheet: { csv: { sheetId: "s1" } },
      })
    ).toThrow(ExchangeServiceError);
  });
});

describe("execution option translation to @univerjs-pro/exchange-node", () => {
  it("translates domain options into exchange-node fields exclusively inside execution/options.ts", async () => {
    const storeFile = vi.fn(async () => ({ mode: "reference" as const, source: "f1" }));
    const loadFile = vi.fn(async () => ({ bytes: new Uint8Array([1]) }));

    const baseImport = buildImportOptions({
      type: UniverType.UNIVER_BASE,
      format: "xlsx",
      fileName: "crm.xlsx",
      unitID: "u-base",
      options: { base: { xlsx: { baseMode: "auto", baseFormulaPolicy: "convert-then-values" } } },
      storeFile,
    }) as unknown as Record<string, unknown>;
    expect(baseImport).toEqual({
      type: UniverType.UNIVER_BASE,
      format: ExchangeFormat.XLSX,
      fileName: "crm.xlsx",
      unitId: "u-base",
      mode: BaseImportMode.AUTO,
      formulaPolicy: BaseFormulaPolicy.CONVERT_THEN_VALUES,
    });
    expect("files" in baseImport).toBe(false);

    const docImport = buildImportOptions({
      type: UniverType.UNIVER_DOC,
      format: "docx",
      fileName: "doc.docx",
      unitID: "u-doc",
      options: { doc: { docType: "modern" } },
      storeFile,
    }) as unknown as Record<string, unknown>;
    expect(docImport.compatibilityMode).toBe(DocxCompatibilityMode.MODERN);
    expect(docImport.files).toBeDefined();

    // PDF keeps font/* inline while forwarding other assets to storeFile.
    const pdfImport = buildImportOptions({
      type: UniverType.UNIVER_PDF,
      format: "pdf",
      fileName: "sample.pdf",
      storeFile,
    }) as unknown as { files: { store: (file: { name: string; mimeType: string; size: number; bytes: Uint8Array }) => Promise<unknown> } };
    expect(
      await pdfImport.files.store({ name: "cjk.ttf", mimeType: "font/ttf", size: 4, bytes: new Uint8Array(4) })
    ).toEqual({ mode: "inline" });
    expect(storeFile).not.toHaveBeenCalled();

    const sheetCsvExport = buildExportOptions({
      type: UniverType.UNIVER_SHEET,
      format: "csv",
      options: { sheet: { csv: { sheetId: "sheet-1" } } },
      loadFile,
    }) as unknown as Record<string, unknown>;
    expect(sheetCsvExport).toEqual({
      type: UniverType.UNIVER_SHEET,
      format: ExchangeFormat.CSV,
      csv: { worksheetId: "sheet-1" },
    });
    expect("files" in sheetCsvExport).toBe(false);

    const baseXlsxExport = buildExportOptions({
      type: UniverType.UNIVER_BASE,
      format: "xlsx",
      options: { base: { xlsx: { baseExportMode: "tables", baseFormulaPolicy: "values" } } },
      loadFile,
    }) as unknown as Record<string, unknown>;
    expect(baseXlsxExport).toEqual({
      type: UniverType.UNIVER_BASE,
      format: ExchangeFormat.XLSX,
      mode: BaseExportMode.TABLES,
      formulaPolicy: BaseFormulaPolicy.VALUES,
    });

    const loadOnlineUnit = vi.fn();
    const onlineSlideExport = buildExportOptions({
      type: UniverType.UNIVER_SLIDE,
      format: "pptx",
      options: { oleAttachmentSource: "online" },
      loadFile,
      loadOnlineUnit,
    }) as unknown as Record<string, unknown>;
    expect(onlineSlideExport.ole).toEqual({
      attachmentSource: "online",
      loadOnlineUnit,
    });

    const defaultSlideExport = buildExportOptions({
      type: UniverType.UNIVER_SLIDE,
      format: "pptx",
      loadFile,
      loadOnlineUnit,
    }) as unknown as Record<string, unknown>;
    expect("ole" in defaultSlideExport).toBe(false);
  });
});

describe("service intake and worker execution with domain options", () => {
  it("rejects invalid options before middleware runs and passes strong domain options in ExchangeJob", async () => {
    const { collabService, fileService } = createSharedInfra();
    const taskStore = new MemoryExchangeTaskStore();
    cleanups.push(() => taskStore.dispose());

    const wireQueue: string[] = [];
    const apiService = new UniverExchangeService({
      fileService,
      taskStore,
      dispatcher: {
        dispatch: async (job) => {
          wireQueue.push(JSON.stringify(job));
        },
      },
    });
    cleanups.push(() => apiService.dispose());

    const middlewareSpy = vi.fn();
    apiService.use("export", async (_ctx, next) => {
      middlewareSpy();
      await next();
    });

    // Missing sheetId rejects synchronously before middleware and without enqueuing.
    await expect(
      apiService.createExportTask(
        { type: UniverType.UNIVER_SHEET, unitID: "u-1", format: "csv" },
        alice
      )
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(middlewareSpy).not.toHaveBeenCalled();
    expect(wireQueue).toHaveLength(0);

    // End-to-end: import seed.xlsx with minSheetRowCount, then export CSV with real worksheetId.
    const uploadID = await uploadFixture(fileService, "seed.xlsx");
    const importTaskID = await apiService.createImportTask(
      {
        type: UniverType.UNIVER_SHEET,
        outputType: 1,
        fileID: uploadID,
        options: { sheet: { minSheetRowCount: 50, minSheetColumnCount: 10 } },
      },
      alice
    );

    const importJob = JSON.parse(wireQueue.shift()!) as ExchangeJob;
    expect(importJob).toMatchObject({
      kind: "import",
      format: "xlsx",
      options: { sheet: { minSheetRowCount: 50, minSheetColumnCount: 10 } },
    });

    const worker = new ExchangeJobRunner({
      collabService,
      fileService,
      taskStore,
      runtime: { execution: { mode: "in-process" } },
    });
    cleanups.push(() => worker.dispose());

    expect(await worker.run(importJob)).toEqual({ status: "completed" });
    const doneImport = (await apiService.getTask(importTaskID, alice)) as Extract<
      ExchangeTask,
      { kind: "import"; status: "done" }
    >;
    const unitID = doneImport.result.outputType === 1 ? doneImport.result.unitID : "";

    const loaded = await collabService.getUnitLoadDataWithBlocks(
      { unitID, type: UniverType.UNIVER_SHEET, revision: 0 },
      alice
    );
    const sheetId = loaded.snapshot.workbook?.sheetOrder[0]!;
    expect(loaded.snapshot.workbook?.sheets[sheetId]?.rowCount).toBeGreaterThanOrEqual(50);
    expect(loaded.snapshot.workbook?.sheets[sheetId]?.columnCount).toBeGreaterThanOrEqual(10);

    const exportTaskID = await apiService.createExportTask(
      {
        type: UniverType.UNIVER_SHEET,
        unitID,
        format: "csv",
        options: { sheet: { csv: { sheetId } } },
      },
      alice
    );
    const exportJob = JSON.parse(wireQueue.shift()!) as ExchangeJob;
    // Queue payload carries our domain options (`sheet.csv.sheetId`), NOT exchange-node's `worksheetId`.
    expect(exportJob).toMatchObject({
      kind: "export",
      format: "csv",
      options: { sheet: { csv: { sheetId } } },
    });
    expect(JSON.stringify(exportJob)).not.toContain("worksheetId");

    expect(await worker.run(exportJob)).toEqual({ status: "completed" });
    const doneExport = await apiService.getTask(exportTaskID, alice);
    expect(doneExport).toMatchObject({ kind: "export", status: "done" });
    if (doneExport.status !== "done" || doneExport.kind !== "export") {
      throw new Error("Expected done CSV export");
    }

    const csvText = await readStoredText(fileService, doneExport.result.fileID);
    expect(csvText.trim().length).toBeGreaterThan(0);
  });
});
