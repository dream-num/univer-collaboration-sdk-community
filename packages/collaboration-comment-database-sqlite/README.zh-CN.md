# @univerjs-pro/collaboration-comment-database-sqlite

[English](./README.md) | [简体中文](./README.zh-CN.md)

持久化 SQLite `ICommentDatabaseAdapter`，使用稳定的 `libsql` 同步接口，支持 Node.js 22 及以上版本。

## 创建 Adapter

```bash
pnpm add \
  @univerjs-pro/collaboration-comment-service \
  @univerjs-pro/collaboration-comment-database-sqlite
```

调用方需要先创建数据库父目录：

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

将 Adapter 作为 `database` 传给 `UniverCommentService`。同一个文件可以同时承载核心、History 和
Worktree 的 SQLite 适配器。

## SQLite 行为

- 不主动修改 `journal_mode`；需要 WAL、checkpoint 或备份策略时由应用在打开前配置。
- 评论保存在 `collaboration_comments` 表，表情回应保存在 `collaboration_comment_reactions` 表。
- schema 版本以 `('comment', 2)` 写入 `collaboration_schema_versions`，该表与其他 Univer 协同组件共用，
  不占用 `PRAGMA user_version`。
- 空库会自动初始化；版本不为 2 的 comment schema 会被拒绝，见下文的迁移一节。

评论行独立于核心的 snapshot 和 changeset。核心的 hard delete 不会删除评论，需要时由应用自行清理。

## 迁移

每个版本只写入并打开一个 comment schema 版本。打开旧库会报错；打开数据库时从不自动迁移。

| comment schema | 写入版本 |
| --- | --- |
| v1 | 1.7.0-alpha.1 及以前 |
| v2 | 1.7.0-alpha.1 之后 |

v1 升至 v2 时，评论表新增可空列 `reply_to_comment_id` 与 `attachments_json`（已有评论行保持 `NULL`），并新建 `collaboration_comment_reactions` 表。

先停止写入，再调用 `migrateSQLiteComment` 生成备份并升级到当前版本：

```ts
import { migrateSQLiteComment } from '@univerjs-pro/collaboration-comment-database-sqlite';

const result = await migrateSQLiteComment({ filename: './data/collaboration.sqlite' });
// { from: 1, to: 2, backupFilename: './data/collaboration.sqlite.comment-v1.backup' }
```

备份在改动前通过一致性快照写到数据库旁边，可用 `backupFilename` 指定路径；已有备份不会被覆盖。已是当前版本的数据库原样保留，不生成备份。每一步在单事务内完成；失败时停留在原版本，备份保留。
