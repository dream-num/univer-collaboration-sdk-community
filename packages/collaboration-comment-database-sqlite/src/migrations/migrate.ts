import { existsSync } from "node:fs";
import Database from "libsql";
import { SCHEMA_COMPONENT, SCHEMA_VERSION } from "../schema.js";
import { readComponentVersion } from "./shared.js";
import { migrateSQLiteCommentV1ToV2, type SQLiteCommentV1ToV2MigrationOptions } from "./v1-to-v2.js";

/** @public */
export interface SQLiteCommentMigrationOptions extends SQLiteCommentV1ToV2MigrationOptions {
  /** Where the backup is written before any change. Defaults to `<filename>.comment-v<from>.backup`. */
  readonly backupFilename?: string;
}

/** @public */
export interface SQLiteCommentMigrationResult {
  /** Comment schema version found in the file. */
  readonly from: number;
  /** Comment schema version after the call; always the version this package writes. */
  readonly to: number;
  /** Backup written before migrating; undefined when the file already had the current version. */
  readonly backupFilename?: string;
}

// Step N upgrades comment schema version N to N + 1.
const STEPS: readonly ((options: SQLiteCommentV1ToV2MigrationOptions) => Promise<void>)[] = [
  migrateSQLiteCommentV1ToV2,
];

/**
 * Brings a database to the comment schema version this package writes. The file is backed up first,
 * then every missing step runs in its own transaction. Stop writers before calling.
 * @public
 */
export async function migrateSQLiteComment(options: SQLiteCommentMigrationOptions): Promise<SQLiteCommentMigrationResult> {
  const from = readCommentVersion(options.filename);
  if (from === SCHEMA_VERSION) return { from, to: from };
  if (from > SCHEMA_VERSION) {
    throw new Error(`Comment schema version ${from} is newer than this package supports (${SCHEMA_VERSION})`);
  }

  const backupFilename = options.backupFilename ?? `${options.filename}.comment-v${from}.backup`;
  backup(options.filename, backupFilename);
  for (const step of STEPS.slice(from - 1)) {
    await step(options);
  }
  return { from, to: SCHEMA_VERSION, backupFilename };
}

function readCommentVersion(filename: string): number {
  const database = new Database(filename, { fileMustExist: true });
  try {
    const version = readComponentVersion(database, SCHEMA_COMPONENT);
    if (version === undefined || !Number.isInteger(version) || version < 1) {
      throw new Error("The database has no comment schema version to migrate from");
    }
    return version;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("The database has no comment")) throw error;
    throw new Error("The database has no comment schema version to migrate from");
  } finally {
    database.close();
  }
}

// VACUUM INTO writes a consistent single-file copy from a live connection, in WAL mode too.
function backup(filename: string, backupFilename: string): void {
  if (existsSync(backupFilename)) {
    throw new Error(`Backup target already exists: ${backupFilename}`);
  }
  const database = new Database(filename, { fileMustExist: true });
  try {
    database.prepare("VACUUM INTO ?").run(backupFilename);
  } finally {
    database.close();
  }
}
