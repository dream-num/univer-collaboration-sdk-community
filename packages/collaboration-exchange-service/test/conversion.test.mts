import { FileSource } from "@univerjs-pro/collaboration-file-service";
import { CollabError, UnitSnapshotMaterializer } from "@univerjs-pro/collaboration-service";
import { importBufferToSnapshot, type BufferImportOptions } from "@univerjs-pro/exchange-node";
import { UniverType } from "@univerjs/protocol";
import { XMLParser } from "fast-xml-parser";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { ExchangeFiles } from "../src/files.js";
import { decodeSnapshotJson, encodeSnapshotJson } from "../src/snapshot-json.js";
import { alice, createHost, fixture, listFiles, readStoredFile, settle, storeFile } from "./helpers.mjs";

// End-to-end cases with real exchange-node conversions: import to a collaboration Unit or JSON, export to
// an HttpExport file. A successful export uses the machine's monthly export quota (10 per month on Free),
// so export cases are skipped unless EXCHANGE_REAL_EXPORT=1 is set.
const realExport = process.env.EXCHANGE_REAL_EXPORT === "1";

interface XlsxCellXml {
  "@_r": string;
  "@_cm"?: string;
  f?: string | { "@_t"?: string; "@_ref"?: string; "#text"?: string };
  v?: string;
}

function readXlsxXml(bytes: Uint8Array): {
  cells: Map<string, XlsxCellXml>;
  metadataTypes: Array<{ "@_name"?: string }>;
} {
  const entries = unzipSync(bytes);
  const sheetBytes = entries["xl/worksheets/sheet1.xml"];
  if (!sheetBytes) throw new Error("exported XLSX is missing xl/worksheets/sheet1.xml");
  const parser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    isArray: (name) => name === "row" || name === "c" || name === "metadataType",
  });
  const sheet = parser.parse(strFromU8(sheetBytes)) as {
    worksheet?: { sheetData?: { row?: Array<{ c?: XlsxCellXml[] }> } };
  };
  const cells = new Map<string, XlsxCellXml>();
  for (const row of sheet.worksheet?.sheetData?.row ?? []) {
    for (const cell of row.c ?? []) {
      cells.set(cell["@_r"], cell);
    }
  }
  const metadataBytes = entries["xl/metadata.xml"];
  const metadata = metadataBytes
    ? (parser.parse(strFromU8(metadataBytes)) as {
        metadata?: { metadataTypes?: { metadataType?: Array<{ "@_name"?: string }> } };
      })
    : undefined;
  return {
    cells,
    metadataTypes: metadata?.metadata?.metadataTypes?.metadataType ?? [],
  };
}

async function importUnit(host: ReturnType<typeof createHost>, name: string, type: UniverType): Promise<string> {
  const fileID = await storeFile(host.fileService, await fixture(name), name);
  const task = await settle(host.service, await host.service.createImportTask({ type, outputType: 1, fileID }, alice));
  if (task.status !== "done" || task.kind !== "import" || task.result.outputType !== 1) throw new Error("import failed");
  return task.result.unitID;
}

describe("import", () => {
  it.each([
    ["seed.xlsx", UniverType.UNIVER_SHEET],
    ["seed.xls", UniverType.UNIVER_SHEET],
    ["seed.docx", UniverType.UNIVER_DOC],
    ["seed.doc", UniverType.UNIVER_DOC],
    ["seed.pptx", UniverType.UNIVER_SLIDE],
  ] as const)("imports %s into a new collaborative Unit and deletes the upload", async (name, type) => {
    const { service, collabService, fileService } = createHost();
    const fileID = await storeFile(fileService, await fixture(name), name);

    const task = await settle(service, await service.createImportTask({ type, outputType: 1, fileID }, alice));

    expect(task).toMatchObject({ kind: "import", status: "done", result: { outputType: 1 } });
    const unitID = task.status === "done" && task.kind === "import" && task.result.outputType === 1 ? task.result.unitID : "";
    const unit = await collabService.getUnitLoadData({ unitID, type, revision: 0 }, alice);
    expect(unit.snapshot).toMatchObject({ unitID, type, rev: 1 });
    expect(await fileService.getFile(fileID, alice)).toBeNull();
  });

  it("stores embedded attachments as UnitEmbedded files of the new Unit", async () => {
    const { service, fileService } = createHost();
    const fileID = await storeFile(fileService, await fixture("nested-ole.pptx"), "nested-ole.pptx");

    const task = await settle(
      service,
      await service.createImportTask({ type: UniverType.UNIVER_SLIDE, outputType: 1, fileID }, alice)
    );

    if (task.status !== "done" || task.kind !== "import" || task.result.outputType !== 1) throw new Error("import failed");
    const embedded = await listFiles(fileService, FileSource.UnitEmbedded);
    expect(embedded.length).toBeGreaterThan(0);
    expect(embedded.every((record) => record.assign === (task.result as { unitID: string }).unitID)).toBe(true);
  });

  it("converts a stored attachment of a Unit into an online Unit and keeps the attachment", async () => {
    const host = createHost();
    const { service, collabService, fileService } = host;
    const hostUnitID = await importUnit(host, "nested-ole.pptx", UniverType.UNIVER_SLIDE);
    const attachment = (await listFiles(fileService, FileSource.UnitEmbedded, hostUnitID)).find((record) => record.name.endsWith(".docx"));
    if (!attachment) throw new Error("the fixture has no embedded DOCX");

    const task = await settle(
      service,
      await service.createImportTask(
        { type: UniverType.UNIVER_DOC, outputType: 1, fileID: attachment.fileID, sourceUnitID: hostUnitID },
        alice
      )
    );

    expect(task).toMatchObject({ kind: "import", status: "done", result: { outputType: 1 } });
    const unitID = task.status === "done" && task.kind === "import" && task.result.outputType === 1 ? task.result.unitID : "";
    const unit = await collabService.getUnitLoadData({ unitID, type: UniverType.UNIVER_DOC, revision: 0 }, alice);
    expect(unit.snapshot).toMatchObject({ unitID, type: UniverType.UNIVER_DOC, rev: 1 });
    expect(await fileService.getFile(attachment.fileID, alice)).toMatchObject({ source: FileSource.UnitEmbedded, assign: hostUnitID });
  });

  it("removes the stored attachments when createUnit rejects the import", async () => {
    const { service, collabService, fileService } = createHost();
    collabService.use("createUnit", () => {
      throw new CollabError("PERMISSION_DENIED", "No create permission");
    });
    const fileID = await storeFile(fileService, await fixture("nested-ole.pptx"), "nested-ole.pptx");

    const task = await settle(
      service,
      await service.createImportTask({ type: UniverType.UNIVER_SLIDE, outputType: 1, fileID }, alice)
    );

    expect(task.status).toBe("failed");
    expect(task.status === "failed" && task.error).toMatchObject({ code: "PERMISSION_DENIED" });
    expect(await listFiles(fileService, FileSource.UnitEmbedded)).toEqual([]);
    expect(await fileService.getFile(fileID, alice)).toBeNull();
  });

  it("returns snapshot JSON for outputType 2 with images kept inline", async () => {
    const { service, fileService } = createHost();
    const fileID = await storeFile(fileService, await fixture("nested-ole.pptx"), "nested-ole.pptx");

    const task = await settle(
      service,
      await service.createImportTask({ type: UniverType.UNIVER_SLIDE, outputType: 2, fileID }, alice)
    );

    if (task.status !== "done" || task.kind !== "import" || task.result.outputType !== 2) throw new Error("import failed");
    const record = await fileService.getFile(task.result.jsonID, alice);
    expect(record).toMatchObject({ source: FileSource.HttpExport, assign: "alice", contentType: "application/json", name: "nested-ole.json" });
    const decoded = decodeSnapshotJson(await readStoredFile(fileService, task.result.jsonID));
    expect(decoded.snapshot.type).toBe(UniverType.UNIVER_SLIDE);
    expect(await listFiles(fileService, FileSource.UnitEmbedded)).toEqual([]);
  });

  it("fails the task with the exchange-node error for a file that is not the claimed format", async () => {
    const { service, fileService } = createHost();
    const fileID = await storeFile(fileService, Buffer.from("not a workbook"), "broken.xlsx");

    const task = await settle(
      service,
      await service.createImportTask({ type: UniverType.UNIVER_SHEET, outputType: 1, fileID }, alice)
    );

    expect(task.status).toBe("failed");
    expect(task.status === "failed" && task.error).toMatchObject({ name: "ExchangeError" });
    expect(await fileService.getFile(fileID, alice)).toBeNull();
  });
});

describe.skipIf(!realExport)("export", () => {
  it.each([
    ["seed.xlsx", UniverType.UNIVER_SHEET, "xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["seed.docx", UniverType.UNIVER_DOC, "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["nested-ole.pptx", UniverType.UNIVER_SLIDE, "pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ] as const)("exports a %s Unit by unitID into an HttpExport file", async (name, type, format, contentType) => {
    const host = createHost();
    const unitID = await importUnit(host, name, type);

    const task = await settle(host.service, await host.service.createExportTask({ type, unitID, format }, alice));

    if (task.status !== "done" || task.kind !== "export") throw new Error(`export failed: ${String((task as { error?: unknown }).error)}`);
    const record = await host.fileService.getFile(task.result.fileID, alice);
    expect(record).toMatchObject({ source: FileSource.HttpExport, assign: "alice", contentType });
    expect(record?.name.endsWith(`.${format}`)).toBe(true);
    expect((await readStoredFile(host.fileService, task.result.fileID)).subarray(0, 2).toString()).toBe("PK");
  });

  it("exports a Sheet worksheet as CSV with the requested sheetId", async () => {
    const host = createHost();
    const unitID = await importUnit(host, "seed.xlsx", UniverType.UNIVER_SHEET);
    const unit = await host.collabService.getUnitLoadData({ unitID, type: UniverType.UNIVER_SHEET, revision: 0 }, alice);
    const sheetId = unit.snapshot.workbook!.sheetOrder[0]!;

    const task = await settle(
      host.service,
      await host.service.createExportTask(
        { type: UniverType.UNIVER_SHEET, unitID, format: "csv", options: { sheet: { csv: { sheetId } } } },
        alice
      )
    );

    if (task.status !== "done" || task.kind !== "export") throw new Error("export failed");
    expect(await host.fileService.getFile(task.result.fileID, alice)).toMatchObject({ contentType: "text/csv; charset=utf-8" });
  });

  it("exports dynamic array formulas before, at, and after an auto-snapshot", async () => {
    const host = createHost({
      snapshotPolicy: { shouldCreate: ({ revisionsSinceLastSnapshot }) => revisionsSinceLastSnapshot >= 2 },
    });
    const unitID = "array-spill-export";
    const ctx = { userID: alice.userID, memberID: alice.userID };

    // Start from an empty Sheet snapshot; formulas and edits arrive solely through changesets.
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
      const xlsxTask = await settle(
        host.service,
        await host.service.createExportTask({ type: UniverType.UNIVER_SHEET, unitID, format: "xlsx" }, alice)
      );
      if (xlsxTask.status !== "done" || xlsxTask.kind !== "export") {
        throw new Error(`xlsx export failed: ${String((xlsxTask as { error?: unknown }).error)}`);
      }
      const xlsxBytes = await readStoredFile(host.fileService, xlsxTask.result.fileID);
      // Inspect the exported OOXML directly (independent of exchange-node's importer) to verify
      // dynamic array metadata and cached spill values written into xl/worksheets/sheet1.xml.
      const { cells, metadataTypes } = readXlsxXml(xlsxBytes);
      expect(Number(cells.get("A1")?.v)).toBe(count);
      expect(Number(cells.get("B1")?.v)).toBe(count * 10);
      expect(cells.get("C1")).toMatchObject({
        "@_r": "C1",
        "@_cm": "1",
        f: { "@_t": "array", "@_ref": `C1:C${count}` },
      });
      const c1Formula = cells.get("C1")?.f;
      expect(typeof c1Formula === "object" ? c1Formula["#text"] : c1Formula).toContain("SEQUENCE(A1)");
      for (let row = 1; row <= count; row += 1) {
        expect(Number(cells.get(`C${row}`)?.v)).toBe(row);
      }
      for (let row = count + 1; row <= 4; row += 1) {
        expect(cells.get(`C${row}`)).toBeUndefined();
      }
      expect(metadataTypes).toContainEqual(expect.objectContaining({ "@_name": "XLDAPR" }));

      const csvTask = await settle(
        host.service,
        await host.service.createExportTask(
          { type: UniverType.UNIVER_SHEET, unitID, format: "csv", options: { sheet: { csv: { sheetId: "s1" } } } },
          alice
        )
      );
      if (csvTask.status !== "done" || csvTask.kind !== "export") {
        throw new Error(`csv export failed: ${String((csvTask as { error?: unknown }).error)}`);
      }
      const csvText = (await readStoredFile(host.fileService, csvTask.result.fileID)).toString("utf8");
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

    // 1. Before auto-snapshot (rev 2, revisionsSinceLastSnapshot = 1 < 2):
    //    export materializes 1 changeset on top of the empty initial snapshot.
    await commit(1, { 0: { 0: { v: 3 }, 1: { f: "=A1*10" }, 2: { f: "=SEQUENCE(A1)" } } });
    const beforeAutoSnapshot = await host.collabService.getUnitLoadDataWithBlocks(
      { unitID, type: UniverType.UNIVER_SHEET, revision: 0 },
      ctx
    );
    expect(beforeAutoSnapshot.snapshot.rev).toBe(1);
    expect(beforeAutoSnapshot.changesets).toHaveLength(1);
    await expectDynamicArrayExport(3);

    // 2. Right at auto-snapshot (rev 3, revisionsSinceLastSnapshot = 2 >= 2):
    //    wait until the persisted auto-snapshot (which intentionally omits spill values) lands,
    //    so export takes the changesets.length === 0 fast-path directly from that snapshot.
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

    // 3. After auto-snapshot (rev 4, revisionsSinceLastSnapshot = 1 < 2):
    //    shrink SEQUENCE(A1) from 4 to 2 via a changeset replayed on top of the rev-3 auto-snapshot,
    //    verifying recalculated spills and absence of stale C3/C4 cells.
    await commit(3, { 0: { 0: { v: 2 } } });
    const afterAutoSnapshot = await host.collabService.getUnitLoadDataWithBlocks(
      { unitID, type: UniverType.UNIVER_SHEET, revision: 0 },
      ctx
    );
    expect(afterAutoSnapshot.snapshot.rev).toBe(3);
    expect(afterAutoSnapshot.changesets).toHaveLength(1);
    await expectDynamicArrayExport(2);
  }, 60_000);

  // These two cases build the snapshot through files.store without the Runtime, so files.load and the
  // exchange-node attachment check are exercised for real.
  async function snapshotWithStoredAttachments(host: ReturnType<typeof createHost>, unitId: string) {
    const files = new ExchangeFiles(host.fileService, host.logger);
    return importBufferToSnapshot(await fixture("nested-ole.pptx"), {
      type: UniverType.UNIVER_SLIDE,
      fileName: "nested-ole.pptx",
      unitId,
      files: { store: files.createUnitFileSink(unitId, alice).store },
    } as BufferImportOptions);
  }

  it("exports an uploaded snapshot JSON with its stored attachments and deletes the upload", async () => {
    const host = createHost();
    const snapshot = await snapshotWithStoredAttachments(host, "json-unit");
    const jsonID = await storeFile(host.fileService, encodeSnapshotJson(snapshot), "snapshot.json");

    const task = await settle(
      host.service,
      await host.service.createExportTask({ type: UniverType.UNIVER_SLIDE, jsonID, format: "pptx" }, alice)
    );

    if (task.status !== "done" || task.kind !== "export") throw new Error(`export failed: ${String((task as { error?: unknown }).error)}`);
    expect((await readStoredFile(host.fileService, task.result.fileID)).subarray(0, 2).toString()).toBe("PK");
    expect(await host.fileService.getFile(jsonID, alice)).toBeNull();
  });

  // The fixture's embedded DOCX becomes an online Doc Unit; the host snapshot then references it and
  // the online export embeds that Unit's content instead of the original bytes.
  it("embeds the online version of a converted attachment", async () => {
    const host = createHost();
    const hostUnitID = await importUnit(host, "nested-ole.pptx", UniverType.UNIVER_SLIDE);
    const attachment = (await listFiles(host.fileService, FileSource.UnitEmbedded, hostUnitID)).find((record) => record.name.endsWith(".docx"));
    if (!attachment) throw new Error("the fixture has no embedded DOCX");
    const converted = await settle(
      host.service,
      await host.service.createImportTask(
        { type: UniverType.UNIVER_DOC, outputType: 1, fileID: attachment.fileID, sourceUnitID: hostUnitID },
        alice
      )
    );
    if (converted.status !== "done" || converted.kind !== "import" || converted.result.outputType !== 1) throw new Error("conversion failed");
    const childUnitID = converted.result.unitID;

    const hostSnapshot = await new UnitSnapshotMaterializer({ execution: { mode: "in-process" } }).materializeSnapshot(
      await host.collabService.getUnitLoadDataWithBlocks({ unitID: hostUnitID, type: UniverType.UNIVER_SLIDE, revision: 0 }, alice)
    );
    const slide = JSON.parse(new TextDecoder().decode(hostSnapshot.snapshot.slide!.originalMeta));
    const element = Object.values<Record<string, unknown>>(slide.slides["slide-1"].elements).find((candidate) => candidate.oleAttachmentId);
    if (!element) throw new Error("the fixture has no OLE element");
    element.oleOnlineUnit = { unitId: childUnitID, type: UniverType.UNIVER_DOC };
    const linked = {
      ...hostSnapshot,
      snapshot: { ...hostSnapshot.snapshot, slide: { ...hostSnapshot.snapshot.slide!, originalMeta: new TextEncoder().encode(JSON.stringify(slide)) } },
    };
    const jsonID = await storeFile(host.fileService, encodeSnapshotJson(linked), "snapshot.json");
    const read = vi.spyOn(host.collabService, "getUnitLoadDataWithBlocks");

    const task = await settle(
      host.service,
      await host.service.createExportTask(
        { type: UniverType.UNIVER_SLIDE, jsonID, format: "pptx", options: { oleAttachmentSource: "online" } },
        alice
      )
    );

    if (task.status !== "done" || task.kind !== "export") throw new Error(`export failed: ${String((task as { error?: unknown }).error)}`);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ unitID: childUnitID, type: UniverType.UNIVER_DOC }), expect.objectContaining({ userID: "alice" }));
    expect((await readStoredFile(host.fileService, task.result.fileID)).subarray(0, 2).toString()).toBe("PK");
  });

  it("fails a jsonID export whose stored attachments belong to another Unit", async () => {
    const host = createHost();
    const snapshot = await snapshotWithStoredAttachments(host, "real-unit");
    const forged = { ...snapshot, snapshot: { ...snapshot.snapshot, unitID: "forged-unit" } };
    const jsonID = await storeFile(host.fileService, encodeSnapshotJson(forged), "snapshot.json");

    const task = await settle(
      host.service,
      await host.service.createExportTask({ type: UniverType.UNIVER_SLIDE, jsonID, format: "pptx" }, alice)
    );

    // The placeholder is rejected by exchange-node's attachment check.
    expect(task).toMatchObject({ status: "failed", error: { code: "INVALID_FILE" } });
    expect(task.status === "failed" && String(task.error)).toContain("integrity mismatch");
    expect(await listFiles(host.fileService, FileSource.HttpExport)).toEqual([]);
  });
});
