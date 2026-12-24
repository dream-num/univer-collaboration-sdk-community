# @univerjs-pro/collaboration-comment-database-postgres

English | [简体中文](./README.zh-CN.md)

PostgreSQL persistence for the Univer Comment Service.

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

The application owns the pool. The first call to `create()` initializes the schema (`('comment', 2)`) and requires permission to create the schema and tables. Subsequent calls check the component version and reject unsupported versions without auto-migrating.

## Migration

Stop writers and back up the database according to your PostgreSQL backup procedure. Before creating the Adapter, pass the pool to `migratePostgresComment`:

```ts
import { migratePostgresComment } from '@univerjs-pro/collaboration-comment-database-postgres';

const result = await migratePostgresComment({ pool });
// { from: 1, to: 2 }
```

Upgrading from v1 to v2 adds nullable `reply_to_comment_id` and `attachments` columns to `collaboration.comments` (existing rows remain `NULL`) and creates `collaboration.comment_reactions`. On failure the transaction rolls back and can be retried once resolved. A database already at the current version returns `{ from: 2, to: 2 }`.
