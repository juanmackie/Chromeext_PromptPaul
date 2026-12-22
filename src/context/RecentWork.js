/**
 * @fileoverview Bounded, privacy-first local metadata for recently visited pages.
 *
 * Records only sanitized HTTP(S) address, bounded title, host, and visit time.
 * Query strings, fragments, credentials, page text, private/loopback hosts,
 * sensitive origins, and store pages never enter an entry. All functions here
 * are pure and take their clock explicitly so tests need no browser runtime.
 *
 * @module RecentWork
 */

import { isSafePublicHttpUrl } from '../utils/mediaFetch.js';
import { isPageActionSensitiveOrigin } from '../utils/pageActionSitePolicies.js';

export const MAX_RECENT_WORK_ENTRIES = 50;
export const RECENT_WORK_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_RECENT_WORK_TITLE_CHARS = 160;
export const MAX_RECENT_WORK_URL_CHARS = 500;
export const MAX_RECENT_WORK_QUERY_RESULTS = 8;
export const MAX_RECENT_WORK_RESULT_CHARS = 1_500;
export const MAX_RECENT_WORK_QUERIES_PER_RUN = 3;
export const MIN_RECENT_WORK_QUERY_CHARS = 2;
export const MAX_RECENT_WORK_QUERY_CHARS = 120;
export const MAX_RECENT_WORK_QUERY_TOKENS = 8;
export const MAX_RECENT_WORK_TOKEN_CHARS = 40;

const MAX_RAW_URL_CHARS = 4_096;
const MAX_ENTRIES_CONSIDERED = MAX_RECENT_WORK_ENTRIES * 4;
const CONTROL_CHARS = /\p{Cc}+/gu;
const WHITESPACE_RUN = /\s+/gu;
const BLOCKED_STORE_PATHS = Object.freeze([
  { host: 'chrome.google.com', prefix: '/webstore' },
  { host: 'microsoftedge.microsoft.com', prefix: '/addons' },
]);

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function resolveNow(now) {
  let value = now;
  if (typeof now === 'function') {
    try {
      value = now();
    } catch (_) {
      value = null;
    }
  }
  const parsed = toEpochMs(value);
  return parsed === null ? Date.now() : parsed;
}

function sanitizeTitle(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const title = value
    .replace(CONTROL_CHARS, ' ')
    .replace(WHITESPACE_RUN, ' ')
    .trim()
    .slice(0, MAX_RECENT_WORK_TITLE_CHARS);
  return title || fallback;
}

function isBlockedStorePage(parsedUrl) {
  const host = parsedUrl.hostname.toLowerCase().replace(/\.$/u, '');
  if (host === 'chromewebstore.google.com') return true;
  return BLOCKED_STORE_PATHS.some(
    (blocked) => host === blocked.host && parsedUrl.pathname.startsWith(blocked.prefix)
  );
}

/**
 * Validate and sanitize one raw visit into a bounded recent-work entry.
 * Addresses are reduced to origin plus pathname; non-HTTP(S), credential,
 * private/loopback/metadata, sensitive-origin, browser-internal, store, and
 * incognito visits are rejected.
 * @param {unknown} rawVisit - Candidate visit ({ url, title?, visitedAt?, incognito? }).
 * @param {number|string|Date} [now] - Clock value used for missing timestamps.
 * @returns {{url: string, title: string, host: string, visitedAt: number}|null}
 */
export function sanitizeRecentWorkVisit(rawVisit, now) {
  if (!rawVisit || typeof rawVisit !== 'object' || Array.isArray(rawVisit)) return null;
  if (rawVisit.incognito === true) return null;
  if (typeof rawVisit.url !== 'string') return null;

  const rawUrl = rawVisit.url.trim();
  if (!rawUrl || rawUrl.length > MAX_RAW_URL_CHARS) return null;

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;

  const sanitizedUrl = `${parsed.origin}${parsed.pathname}`;
  if (sanitizedUrl.length > MAX_RECENT_WORK_URL_CHARS) return null;
  if (!isSafePublicHttpUrl(sanitizedUrl)) return null;
  if (isPageActionSensitiveOrigin(sanitizedUrl)) return null;
  if (isBlockedStorePage(parsed)) return null;

  const nowMs = resolveNow(now);
  const rawVisitedAt = rawVisit.visitedAt === undefined ? nowMs : toEpochMs(rawVisit.visitedAt);
  const visitedAt = rawVisitedAt === null ? nowMs : Math.min(rawVisitedAt, nowMs);
  const host = parsed.hostname.toLowerCase().replace(/\.$/u, '') || parsed.hostname.toLowerCase();
  const title = sanitizeTitle(rawVisit.title, host);

  return { url: sanitizedUrl, title, host, visitedAt };
}

/**
 * Drop invalid, expired, and duplicate entries, sort newest first, and cap the
 * list. Safe for corrupted or tampered storage values.
 * @param {unknown} entries - Candidate entries.
 * @param {number|string|Date} [now] - Current clock value.
 * @returns {Array<{url: string, title: string, host: string, visitedAt: number}>}
 */
export function pruneRecentWork(entries, now) {
  const nowMs = resolveNow(now);
  const source = Array.isArray(entries) ? entries.slice(0, MAX_ENTRIES_CONSIDERED) : [];
  const byUrl = new Map();

  for (const rawEntry of source) {
    const entry = sanitizeRecentWorkVisit(rawEntry, nowMs);
    if (!entry) continue;
    if (nowMs - entry.visitedAt > RECENT_WORK_TTL_MS) continue;
    const existing = byUrl.get(entry.url);
    if (!existing || entry.visitedAt >= existing.visitedAt) byUrl.set(entry.url, entry);
  }

  return Array.from(byUrl.values())
    .sort((left, right) => right.visitedAt - left.visitedAt || left.url.localeCompare(right.url))
    .slice(0, MAX_RECENT_WORK_ENTRIES);
}

/**
 * Record one visit: deduplicate by sanitized URL, keep the newest visit, prune
 * expired entries, and enforce the entry cap.
 * @param {unknown} entries - Existing entries.
 * @param {unknown} rawVisit - Candidate visit.
 * @param {number|string|Date} [now] - Current clock value.
 * @returns {Array<{url: string, title: string, host: string, visitedAt: number}>}
 */
export function recordRecentWorkVisit(entries, rawVisit, now) {
  const nowMs = resolveNow(now);
  const base = pruneRecentWork(entries, nowMs);
  const entry = sanitizeRecentWorkVisit(rawVisit, nowMs);
  if (!entry || nowMs - entry.visitedAt > RECENT_WORK_TTL_MS) return base;

  const existing = base.find((candidate) => candidate.url === entry.url);
  if (existing && existing.visitedAt > entry.visitedAt) return base;

  return pruneRecentWork(
    [entry, ...base.filter((candidate) => candidate.url !== entry.url)],
    nowMs
  );
}

function normalizeQuery(rawQuery) {
  return String(rawQuery ?? '')
    .replace(CONTROL_CHARS, ' ')
    .replace(WHITESPACE_RUN, ' ')
    .trim()
    .slice(0, MAX_RECENT_WORK_QUERY_CHARS);
}

function tokenizeQuery(query) {
  const tokens = [];
  const seen = new Set();
  for (const part of query.toLowerCase().split(' ')) {
    const token = part.slice(0, MAX_RECENT_WORK_TOKEN_CHARS);
    if (token.length < MIN_RECENT_WORK_QUERY_CHARS || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
    if (tokens.length >= MAX_RECENT_WORK_QUERY_TOKENS) break;
  }
  return tokens;
}

function resolveResultLimit(limit) {
  if (!Number.isFinite(limit)) return MAX_RECENT_WORK_QUERY_RESULTS;
  return Math.min(MAX_RECENT_WORK_QUERY_RESULTS, Math.max(0, Math.floor(limit)));
}

function scoreEntry(entry, tokens) {
  const title = entry.title.toLowerCase();
  const host = entry.host.toLowerCase();
  const url = entry.url.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    let matched = false;
    if (title.includes(token)) {
      score += 6;
      matched = true;
    }
    if (host.includes(token)) {
      score += 4;
      matched = true;
    }
    if (url.includes(token)) {
      score += 2;
      matched = true;
    }
    if (!matched) return 0;
  }
  return score;
}

/**
 * Find recent pages matching all whitespace-separated query tokens across
 * title, host, and URL. Matching is case-insensitive. Results are ranked by
 * relevance and then recency; an empty query returns the most recent entries.
 * @param {unknown} entries - Stored entries.
 * @param {unknown} rawQuery - Free-text query.
 * @param {{now?: number|string|Date, limit?: number}} [options]
 * @returns {Array<{url: string, title: string, host: string, visitedAt: number}>}
 */
export function queryRecentWork(entries, rawQuery, options = {}) {
  const nowMs = resolveNow(options?.now);
  const pruned = pruneRecentWork(entries, nowMs);
  const limit = resolveResultLimit(options?.limit);
  if (limit === 0 || pruned.length === 0) return [];

  const query = normalizeQuery(rawQuery);
  if (!query) return pruned.slice(0, limit).map((entry) => ({ ...entry }));
  if (query.length < MIN_RECENT_WORK_QUERY_CHARS) return [];

  const tokens = tokenizeQuery(query);
  if (!tokens.length) return [];

  return pruned
    .map((entry) => ({ entry, score: scoreEntry(entry, tokens) }))
    .filter((candidate) => candidate.score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.entry.visitedAt - left.entry.visitedAt ||
        left.entry.url.localeCompare(right.entry.url)
    )
    .slice(0, limit)
    .map((candidate) => ({ ...candidate.entry }));
}

function fitEntryForBudget(entry, maxChars) {
  if (JSON.stringify([entry]).length <= maxChars) return entry;
  const title = entry.title.slice(0, 40);
  let fitted = { ...entry, title };
  if (JSON.stringify([fitted]).length <= maxChars) return fitted;
  const base = JSON.stringify([{ ...fitted, url: '' }]).length;
  const availableUrlChars = Math.max(0, maxChars - base);
  fitted = { ...fitted, url: fitted.url.slice(0, availableUrlChars) };
  return JSON.stringify([fitted]).length <= maxChars ? fitted : null;
}

/**
 * Bound results for a model tool response: keep only the public entry fields
 * and stop adding entries once the serialized result would exceed the cap.
 * @param {unknown} entries - Candidate entries.
 * @param {{maxChars?: number, now?: number|string|Date}} [options]
 * @returns {{entries: Array<{url: string, title: string, host: string, visitedAt: number}>, truncated: boolean}}
 */
export function formatRecentWorkForModel(entries, options = {}) {
  const maxChars = Number.isFinite(options?.maxChars)
    ? Math.max(120, Math.floor(options.maxChars))
    : MAX_RECENT_WORK_RESULT_CHARS;
  const source = Array.isArray(entries) ? entries : [];
  const bounded = [];
  let truncated = source.length > MAX_RECENT_WORK_QUERY_RESULTS;

  for (const rawEntry of source.slice(0, MAX_RECENT_WORK_QUERY_RESULTS)) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const timestampNow = toEpochMs(rawEntry.visitedAt);
    const sanitized = sanitizeRecentWorkVisit(rawEntry, timestampNow ?? Date.now());
    if (!sanitized) continue;
    const plain = {
      title: sanitized.title,
      url: sanitized.url,
      host: sanitized.host,
      visitedAt: sanitized.visitedAt,
    };
    const candidate = [...bounded, plain];
    if (JSON.stringify(candidate).length <= maxChars) {
      bounded.push(plain);
      continue;
    }
    truncated = true;
    if (bounded.length === 0) {
      const fitted = fitEntryForBudget(plain, maxChars);
      if (fitted) bounded.push(fitted);
    }
    break;
  }

  return { entries: bounded, truncated };
}
