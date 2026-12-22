# @univerjs-pro/collaboration-comment-database-postgres

[English](./README.md) | 简体中文

为 Univer Comment Service 提供 PostgreSQL 持久化。

```sh
pnpm add @univerjs-pro/collaboration-comment-database-postgres @univerjs-pro/collaboration-comment-service pg
```

```ts
import pg from 'pg';
import { PostgresCommentDatabaseAdapter } from '@univerjs-pro/collaboration-comment-database-postgres';
import { UniverCommentService } from '@univerjs-pro/collaboration-comment-service';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const database = await PostgresCommentDatabaseAdapter.create({ pool });
const service = new UniverCommentService({ database });

// During application shutdown
await service.dispose();
await database.dispose();
await pool.end();
```

应用负责关闭连接池。首次调用 `create()` 会初始化数据库结构（组件版本 `('comment', 2)`），需要建表权限。后续调用会检查组件版本，遇到不支持的版本将报错，不会自动迁移。

## 迁移

停止写入，按部署环境的 PostgreSQL 备份流程备份数据库。在创建 Adapter 前，将连接池传给 `migratePostgresComment`：

```ts
import { migratePostgresComment } from '@univerjs-pro/collaboration-comment-database-postgres';

const result = await migratePostgresComment({ pool });
// { from: 1, to: 2 }
```

v1 升至 v2 时，`collaboration.comments` 新增可空列 `reply_to_comment_id` 与 `attachments`（已有评论行保持 `NULL`），并新建 `collaboration.comment_reactions` 表。升级失败时事务回滚，修复原因后可重试。已是当前版本时返回 `{ from: 2, to: 2 }`。
