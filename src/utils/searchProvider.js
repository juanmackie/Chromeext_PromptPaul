/** @fileoverview Shared bounded-search primitives: query validation, source URL checks, provider error base class, and abort-signal combining.
 * @module searchProvider */
export const MAX_QUERY_LENGTH = 400;
export const MAX_QUERY_WORDS = 50;
export const MAX_NORMALIZED_SOURCES = 10;
export const MAX_RESULT_BYTES = 50_000;
export const MAX_TITLE_LENGTH = 200;
export const MAX_SNIPPET_LENGTH = 2_000;
export class ProviderSearchError extends Error {
  constructor(userMessage, options = {}) {
    super(userMessage);
    this.name = new.target.name;
    this.userMessage = userMessage;
    this.code = options.code || 'UNKNOWN';
    this.status = options.status || null;
    this.cause = options.cause;
  }
}
export function isValidSourceUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
export function validateSearchQuery(query, ErrorType) {
  if (!query || typeof query !== 'string') {
    throw new ErrorType('Search query is required.', { code: 'INVALID_QUERY' });
  }
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    throw new ErrorType('Search query is empty.', { code: 'INVALID_QUERY' });
  }
  if (trimmed.length > MAX_QUERY_LENGTH) {
    throw new ErrorType(`Search query exceeds ${MAX_QUERY_LENGTH} characters.`, {
      code: 'INVALID_QUERY',
    });
  }
  if (trimmed.split(/\s+/).length > MAX_QUERY_WORDS) {
    throw new ErrorType(`Search query exceeds ${MAX_QUERY_WORDS} words.`, {
      code: 'INVALID_QUERY',
    });
  }
  return trimmed;
}
export function combineAbortSignalsWithCleanup(first, second) {
  const controller = new AbortController();
  const cleanup = () => {
    first?.removeEventListener('abort', onAbort);
    second?.removeEventListener('abort', onAbort);
  };
  const onAbort = () => {
    cleanup();
    if (!controller.signal.aborted) controller.abort(first?.reason || second?.reason);
  };
  if (first?.aborted || second?.aborted) onAbort();
  else {
    first?.addEventListener('abort', onAbort, { once: true });
    second?.addEventListener('abort', onAbort, { once: true });
  }
  return { signal: controller.signal, cleanup };
}
export const combineAbortSignals = (first, second) =>
  combineAbortSignalsWithCleanup(first, second).signal;
