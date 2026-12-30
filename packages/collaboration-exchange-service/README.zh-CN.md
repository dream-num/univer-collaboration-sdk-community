# @univerjs-pro/collaboration-exchange-service

[English](./README.md) | 简体中文

`UniverExchangeService` 负责将 Office 和 PDF 文件导入 Univer，以及将 Univer 数据导出为文件。它使用 `@univerjs-pro/exchange-node` 执行转换，通过协同 Service 创建和读取 Unit，通过 File Service 存取源文件和结果文件。

Service 不依赖网络。搭配 `@univerjs-pro/collaboration-exchange-endpoint` 即可暴露 Univer 前端所需的 HTTP 接口。

## 快速开始

要求 Node.js `>=22`。按本包 `peerDependencies` 声明的版本安装 `@univerjs-pro/exchange-node`（同时需安装 `@univerjs-pro/collaboration-service`、`@univerjs-pro/collaboration-file-service`、`@univerjs/protocol`）。

```bash
pnpm add \
  @univerjs-pro/collaboration-exchange-service \
  @univerjs-pro/exchange-node
```

```ts
import { UniverExchangeService } from '@univerjs-pro/collaboration-exchange-service';
import { CollabError } from '@univerjs-pro/collaboration-service';

// `collabService` 与 `fileService` 为已创建的 UniverCollabService 和 UniverFileService 实例。
const exchangeService = new UniverExchangeService({ collabService, fileService });

// `acl` 为应用的业务权限服务。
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

// 释放顺序：先释放 Exchange，再释放 File Service 与协同 Service。
await exchangeService.dispose();
await fileService.dispose();
await collabService.dispose();
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `collabService` | 必填 | `UniverCollabService`（或暴露 `createUnitFromSnapshot` 与 `getUnitLoadDataWithBlocks` 且原样转发 `CollabContext` 的包装层）。 |
| `fileService` | 必填 | 存放上传文件、嵌入资源和导出结果的 `IUniverFileService`。 |
| `logger` | `console` | 接收后台告警，例如临时文件清理失败。 |
| `runtime` | 懒启动 Worker | 传给内部 `UnitSnapshotMaterializer` 的 `{ execution }`，用于按 `unitID` 导出时生成快照。测试环境可传 `{ execution: { mode: 'in-process' } }` 避免起 Worker。 |

默认最多同时执行 `concurrency: 2` 个转换任务、排队上限 `maxQueueSize: 100`（超出时立即以 `SERVICE_BUSY` 拒绝）。缺少必填项时构造函数抛 `TypeError`。多节点与租约配置见下方[横向扩展](#横向扩展)和 TypeScript 类型定义。

## 支持的格式与 License

| 类型 | 导入 | 导出 |
| --- | --- | --- |
| Sheet | `xls`、`xlsx`、`csv`、`tsv` | `xlsx`、`csv`、`tsv` |
| Doc | `doc`、`docx` | `docx` |
| Slide | `ppt`、`pptx` | `pptx` |
| Base | `xls`、`xlsx`、`csv`、`tsv` | `xlsx`、`csv`、`tsv` |
| Board | — | `pptx` |
| PDF | `pdf`（可选） | `pdf`（可选） |

导入格式由上传文件名的后缀决定。Sheet XLSX 导入与 Sheet 导出（XLSX、CSV、TSV）的公式计算由 `@univerjs-pro/exchange-node` 内部决定，导出文件会自动包含动态数组溢出值，调用方无需配置计算模式。

### 启用 PDF Unit 支持（可选）

安装可选 PDF 绑定，并在执行转换的进程入口引入一次（省略时 `UniverType.UNIVER_PDF` 任务会报 `UNSUPPORTED_FORMAT`）：

```bash
pnpm add @univerjs-pro/exchange-pdf-node-binding
```

```ts
import '@univerjs-pro/exchange-node/pdf';
```

### License 与额度

在执行转换的进程中设置环境变量 `UNIVER_LICENSE` 和 `UNIVER_LICENSE_KEY`（分别填入 `license` 与 `licenseKey` 的完整内容），或在启动时通过代码配置：

```ts
import { configureExchange, getExportQuota } from '@univerjs-pro/exchange-node';

await configureExchange({ license, licenseKey });
const quota = await getExportQuota(); // 可选：查询剩余导出额度。
```

## 权限控制与 Middleware

通过 `exchangeService.use(action, middleware)` 注册权限、配额与审计校验。Middleware 在 `createImportTask` / `createExportTask` 受理阶段同步执行（输入校验之后、创建任务之前）；调用 `next()` 放行，抛错（如 `new CollabError('PERMISSION_DENIED', ...)`）则直接拒绝且不创建任务。`ctx.request` 只读。

| Action | 可见字段 | 典型用途 |
| --- | --- | --- |
| `import` | `userID`、`customData`、`request` | 创建权限、限流、配额、限制文档类型、校验 `request.sourceUnitID` 读权限 |
| `export` | `userID`、`customData`、`request`；`snapshot`（仅 `jsonID` 导出） | 校验 `request.unitID` 或 `snapshot.unitID` 读权限、导出配额、审计 |

`jsonID` 导出的快照由客户端上传，`snapshot.unitID` 未经校验，可能指向已有或不存在的 Unit。建议在 `export` middleware 中检查该 Unit 存在时调用方是否具有读权限（见上方快速开始示例）。

## 文件、错误与生命周期

### 文件规则

- 导入为协同 Unit 时，Sheet、Doc、Slide、PDF 的图片和附件会存为归属新 Unit 的 `UnitEmbedded` 文件（导入失败时自动回滚）。Base、PDF 字体和 `outputType: 2` 将资源内联在快照中。
- 源上传文件（`HttpImport`）与 `jsonID` 文件在任务结束后自动删除；结果文件（`HttpExport`）保留至 File Service 清理回收。
- 外部 URL 图片始终导出为 1x1 透明 PNG 占位图以防 SSRF（`options.sheet.useImageUrl` 不生效）。

### 错误

受理阶段失败直接 reject `ExchangeServiceError`（来自 `fileService`、`taskStore`、`dispatcher`、`contextCodec` 或 middleware 的错误保留原始类型）：

| `ExchangeServiceError.code` | 含义 |
| --- | --- |
| `INVALID_REQUEST` | 类型、格式、选项、ID 或快照 JSON 无效或不支持 |
| `UNAUTHENTICATED` | 缺少已认证用户（由 Endpoint 抛出） |
| `FILE_NOT_FOUND` | 源文件不存在或不属于调用方 |
| `TASK_NOT_FOUND` | 任务不存在、已过期或不属于调用方 |
| `SERVICE_BUSY` | 进程内队列已达 `maxQueueSize`，可稍后重试 |
| `SERVICE_DISPOSED` | Service 已释放 |

后台任务失败会归一化为 `ExchangeTaskError`（`{ code, message }`），便于跨节点持久化。除上述错误码外，常见任务错误码还包括 `PERMISSION_DENIED`、`UNIT_NOT_FOUND`、`INVALID_FILE`、`UNSUPPORTED_FORMAT`、`CONVERSION_FAILED`、`TASK_EXPIRED`（认领或执行租约超时）及 `LICENSE_*` 系列，完整列表见 `ExchangeTaskErrorCode`。

### 生命周期

`dispose(options?)` 停止受理新请求并释放内部资源。无参调用（`timeoutMs = 0`）立即中止且不提交在途结果；服务停机时可传 `{ timeoutMs: 30_000 }` 等待在途转换完成，同时将进程内排队中的任务标记为 `SERVICE_DISPOSED`。

## 核心转换原理

单次导入和导出的核心逻辑本质上只是 `@univerjs-pro/exchange-node` 与 `collabService` 的直接调用：

```ts
// 导入：文件字节 -> 快照 -> 协同 Unit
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

// 导出：协同 Unit -> 最新快照 -> 文件字节
const data = await collabService.getUnitLoadDataWithBlocks({ unitID, type: UniverType.UNIVER_SHEET, revision: 0 }, context);
// `materializer` 是一个 `UnitSnapshotMaterializer` 实例，创建一次后复用。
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

## 横向扩展

| 部署形态 | 组装方式 | 说明 |
| --- | --- | --- |
| 单节点内置（默认） | `new UniverExchangeService({ collabService, fileService })` | 任务存在内存；Endpoint 三条路由指向同一实例。 |
| 多节点共享存储 | 为每个节点注入共享 `taskStore`（PostgreSQL / Redis） | 任意节点均可处理 `getTask`，无需粘性路由；排队作业仍留在受理节点本地。 |
| 服务与 Worker 分离 | Service：`{ fileService, taskStore, dispatcher }`；Worker：`new ExchangeJobRunner({ collabService, fileService, taskStore })` | Exchange Service 仅负责受理请求并通过队列交给 Exchange Worker 执行，Worker 独立扩缩容。 |

导入导出与协同节点分离部署时，两端 `UniverFileService` 需共用同一存储（`@univerjs-pro/collaboration-file-database-postgres` + `@univerjs-pro/collaboration-file-blob-s3`）。

```ts
import {
  ExchangeJobRunner,
  UniverExchangeService,
  type ExchangeJob,
  type IExchangeJobDispatcher,
  type IExchangeTaskStore,
} from '@univerjs-pro/collaboration-exchange-service';

// `taskStore` 为业务实现的 `IExchangeTaskStore`；`queue` 为消息队列客户端（BullMQ、SQS、PG 队列等）。
const dispatcher: IExchangeJobDispatcher = {
  async dispatch(job: ExchangeJob) {
    await queue.publish('exchange-jobs', JSON.stringify(job));
  },
};

// Exchange Service：校验、鉴权、记录 pending 任务并通过队列派发作业。
const exchangeService = new UniverExchangeService({ fileService, taskStore, dispatcher });

// Exchange Worker：消费队列作业并执行转换。
const runner = new ExchangeJobRunner({ collabService, fileService, taskStore });

const consumer = queue.consume('exchange-jobs', async (payload: string) => {
  await runner.run(JSON.parse(payload) as ExchangeJob);
});

process.once('SIGTERM', async () => {
  await consumer.stop();
  await runner.dispose({ timeoutMs: 30_000 });
});
```

`IExchangeTaskStore` 定义了 6 个原子状态流转方法（`create`、`get`、`claim`、`renewLease`、`complete`、`fail`），包内提供 `MemoryExchangeTaskStore` 作为参考实现。`ExchangeJobRunner` 内置执行租约续期，每个任务最多执行一次，避免异常文件导致 Worker 循环崩溃。

**跨进程 `customData` 边界**：单节点内置与多节点共享存储模式下，`ctx.customData` 在进程内按原引用透传；服务与 Worker 分离模式下，默认通过 JSON 按值传递 `customData`（`JSON.stringify` / `JSON.parse`，并在 Worker 侧还原为无原型对象），因此仅保留可 JSON 序列化的字段（如 `tenantId`、`traceId`），函数与 `undefined` 会被忽略，循环引用或 `BigInt` 会在创建任务时直接报错。如需在入队前白名单筛选或裁剪字段，可在两端同时传入自定义 `contextCodec`。完整 SPI 签名详见 TypeScript 类型定义。

## 直接调用 Service API

需要脱离 `@univerjs-pro/collaboration-exchange-endpoint` 直接调用 `UniverExchangeService` 时，所有方法均接收调用方 context `{ userID, customData? }`。

| 方法 | 说明 |
| --- | --- |
| `createImportTask(input, ctx)` | 校验输入与上传归属，运行 `import` middleware，创建任务并返回 `taskID`。 |
| `createExportTask(input, ctx)` | 校验输入（`jsonID` 会先解码快照），运行 `export` middleware，创建任务并返回 `taskID`。 |
| `getTask(taskID, ctx)` | 仅向任务创建者返回 `ExchangeTask`；不存在或其他用户查询均报 `TASK_NOT_FOUND`。 |
| `use(action, middleware)` | 注册 `'import'` 或 `'export'` middleware，返回用于注销的 `Disposable`。 |

| `ImportInput` | 说明 |
| --- | --- |
| `type` | `UniverType` |
| `outputType` | `1` 创建协同 Unit；`2` 将快照 JSON 写入 `HttpExport` 文件 |
| `fileID` | 调用方上传的 `HttpImport` 文件（传入 `sourceUnitID` 时为该 Unit 的 `UnitEmbedded` 附件） |
| `sourceUnitID` | 可选。将该 Unit 已存储的附件转为在线 Unit（要求 `outputType: 1`） |
| `options` | 可选 `ExchangeImportOptions`（`sheet`、`base.xlsx`、`doc`） |

| `ExportInput` | 说明 |
| --- | --- |
| `type` | `UniverType` |
| `unitID` 或 `jsonID` | 互斥二选一：协同 Unit ID，或内容为 `{ snapshot, sheetBlocks }` JSON 的 `HttpImport` 文件 |
| `format` | `'xlsx' \| 'csv' \| 'tsv' \| 'docx' \| 'pptx' \| 'pdf'` |
| `options` | 可选 `ExchangeExportOptions`：Sheet `csv`/`tsv` 必填 `sheet.csv.sheetId`，Base `csv`/`tsv` 必填 `base.csv.tableId`，可选 `oleAttachmentSource` |

`ExchangeTask.status` 按 `pending` -> `running` -> `done` | `failed` 流转：

- `done`：带 `result`（`{ outputType: 1, unitID }`、`{ outputType: 2, jsonID }` 或 `{ fileID }`），其中 `jsonID` 与 `fileID` 均为归属调用方的 `HttpExport` 文件。
- `failed`：带纯 JSON 对象 `error: { code, message }`（`ExchangeTaskError`）。

终态任务默认保留 1 小时可读（`terminalRetentionMs`）。

## OLE 嵌入附件

- **附件转为在线 Unit**：导入时传 `sourceUnitID`、`outputType: 1` 及该 Unit 的 `UnitEmbedded` 附件 `fileID`。需在 `import` middleware 中校验 `sourceUnitID` 读权限；转换后原附件仍保留在宿主 Unit。
- **导出时嵌入在线版本**：导出时传 `options: { oleAttachmentSource: 'online' }`（支持 Sheet XLSX、Doc、Slide、Board PPTX 和 PDF；CSV、TSV、Base 会拒绝）。Worker 通过 `collabService` 读取各子 Unit，子 Unit 权限由 Worker 侧 `collabService` 校验；任一子 Unit 不可读则任务失败。
