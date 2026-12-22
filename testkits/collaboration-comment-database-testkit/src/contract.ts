import type {
  CommentMemberDatabaseContext,
  ICommentDatabaseAdapter,
} from "@univerjs-pro/collaboration-comment-service";
import { CommentSolvedStatus } from "@univerjs/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

export interface CommentDatabaseAdapterHarness {
  readonly adapter: ICommentDatabaseAdapter;
  dispose?(): void | Promise<void>;
}

export type CommentDatabaseAdapterHarnessFactory = () =>
  | CommentDatabaseAdapterHarness
  | Promise<CommentDatabaseAdapterHarness>;

// Adapters receive the context for logging and extension; the contract never reads it back.
const context = {
  userID: "user-1",
  memberID: "member-1",
  customData: {},
  request: { unitID: "unit-1", threadIDs: [] },
} as unknown as CommentMemberDatabaseContext;

function root(unitID = "unit-1", threadID = "thread-1") {
  return {
    unitID,
    threadID,
    authorUserID: "user-1",
    content: "root",
    mentions: ["mentioned-1"],
  };
}

/** Registers the complete Thread Comment persistence contract in the caller's suite. */
export function commentDatabaseAdapterContract(
  name: string,
  createHarness: CommentDatabaseAdapterHarnessFactory,
): void {
  describe(`${name} ICommentDatabaseAdapter contract`, () => {
    let harness: CommentDatabaseAdapterHarness;
    let adapter: ICommentDatabaseAdapter;

    beforeEach(async () => {
      harness = await createHarness();
      adapter = harness.adapter;
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await harness.dispose?.();
    });

    it("creates a root and its replies, lists the root first and isolates returned records", async () => {
      vi.spyOn(Date, "now").mockReturnValue(100);
      const created = await adapter.createRoot(root(), context);
      expect(created.status).toBe("created");
      if (created.status !== "created") return;
      expect(created.record.replyID).toBe("thread-1");
      expect(created.record.generation).not.toBe("");
      expect((await adapter.createRoot(root(), context)).status).toBe("duplicate");

      await adapter.createReply({ ...root(), replyID: "reply-b", content: "b" }, context);
      await adapter.createReply({ ...root(), replyID: "reply-a", content: "a" }, context);
      const listed = await adapter.listThreads({ unitID: "unit-1", threadIDs: [] }, context);
      expect(listed.map((item) => item.replyID)).toEqual(["thread-1", "reply-a", "reply-b"]);
      (listed[0]!.mentions as string[]).push("mutated");
      expect(
        (await adapter.getComment({ unitID: "unit-1", threadID: "thread-1", replyID: "thread-1" }, context))?.mentions,
      ).toEqual(["mentioned-1"]);
    });

    it("isolates Units, deduplicates thread filters and omits unknown thread IDs", async () => {
      await adapter.createRoot(root("unit-1", "thread-1"), context);
      await adapter.createRoot(root("unit-2", "thread-1"), context);
      await adapter.createRoot(root("unit-1", "thread-2"), context);
      const listed = await adapter.listThreads(
        { unitID: "unit-1", threadIDs: ["thread-2", "thread-2", "missing"] },
        context,
      );
      expect(listed.map((item) => item.threadID)).toEqual(["thread-2"]);
    });

    it("accepts replies and edits only on open threads and edits only by the author", async () => {
      await adapter.createRoot(root(), context);
      expect((await adapter.createReply({ ...root(), replyID: "reply-1" }, context)).status).toBe("created");
      expect(
        (await adapter.editComment({
          unitID: "unit-1", threadID: "thread-1", replyID: "reply-1",
          expectedAuthorUserID: "user-2", content: "edit", mentions: [],
        }, context)).status,
      ).toBe("author-mismatch");
      expect(
        (await adapter.setThreadSolved({
          unitID: "unit-1", threadID: "thread-1", solved: CommentSolvedStatus.Solved,
        }, context)).status,
      ).toBe("updated");
      expect((await adapter.createReply({ ...root(), replyID: "reply-2" }, context)).status).toBe("closed");
      expect(
        (await adapter.editComment({
          unitID: "unit-1", threadID: "thread-1", replyID: "reply-1",
          expectedAuthorUserID: "user-1", content: "edit", mentions: [],
        }, context)).status,
      ).toBe("closed");
    });

    it("lets exactly one of two concurrent identical creates win", async () => {
      const roots = await Promise.all([
        adapter.createRoot(root(), context),
        adapter.createRoot(root(), context),
      ]);
      expect(roots.map((result) => result.status).sort()).toEqual(["created", "duplicate"]);

      const replies = await Promise.all([
        adapter.createReply({ ...root(), replyID: "reply-1" }, context),
        adapter.createReply({ ...root(), replyID: "reply-1" }, context),
      ]);
      expect(replies.map((result) => result.status).sort()).toEqual(["created", "duplicate"]);
      expect(
        (await adapter.listThreads({ unitID: "unit-1", threadIDs: [] }, context)).map((record) => record.replyID),
      ).toEqual(["thread-1", "reply-1"]);
    });

    it("keeps replies and edits that race with solve or delete atomic", async () => {
      const created = await adapter.createRoot(root(), context);
      if (created.status !== "created") throw new Error("fixture failed");

      const [reply, solved] = await Promise.all([
        adapter.createReply({ ...root(), replyID: "reply-1", content: "reply" }, context),
        adapter.setThreadSolved({
          unitID: "unit-1", threadID: "thread-1", solved: CommentSolvedStatus.Solved,
        }, context),
      ]);
      expect(solved.status).toBe("updated");
      expect(["created", "closed"]).toContain(reply.status);
      const afterSolve = await adapter.listThreads({ unitID: "unit-1", threadIDs: [] }, context);
      expect(afterSolve[0]?.solved).toBe(CommentSolvedStatus.Solved);
      expect(afterSolve.some((record) => record.replyID === "reply-1")).toBe(reply.status === "created");

      await adapter.setThreadSolved({
        unitID: "unit-1", threadID: "thread-1", solved: CommentSolvedStatus.OpenOrReOpen,
      }, context);
      const editTarget = await adapter.createReply({ ...root(), replyID: "reply-edit", content: "before" }, context);
      if (editTarget.status !== "created") throw new Error("fixture failed");
      const [edit, deleted] = await Promise.all([
        adapter.editComment({
          unitID: "unit-1", threadID: "thread-1", replyID: "reply-edit",
          expectedAuthorUserID: "user-1", content: "after", mentions: [],
        }, context),
        adapter.deleteComment({
          unitID: "unit-1", threadID: "thread-1", replyID: "reply-edit",
          expectedGeneration: editTarget.record.generation,
        }, context),
      ]);
      expect(["edited", "not-found"]).toContain(edit.status);
      expect(deleted.status).toBe("deleted");
      expect(
        await adapter.getComment({ unitID: "unit-1", threadID: "thread-1", replyID: "reply-edit" }, context),
      ).toBeNull();

      const [lateReply, rootDelete] = await Promise.all([
        adapter.createReply({ ...root(), replyID: "reply-late" }, context),
        adapter.deleteComment({
          unitID: "unit-1", threadID: "thread-1", expectedGeneration: created.record.generation,
        }, context),
      ]);
      expect(["created", "not-found"]).toContain(lateReply.status);
      expect(rootDelete.status).toBe("deleted");
      expect(await adapter.listThreads({ unitID: "unit-1", threadIDs: [] }, context)).toEqual([]);
    });

    it("deletes a reply or a whole thread only with the current generation", async () => {
      const first = await adapter.createRoot(root(), context);
      if (first.status !== "created") throw new Error("fixture failed");
      const reply = await adapter.createReply({ ...root(), replyID: "reply-1" }, context);
      if (reply.status !== "created") throw new Error("fixture failed");
      expect(
        (await adapter.deleteComment({
          unitID: "unit-1", threadID: "thread-1", replyID: "reply-1",
          expectedGeneration: reply.record.generation,
        }, context)).status,
      ).toBe("deleted");
      expect(
        await adapter.getComment({ unitID: "unit-1", threadID: "thread-1", replyID: "thread-1" }, context),
      ).not.toBeNull();

      expect(
        (await adapter.deleteComment({
          unitID: "unit-1", threadID: "thread-1", expectedGeneration: "stale",
        }, context)).status,
      ).toBe("generation-mismatch");
      expect(
        (await adapter.deleteComment({
          unitID: "unit-1", threadID: "thread-1", expectedGeneration: first.record.generation,
        }, context)).status,
      ).toBe("deleted");
      expect(await adapter.listThreads({ unitID: "unit-1", threadIDs: [] }, context)).toEqual([]);

      // A recreated thread gets a new generation, so a stale generation cannot delete it.
      const recreated = await adapter.createRoot(root(), context);
      expect(recreated.status).toBe("created");
      if (recreated.status !== "created") return;
      expect(recreated.record.generation).not.toBe(first.record.generation);
      expect(
        (await adapter.deleteComment({
          unitID: "unit-1", threadID: "thread-1", expectedGeneration: first.record.generation,
        }, context)).status,
      ).toBe("generation-mismatch");
      expect(
        await adapter.getComment({ unitID: "unit-1", threadID: "thread-1", replyID: "thread-1" }, context),
      ).not.toBeNull();
    });

    it("validates targeted replies within the same thread and preserves them after child deletion", async () => {
      await adapter.createRoot(root("unit-1", "thread-1"), context);
      await adapter.createRoot(root("unit-1", "thread-2"), context);
      await adapter.createRoot(root("unit-2", "thread-1"), context);

      const first = await adapter.createReply({ ...root(), replyID: "reply-1", content: "first" }, context);
      const second = await adapter.createReply({ ...root(), replyID: "reply-2", content: "second" }, context);
      if (first.status !== "created" || second.status !== "created") throw new Error("fixture failed");

      const toRoot = await adapter.createReply(
        { ...root(), replyID: "reply-to-root", replyToCommentID: "thread-1", content: "to root" },
        context,
      );
      expect(toRoot).toMatchObject({ status: "created", record: { replyID: "reply-to-root", replyToCommentID: "thread-1" } });

      const toSecond = await adapter.createReply(
        { ...root(), replyID: "reply-to-2", replyToCommentID: "reply-2", content: "to second" },
        context,
      );
      expect(toSecond).toMatchObject({ status: "created", record: { replyID: "reply-to-2", replyToCommentID: "reply-2" } });

      // Cross-thread, cross-unit and missing targets are rejected atomically.
      expect(
        (await adapter.createReply({ ...root(), replyID: "bad-thread", replyToCommentID: "thread-2" }, context)).status,
      ).toBe("target-not-found");
      expect(
        (await adapter.createReply({ ...root(), replyID: "bad-missing", replyToCommentID: "missing" }, context)).status,
      ).toBe("target-not-found");

      // Deleting the targeted child preserves earlier replies to it and blocks new ones.
      expect(
        (await adapter.deleteComment({
          unitID: "unit-1", threadID: "thread-1", replyID: "reply-2", expectedGeneration: second.record.generation,
        }, context)).status,
      ).toBe("deleted");
      expect(
        (await adapter.createReply({ ...root(), replyID: "bad-deleted", replyToCommentID: "reply-2" }, context)).status,
      ).toBe("target-not-found");
      const listed = await adapter.listThreads({ unitID: "unit-1", threadIDs: ["thread-1"] }, context);
      expect(listed.find((item) => item.replyID === "reply-to-2")?.replyToCommentID).toBe("reply-2");
      expect(listed.find((item) => item.replyID === "reply-1")?.replyToCommentID).toBeUndefined();
    });

    it("persists ordered attachments across create, list and edit", async () => {
      const created = await adapter.createRoot({ ...root(), attachments: ["file-b", "file-a"] }, context);
      if (created.status !== "created") throw new Error("fixture failed");
      expect(created.record.attachments).toEqual(["file-b", "file-a"]);
      (created.record.attachments as string[]).push("mutated");
      expect((await adapter.getComment({ unitID: "unit-1", threadID: "thread-1", replyID: "thread-1" }, context))?.attachments)
        .toEqual(["file-b", "file-a"]);

      // Empty attachments on create are normalized to omitted.
      const emptyReply = await adapter.createReply(
        { ...root(), replyID: "reply-empty", content: "plain", attachments: [] },
        context,
      );
      if (emptyReply.status !== "created") throw new Error("fixture failed");
      expect(emptyReply.record.attachments).toBeUndefined();

      // Omitting attachments on edit preserves existing ones.
      const textOnly = await adapter.editComment({
        unitID: "unit-1", threadID: "thread-1", replyID: "thread-1",
        expectedAuthorUserID: "user-1", content: "root v2", mentions: [],
      }, context);
      expect(textOnly).toMatchObject({ status: "edited", record: { content: "root v2", attachments: ["file-b", "file-a"] } });

      // Providing identical attachments returns unchanged.
      const sameAttachments = await adapter.editComment({
        unitID: "unit-1", threadID: "thread-1", replyID: "thread-1",
        expectedAuthorUserID: "user-1", content: "root v2", mentions: [], attachments: ["file-b", "file-a"],
      }, context);
      expect(sameAttachments.status).toBe("unchanged");

      // Reordering or replacing attachments persists the new order.
      const replaced = await adapter.editComment({
        unitID: "unit-1", threadID: "thread-1", replyID: "thread-1",
        expectedAuthorUserID: "user-1", content: "root v2", mentions: [], attachments: ["file-a", "file-c"],
      }, context);
      expect(replaced).toMatchObject({ status: "edited", record: { attachments: ["file-a", "file-c"] } });

      // Passing an empty array clears attachments, and repeating it is unchanged.
      const cleared = await adapter.editComment({
        unitID: "unit-1", threadID: "thread-1", replyID: "thread-1",
        expectedAuthorUserID: "user-1", content: "root v2", mentions: [], attachments: [],
      }, context);
      expect(cleared.status).toBe("edited");
      if (cleared.status !== "edited") throw new Error("fixture failed");
      expect(cleared.record.attachments).toBeUndefined();

      const clearedAgain = await adapter.editComment({
        unitID: "unit-1", threadID: "thread-1", replyID: "thread-1",
        expectedAuthorUserID: "user-1", content: "root v2", mentions: [], attachments: [],
      }, context);
      expect(clearedAgain.status).toBe("unchanged");

      const listed = await adapter.listThreads({ unitID: "unit-1", threadIDs: ["thread-1"] }, context);
      expect(listed.find((item) => item.replyID === "thread-1")?.attachments).toBeUndefined();
    });

    it("persists per-user reactions, enforces open threads, and cleans up on delete", async () => {
      const created = await adapter.createRoot(root(), context);
      const reply = await adapter.createReply({ ...root(), replyID: "reply-1", content: "reply" }, context);
      if (created.status !== "created" || reply.status !== "created") throw new Error("fixture failed");

      // Comments with no reactions omit the reactions property on list.
      const before = await adapter.listThreads({ unitID: "unit-1", threadIDs: ["thread-1"] }, context);
      expect(before[0]?.reactions).toBeUndefined();

      // Add reactions from multiple users, including supplementary-plane emoji and BMP U+FF21 to test deterministic sorting.
      expect(await adapter.setCommentReaction(
        { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-1", emoji: "👍", active: true },
        context,
      )).toEqual({
        status: "updated",
        reactions: [{ emoji: "👍", count: 1, mine: true }],
      });
      // Repeating active=true is idempotent.
      expect(await adapter.setCommentReaction(
        { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-1", emoji: "👍", active: true },
        context,
      )).toEqual({
        status: "unchanged",
        reactions: [{ emoji: "👍", count: 1, mine: true }],
      });

      const user2Context = { ...context, userID: "user-2" };
      expect(await adapter.setCommentReaction(
        { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-2", emoji: "👍", active: true },
        user2Context,
      )).toEqual({
        status: "updated",
        reactions: [{ emoji: "👍", count: 2, mine: true }],
      });
      await adapter.setCommentReaction(
        { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-2", emoji: "\uFF21", active: true },
        user2Context,
      );
      await adapter.setCommentReaction(
        { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-1", emoji: ":party:", active: true },
        context,
      );

      // Reader-specific mine flags and deterministic UTF-16 order (":party:" < "👍" < "\uFF21").
      const listedForUser1 = await adapter.listThreads({ unitID: "unit-1", threadIDs: ["thread-1"] }, context);
      expect(listedForUser1.find((item) => item.replyID === "reply-1")?.reactions).toEqual([
        { emoji: ":party:", count: 1, mine: true },
        { emoji: "👍", count: 2, mine: true },
        { emoji: "\uFF21", count: 1, mine: false },
      ]);
      const listedForUser2 = await adapter.listThreads({ unitID: "unit-1", threadIDs: ["thread-1"] }, user2Context);
      expect(listedForUser2.find((item) => item.replyID === "reply-1")?.reactions).toEqual([
        { emoji: ":party:", count: 1, mine: false },
        { emoji: "👍", count: 2, mine: true },
        { emoji: "\uFF21", count: 1, mine: true },
      ]);

      // Removing a reaction drops count and removes empty buckets; repeating active=false is unchanged.
      expect(await adapter.setCommentReaction(
        { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-1", emoji: ":party:", active: false },
        context,
      )).toEqual({
        status: "updated",
        reactions: [
          { emoji: "👍", count: 2, mine: true },
          { emoji: "\uFF21", count: 1, mine: false },
        ],
      });
      expect(await adapter.setCommentReaction(
        { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-1", emoji: ":party:", active: false },
        context,
      )).toMatchObject({ status: "unchanged" });

      // Missing and solved targets are rejected.
      expect(
        (await adapter.setCommentReaction(
          { unitID: "unit-1", threadID: "thread-1", replyID: "missing", userID: "user-1", emoji: "👍", active: true },
          context,
        )).status,
      ).toBe("not-found");
      await adapter.setThreadSolved({ unitID: "unit-1", threadID: "thread-1", solved: CommentSolvedStatus.Solved }, context);
      expect(
        (await adapter.setCommentReaction(
          { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-1", emoji: "👍", active: false },
          context,
        )).status,
      ).toBe("closed");

      // Deleting a single reply clears its reactions even if the reply ID is later recreated.
      await adapter.setThreadSolved({ unitID: "unit-1", threadID: "thread-1", solved: CommentSolvedStatus.OpenOrReOpen }, context);
      expect(
        (await adapter.deleteComment({
          unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", expectedGeneration: reply.record.generation,
        }, context)).status,
      ).toBe("deleted");
      const recreatedReply = await adapter.createReply({ ...root(), replyID: "reply-1", content: "reborn" }, context);
      if (recreatedReply.status !== "created") throw new Error("fixture failed");
      const afterRecreateReply = await adapter.listThreads({ unitID: "unit-1", threadIDs: ["thread-1"] }, context);
      expect(afterRecreateReply.find((item) => item.replyID === "reply-1")?.reactions).toBeUndefined();

      // Deleting an entire thread clears reactions on both root and replies even if IDs are recreated.
      await adapter.setCommentReaction(
        { unitID: "unit-1", threadID: "thread-1", replyID: "thread-1", userID: "user-1", emoji: "❤️", active: true },
        context,
      );
      await adapter.setCommentReaction(
        { unitID: "unit-1", threadID: "thread-1", replyID: "reply-1", userID: "user-1", emoji: "🔥", active: true },
        context,
      );
      expect(
        (await adapter.deleteComment({
          unitID: "unit-1", threadID: "thread-1", expectedGeneration: created.record.generation,
        }, context)).status,
      ).toBe("deleted");
      await adapter.createRoot(root(), context);
      await adapter.createReply({ ...root(), replyID: "reply-1", content: "reborn-2" }, context);
      const afterRecreateThread = await adapter.listThreads({ unitID: "unit-1", threadIDs: ["thread-1"] }, context);
      expect(afterRecreateThread.every((item) => item.reactions === undefined)).toBe(true);
    });
  });
}
