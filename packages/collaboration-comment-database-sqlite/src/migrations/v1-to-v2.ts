import { REACTION_SCHEMA_SQL, SCHEMA_COMPONENT } from "../schema.js";
import { readComponentVersion, requireColumns, runMigration } from "./shared.js";

/** @public */
export interface SQLiteCommentV1ToV2MigrationOptions {
  /** Path to an existing SQLite database file on comment schema v1. */
  readonly filename: string;
}

/**
 * Atomically upgrades SQLite comment schema v1 to v2, adding targeted-reply references, attachment IDs,
 * and per-user reaction storage.
 * Requires comment schema v1. Stop writers and back up the database before calling; this step does not create a backup.
 * @public
 */
export async function migrateSQLiteCommentV1ToV2(options: SQLiteCommentV1ToV2MigrationOptions): Promise<void> {
  runMigration(options.filename, (database) => {
    if (readComponentVersion(database, SCHEMA_COMPONENT) !== 1) {
      throw new Error("migrateSQLiteCommentV1ToV2 requires comment schema version 1");
    }
    requireColumns(database, "collaboration_comments", [
      "unit_id",
      "thread_id",
      "reply_id",
      "author_user_id",
      "content",
      "mentions_json",
      "solved",
      "created_at",
      "updated_at",
      "generation",
    ]);
    database.exec(`
      ALTER TABLE collaboration_comments ADD COLUMN reply_to_comment_id TEXT;
      ALTER TABLE collaboration_comments ADD COLUMN attachments_json TEXT;
      ${REACTION_SCHEMA_SQL}
    `);
    database
      .prepare("UPDATE collaboration_schema_versions SET version = 2 WHERE component = ?")
      .run(SCHEMA_COMPONENT);
  });
}
