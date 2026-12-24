import { randomUUID } from "node:crypto";
import { PostgresDatabaseAdapter } from "@univerjs-pro/collaboration-database-postgres";
import { commentDatabaseAdapterContract } from "@univerjs-pro/collaboration-comment-database-testkit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  migratePostgresComment,
  migratePostgresCommentV1ToV2,
  PostgresCommentDatabaseAdapter,
} from "../src/index.js";

// The adapter always uses the fixed `collaboration` schema, so these tests run in a database of their
// own: the core adapter's tests use the configured database at the same time.
const url = process.env.UNIVER_COLLAB_POSTGRES_URL;

if (url === undefined) {
  describe("PostgreSQL ICommentDatabaseAdapter contract", () => {
    it.skip("requires UNIVER_COLLAB_POSTGRES_URL to point at a PostgreSQL server", () => {});
  });
} else {
  const database = `collaboration_comment_test_${randomUUID().replace(/-/g, "")}`;
  let admin: pg.Pool;
  let pool: pg.Pool;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: url, max: 1 });
    await admin.query(`CREATE DATABASE ${database}`);
    const connection = new URL(url);
    connection.pathname = `/${database}`;
    pool = new pg.Pool({ connectionString: connection.toString(), max: 4 });
  });

  afterAll(async () => {
    await pool?.end();
    try {
      await admin?.query(`DROP DATABASE IF EXISTS ${database}`);
    } finally {
      await admin?.end();
    }
  });

  async function resetSchema(): Promise<void> {
    await pool.query("DROP SCHEMA IF EXISTS collaboration CASCADE");
  }

  commentDatabaseAdapterContract("PostgreSQL", async () => {
    await resetSchema();
    const adapter = await PostgresCommentDatabaseAdapter.create({ pool });
    return { adapter, dispose: () => adapter.dispose() };
  });

  describe("PostgresCommentDatabaseAdapter", () => {
    it("initializes once when several nodes start together and leaves the pool open", async () => {
      await resetSchema();
      const adapters = await Promise.all(Array.from({ length: 4 }, () => PostgresCommentDatabaseAdapter.create({ pool })));
      const versions = await pool.query("SELECT component, version FROM collaboration.schema_versions");
      expect(versions.rows).toEqual([{ component: "comment", version: 2 }]);
      await Promise.all(adapters.map((adapter) => adapter.dispose()));
      expect((await pool.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
    });

    it("shares the collaboration schema and its version table with the core adapter", async () => {
      await resetSchema();
      await Promise.all([
        PostgresDatabaseAdapter.create({ pool }),
        PostgresCommentDatabaseAdapter.create({ pool }),
      ]);
      const versions = await pool.query(
        "SELECT component, version FROM collaboration.schema_versions ORDER BY component"
      );
      expect(versions.rows).toEqual([
        { component: "comment", version: 2 },
        { component: "core", version: 2 },
      ]);
    });

    it("rejects a different comment schema version without auto-migrating", async () => {
      await resetSchema();
      await PostgresCommentDatabaseAdapter.create({ pool });
      await pool.query("UPDATE collaboration.schema_versions SET version = 1 WHERE component = 'comment'");
      await expect(PostgresCommentDatabaseAdapter.create({ pool })).rejects.toThrow(/version 1 is not supported/);
    });

    it("explicitly migrates a v1 comment schema to v2 and preserves existing rows", async () => {
      await resetSchema();
      await pool.query(`
        CREATE SCHEMA collaboration;
        CREATE TABLE collaboration.schema_versions (component TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK (version >= 1));
        CREATE TABLE collaboration.comments (
          unit_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          reply_id TEXT NOT NULL,
          author_user_id TEXT NOT NULL,
          content TEXT NOT NULL,
          mentions TEXT[] NOT NULL,
          solved INTEGER NOT NULL,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL,
          generation UUID NOT NULL,
          PRIMARY KEY (unit_id, reply_id)
        );
        INSERT INTO collaboration.schema_versions (component, version) VALUES ('comment', 1);
        INSERT INTO collaboration.comments VALUES
          ('unit-1', 'thread-1', 'thread-1', 'user-1', 'root', '{}', 0, 100, 100, '00000000-0000-4000-8000-000000000001'),
          ('unit-1', 'thread-1', 'reply-1', 'user-2', 'old reply', '{}', 0, 101, 101, '00000000-0000-4000-8000-000000000002');
      `);

      await expect(PostgresCommentDatabaseAdapter.create({ pool })).rejects.toThrow(/version 1 is not supported/);
      expect(await migratePostgresComment({ pool })).toEqual({ from: 1, to: 2 });
      expect(await migratePostgresComment({ pool })).toEqual({ from: 2, to: 2 });
      await expect(migratePostgresCommentV1ToV2({ pool })).rejects.toThrow(/requires schema version 1/);

      const adapter = await PostgresCommentDatabaseAdapter.create({ pool });
      try {
        const listed = await adapter.listThreads(
          { unitID: "unit-1", threadIDs: [] },
          { userID: "user-1", customData: {}, request: { unitID: "unit-1", threadIDs: [] } },
        );
        expect(listed).toHaveLength(2);
        expect(listed[1]!.replyToCommentID).toBeUndefined();
        expect(listed[1]!.attachments).toBeUndefined();

        const created = await adapter.createReply(
          {
            unitID: "unit-1",
            threadID: "thread-1",
            replyID: "reply-2",
            replyToCommentID: "reply-1",
            authorUserID: "user-1",
            content: "with file",
            attachments: ["file-1"],
            mentions: [],
          },
          {
            userID: "user-1",
            memberID: "member-1",
            customData: {},
            request: { unitID: "unit-1", threadID: "thread-1", content: "with file", mentions: [] },
          },
        );
        expect(created).toMatchObject({
          status: "created",
          record: { replyID: "reply-2", replyToCommentID: "reply-1", attachments: ["file-1"] },
        });

        const reacted = await adapter.setCommentReaction(
          { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-1", emoji: "👍", active: true },
          {
            userID: "user-1",
            memberID: "member-1",
            customData: {},
            request: { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", emoji: "👍", active: true },
          },
        );
        expect(reacted).toEqual({
          status: "updated",
          reactions: [{ emoji: "👍", count: 1, mine: true }],
        });
      } finally {
        await adapter.dispose();
      }
    });

  });
}
