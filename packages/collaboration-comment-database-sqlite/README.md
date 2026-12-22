# @univerjs-pro/collaboration-comment-database-sqlite

English | [简体中文](./README.zh-CN.md)

A persistent SQLite `ICommentDatabaseAdapter` using the stable synchronous `libsql` API. Requires Node.js 22 or later.

## Create the Adapter

```bash
pnpm add \
  @univerjs-pro/collaboration-comment-service \
  @univerjs-pro/collaboration-comment-database-sqlite
```

The caller must create the database parent directory first:

```ts
import { mkdir } from 'node:fs/promises';
import { SQLiteCommentDatabaseAdapter } from '@univerjs-pro/collaboration-comment-database-sqlite';
import { UniverCommentService } from '@univerjs-pro/collaboration-comment-service';

await mkdir('./data', { recursive: true });

const database = new SQLiteCommentDatabaseAdapter({
  filename: './data/collaboration.sqlite',
  busyTimeoutMs: 5_000,
});
const commentService = new UniverCommentService({ database });

await commentService.dispose();
await database.dispose();
```

Pass the Adapter to `UniverCommentService` as `database`. The same file can hold the core, History and Worktree SQLite adapters.

## SQLite behavior

- It does not change `journal_mode`; configure WAL, checkpointing, or backup policy before opening the Adapter when needed.
- Comments are stored in `collaboration_comments`, and per-user reactions are stored in `collaboration_comment_reactions`.
- Schema version `('comment', 2)` is stored in `collaboration_schema_versions`, which other Univer collaboration components share; `PRAGMA user_version` is not used.
- An empty database is initialized automatically. A comment schema version other than 2 is rejected; see Migration below.

Comment rows are independent of core snapshots and changesets. A core hard delete does not remove comments; the application removes them when required.

## Migration

Each release writes and opens one comment schema version. Opening an older database throws an error; the adapter never migrates automatically on startup.

| Comment schema | Written by |
| --- | --- |
| v1 | Up to 1.7.0-alpha.1 |
| v2 | After 1.7.0-alpha.1 |

Upgrading from v1 to v2 adds nullable `reply_to_comment_id` and `attachments_json` columns (existing rows remain `NULL`) and creates `collaboration_comment_reactions`.

Stop writers first, then call `migrateSQLiteComment` to back up the database and apply pending steps:

```ts
import { migrateSQLiteComment } from '@univerjs-pro/collaboration-comment-database-sqlite';

const result = await migrateSQLiteComment({ filename: './data/collaboration.sqlite' });
// { from: 1, to: 2, backupFilename: './data/collaboration.sqlite.comment-v1.backup' }
```

The backup is written next to the database before any change, or to `backupFilename` when provided; existing backup files are never overwritten. A database already at the current version is left untouched without creating a backup. Each step runs in a transaction; on failure the database remains at the previous version and the backup is kept.
