import type { PoolClient } from "pg";
import type { PostgresCommentDatabaseAdapterOptions } from "../postgres-comment-database-adapter.js";
import { readCommentVersion, SCHEMA_LOCK_KEY } from "../schema.js";
import { transaction } from "../transaction.js";

export function withCommentVersion<T>(
  options: PostgresCommentDatabaseAdapterOptions,
  work: (client: PoolClient, version: number) => Promise<T>,
): Promise<T> {
  return transaction(options.pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock($1)", [SCHEMA_LOCK_KEY]);
    const version = await readCommentVersion(client);
    if (version === undefined) {
      throw new Error("The database has no PostgreSQL comment schema version to migrate from");
    }
    return work(client, version);
  });
}
