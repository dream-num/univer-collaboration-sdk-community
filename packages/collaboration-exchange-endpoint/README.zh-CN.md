# @univerjs-pro/collaboration-exchange-endpoint

[English](./README.md) | 简体中文

`UniverExchangeEndpoint` 提供 Univer 前端进行 Office 和 PDF 导入导出时调用的 HTTP 路由。它把请求映射到 `@univerjs-pro/collaboration-exchange-service`，运行在 `@univerjs-pro/collaboration-transport-node` 上。

```text
HTTP 请求
→ Transport 认证 middleware（设置 ctx.userID）
→ UniverExchangeEndpoint（路由 type、JSON 字段、错误码）
→ UniverExchangeService（校验、归属、middleware、任务）
```

## 安装与注册

要求 Node.js `>=22`。

```bash
pnpm add \
  @univerjs-pro/collaboration-exchange-service \
  @univerjs-pro/collaboration-exchange-endpoint \
  @univerjs-pro/collaboration-transport-node
```

```ts
import { UniverExchangeEndpoint } from '@univerjs-pro/collaboration-exchange-endpoint';

// `transport`、`fileEndpoint`、`exchangeService` 分别为 NodeTransport、UniverFileEndpoint、UniverExchangeService 实例。
transport.use(authenticationMiddleware);
transport.register(fileEndpoint);
transport.register(new UniverExchangeEndpoint(exchangeService));
```

在 File Endpoint 之后注册，Transport 会在关闭时先释放它。Endpoint 不负责释放 `exchangeService`。

| 选项 | 默认值 |
| --- | --- |
| `routePrefix` | `/universer-api`；绝对路径，无结尾斜杠 |

## 路由

| 方法 | 路径 | 请求体 | 响应 |
| --- | --- | --- | --- |
| `POST` | `{prefix}/exchange/{type}/import` | `{ fileID, outputType, sourceUnitID?, options? }` | `{ error, taskID }` |
| `POST` | `{prefix}/exchange/{type}/export` | `{ unitID 或 jsonID, format, options? }` | `{ error, taskID }` |
| `GET` | `{prefix}/exchange/task/{taskID}` | | `{ error, taskID, status, import?, export? }` |

`{type}` 是 `UniverType` 的数值。使用默认前缀时与 `exchange-client` 的默认地址一致。

三条路由均返回 HTTP 200，业务结果放在 `error.code`。任务查询接口上，Service 的 `"pending"` 和 `"running"` 都会返回 `status: "pending"` 与 `error.code = OK`；`"done"` 返回 `error.code = OK` 和 `import` / `export` 结果（`export.fileUrl` 始终为空，客户端通过 File 的 sign-url 路由获取下载地址）；`"failed"` 返回映射后的错误码。

## 错误码

| 来源 | `error.code` |
| --- | --- |
| 请求无效，类型、格式或选项不支持，文件或快照无效，请求体过大 | `INVALID_ARGUMENT` |
| 缺少已认证用户 | `UNAUTHENTICATED` |
| 文件、Unit 或任务不存在 | `NOT_FOUND` |
| 权限拒绝（Exchange middleware 或任务失败） | `PERMISSION_DENIED` |
| 队列已满（`SERVICE_BUSY`） | `TOO_MANY_REQUESTS` |
| 许可证错误（`exchange-node` 或 `CollabError`） | 同名的 `LICENSE_*` 错误码 |
| 租约过期（`TASK_EXPIRED`）、转换失败、服务已释放及其他未识别错误 | `INTERNAL_ERROR` |

`error.message` 保留原始信息。
