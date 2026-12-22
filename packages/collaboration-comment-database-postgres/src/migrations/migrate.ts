import type { PostgresCommentDatabaseAdapterOptions } from "../postgres-comment-database-adapter.js";
import { SCHEMA_VERSION } from "../schema.js";
import { withCommentVersion } from "./shared.js";
import { upgradeV1ToV2 } from "./v1-to-v2.js";

/** Comment schema versions before and after migration. @public */
export interface PostgresCommentMigrationResult {
  readonly from: number;
  readonly to: number;
}

/**
 * Upgrades an existing PostgreSQL comment schema to the version this package writes.
 * Stop writers and arrange a database backup first. A current schema is left unchanged.
 * @public
 */
export function migratePostgresComment(
  options: PostgresCommentDatabaseAdapterOptions,
): Promise<PostgresCommentMigrationResult> {
  return withCommentVersion(options, async (client, from) => {
    if (from === SCHEMA_VERSION) return { from, to: from };
    if (from > SCHEMA_VERSION) {
      throw new Error(`Comment schema version ${from} is newer than this package supports (${SCHEMA_VERSION})`);
    }
    await upgradeV1ToV2(client, from);
    return { from, to: SCHEMA_VERSION };
  });
}
