import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { initializeSchema } from "./schema.js";
import { transaction } from "./transaction.js";
import type {
  CommentDatabaseContext,
  CommentRecord,
  CommentMemberDatabaseContext,
  CreateCommentDatabaseResult,
  CreateReplyDatabaseInput,
  CreateReplyDatabaseResult,
  CreateRootDatabaseInput,
  DeleteCommentDatabaseInput,
  DeleteCommentDatabaseResult,
  EditCommentDatabaseInput,
  EditCommentDatabaseResult,
  GetCommentDatabaseInput,
  ICommentDatabaseAdapter,
  ListThreadsDatabaseInput,
  SetCommentReactionDatabaseInput,
  SetCommentReactionDatabaseResult,
  SetThreadSolvedDatabaseInput,
  SetThreadSolvedDatabaseResult,
} from "@univerjs-pro/collaboration-comment-service";
import { CommentSolvedStatus, type ICommentReaction } from "@univerjs/protocol";

interface CommentRow {
  readonly unit_id: string;
  readonly thread_id: string;
  readonly reply_id: string;
  readonly reply_to_comment_id: string | null;
  readonly author_user_id: string;
  readonly content: string;
  readonly mentions: string[];
  readonly attachments: string[] | null;
  readonly reactions?: ICommentReaction[];
  readonly solved: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly generation: string;
}

/** @public */
export interface PostgresCommentDatabaseAdapterOptions {
  /** Application-owned connection pool. */
  readonly pool: Pool;
}

/** PostgreSQL storage for Thread Comment roots and replies. @public */
export class PostgresCommentDatabaseAdapter implements ICommentDatabaseAdapter {
  private constructor(private readonly _pool: Pool) {}

  /** Creates or validates the Comment schema before returning. */
  static async create({ pool }: PostgresCommentDatabaseAdapterOptions): Promise<PostgresCommentDatabaseAdapter> {
    await initializeSchema(pool);
    return new PostgresCommentDatabaseAdapter(pool);
  }

  async createRoot(input: CreateRootDatabaseInput, _context: CommentMemberDatabaseContext): Promise<CreateCommentDatabaseResult> {
    return this._write(input.unitID, async (client) => {
      if (await getByReply(client, input.unitID, input.threadID)) return { status: "duplicate" };
      const now = Date.now();
      const attachments = normalizeStoredAttachments(input.attachments);
      const record = await insert(client, {
        unitID: input.unitID,
        threadID: input.threadID,
        replyID: input.threadID,
        authorUserID: input.authorUserID,
        content: input.content,
        ...(attachments === undefined ? {} : { attachments }),
        mentions: input.mentions,
        solved: CommentSolvedStatus.OpenOrReOpen,
        createdAt: now,
        updatedAt: now,
        generation: randomUUID(),
      });
      return { status: "created", record };
    });
  }

  async createReply(input: CreateReplyDatabaseInput, _context: CommentMemberDatabaseContext): Promise<CreateReplyDatabaseResult> {
    return this._write(input.unitID, async (client) => {
      if (await getByReply(client, input.unitID, input.replyID)) return { status: "duplicate" };
      const root = await getByReply(client, input.unitID, input.threadID);
      if (!root || root.threadID !== root.replyID) return { status: "not-found" };
      if (root.solved !== CommentSolvedStatus.OpenOrReOpen) return { status: "closed" };
      if (input.replyToCommentID !== undefined && input.replyToCommentID !== root.replyID) {
        const target = await getByReply(client, input.unitID, input.replyToCommentID);
        if (target?.threadID !== input.threadID) return { status: "target-not-found" };
      }
      const now = Date.now();
      const attachments = normalizeStoredAttachments(input.attachments);
      const record = await insert(client, {
        unitID: input.unitID,
        threadID: input.threadID,
        replyID: input.replyID,
        ...(input.replyToCommentID === undefined ? {} : { replyToCommentID: input.replyToCommentID }),
        authorUserID: input.authorUserID,
        content: input.content,
        ...(attachments === undefined ? {} : { attachments }),
        mentions: input.mentions,
        solved: root.solved,
        createdAt: now,
        updatedAt: now,
        generation: randomUUID(),
      });
      return { status: "created", record };
    });
  }

  async getComment(input: GetCommentDatabaseInput, _context: CommentMemberDatabaseContext): Promise<CommentRecord | null> {
    const record = await getByReply(this._pool, input.unitID, input.replyID);
    return record?.threadID === input.threadID ? record : null;
  }

  async listThreads(input: ListThreadsDatabaseInput, context: CommentDatabaseContext): Promise<readonly CommentRecord[]> {
    const { rows } = await this._pool.query<CommentRow>(
      `${SELECT_LIST}
       WHERE c.unit_id = $1 AND ($2::text[] IS NULL OR c.thread_id = ANY($2))`,
      [input.unitID, input.threadIDs.length ? input.threadIDs : null, context.userID],
    );
    return rows.map(rowToRecord).sort(compareRecords);
  }

  async editComment(input: EditCommentDatabaseInput, _context: CommentMemberDatabaseContext): Promise<EditCommentDatabaseResult> {
    return this._write(input.unitID, async (client) => {
      const target = await getByReply(client, input.unitID, input.replyID);
      const root = await getByReply(client, input.unitID, input.threadID);
      if (!target || target.threadID !== input.threadID || !root) return { status: "not-found" };
      if (root.solved !== CommentSolvedStatus.OpenOrReOpen) return { status: "closed" };
      if (target.authorUserID !== input.expectedAuthorUserID) return { status: "author-mismatch" };
      const nextAttachments = input.attachments === undefined
        ? target.attachments
        : normalizeStoredAttachments(input.attachments);
      if (
        target.content === input.content
        && equalStrings(target.mentions, input.mentions)
        && equalOptionalStrings(target.attachments, nextAttachments)
      ) {
        return { status: "unchanged", record: target };
      }
      const { rows } = await client.query<CommentRow>(
        `UPDATE collaboration.comments SET content = $3, mentions = $4, attachments = $5, updated_at = $6
         WHERE unit_id = $1 AND reply_id = $2 RETURNING *`,
        [
          input.unitID,
          input.replyID,
          input.content,
          input.mentions,
          nextAttachments === undefined ? null : [...nextAttachments],
          Math.max(Date.now(), target.updatedAt + 1),
        ],
      );
      return { status: "edited", record: rowToRecord(rows[0]!) };
    });
  }

  async setThreadSolved(input: SetThreadSolvedDatabaseInput, _context: CommentMemberDatabaseContext): Promise<SetThreadSolvedDatabaseResult> {
    return this._write(input.unitID, async (client) => {
      const root = await getByReply(client, input.unitID, input.threadID);
      if (!root || root.threadID !== root.replyID) return { status: "not-found" };
      if (root.solved === input.solved) return { status: "unchanged" };
      await client.query(
        "UPDATE collaboration.comments SET solved = $3, updated_at = $4 WHERE unit_id = $1 AND reply_id = $2",
        [input.unitID, input.threadID, input.solved, Math.max(Date.now(), root.updatedAt + 1)],
      );
      return { status: "updated" };
    });
  }

  async deleteComment(input: DeleteCommentDatabaseInput, _context: CommentMemberDatabaseContext): Promise<DeleteCommentDatabaseResult> {
    return this._write(input.unitID, async (client) => {
      const targetID = input.replyID ?? input.threadID;
      const target = await getByReply(client, input.unitID, targetID);
      if (!target || target.threadID !== input.threadID) return { status: "not-found" };
      if (target.generation !== input.expectedGeneration) return { status: "generation-mismatch" };
      await client.query(
        `DELETE FROM collaboration.comments WHERE unit_id = $1 AND thread_id = $2
         AND ($3::text IS NULL OR reply_id = $3)`,
        [input.unitID, input.threadID, input.replyID === input.threadID ? null : input.replyID],
      );
      return { status: "deleted" };
    });
  }

  async setCommentReaction(
    input: SetCommentReactionDatabaseInput,
    _context: CommentMemberDatabaseContext
  ): Promise<SetCommentReactionDatabaseResult> {
    return this._write(input.unitID, async (client) => {
      const target = await getByReply(client, input.unitID, input.replyID);
      const root = await getByReply(client, input.unitID, input.threadID);
      if (!target || target.threadID !== input.threadID || !root) return { status: "not-found" };
      if (root.solved !== CommentSolvedStatus.OpenOrReOpen) return { status: "closed" };
      const statement = input.active
        ? "INSERT INTO collaboration.comment_reactions (unit_id, reply_id, emoji, user_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING"
        : "DELETE FROM collaboration.comment_reactions WHERE unit_id = $1 AND reply_id = $2 AND emoji = $3 AND user_id = $4";
      const result = await client.query(statement, [input.unitID, input.replyID, input.emoji, input.userID]);
      const { rows } = await client.query<{ reactions: ICommentReaction[] }>(
        `${SELECT_LIST} WHERE c.unit_id = $1 AND c.reply_id = $2`,
        [input.unitID, input.replyID, input.userID],
      );
      return {
        status: (result.rowCount ?? 0) > 0 ? "updated" : "unchanged",
        reactions: sortReactions(rows[0]?.reactions ?? []),
      };
    });
  }

  /** The application owns the pool and closes it after use. */
  async dispose(): Promise<void> {}

  private _write<T>(unitID: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this._pool, async (client) => {
      // Reply IDs share a Unit-wide namespace across threads, including roots.
      await client.query("SELECT pg_advisory_xact_lock(2, hashtext($1))", [unitID]);
      return work(client);
    });
  }
}

async function getByReply(db: Pool | PoolClient, unitID: string, replyID: string): Promise<CommentRecord | null> {
  const { rows } = await db.query<CommentRow>(
    "SELECT * FROM collaboration.comments WHERE unit_id = $1 AND reply_id = $2", [unitID, replyID],
  );
  return rows[0] ? rowToRecord(rows[0]) : null;
}

async function insert(client: PoolClient, record: CommentRecord): Promise<CommentRecord> {
  const { rows } = await client.query<CommentRow>(
    `INSERT INTO collaboration.comments
     (unit_id, thread_id, reply_id, reply_to_comment_id, author_user_id, content, mentions, attachments, solved, created_at, updated_at, generation)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
    [
      record.unitID,
      record.threadID,
      record.replyID,
      record.replyToCommentID ?? null,
      record.authorUserID,
      record.content,
      record.mentions,
      record.attachments && record.attachments.length > 0 ? [...record.attachments] : null,
      record.solved,
      record.createdAt,
      record.updatedAt,
      record.generation,
    ],
  );
  return rowToRecord(rows[0]!);
}

const SELECT_LIST = `SELECT c.*, COALESCE((
  SELECT json_agg(json_build_object('emoji', emoji, 'count', total, 'mine', mine)) FROM (
    SELECT emoji, COUNT(*)::int AS total, BOOL_OR(user_id = $3) AS mine
    FROM collaboration.comment_reactions
    WHERE unit_id = c.unit_id AND reply_id = c.reply_id
    GROUP BY emoji
  ) groups
), '[]'::json) AS reactions FROM collaboration.comments c`;

function sortReactions(reactions: readonly ICommentReaction[]): ICommentReaction[] {
  return reactions
    .map((reaction) => ({ emoji: reaction.emoji, count: Number(reaction.count), mine: Boolean(reaction.mine) }))
    .sort((left, right) => (left.emoji < right.emoji ? -1 : left.emoji > right.emoji ? 1 : 0));
}

function rowToRecord(row: CommentRow): CommentRecord {
  if (row.solved !== CommentSolvedStatus.OpenOrReOpen && row.solved !== CommentSolvedStatus.Solved) {
    throw new Error("PostgreSQL Comment contains invalid solved status");
  }
  const reactions = row.reactions === undefined ? undefined : sortReactions(row.reactions);
  return {
    unitID: row.unit_id,
    threadID: row.thread_id,
    replyID: row.reply_id,
    ...(row.reply_to_comment_id === null ? {} : { replyToCommentID: row.reply_to_comment_id }),
    authorUserID: row.author_user_id,
    content: row.content,
    ...(row.attachments && row.attachments.length > 0 ? { attachments: [...row.attachments] } : {}),
    ...(reactions && reactions.length > 0 ? { reactions } : {}),
    mentions: row.mentions,
    solved: row.solved,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    generation: row.generation,
  };
}

// Roots come first within a thread; replies follow in creation order.
function compareRecords(left: CommentRecord, right: CommentRecord): number {
  const thread = left.threadID.localeCompare(right.threadID);
  if (thread !== 0) return thread;
  if (left.replyID === left.threadID) return -1;
  if (right.replyID === right.threadID) return 1;
  return left.createdAt - right.createdAt || left.replyID.localeCompare(right.replyID);
}

function equalStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function normalizeStoredAttachments(value: readonly string[] | undefined): readonly string[] | undefined {
  return value && value.length > 0 ? [...value] : undefined;
}

function equalOptionalStrings(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return equalStrings(left, right);
}
