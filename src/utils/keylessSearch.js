/** @fileoverview Bounded keyless web-search client built on two fixed hosted MCP endpoints: Exa (`web_search_exa`) as the primary leg and Parallel Search (`web_search`) as the fallback leg. Neither endpoint requires an API key; an optional Exa key is forwarded as an `x-api-key` header. Runs only inside the service worker (background.js).
 * @module keylessSearch */
import { readBoundedResponseText } from './streamSafety.js';
import {
  MAX_NORMALIZED_SOURCES,
  MAX_QUERY_LENGTH,
  MAX_QUERY_WORDS,
  MAX_RESULT_BYTES,
  MAX_SNIPPET_LENGTH,
  MAX_TITLE_LENGTH,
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
  MAX_SNIPPET_LENGTH,
  MAX_TITLE_LENGTH,
  isValidSourceUrl,
};
export const EXA_MCP_ENDPOINT = 'https://mcp.exa.ai/mcp';
export const PARALLEL_MCP_ENDPOINT = 'https://search.parallel.ai/mcp';
export const EXA_TOOL_NAME = 'web_search_exa';
export const PARALLEL_TOOL_NAME = 'web_search';
export const TIMEOUT_MS = 15000;
export const MAX_RESPONSE_BYTES = 262_144;
export const NUM_RESULTS = 10;
const textEncoder = new TextEncoder();
export class KeylessSearchError extends ProviderSearchError {}
const SearchFailure = KeylessSearchError;
const cancelledError = () => new DOMException('Web search was cancelled.', 'AbortError');
const timeoutError = (cause) =>
  new SearchFailure('Web search timed out.', { code: 'TIMEOUT', cause });
function transportError(cause) {
  const rateLimited = cause.includes('429');
  return new SearchFailure(
    rateLimited ? 'Web search rate limit exceeded. Try again later.' : 'Web search request failed.',
    { code: rateLimited ? 'RATE_LIMIT' : 'HTTP_ERROR', cause: cause.slice(0, 1000) }
  );
}
function httpFailure(status, body) {
  const cause = body.slice(0, 1000);
  if (status === 429) {
    return new SearchFailure('Web search rate limit exceeded. Try again later.', {
      code: 'RATE_LIMIT',
      status,
      cause,
    });
  }
  return new SearchFailure(`Web search failed (HTTP ${status}).`, {
    code: 'HTTP_ERROR',
    status,
    cause,
  });
}
function parseMcpPayload(body) {
  try {
    if (body.trim().startsWith('{')) return JSON.parse(body);
    const lines = body
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trimStart());
    return JSON.parse(lines.join('\n'));
  } catch (_) {
    throw new SearchFailure('Web search returned an unreadable response.', { code: 'PARSE' });
  }
}
function resultContent(result) {
  if (!result || !Array.isArray(result.content)) {
    throw new SearchFailure('Web search returned an unexpected response format.', {
      code: 'PARSE',
    });
  }
  const text = result.content
    .filter((entry) => entry && entry.type === 'text' && typeof entry.text === 'string')
    .map((entry) => entry.text)
    .join('');
  if (text.length === 0) {
    throw new SearchFailure('Web search returned an unreadable response.', { code: 'PARSE' });
  }
  return text;
}
export const buildSearchObjective = (query) =>
  `Find authoritative sources that directly answer: ${query}`.slice(0, MAX_QUERY_LENGTH);
export function parseExaResultText(text) {
  if (!text || typeof text !== 'string') return [];
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n\n---\n\n')
    .map((block) => {
      let title = '';
      let url = '';
      let inSnippet = false;
      const snippets = [];
      for (const rawLine of block.split('\n')) {
        const line = rawLine.trim();
        if (!title && line.startsWith('Title:')) title = line.slice('Title:'.length).trim();
        else if (!url && line.startsWith('URL:')) url = line.slice('URL:'.length).trim();
        else if (!inSnippet && (line.startsWith('Highlights:') || line.startsWith('Text:'))) {
          inSnippet = true;
        } else if (inSnippet && line && line !== '...') snippets.push(line);
      }
      return { title, url, snippets: snippets.length ? [snippets.join(' ')] : [] };
    })
    .filter((result) => isValidSourceUrl(result.url));
}
export function parseParallelResultText(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new SearchFailure('Web search returned an unreadable response.', {
      code: 'PARSE',
      cause: err,
    });
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.results) || !data.results.length) {
    throw new SearchFailure('Web search returned an unexpected response format.', {
      code: 'PARSE',
    });
  }
  return data.results.map((result) => ({
    title: String(result?.title || '').trim(),
    url: String(result?.url || '').trim(),
    snippets: Array.isArray(result?.excerpts)
      ? result.excerpts
          .map((snippet) => String(snippet).trim().slice(0, MAX_SNIPPET_LENGTH))
          .filter((snippet) => snippet.length > 0)
      : [],
  }));
}
export async function callMcpTool({ endpoint, tool, args, apiKey, signal, timeoutMs }) {
  const headers = {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    ...(typeof apiKey === 'string' && apiKey.length > 0 ? { 'x-api-key': apiKey } : {}),
  };
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs ?? TIMEOUT_MS);
  const combinedSignal = signal
    ? combineAbortSignals(signal, controller.signal)
    : controller.signal;
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      }),
      signal: combinedSignal,
    });
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') {
      if (signal?.aborted) throw cancelledError();
      throw timeoutError(err);
    }
    throw new SearchFailure('Web search request failed.', { code: 'NETWORK', cause: err });
  }
  const readBody = async () => {
    try {
      return await Promise.race([
        readBoundedResponseText(response, MAX_RESPONSE_BYTES),
        new Promise((_, reject) => {
          const onAbort = () => reject(signal?.aborted ? cancelledError() : timeoutError());
          if (combinedSignal.aborted) onAbort();
          else combinedSignal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (err) {
      if (err instanceof SearchFailure) throw err;
      if (signal?.aborted) throw cancelledError();
      if (controller.signal.aborted) throw timeoutError(err);
      throw new SearchFailure('Web search request failed.', { code: 'NETWORK', cause: err });
    } finally {
      clearTimeout(timeoutId);
    }
  };
  if (!response.ok) {
    let body = '';
    try {
      body = await readBody();
    } catch (_) {
      // Keep the status-based classification without a body.
    }
    throw httpFailure(response.status, body);
  }
  const payload = parseMcpPayload(await readBody());
  if (payload && typeof payload === 'object' && payload.error) {
    const message =
      typeof payload.error === 'string' ? payload.error : String(payload.error.message || '');
    throw transportError(message);
  }
  const result = payload && typeof payload === 'object' ? payload.result : null;
  const contentText = resultContent(result);
  if (result.isError === true) throw transportError(contentText);
  return contentText;
}
function normalizeSources(parsed) {
  const sources = [];
  let usedBytes = 0;
  for (const candidate of parsed || []) {
    if (!candidate || typeof candidate !== 'object') continue;
    const { url, title, snippets } = candidate;
    if (sources.length >= MAX_NORMALIZED_SOURCES || !isValidSourceUrl(url)) continue;
    if (sources.some((source) => source.url === url)) continue;
    const cleanTitle = String(title || '')
      .trim()
      .slice(0, MAX_TITLE_LENGTH);
    const cleanSnippet = (Array.isArray(snippets) ? snippets.join(' ') : String(snippets || ''))
      .trim()
      .slice(0, MAX_SNIPPET_LENGTH);
    const entryBytes = textEncoder.encode(
      `${cleanTitle}${cleanSnippet}${url}${sources.length + 1}`
    ).byteLength;
    if (usedBytes + entryBytes > MAX_RESULT_BYTES) continue;
    sources.push({
      id: `src-${sources.length + 1}`,
      title: cleanTitle,
      url,
      snippets: cleanSnippet ? [cleanSnippet] : [],
    });
    usedBytes += entryBytes;
  }
  return sources;
}
export async function executeKeylessSearch(query, options = {}) {
  const { signal, exaApiKey } = options;
  const trimmed = validateSearchQuery(query, KeylessSearchError);
  const monotonicNow = () =>
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  const deadlineAt = monotonicNow() + TIMEOUT_MS;
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), TIMEOUT_MS);
  const searchSignal = combineAbortSignals(signal, deadline.signal);
  const deadlineExpired = () => deadline.signal.aborted || monotonicNow() >= deadlineAt;
  const timeout = () => {
    deadline.abort();
    return timeoutError();
  };
  const legs = [
    {
      endpoint: EXA_MCP_ENDPOINT,
      tool: EXA_TOOL_NAME,
      args: { query: trimmed, numResults: NUM_RESULTS },
      apiKey: exaApiKey,
      parse: parseExaResultText,
    },
    {
      endpoint: PARALLEL_MCP_ENDPOINT,
      tool: PARALLEL_TOOL_NAME,
      args: { objective: buildSearchObjective(trimmed), search_queries: [trimmed] },
      parse: parseParallelResultText,
    },
  ];
  const runLeg = (leg, timeoutMs) =>
    callMcpTool({ ...leg, signal: searchSignal, timeoutMs }).then((text) =>
      normalizeSources(leg.parse(text))
    );
  try {
    let legCompleted = false;
    let lastFailure = null;
    for (const leg of legs) {
      if (signal?.aborted) throw cancelledError();
      const remaining = deadlineAt - monotonicNow();
      if (deadline.signal.aborted || remaining <= 0) throw timeout();
      let sources;
      try {
        sources = await runLeg(leg, Math.ceil(remaining));
      } catch (err) {
        if (signal?.aborted) throw cancelledError();
        if (deadlineExpired() || (err instanceof SearchFailure && err.code === 'TIMEOUT')) {
          throw timeout();
        }
        if (err && err.name === 'AbortError') throw cancelledError();
        lastFailure = err;
        continue;
      }
      legCompleted = true;
      if (signal?.aborted) throw cancelledError();
      if (deadlineExpired()) throw timeout();
      if (sources && sources.length > 0) {
        return { query: trimmed, retrievedAt: new Date().toISOString(), sources };
      }
    }
    if (!legCompleted && lastFailure) {
      throw new SearchFailure('Web search providers failed.', {
        code: 'SEARCH_FAILED',
        cause: lastFailure,
      });
    }
  } finally {
    clearTimeout(deadlineTimer);
  }
  throw new SearchFailure('Web search returned no usable sources.', { code: 'NO_RESULTS' });
}
