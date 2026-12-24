import type { Pool, PoolClient } from "pg";
import { transaction } from "./transaction.js";

export const SCHEMA_COMPONENT = "comment";
export const SCHEMA_VERSION = 2;
// All collaboration adapters share this lock when creating or migrating the shared schema and version table.
export const SCHEMA_LOCK_KEY = 0x636f_6c6c;

export async function readCommentVersion(client: PoolClient): Promise<number | undefined> {
  const { rows } = await client.query<{ version: number }>(
    "SELECT version FROM collaboration.schema_versions WHERE component = $1",
    [SCHEMA_COMPONENT],
  );
  return rows[0]?.version;
}

export const REACTION_SCHEMA_SQL = `
  CREATE TABLE collaboration.comment_reactions (
    unit_id TEXT NOT NULL,
    reply_id TEXT NOT NULL,
    emoji TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (unit_id, reply_id, emoji, user_id),
    FOREIGN KEY (unit_id, reply_id) REFERENCES collaboration.comments(unit_id, reply_id) ON DELETE CASCADE
  );
`;

const COMMENT_SCHEMA_SQL = `
  CREATE TABLE collaboration.comments (
    unit_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    reply_id TEXT NOT NULL,
    reply_to_comment_id TEXT,
    author_user_id TEXT NOT NULL,
    content TEXT NOT NULL,
    mentions TEXT[] NOT NULL,
    attachments TEXT[],
    solved INTEGER NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    generation UUID NOT NULL,
    PRIMARY KEY (unit_id, reply_id)
  );
  ${REACTION_SCHEMA_SQL}
  CREATE INDEX comments_thread_lookup ON collaboration.comments(unit_id, thread_id);
`;

export async function initializeSchema(pool: Pool): Promise<void> {
  await transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1)", [SCHEMA_LOCK_KEY]);
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS collaboration;
      CREATE TABLE IF NOT EXISTS collaboration.schema_versions (
        component TEXT PRIMARY KEY,
        version INTEGER NOT NULL CHECK (version >= 1)
      )
    `);
    const version = await readCommentVersion(client);
    if (version === SCHEMA_VERSION) return;
    if (version !== undefined) {
      const remedy = version < SCHEMA_VERSION ? "run migratePostgresComment first" : "upgrade the adapter";
      throw new Error(`Comment schema version ${version} is not supported (expected ${SCHEMA_VERSION}); ${remedy}`);
    }

    await client.query(COMMENT_SCHEMA_SQL);
    await client.query(
      "INSERT INTO collaboration.schema_versions (component, version) VALUES ($1, $2)",
      [SCHEMA_COMPONENT, SCHEMA_VERSION],
    );
  });
}
