import type { IUniverFileService } from "@univerjs-pro/collaboration-file-service";
import type {
  CollabContext,
  ISnapshotWithBlocks,
  IUniverCollabService,
  UnitSnapshotMaterializer,
} from "@univerjs-pro/collaboration-service";
import { exportSnapshotToBuffer } from "@univerjs-pro/exchange-node";
import { FileSource, type ISnapshot, type UniverType } from "@univerjs/protocol";
import { readFileBytes, toFileContent } from "../common/files.js";
import { decodeSnapshotJson } from "../common/snapshot-json.js";
import { exportContentType, exportFileName } from "../domain/formats.js";
import { invalidRequest } from "../errors.js";
import type { ExchangeExportFormat, ExchangeExportOptions } from "../types.js";
import { createUnitEmbeddedLoader } from "./embedded-files.js";
import { buildExportOptions } from "./options.js";

// Revision 0 requests the current head revision from collaboration-service.
const HEAD_REVISION = 0;

export interface ExportUnitInput {
  readonly type: UniverType;
  readonly format: ExchangeExportFormat;
  readonly unitID: string;
  readonly options?: ExchangeExportOptions;
}

export interface ExportSnapshotJsonInput {
  readonly type: UniverType;
  readonly format: ExchangeExportFormat;
  readonly jsonID: string;
  readonly options?: ExchangeExportOptions;
}

export interface ExportDeps {
  readonly collabService: Pick<IUniverCollabService, "getUnitLoadDataWithBlocks">;
  readonly fileService: IUniverFileService;
  readonly materializer: UnitSnapshotMaterializer;
  readonly assertActive?: () => void;
}

// Collaborative Unit export (`unitID` source):
// Loads & materializes the head snapshot from collabService and fails if any root UnitEmbedded file is missing.
export async function exportUnit(
  input: ExportUnitInput,
  context: CollabContext,
  deps: ExportDeps
): Promise<{ readonly fileID: string }> {
  const head = await loadUnitSnapshot(deps.collabService, deps.materializer, input.unitID, input.type, context);
  return exportSnapshot(head, input.type, input.format, input.options, context, deps, "throw");
}

// Client snapshot JSON export (`jsonID` source):
// Reads and decodes the uploaded snapshot JSON; missing/unauthorized root files degrade to a transparent PNG,
// while online OLE child Units loaded through collabService remain strict.
export async function exportSnapshotJson(
  input: ExportSnapshotJsonInput,
  context: CollabContext,
  deps: ExportDeps
): Promise<{ readonly fileID: string }> {
  const head = decodeSnapshotJson(await readFileBytes(deps.fileService, input.jsonID, context));
  if (head.snapshot.type !== input.type) {
    throw invalidRequest(`Snapshot type ${head.snapshot.type} does not match Unit type ${input.type}`);
  }
  return exportSnapshot(head, input.type, input.format, input.options, context, deps, "placeholder");
}

// Reads the Unit head data via collabService (running readUnitData middleware) and skips
// materialization when no trailing changesets follow the latest stored snapshot.
export async function loadUnitSnapshot(
  collabService: Pick<IUniverCollabService, "getUnitLoadDataWithBlocks">,
  materializer: UnitSnapshotMaterializer,
  unitID: string,
  type: UniverType,
  context: CollabContext
): Promise<ISnapshotWithBlocks> {
  const data = await collabService.getUnitLoadDataWithBlocks(
    { unitID, type, revision: HEAD_REVISION },
    context
  );
  if (data.changesets.length === 0) {
    return { snapshot: data.snapshot, sheetBlocks: [...data.sheetBlocks] };
  }
  return materializer.materializeSnapshot(data);
}

async function exportSnapshot(
  head: ISnapshotWithBlocks,
  type: UniverType,
  format: ExchangeExportFormat,
  options: ExchangeExportOptions | undefined,
  context: CollabContext,
  deps: ExportDeps,
  missingRootFile: "throw" | "placeholder"
): Promise<{ readonly fileID: string }> {
  const rootUnitID = head.snapshot.unitID;
  const embeddedLoader = createUnitEmbeddedLoader(deps.fileService, rootUnitID, context, { missingRootFile });

  const bytes = await exportSnapshotToBuffer(
    head,
    buildExportOptions({
      type,
      format,
      loadFile: embeddedLoader.load,
      // Read each referenced online OLE child Unit through collabService (running readUnitData
      // middleware) before authorizing its UnitEmbedded assets on `embeddedLoader`.
      loadOnlineUnit: async (ref) => {
        const child = await loadUnitSnapshot(
          deps.collabService,
          deps.materializer,
          ref.unitId,
          ref.type as number as UniverType,
          context
        );
        embeddedLoader.allowChildUnit(ref.unitId);
        return child;
      },
      ...(options !== undefined ? { options } : {}),
    })
  );

  deps.assertActive?.();

  const record = await deps.fileService.createFile(
    {
      name: exportFileName(unitNameOf(head.snapshot), rootUnitID, format),
      contentType: exportContentType(format),
      source: FileSource.HttpExport,
      assign: context.userID,
      content: toFileContent(bytes),
    },
    context
  );

  return { fileID: record.fileID };
}

function unitNameOf(snapshot: ISnapshot): string | undefined {
  return (snapshot.workbook ?? snapshot.doc ?? snapshot.slide ?? snapshot.pdf ?? snapshot.board)?.name;
}
