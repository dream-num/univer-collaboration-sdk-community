import type { Disposable } from "@univerjs-pro/collaboration-service";
import type { ExchangeContext, ExchangeSnapshot, ExportRequest, ImportRequest } from "./types.js";

/**
 * Context passed to `"import"` middleware after input validation and source ownership checks,
 * before a task is created. `request` is frozen and read-only.
 * @public
 */
export type ImportMiddlewareContext = ExchangeContext<ImportRequest>;

/**
 * Context passed to `"export"` middleware after input validation, before a task is created.
 * `request` is frozen and read-only.
 * @public
 */
export interface ExportMiddlewareContext extends ExchangeContext<ExportRequest> {
  /** Decoded read-only client snapshot; present only for `jsonID` exports. */
  readonly snapshot?: ExchangeSnapshot;
}

/** Advances execution to the next middleware in the same action chain. @public */
export type ExchangeMiddlewareNext = () => Promise<void>;

/**
 * Interceptor registered via `UniverExchangeService.use`. Call `next()` to proceed or throw to
 * reject the request before any task is created. Runs once per request and is never retried.
 * @public
 */
export type ExchangeMiddleware<TContext> = (
  context: TContext,
  next: ExchangeMiddlewareNext
) => void | Promise<void>;

/** Independent lifecycle actions that accept Exchange middleware. @public */
export type ExchangeMiddlewareAction = "import" | "export";

/** Maps each Exchange middleware action to its typed handler signature. @public */
export interface ExchangeMiddlewareMap {
  readonly import: ExchangeMiddleware<ImportMiddlewareContext>;
  readonly export: ExchangeMiddleware<ExportMiddlewareContext>;
}

type InternalMiddleware = ExchangeMiddleware<unknown>;

// One independent middleware chain per action; next() only advances within the same action.
export class ExchangeMiddlewareRegistry {
  private readonly _middlewares = new Map<ExchangeMiddlewareAction, InternalMiddleware[]>();

  use<K extends ExchangeMiddlewareAction>(action: K, middleware: ExchangeMiddlewareMap[K]): Disposable {
    const list = this._middlewares.get(action) ?? [];
    const internal = middleware as InternalMiddleware;
    list.push(internal);
    this._middlewares.set(action, list);
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        const index = list.indexOf(internal);
        if (index >= 0) list.splice(index, 1);
      },
    };
  }

  async run<TContext>(action: ExchangeMiddlewareAction, context: TContext): Promise<void> {
    const chain = [...(this._middlewares.get(action) ?? [])];
    const dispatch = async (index: number): Promise<void> => {
      const middleware = chain[index];
      if (!middleware) return;
      let called = false;
      let downstream: Promise<void> | undefined;
      const next = () => {
        if (called) {
          throw new Error(`Middleware for action ${action} called next() more than once`);
        }
        called = true;
        downstream = dispatch(index + 1);
        return downstream;
      };
      try {
        await middleware(context, next);
      } catch (error) {
        if (downstream) await downstream.catch(() => undefined);
        throw error;
      }
      if (!called) {
        throw new Error(`Middleware for action ${action} completed without calling next()`);
      }
      await downstream;
    };
    await dispatch(0);
  }

  clear(): void {
    this._middlewares.clear();
  }
}
