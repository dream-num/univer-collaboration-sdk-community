import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "libsql";
import type { CommentMemberDatabaseContext } from "@univerjs-pro/collaboration-comment-service";
import { CommentSolvedStatus } from "@univerjs/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  migrateSQLiteComment,
  migrateSQLiteCommentV1ToV2,
  SQLiteCommentDatabaseAdapter,
} from "../src/index.js";

const context = {
  userID: "user-1",
  memberID: "member-1",
  customData: {},
  request: { unitID: "unit-1", threadIDs: [] },
} as unknown as CommentMemberDatabaseContext;

function root() {
  return { unitID: "unit-1", threadID: "thread-1", authorUserID: "user-1", content: "root", mentions: [] };
}

describe("SQLiteCommentDatabaseAdapter", () => {
  let directory: string;
  let filename: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "univer-collab-comment-sqlite-"));
    filename = join(directory, "comments.sqlite");
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("requires a filename", () => {
    expect(() => new SQLiteCommentDatabaseAdapter({ filename: "" })).toThrow(TypeError);
  });

  it("registers its schema version next to other components without touching the rest of the file", async () => {
    const database = new Database(filename);
    database.exec(`
      PRAGMA user_version = 17;
      CREATE TABLE application_data (id TEXT PRIMARY KEY);
      CREATE TABLE collaboration_schema_versions (
        component TEXT PRIMARY KEY,
        version INTEGER NOT NULL CHECK (version >= 1)
      );
      INSERT INTO collaboration_schema_versions (component, version) VALUES ('core', 3);
    `);
    database.close();

    const adapter = new SQLiteCommentDatabaseAdapter({ filename });
    await adapter.dispose();

    const inspect = new Database(filename);
    try {
      expect(inspect.prepare("SELECT component, version FROM collaboration_schema_versions ORDER BY component").all()).toMatchObject([
        { component: "comment", version: 2 },
        { component: "core", version: 3 },
      ]);
      expect(inspect.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 17 });
      expect(inspect.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "delete" });
      expect(inspect.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'application_data'").get()).toMatchObject({
        name: "application_data",
      });
    } finally {
      inspect.close();
    }
  });

  it("rejects a different comment schema version without auto-migrating", () => {
    const database = new Database(filename);
    database.exec(`
      CREATE TABLE collaboration_schema_versions (component TEXT PRIMARY KEY, version INTEGER NOT NULL);
      INSERT INTO collaboration_schema_versions (component, version) VALUES ('comment', 1);
    `);
    database.close();

    expect(() => new SQLiteCommentDatabaseAdapter({ filename })).toThrow(/version 1 is not supported/);
  });

  it("explicitly migrates a v1 comment database to v2 with backup and preserves existing rows", async () => {
    const database = new Database(filename);
    database.exec(`
      CREATE TABLE collaboration_schema_versions (component TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK (version >= 1));
      CREATE TABLE collaboration_comments (
        unit_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        reply_id TEXT NOT NULL,
        author_user_id TEXT NOT NULL,
        content TEXT NOT NULL,
        mentions_json TEXT NOT NULL,
        solved INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        generation TEXT NOT NULL,
        PRIMARY KEY (unit_id, reply_id)
      );
      INSERT INTO collaboration_schema_versions (component, version) VALUES ('comment', 1);
      INSERT INTO collaboration_comments VALUES
        ('unit-1', 'thread-1', 'thread-1', 'user-1', 'root', '[]', 0, 100, 100, 'gen-1'),
        ('unit-1', 'thread-1', 'reply-1', 'user-2', 'old reply', '[]', 0, 101, 101, 'gen-2');
    `);
    database.close();

    expect(() => new SQLiteCommentDatabaseAdapter({ filename })).toThrow(/version 1 is not supported/);

    const migrated = await migrateSQLiteComment({ filename });
    expect(migrated).toEqual({
      from: 1,
      to: 2,
      backupFilename: `${filename}.comment-v1.backup`,
    });
    expect(existsSync(migrated.backupFilename!)).toBe(true);

    // Repeating on v2 is a no-op without writing another backup.
    expect(await migrateSQLiteComment({ filename })).toEqual({ from: 2, to: 2 });
    await expect(migrateSQLiteCommentV1ToV2({ filename })).rejects.toThrow(/requires comment schema version 1/);

    const adapter = new SQLiteCommentDatabaseAdapter({ filename });
    try {
      const existing = await adapter.listThreads({ unitID: "unit-1", threadIDs: [] }, context);
      expect(existing).toHaveLength(2);
      expect(existing[1]).toMatchObject({ replyID: "reply-1", content: "old reply" });
      expect(existing[1]!.replyToCommentID).toBeUndefined();
      expect(existing[1]!.attachments).toBeUndefined();

      const targeted = await adapter.createReply(
        { ...root(), replyID: "reply-2", replyToCommentID: "reply-1", content: "new", attachments: ["file-1"] },
        context,
      );
      expect(targeted).toMatchObject({
        status: "created",
        record: { replyID: "reply-2", replyToCommentID: "reply-1", attachments: ["file-1"] },
      });

      const reacted = await adapter.setCommentReaction(
        { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-1", emoji: "👍", active: true },
        context,
      );
      expect(reacted).toEqual({
        status: "updated",
        reactions: [{ emoji: "👍", count: 1, mine: true }],
      });
    } finally {
      await adapter.dispose();
    }
  });

  it("lets only one of two connections win an identical create", async () => {
    const first = new SQLiteCommentDatabaseAdapter({ filename });
    const second = new SQLiteCommentDatabaseAdapter({ filename });
    try {
      const roots = await Promise.all([first.createRoot(root(), context), second.createRoot(root(), context)]);
      expect(roots.map((result) => result.status).sort()).toEqual(["created", "duplicate"]);

      const replies = await Promise.all([
        first.createReply({ ...root(), replyID: "reply-1" }, context),
        second.createReply({ ...root(), replyID: "reply-1" }, context),
      ]);
      expect(replies.map((result) => result.status).sort()).toEqual(["created", "duplicate"]);
      expect(
        (await second.listThreads({ unitID: "unit-1", threadIDs: [] }, context)).map((record) => record.replyID),
      ).toEqual(["thread-1", "reply-1"]);
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });

  it("makes solve and delete decisions visible to another connection atomically", async () => {
    const first = new SQLiteCommentDatabaseAdapter({ filename });
    const second = new SQLiteCommentDatabaseAdapter({ filename });
    try {
      const created = await first.createRoot(root(), context);
      if (created.status !== "created") throw new Error("fixture failed");

      const [solved, lateReply] = await Promise.all([
        second.setThreadSolved({ unitID: "unit-1", threadID: "thread-1", solved: CommentSolvedStatus.Solved }, context),
        first.createReply({ ...root(), replyID: "reply-late" }, context),
      ]);
      expect(solved.status).toBe("updated");
      expect(lateReply.status).toBe("closed");

      await second.setThreadSolved({ unitID: "unit-1", threadID: "thread-1", solved: CommentSolvedStatus.OpenOrReOpen }, context);
      const reply = await first.createReply({ ...root(), replyID: "reply-edit", content: "before" }, context);
      if (reply.status !== "created") throw new Error("fixture failed");
      const [deleted, lateEdit] = await Promise.all([
        second.deleteComment({
          unitID: "unit-1", threadID: "thread-1", replyID: "reply-edit", expectedGeneration: reply.record.generation,
        }, context),
        first.editComment({
          unitID: "unit-1", threadID: "thread-1", replyID: "reply-edit",
          expectedAuthorUserID: "user-1", content: "after", mentions: [],
        }, context),
      ]);
      expect(deleted.status).toBe("deleted");
      expect(lateEdit.status).toBe("not-found");

      expect(
        (await second.deleteComment({ unitID: "unit-1", threadID: "thread-1", expectedGeneration: created.record.generation }, context)).status,
      ).toBe("deleted");
      const recreated = await first.createRoot(root(), context);
      if (recreated.status !== "created") throw new Error("fixture failed");
      expect(
        (await second.deleteComment({ unitID: "unit-1", threadID: "thread-1", expectedGeneration: created.record.generation }, context)).status,
      ).toBe("generation-mismatch");
      expect(
        (await first.getComment({ unitID: "unit-1", threadID: "thread-1", replyID: "thread-1" }, context))?.generation,
      ).toBe(recreated.record.generation);
    } finally {
      await first.dispose();
      await second.dispose();
    }
  });
});
