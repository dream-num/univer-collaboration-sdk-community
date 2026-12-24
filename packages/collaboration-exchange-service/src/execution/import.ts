import { randomUUID } from "node:crypto";
import type { IUniverFileService } from "@univerjs-pro/collaboration-file-service";
import type { CollabContext, ILogger, IUniverCollabService } from "@univerjs-pro/collaboration-service";
import { importBufferToSnapshot } from "@univerjs-pro/exchange-node";
import { FileSource, type UniverType } from "@univerjs/protocol";
import { readFileBytes, toFileContent } from "../common/files.js";
import { encodeSnapshotJson } from "../common/snapshot-json.js";
import type { ExchangeImportFormat, ExchangeImportOptions } from "../types.js";
import { createUnitEmbeddedStore } from "./embedded-files.js";
import { buildImportOptions } from "./options.js";

// Collaborative Units always start at revision 1.
const INITIAL_REVISION = 1;

export interface ImportConversionInput {
  readonly type: UniverType;
  readonly format: ExchangeImportFormat;
  readonly fileID: string;
  readonly fileName: string;
  readonly options?: ExchangeImportOptions;
}

export interface ImportUnitDeps {
  readonly collabService: Pick<IUniverCollabService, "createUnitFromSnapshot">;
  readonly fileService: IUniverFileService;
  readonly logger: ILogger;
  readonly assertActive?: () => void;
}

export interface ImportSnapshotJsonDeps {
  readonly fileService: IUniverFileService;
  readonly assertActive?: () => void;
}

// Collaborative Unit import (`outputType === 1`):
// 1. Read source file bytes from fileService
// 2. Convert Office/PDF -> Univer snapshot (storing embedded files under the new unitID)
// 3. Persist the new Unit at revision 1 via collabService
// 4. Roll back any stored UnitEmbedded files if conversion or Unit creation fails
export async function importUnit(
  input: ImportConversionInput,
  context: CollabContext,
  deps: ImportUnitDeps
): Promise<{ readonly unitID: string }> {
  const bytes = await readFileBytes(deps.fileService, input.fileID, context);
  const unitID = randomUUID();
  const embeddedStore = createUnitEmbeddedStore(deps.fileService, unitID, context, deps.logger);

  try {
    const imported = await importBufferToSnapshot(
      bytes,
      buildImportOptions({
        type: input.type,
        format: input.format,
        fileName: input.fileName,
        unitID,
        storeFile: embeddedStore.store,
        ...(input.options !== undefined ? { options: input.options } : {}),
      })
    );

    deps.assertActive?.();

    const created = await deps.collabService.createUnitFromSnapshot(
      {
        snapshot: { ...imported.snapshot, unitID, type: input.type, rev: INITIAL_REVISION },
        sheetBlocks: imported.sheetBlocks,
      },
      context
    );
    if (created.status !== "created") {
      throw new Error(`Unit ${created.unitID} already exists`);
    }

    return { unitID };
  } catch (error) {
    await embeddedStore.rollback();
    throw error;
  }
}

// Snapshot JSON import (`outputType === 2`):
// Converts without externalizing files (assets stay inline), encodes `{ snapshot, sheetBlocks }`,
// and stores the JSON as an HttpExport file owned by the caller.
export async function importSnapshotJson(
  input: ImportConversionInput,
  context: CollabContext,
  deps: ImportSnapshotJsonDeps
): Promise<{ readonly jsonID: string }> {
  const bytes = await readFileBytes(deps.fileService, input.fileID, context);
  const imported = await importBufferToSnapshot(
    bytes,
    buildImportOptions({
      type: input.type,
      format: input.format,
      fileName: input.fileName,
      ...(input.options !== undefined ? { options: input.options } : {}),
    })
  );

  deps.assertActive?.();

  const record = await deps.fileService.createFile(
    {
      name: jsonFileName(input.fileName),
      contentType: "application/json",
      source: FileSource.HttpExport,
      assign: context.userID,
      content: toFileContent(encodeSnapshotJson(imported)),
    },
    context
  );

  return { jsonID: record.fileID };
}

function jsonFileName(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return `${dot > 0 ? fileName.slice(0, dot) : fileName}.json`;
}
