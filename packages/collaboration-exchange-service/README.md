# @univerjs-pro/collaboration-exchange-service

English | [简体中文](./README.zh-CN.md)

`UniverExchangeService` imports Office and PDF files into Univer and exports Univer data back to files. It runs conversions with `@univerjs-pro/exchange-node`, creates and reads Units through the collaboration Service, and stores uploads and results in the File Service.

The Service has no network dependency. Pair it with `@univerjs-pro/collaboration-exchange-endpoint` to expose the HTTP routes expected by the Univer frontend.

## Quick start

Requires Node.js `>=22`. Install `@univerjs-pro/exchange-node` at the version declared in this package's `peerDependencies` (alongside `@univerjs-pro/collaboration-service`, `@univerjs-pro/collaboration-file-service`, and `@univerjs/protocol`).

```bash
pnpm add \
  @univerjs-pro/collaboration-exchange-service \
  @univerjs-pro/exchange-node
```

```ts
import { UniverExchangeService } from '@univerjs-pro/collaboration-exchange-service';
import { CollabError } from '@univerjs-pro/collaboration-service';

// `collabService` and `fileService` are your UniverCollabService and UniverFileService instances.
const exchangeService = new UniverExchangeService({ collabService, fileService });

// `acl` is your application's authorization service.
exchangeService.use('import', async (ctx, next) => {
  if (ctx.request.sourceUnitID && !await acl.canRead(ctx.userID, ctx.request.sourceUnitID)) {
    throw new CollabError('PERMISSION_DENIED', 'Read permission required');
  }
  await next();
});

exchangeService.use('export', async (ctx, next) => {
  const targetUnitID = 'unitID' in ctx.request ? ctx.request.unitID : ctx.snapshot?.snapshot.unitID;
  if (targetUnitID && !await acl.canReadIfExists(ctx.userID, targetUnitID)) {
    throw new CollabError('PERMISSION_DENIED', 'Read permission required');
  }
  await next();
});

// Dispose Exchange before File Service and collaboration Service.
await exchangeService.dispose();
await fileService.dispose();
await collabService.dispose();
```

| Option | Default | Description |
| --- | --- | --- |
| `collabService` | Required | `UniverCollabService` (or a wrapper exposing `createUnitFromSnapshot` and `getUnitLoadDataWithBlocks` that forwards `CollabContext` unchanged). |
| `fileService` | Required | `IUniverFileService` storing source uploads, embedded assets, and export results. |
| `logger` | `console` | Receives background warnings such as failed temporary file cleanup. |
| `runtime` | Lazy Worker | `{ execution }` passed to the internal `UnitSnapshotMaterializer` for `unitID` exports. Use `{ execution: { mode: 'in-process' } }` in tests to avoid spawning Workers. |

By default, the Service runs up to `concurrency: 2` conversions at once and queues up to `maxQueueSize: 100` jobs (excess requests reject with `SERVICE_BUSY`). Missing required options throw `TypeError`. See [Scaling beyond a single node](#scaling-beyond-a-single-node) and the TypeScript definitions for multi-node and lease options.

## Supported formats and license

| Type | Import | Export |
| --- | --- | --- |
| Sheet | `xls`, `xlsx`, `csv`, `tsv` | `xlsx`, `csv`, `tsv` |
| Doc | `doc`, `docx` | `docx` |
| Slide | `ppt`, `pptx` | `pptx` |
| Base | `xls`, `xlsx`, `csv`, `tsv` | `xlsx`, `csv`, `tsv` |
| Board | — | `pptx` |
| PDF | `pdf` (optional) | `pdf` (optional) |

The uploaded file name extension selects the import format. Formula calculation during Sheet XLSX imports and Sheet exports (XLSX, CSV, TSV) is managed internally by `@univerjs-pro/exchange-node`, so exported files include dynamic array spill values and callers do not configure a calculation mode.

### Enable PDF Unit support (optional)

Install the optional PDF binding and register it once at the entry point of the process running conversions (without this import, `UniverType.UNIVER_PDF` tasks fail with `UNSUPPORTED_FORMAT`):

```bash
pnpm add @univerjs-pro/exchange-pdf-node-binding
```

```ts
import '@univerjs-pro/exchange-node/pdf';
```

### License and quota

Set `UNIVER_LICENSE` and `UNIVER_LICENSE_KEY` in the conversion process to the full contents of your license and key files, or configure them at startup:

```ts
import { configureExchange, getExportQuota } from '@univerjs-pro/exchange-node';

await configureExchange({ license, licenseKey });
const quota = await getExportQuota(); // Optional: inspect remaining export quota.
```

## Authorization and middleware

Register authorization, quota, and audit checks with `exchangeService.use(action, middleware)`. Middleware runs synchronously during `createImportTask` / `createExportTask`, after input validation and before any task is created. Calling `next()` continues; throwing (for example `new CollabError('PERMISSION_DENIED', ...)`) rejects the call without creating a task. `ctx.request` is read-only.

| Action | Visible fields | Typical checks |
| --- | --- | --- |
| `import` | `userID`, `customData`, `request` | create permission, rate limits, quota, allowed document types, read access to `request.sourceUnitID` |
| `export` | `userID`, `customData`, `request`; `snapshot` (for `jsonID` only) | read access to `request.unitID` or `snapshot.unitID`, export quota, audit |

A `jsonID` snapshot is uploaded by the client, so `snapshot.unitID` is unverified and may refer to an existing or non-existent Unit. Verify that the caller can read `snapshot.unitID` when that Unit exists (as in the quick start example).

## Files, errors, and lifecycle

### Files

- Importing to a collaborative Unit stores Sheet, Doc, Slide, and PDF images and attachments as `UnitEmbedded` files of the new Unit (rolled back if the import fails). Base, PDF fonts, and `outputType: 2` keep assets inline.
- Source uploads (`HttpImport`) and `jsonID` files are deleted automatically once the task finishes. Result files (`HttpExport`) stay until File Service cleanup removes them.
- External URL images export as a 1x1 transparent PNG placeholder to prevent SSRF (`options.sheet.useImageUrl` is ignored).

### Errors

Synchronous request failures reject the Promise with `ExchangeServiceError` (errors from `fileService`, `taskStore`, `dispatcher`, `contextCodec`, or middleware keep their own types):

| `ExchangeServiceError.code` | Meaning |
| --- | --- |
| `INVALID_REQUEST` | Invalid or unsupported type, format, option, ID, or snapshot JSON |
| `UNAUTHENTICATED` | Request without an authenticated user (raised by the Endpoint) |
| `FILE_NOT_FOUND` | Source file does not exist or does not belong to the caller |
| `TASK_NOT_FOUND` | Task does not exist, has expired, or belongs to another user |
| `SERVICE_BUSY` | In-process queue reached `maxQueueSize`; retry later |
| `SERVICE_DISPOSED` | Service has been disposed |

Background task failures are normalized into `ExchangeTaskError` (`{ code, message }`) so errors stay serializable across nodes. Besides the codes above, common task codes include `PERMISSION_DENIED`, `UNIT_NOT_FOUND`, `INVALID_FILE`, `UNSUPPORTED_FORMAT`, `CONVERSION_FAILED`, `TASK_EXPIRED` (claim or lease timed out), and `LICENSE_*` codes; see `ExchangeTaskErrorCode` for the full list.

### Lifecycle

`dispose(options?)` stops accepting new requests and releases owned resources. With no options (`timeoutMs = 0`), it aborts immediately without committing in-flight work. Pass `{ timeoutMs: 30_000 }` during server shutdown to wait for active conversions to finish while marking queued in-process tasks as `SERVICE_DISPOSED`.

## How conversion works under the hood

At its core, an import or export is a direct call between `@univerjs-pro/exchange-node` and `collabService`:

```ts
// Import: buffer -> snapshot -> collaborative Unit
const unitID = randomUUID();
const imported = await importBufferToSnapshot(bytes, {
  type: UniverInstanceType.UNIVER_SHEET,
  format: ExchangeFormat.XLSX,
  fileName,
  unitId: unitID,
  files: { store: storeEmbeddedFile },
});
await collabService.createUnitFromSnapshot(
  { snapshot: { ...imported.snapshot, unitID, type: UniverType.UNIVER_SHEET, rev: 1 }, sheetBlocks: imported.sheetBlocks },
  context
);

// Export: collaborative Unit -> head snapshot -> buffer
const data = await collabService.getUnitLoadDataWithBlocks({ unitID, type: UniverType.UNIVER_SHEET, revision: 0 }, context);
// `materializer` is one `UnitSnapshotMaterializer`, created once and reused.
const head =
  data.changesets.length === 0
    ? { snapshot: data.snapshot, sheetBlocks: [...data.sheetBlocks] }
    : await materializer.materializeSnapshot(data);
const xlsx = await exportSnapshotToBuffer(head, {
  type: UniverInstanceType.UNIVER_SHEET,
  format: ExchangeFormat.XLSX,
  files: { load: loadEmbeddedFile },
});
```

## Scaling beyond a single node

| Topology | Setup | Notes |
| --- | --- | --- |
| Single-node embedded (default) | `new UniverExchangeService({ collabService, fileService })` | Tasks live in memory; route all three Endpoint paths to the same instance. |
| Multi-node with shared store | Inject a shared `taskStore` (PostgreSQL / Redis) on every node | Any node can serve `getTask` without sticky routing; queued jobs remain local to the receiving node. |
| Decoupled service and workers | Service: `{ fileService, taskStore, dispatcher }`; Worker: `new ExchangeJobRunner({ collabService, fileService, taskStore })` | Exchange Service only accepts requests and dispatches jobs to a queue; Exchange Workers scale independently. |

When Exchange runs outside the collaboration nodes, point all `UniverFileService` instances at shared storage (`@univerjs-pro/collaboration-file-database-postgres` + `@univerjs-pro/collaboration-file-blob-s3`).

```ts
import {
  ExchangeJobRunner,
  UniverExchangeService,
  type ExchangeJob,
  type IExchangeJobDispatcher,
  type IExchangeTaskStore,
} from '@univerjs-pro/collaboration-exchange-service';

// `taskStore` is your `IExchangeTaskStore` implementation; `queue` is your broker (BullMQ, SQS, PG queue, etc.).
const dispatcher: IExchangeJobDispatcher = {
  async dispatch(job: ExchangeJob) {
    await queue.publish('exchange-jobs', JSON.stringify(job));
  },
};

// Exchange Service: validates, authorizes, records pending tasks, and dispatches JSON jobs.
const exchangeService = new UniverExchangeService({ fileService, taskStore, dispatcher });

// Exchange Worker: consumes JSON jobs and runs conversions.
const runner = new ExchangeJobRunner({ collabService, fileService, taskStore });

const consumer = queue.consume('exchange-jobs', async (payload: string) => {
  await runner.run(JSON.parse(payload) as ExchangeJob);
});

process.once('SIGTERM', async () => {
  await consumer.stop();
  await runner.dispose({ timeoutMs: 30_000 });
});
```

`IExchangeTaskStore` defines six atomic state-transition methods (`create`, `get`, `claim`, `renewLease`, `complete`, `fail`), with `MemoryExchangeTaskStore` exported as a reference implementation. `ExchangeJobRunner` manages execution leases automatically and runs each task at most once so malformed files do not cause crash loops.

**Cross-process `customData` boundary:** in single-node embedded or multi-node shared-store mode, `ctx.customData` is forwarded by reference inside the process. In decoupled service-and-worker mode, `customData` crosses the queue as JSON by default (`JSON.stringify` / `JSON.parse`, restored on the worker as a null-prototype object): keep values JSON-serializable (such as `tenantId` or `traceId`), as circular references or `BigInt` fail immediately on task creation and functions/`undefined` are omitted. Pass a custom `contextCodec` to both `UniverExchangeService` and `ExchangeJobRunner` if you need to whitelist or strip fields before enqueueing. See the TypeScript declarations for full SPI signatures.

## Direct Service API

When calling `UniverExchangeService` directly (instead of through `@univerjs-pro/collaboration-exchange-endpoint`), every method accepts a caller context `{ userID, customData? }`.

| Method | Description |
| --- | --- |
| `createImportTask(input, ctx)` | Validates input and upload ownership, runs `import` middleware, creates a task, and returns `taskID`. |
| `createExportTask(input, ctx)` | Validates input (and decodes `jsonID` if used), runs `export` middleware, creates a task, and returns `taskID`. |
| `getTask(taskID, ctx)` | Returns the `ExchangeTask` to its creator; missing tasks and other callers receive `TASK_NOT_FOUND`. |
| `use(action, middleware)` | Registers an `'import'` or `'export'` middleware and returns a `Disposable`. |

| `ImportInput` | Description |
| --- | --- |
| `type` | `UniverType` |
| `outputType` | `1` creates a collaborative Unit; `2` writes snapshot JSON to an `HttpExport` file |
| `fileID` | Caller's `HttpImport` upload (or a `UnitEmbedded` attachment when `sourceUnitID` is set) |
| `sourceUnitID` | Optional. Converts a stored attachment of that Unit into an online Unit (requires `outputType: 1`) |
| `options` | Optional `ExchangeImportOptions` (`sheet`, `base.xlsx`, `doc`) |

| `ExportInput` | Description |
| --- | --- |
| `type` | `UniverType` |
| `unitID` or `jsonID` | Exactly one: a collaborative Unit ID, or an `HttpImport` file containing `{ snapshot, sheetBlocks }` JSON |
| `format` | `'xlsx' \| 'csv' \| 'tsv' \| 'docx' \| 'pptx' \| 'pdf'` |
| `options` | Optional `ExchangeExportOptions`: Sheet `csv`/`tsv` requires `sheet.csv.sheetId`; Base `csv`/`tsv` requires `base.csv.tableId`; optional `oleAttachmentSource` |

`ExchangeTask.status` moves through `pending` -> `running` -> `done` | `failed`:

- `done`: includes `result` (`{ outputType: 1, unitID }`, `{ outputType: 2, jsonID }`, or `{ fileID }`). `jsonID` and `fileID` are `HttpExport` files owned by the caller.
- `failed`: includes a plain JSON `error: { code, message }` (`ExchangeTaskError`).

Completed and failed tasks stay readable for 1 hour by default (`terminalRetentionMs`).

## OLE embedded attachments

- **Convert attachment to online Unit:** pass `sourceUnitID` with `outputType: 1` and the attachment's `fileID` (`UnitEmbedded` file of `sourceUnitID`). Check read permission on `sourceUnitID` in `import` middleware. The original attachment stays on the host Unit.
- **Embed online Units on export:** pass `options: { oleAttachmentSource: 'online' }` (supported on Sheet XLSX, Doc, Slide, Board PPTX, and PDF exports; rejected on CSV, TSV, and Base). The worker reads each converted child Unit through `collabService`, so child-Unit access is enforced by the worker's `collabService` configuration; the task fails if any child cannot be read.
