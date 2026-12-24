import type { PoolClient } from "pg";
import type { PostgresCommentDatabaseAdapterOptions } from "../postgres-comment-database-adapter.js";
import { REACTION_SCHEMA_SQL, SCHEMA_COMPONENT } from "../schema.js";
import { withCommentVersion } from "./shared.js";

/**
 * Upgrades PostgreSQL comment schema v1 to v2, adding targeted-reply references, attachment IDs,
 * and per-user reaction storage.
 * Requires comment schema v1. Stop writers and back up the database before calling.
 * @public
 */
export function migratePostgresCommentV1ToV2(options: PostgresCommentDatabaseAdapterOptions): Promise<void> {
  return withCommentVersion(options, upgradeV1ToV2);
}

export async function upgradeV1ToV2(client: PoolClient, version: number): Promise<void> {
  if (version !== 1) {
    throw new Error("PostgreSQL comment v1-to-v2 migration requires schema version 1");
  }
  await client.query(`
    ALTER TABLE collaboration.comments ADD COLUMN reply_to_comment_id TEXT;
    ALTER TABLE collaboration.comments ADD COLUMN attachments TEXT[];
    ${REACTION_SCHEMA_SQL}
  `);
  const update = await client.query(
    "UPDATE collaboration.schema_versions SET version = 2 WHERE component = $1 AND version = 1",
    [SCHEMA_COMPONENT],
  );
  if (update.rowCount !== 1) {
    throw new Error("Failed to publish PostgreSQL comment schema version 2");
  }
}
