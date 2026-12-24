/** @fileoverview Bounded Brave LLM Context API client for web-search grounding. Runs only inside the service worker (background.js).
 * @module braveSearch */
import { readBoundedResponseText } from './streamSafety.js';
import { redactProviderErrorMessage } from './runResilience.js';
import {
  MAX_NORMALIZED_SOURCES,
  MAX_QUERY_LENGTH,
  MAX_QUERY_WORDS,
  MAX_RESULT_BYTES,
  ProviderSearchError,
  combineAbortSignals,
  isValidSourceUrl,
  validateSearchQuery,
} from './searchProvider.js';
export {
  MAX_NORMALIZED_SOURCES,
  MAX_QUERY_LENGTH,
  MAX_QUERY_WORDS,
  MAX_RESULT_BYTES,
  isValidSourceUrl,
};
export const BRAVE_LLM_CONTEXT_ENDPOINT = 'https://api.search.brave.com/res/v1/llm/context';
export const BRAVE_TIMEOUT_MS = 30000;
export const DEFAULT_COUNT = 5;
export const DEFAULT_MAX_TOKENS = 2048;
export const DEFAULT_MAX_SNIPPETS = 15;
export const DEFAULT_SNIPPETS_PER_URL = 5;
export const DEFAULT_TOKENS_PER_URL = 1024;
export const Freshness = Object.freeze({ DAY: 'pd', WEEK: 'pw', MONTH: 'pm', YEAR: 'py' });
const STATUS_HTTP_ERRORS = {
  401: ['AUTH', 'Brave Search API key is invalid or expired. Update it in Options.'],
  403: ['AUTH', 'Brave Search API key is invalid or expired. Update it in Options.'],
  429: [
    'RATE_LIMIT',
    'Brave Search API rate limit or monthly quota exceeded. Check your plan or try again later.',
  ],
};
const textEncoder = new TextEncoder();
export class BraveSearchError extends ProviderSearchError {}
const SearchFailure = BraveSearchError;
export function maskApiKey(key, visible = 4) {
  if (!key) return '';
  if (key.length <= visible + 4) return `${key.slice(0, 2)}…${key.slice(-2)}`;
  return `${key.slice(0, visible)}…${key.slice(-visible)}`;
}
const parseErrorBody = (body) => (typeof body === 'string' ? JSON.parse(body) : body);
export function extractBraveErrorReason(body) {
  if (!body) return '';
  let raw = '';
  try {
    const parsed = parseErrorBody(body);
    if (parsed && typeof parsed === 'object') {
      const nested = parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
      const joinedErrors = Array.isArray(parsed.errors)
        ? parsed.errors
            .map((entry) => (typeof entry === 'string' ? entry : entry?.detail || ''))
            .filter(Boolean)
            .join('; ')
        : '';
      raw =
        parsed.reason ||
        parsed.message ||
        parsed.detail ||
        (typeof parsed.error === 'string' ? parsed.error : '') ||
        nested?.detail ||
        nested?.code ||
        joinedErrors;
    }
  } catch (_) {
    raw = body;
  }
  return redactProviderErrorMessage(raw, 300);
}
export function isPlanRestricted(body) {
  if (!body) return false;
  try {
    const parsed = parseErrorBody(body);
    if (!parsed || typeof parsed !== 'object') return false;
    const nested = parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
    return parsed.code === 'OPTION_NOT_IN_PLAN' || nested?.code === 'OPTION_NOT_IN_PLAN';
  } catch (_) {
    return false;
  }
}
function describeHttpFailure(status, body) {
  if (status === 400) {
    if (isPlanRestricted(body)) {
      return new SearchFailure(
        'Your Brave Search API plan does not include LLM Context. Use a Brave API key with LLM Context access in Options.',
        { code: 'PLAN_RESTRICTED', status, cause: body.slice(0, 1000) }
      );
    }
    const reason = extractBraveErrorReason(body);
    const suffix = reason ? ` Reason: ${reason}` : '';
    return new SearchFailure(
      `Brave Search rejected the request. Try a shorter query or check the search settings.${suffix}`,
      { code: 'BAD_REQUEST', status, cause: body.slice(0, 1000) }
    );
  }
  const rule = STATUS_HTTP_ERRORS[status];
  if (rule) return new SearchFailure(rule[1], { code: rule[0], status });
  return new SearchFailure(`Brave Search API error (HTTP ${status}).`, {
    code: 'HTTP_ERROR',
    status,
    cause: body,
  });
}
/** Execute a bounded web search against Brave's LLM Context API. */
export async function executeBraveSearch(query, apiKey, options = {}) {
  const trimmed = validateSearchQuery(query, BraveSearchError);
  if (!apiKey || typeof apiKey !== 'string') {
    throw new SearchFailure('Brave Search API key is not configured.', { code: 'NO_KEY' });
  }
  const freshness = options.freshness;
  if (freshness && !Object.values(Freshness).includes(freshness)) {
    throw new SearchFailure(`Invalid freshness value "${freshness}".`, {
      code: 'INVALID_FRESHNESS',
    });
  }
  const params = new URLSearchParams({
    q: trimmed,
    count: String(DEFAULT_COUNT),
    maximum_number_of_urls: String(DEFAULT_COUNT),
    maximum_number_of_tokens: String(DEFAULT_MAX_TOKENS),
    maximum_number_of_snippets: String(DEFAULT_MAX_SNIPPETS),
    maximum_number_of_snippets_per_url: String(DEFAULT_SNIPPETS_PER_URL),
    maximum_number_of_tokens_per_url: String(DEFAULT_TOKENS_PER_URL),
  });
  if (freshness) params.set('freshness', freshness);
  const url = `${BRAVE_LLM_CONTEXT_ENDPOINT}?${params.toString()}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), BRAVE_TIMEOUT_MS);
  const combinedSignal = options.signal
    ? combineAbortSignals(options.signal, controller.signal)
    : controller.signal;
  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'gzip',
        'X-Subscription-Token': apiKey,
      },
      signal: combinedSignal,
    });
  } catch (err) {
    if (err.name === 'AbortError' && options.signal?.aborted) {
      throw new DOMException('Web search was cancelled.', 'AbortError');
    }
    if (err.name === 'AbortError') {
      throw new SearchFailure('Web search timed out.', { code: 'TIMEOUT', cause: err });
    }
    throw new SearchFailure('Web search request failed.', { code: 'NETWORK', cause: err });
  } finally {
    clearTimeout(timeoutId);
  }
  if (!response.ok) {
    let body = '';
    try {
      body = await readBoundedResponseText(response);
    } catch (_) {
      // Keep status-based classification without a body.
    }
    throw describeHttpFailure(response.status, body);
  }
  let data;
  try {
    data = await response.json();
  } catch (err) {
    throw new SearchFailure('Web search returned an unreadable response.', {
      code: 'PARSE',
      cause: err,
    });
  }
  const grounding = data && typeof data === 'object' ? data.grounding : null;
  if (!grounding || typeof grounding !== 'object') {
    throw new SearchFailure('Web search returned an unexpected response format.', {
      code: 'PARSE',
    });
  }
  const sources = [];
  let totalBytes = 0;
  for (const entry of Array.isArray(grounding.generic) ? grounding.generic : []) {
    if (sources.length >= MAX_NORMALIZED_SOURCES) break;
    const urlValue = String(entry.url || '').trim();
    if (!isValidSourceUrl(urlValue)) continue;
    const snippets = (Array.isArray(entry.snippets) ? entry.snippets : [])
      .map((snippet) => String(snippet).trim().slice(0, 6000))
      .filter(Boolean)
      .slice(0, DEFAULT_SNIPPETS_PER_URL);
    const sourceEntry = {
      id: `src-${sources.length + 1}`,
      title: String(entry.title || '')
        .trim()
        .slice(0, 200),
      url: urlValue,
      snippets,
    };
    const entryBytes = textEncoder.encode(JSON.stringify(sourceEntry)).byteLength;
    if (totalBytes + entryBytes > MAX_RESULT_BYTES) break;
    totalBytes += entryBytes;
    sources.push(sourceEntry);
  }
  if (sources.length === 0) {
    throw new SearchFailure('Web search returned no usable sources.', { code: 'NO_RESULTS' });
  }
  return { query: trimmed, retrievedAt: new Date().toISOString(), sources };
}
