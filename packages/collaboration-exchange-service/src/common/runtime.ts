import type { ILogger } from "@univerjs-pro/collaboration-service";

export const CONSOLE_LOGGER: ILogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (message, fields) => console.warn(message, fields ?? {}),
  error: (message, fields) => console.error(message, fields ?? {}),
};

// Waits for `work` to settle, bounded by `timeoutMs` when provided.
export async function waitWithTimeout(work: Promise<unknown>, timeoutMs?: number): Promise<void> {
  if (timeoutMs === undefined) {
    await work;
    return;
  }
  if (timeoutMs <= 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
