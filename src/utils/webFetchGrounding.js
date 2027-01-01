/** @fileoverview Bounded page-content grounding for web-search results. The caller supplies the browser-specific page reader.
 * @module webFetchGrounding */
import { isSafePublicHttpUrl } from './mediaFetch.js';
import { combineAbortSignalsWithCleanup } from './searchProvider.js';
const MAX_EXTRACTED_BYTES = 24_000;
const TRUNCATION_MARKER = '\n\n[page content truncated]';
const textEncoder = new TextEncoder();
const TRUNCATION_MARKER_BYTES = textEncoder.encode(TRUNCATION_MARKER).byteLength;
export function clampText(text, maxBytes) {
  const value = String(text || '').trim();
  if (!value || maxBytes <= 0) return { text: '', truncated: false };
  // Every UTF-16 code unit costs at least one UTF-8 byte, so a value longer than
  // maxBytes cannot fit and any fitting prefix stays within value.slice(0, maxBytes).
  if (value.length <= maxBytes && textEncoder.encode(value).byteLength <= maxBytes)
    return { text: value, truncated: false };
  if (TRUNCATION_MARKER_BYTES >= maxBytes) return { text: '', truncated: true };
  const limit = maxBytes - TRUNCATION_MARKER_BYTES;
  const bounded = value.length > maxBytes ? value.slice(0, maxBytes) : value;
  let low = 0;
  let high = bounded.length;
  let best = '';
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = bounded.slice(0, middle);
    if (textEncoder.encode(candidate).byteLength <= limit) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return { text: best.trimEnd() + TRUNCATION_MARKER, truncated: true };
}
const abortError = () => new DOMException('The run was aborted.', 'AbortError');
function readPageWithTimeout(readPage, url, signal) {
  const pageController = new AbortController();
  const pageTimeout = setTimeout(() => pageController.abort(), 15_000);
  const { signal: combinedSignal, cleanup } = combineAbortSignalsWithCleanup(
    signal,
    pageController.signal
  );
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () =>
      reject(
        signal?.aborted ? abortError() : new DOMException('Page read timed out.', 'TimeoutError')
      );
    if (combinedSignal.aborted) onAbort();
    else combinedSignal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([readPage(url, { signal: combinedSignal }), aborted]).finally(() => {
    clearTimeout(pageTimeout);
    combinedSignal.removeEventListener('abort', onAbort);
    cleanup();
  });
}
export async function extractGroundingPages(sources, readPage, options = {}) {
  if (!Array.isArray(sources) || typeof readPage !== 'function') {
    return { pages: [], outcomes: [] };
  }
  if (options.signal?.aborted) throw abortError();
  const maxBytes = Math.min(
    MAX_EXTRACTED_BYTES,
    Math.max(
      0,
      Number.isFinite(options.maxBytes) ? Math.floor(options.maxBytes) : MAX_EXTRACTED_BYTES
    )
  );
  const seen = new Set();
  const candidates = [];
  for (const source of sources) {
    const url = String(source?.url || '').trim();
    if (!isSafePublicHttpUrl(url) || seen.has(url)) continue;
    seen.add(url);
    candidates.push({ source, url });
    if (candidates.length >= 5) break;
  }
  const overallController = new AbortController();
  const overallTimeout = setTimeout(() => overallController.abort(), 45_000);
  const onRunAbort = () => overallController.abort();
  options.signal?.addEventListener('abort', onRunAbort);
  const pages = [];
  const outcomes = [];
  let usedBytes = 0;
  try {
    for (const { source, url } of candidates) {
      if (pages.length >= 3) break;
      if (options.signal?.aborted) throw abortError();
      if (overallController.signal.aborted) {
        outcomes.push({ url, status: 'timeout' });
        break;
      }
      let page;
      try {
        page = await readPageWithTimeout(readPage, url, overallController.signal);
      } catch (err) {
        if (options.signal?.aborted) throw abortError();
        if (overallController.signal.aborted) {
          outcomes.push({ url, status: 'timeout' });
          break;
        }
        if (err?.name === 'AbortError') throw err;
        outcomes.push({ url, status: 'failed', error: err?.message });
        continue;
      }
      if (options.signal?.aborted) throw abortError();
      const content = String(page?.content || '').trim();
      const finalUrl = isSafePublicHttpUrl(page?.url) ? String(page.url).trim() : url;
      if (!content) {
        outcomes.push({ url, status: 'empty' });
        continue;
      }
      const remainingBytes = maxBytes - usedBytes;
      if (remainingBytes <= 0) {
        outcomes.push({ url, status: 'budget_exhausted' });
        continue;
      }
      const { text: markdown, truncated } = clampText(content, Math.min(8_000, remainingBytes));
      if (!markdown) {
        outcomes.push({ url, status: 'budget_exhausted' });
        continue;
      }
      pages.push({
        id: String(source?.id || url).slice(0, 80),
        title: String(page?.title || source?.title || '').slice(0, 200),
        url: finalUrl.slice(0, 2048),
        markdown,
        chars: markdown.length,
        truncated,
      });
      usedBytes += textEncoder.encode(markdown).byteLength;
      outcomes.push({ url, status: 'success' });
    }
  } finally {
    clearTimeout(overallTimeout);
    options.signal?.removeEventListener('abort', onRunAbort);
  }
  return { pages, outcomes };
}
