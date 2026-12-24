# @univerjs-pro/collaboration-exchange-endpoint

English | [简体中文](./README.zh-CN.md)

`UniverExchangeEndpoint` serves the HTTP routes the Univer frontend calls for Office and PDF import and export. It maps each request to `@univerjs-pro/collaboration-exchange-service` and runs on `@univerjs-pro/collaboration-transport-node`.

```text
HTTP request
→ Transport authentication middleware (sets ctx.userID)
→ UniverExchangeEndpoint (route type, JSON fields, error codes)
→ UniverExchangeService (validation, ownership, middleware, tasks)
```

## Installation and registration

Requires Node.js `>=22`.

```bash
pnpm add \
  @univerjs-pro/collaboration-exchange-service \
  @univerjs-pro/collaboration-exchange-endpoint \
  @univerjs-pro/collaboration-transport-node
```

```ts
import { UniverExchangeEndpoint } from '@univerjs-pro/collaboration-exchange-endpoint';

// `transport` is your NodeTransport, `fileEndpoint` is UniverFileEndpoint, `exchangeService` is UniverExchangeService.
transport.use(authenticationMiddleware);
transport.register(fileEndpoint);
transport.register(new UniverExchangeEndpoint(exchangeService));
```

Register it after the File Endpoint so Transport disposes it first. The Endpoint does not dispose `exchangeService`.

| Option | Default |
| --- | --- |
| `routePrefix` | `/universer-api`; absolute, without a trailing slash |

## Routes

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| `POST` | `{prefix}/exchange/{type}/import` | `{ fileID, outputType, sourceUnitID?, options? }` | `{ error, taskID }` |
| `POST` | `{prefix}/exchange/{type}/export` | `{ unitID or jsonID, format, options? }` | `{ error, taskID }` |
| `GET` | `{prefix}/exchange/task/{taskID}` | | `{ error, taskID, status, import?, export? }` |

`{type}` is the `UniverType` number. With the default prefix these match the default URLs of `exchange-client`.

All three routes answer HTTP 200 and report business errors in `error.code`. On the task route, Service states `"pending"` and `"running"` both return `status: "pending"` with `error.code = OK`; `"done"` returns `error.code = OK` with `import` or `export` results (`export.fileUrl` is empty because clients resolve download URLs through the File sign-url route); `"failed"` returns the mapped failure code.

## Error codes

| Source | `error.code` |
| --- | --- |
| Invalid request, unsupported type/format/option, invalid file or snapshot, payload too large | `INVALID_ARGUMENT` |
| Missing authenticated user | `UNAUTHENTICATED` |
| File, Unit, or task not found | `NOT_FOUND` |
| Permission denied (Exchange middleware or failed task) | `PERMISSION_DENIED` |
| Queue full (`SERVICE_BUSY`) | `TOO_MANY_REQUESTS` |
| License errors (`exchange-node` or `CollabError`) | matching `LICENSE_*` code |
| Expired lease (`TASK_EXPIRED`), conversion failure, disposed service, or unhandled error | `INTERNAL_ERROR` |

`error.message` preserves the original message.
