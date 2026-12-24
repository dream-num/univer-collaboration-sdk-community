import { Buffer } from "node:buffer";
import type {
  FileCallContext,
  FileContent,
  FileRecord,
  IUniverFileService,
} from "@univerjs-pro/collaboration-file-service";
import type { ILogger } from "@univerjs-pro/collaboration-service";
import { FileSource } from "@univerjs/protocol";
import { fileNotFound } from "../errors.js";

// Verifies an HttpImport upload belongs to the caller.
export async function requireUploadFile(
  fileService: IUniverFileService,
  fileID: string,
  context: FileCallContext
): Promise<FileRecord> {
  const record = await fileService.getFile(fileID, context);
  if (!record || record.source !== FileSource.HttpImport || record.assign !== context.userID) {
    throw fileNotFound(fileID);
  }
  return record;
}

// Verifies a UnitEmbedded attachment belongs to the declared host Unit.
export async function requireAttachmentFile(
  fileService: IUniverFileService,
  fileID: string,
  unitID: string,
  context: FileCallContext
): Promise<FileRecord> {
  const record = await fileService.getFile(fileID, context);
  if (!record || record.source !== FileSource.UnitEmbedded || record.assign !== unitID) {
    throw fileNotFound(fileID);
  }
  return record;
}

// Reads a stored file completely into memory as a Buffer.
export async function readFileBytes(
  fileService: IUniverFileService,
  fileID: string,
  context: FileCallContext
): Promise<Buffer> {
  const { content } = await fileService.openFile(fileID, context);
  const chunks: Uint8Array[] = [];
  for await (const chunk of content) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Wraps an in-memory buffer as a single-chunk FileContent stream for IUniverFileService.createFile.
export async function* toFileContent(bytes: Uint8Array): FileContent {
  yield bytes;
}

// Best-effort file deletion used for rollback and temporary input cleanup.
export async function deleteFileQuietly(
  fileService: IUniverFileService,
  fileID: string,
  context: FileCallContext,
  logger: ILogger
): Promise<void> {
  try {
    await fileService.deleteFile(fileID, context);
  } catch (error) {
    logger.warn("Exchange could not delete a file", {
      fileID,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
