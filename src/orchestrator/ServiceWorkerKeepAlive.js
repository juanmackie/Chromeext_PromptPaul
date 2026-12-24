/** @fileoverview Keep the extension worker alive during an executing run. @module ServiceWorkerKeepAlive */
export async function withServiceWorkerKeepAlive(operation) {
  const runtime = globalThis.chrome?.runtime;
  const timer =
    typeof runtime?.getPlatformInfo === 'function'
      ? setInterval(async () => {
          try {
            await runtime.getPlatformInfo();
          } catch (_) {
            /* ignore */
          }
        }, 20_000)
      : null;
  try {
    return await operation();
  } finally {
    if (timer !== null) clearInterval(timer);
  }
}
