import { Buffer } from "node:buffer";
import type { FileCallContext, IUniverFileService } from "@univerjs-pro/collaboration-file-service";
import type { ILogger } from "@univerjs-pro/collaboration-service";
import type { IExportFileRef, IExportFilesOptions, IImportFilesOptions } from "@univerjs-pro/exchange-node";
import { FileSource } from "@univerjs/protocol";
import { deleteFileQuietly, readFileBytes, toFileContent } from "../common/files.js";
import { fileNotFound } from "../errors.js";

// 1x1 transparent PNG returned for blocked URL images (SSRF defense) and missing root files in placeholder mode.
const TRANSPARENT_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64"
  )
);

// Tracks all UnitEmbedded files written during one import so failures can roll them back cleanly.
export interface UnitEmbeddedStore {
  readonly store: IImportFilesOptions["store"];
  rollback(): Promise<void>;
}

// Resolves UnitEmbedded files for the root exported Unit plus any dynamically authorized child Units.
export interface UnitEmbeddedLoader {
  readonly load: IExportFilesOptions["load"];
  allowChildUnit(unitID: string): void;
}

export interface UnitEmbeddedLoaderOptions {
  // Policy when a UUID reference on the root exported snapshot is missing or outside `rootUnitID`:
  // - `"throw"` (default, used for `unitID` exports): fail the export with `FILE_NOT_FOUND`.
  // - `"placeholder"` (used for client-uploaded `jsonID` exports): substitute a 1x1 transparent PNG.
  // Files belonging to authorized online child Units always throw when missing.
  readonly missingRootFile?: "throw" | "placeholder";
}

// Creates a UnitEmbedded store bound to `unitID` with rollback for every file stored through it.
export function createUnitEmbeddedStore(
  fileService: IUniverFileService,
  unitID: string,
  context: FileCallContext,
  logger: ILogger
): UnitEmbeddedStore {
  const writtenFileIDs: string[] = [];

  const store: IImportFilesOptions["store"] = async (file) => {
    const record = await fileService.createFile(
      {
        name: file.name,
        contentType: file.mimeType || "application/octet-stream",
        source: FileSource.UnitEmbedded,
        assign: unitID,
        content: toFileContent(file.bytes),
      },
      context
    );
    writtenFileIDs.push(record.fileID);
    return { mode: "reference", source: record.fileID };
  };

  const rollback = async (): Promise<void> => {
    for (const fileID of writtenFileIDs.splice(0)) {
      await deleteFileQuietly(fileService, fileID, context, logger);
    }
  };

  return { store, rollback };
}

// Creates a UnitEmbedded loader scoped to `rootUnitID` plus any child Units authorized via `allowChildUnit`.
// External URL images always resolve to a 1x1 transparent PNG to prevent SSRF.
export function createUnitEmbeddedLoader(
  fileService: IUniverFileService,
  rootUnitID: string,
  context: FileCallContext,
  options: UnitEmbeddedLoaderOptions = {}
): UnitEmbeddedLoader {
  const missingRootFile = options.missingRootFile ?? "throw";
  const allowedChildren = new Set<string>();

  const load: IExportFilesOptions["load"] = async (ref) => {
    if (ref.sourceType === "URL") {
      return { bytes: TRANSPARENT_PNG };
    }

    const isAllowedChild = allowedChildren.has(ref.unitId);
    const isRoot = ref.unitId === rootUnitID;
    const bytes = isAllowedChild || isRoot ? await loadEmbeddedFile(fileService, ref, context) : undefined;
    if (bytes) {
      return { bytes };
    }

    if (isAllowedChild || missingRootFile === "throw") {
      throw fileNotFound(ref.source);
    }
    return { bytes: TRANSPARENT_PNG };
  };

  return {
    load,
    allowChildUnit: (unitID) => {
      allowedChildren.add(unitID);
    },
  };
}

async function loadEmbeddedFile(
  fileService: IUniverFileService,
  ref: IExportFileRef,
  context: FileCallContext
): Promise<Uint8Array | undefined> {
  const record = await fileService.getFile(ref.source, context);
  if (!record || record.source !== FileSource.UnitEmbedded || record.assign !== ref.unitId) {
    return undefined;
  }
  return readFileBytes(fileService, ref.source, context);
}
