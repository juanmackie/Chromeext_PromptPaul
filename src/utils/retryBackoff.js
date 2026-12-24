/** @fileoverview Bounded retry delays for browser bridge recovery.
 * @module retryBackoff */
export function getRetryDelay(attempt, options = {}) {
  const baseMs = Math.max(0, Number(options.baseMs ?? 100));
  const maxMs = Math.max(baseMs, Number(options.maxMs ?? 1_500));
  const jitter = Math.min(1, Math.max(0, Number(options.jitter ?? 0.2)));
  const normalizedAttempt = Math.max(0, Math.floor(Number(attempt) || 0));
  const exponential = Math.min(maxMs, baseMs * 2 ** normalizedAttempt);
  const randomSource = typeof options.random === 'function' ? options.random : Math.random;
  const randomValue = Math.min(1, Math.max(0, Number(randomSource())));
  const factor = 1 - jitter + randomValue * jitter * 2;
  return Math.min(maxMs, Math.max(0, Math.round(exponential * factor)));
}
export function waitForRetry(attempt, options = {}) {
  const delay = getRetryDelay(attempt, options);
  const signal = options.signal;
  return new Promise((resolve, reject) => {
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    const finish = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    timer = setTimeout(finish, delay);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
