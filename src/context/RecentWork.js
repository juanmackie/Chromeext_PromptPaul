/** @fileoverview Bounded, privacy-first local metadata for recently visited pages. Records only sanitized HTTP(S) URL, bounded title, host, and visit time; all functions are pure and take their clock explicitly.
 * @module RecentWork */
import { isSafePublicHttpUrl } from '../utils/mediaFetch.js';
import { isPageActionSensitiveOrigin } from '../utils/pageActionSitePolicies.js';
import { toEpochMs } from '../utils/timestamps.js';
export const MAX_RECENT_WORK_ENTRIES = 50;
export const RECENT_WORK_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_RECENT_WORK_TITLE_CHARS = 160;
export const MAX_RECENT_WORK_URL_CHARS = 500;
export const MAX_RECENT_WORK_QUERY_RESULTS = 8;
export const MAX_RECENT_WORK_RESULT_CHARS = 1_500;
export const MAX_RECENT_WORK_QUERIES_PER_RUN = 3;
export const MIN_RECENT_WORK_QUERY_CHARS = 2;
export const MAX_RECENT_WORK_QUERY_CHARS = 120;
const MAX_RECENT_WORK_QUERY_TOKENS = 8;
const MAX_RECENT_WORK_TOKEN_CHARS = 40;
const MAX_ENTRIES_CONSIDERED = MAX_RECENT_WORK_ENTRIES * 4;
const BLOCKED_STORE_PATHS = Object.freeze([
  { host: 'chrome.google.com', prefix: '/webstore' },
  { host: 'microsoftedge.microsoft.com', prefix: '/addons' },
]);
export function collapseText(value, maxLength) {
  return String(value ?? '')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLength);
}
export function resolveNow(now) {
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
export function sanitizeRecentWorkVisit(rawVisit, now) {
  if (!rawVisit || typeof rawVisit !== 'object' || Array.isArray(rawVisit)) return null;
  if (rawVisit.incognito === true) return null;
  if (typeof rawVisit.url !== 'string') return null;
  const rawUrl = rawVisit.url.trim();
  if (!rawUrl || rawUrl.length > 4_096) return null;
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
  const rawHost = parsed.hostname.toLowerCase().replace(/\.$/u, '');
  if (
    rawHost === 'chromewebstore.google.com' ||
    BLOCKED_STORE_PATHS.some(
      (blocked) => rawHost === blocked.host && parsed.pathname.startsWith(blocked.prefix)
    )
  ) {
    return null;
  }
  const nowMs = resolveNow(now);
  const rawVisitedAt = rawVisit.visitedAt === undefined ? nowMs : toEpochMs(rawVisit.visitedAt);
  const visitedAt = rawVisitedAt === null ? nowMs : Math.min(rawVisitedAt, nowMs);
  const host = rawHost;
  const title =
    typeof rawVisit.title === 'string'
      ? collapseText(rawVisit.title, MAX_RECENT_WORK_TITLE_CHARS) || host
      : host;
  return { url: sanitizedUrl, title, host, visitedAt };
}
function collectRecentWorkByUrl(entries, nowMs) {
  const source = Array.isArray(entries) ? entries.slice(0, MAX_ENTRIES_CONSIDERED) : [];
  const byUrl = new Map();
  for (const rawEntry of source) {
    const entry = sanitizeRecentWorkVisit(rawEntry, nowMs);
    if (!entry || nowMs - entry.visitedAt > RECENT_WORK_TTL_MS) continue;
    const existing = byUrl.get(entry.url);
    if (!existing || entry.visitedAt >= existing.visitedAt) byUrl.set(entry.url, entry);
  }
  return byUrl;
}
function finalizeRecentWork(byUrl) {
  return Array.from(byUrl.values())
    .sort((left, right) => right.visitedAt - left.visitedAt || left.url.localeCompare(right.url))
    .slice(0, MAX_RECENT_WORK_ENTRIES);
}
export function pruneRecentWork(entries, now) {
  return finalizeRecentWork(collectRecentWorkByUrl(entries, resolveNow(now)));
}
export function recordRecentWorkVisit(entries, rawVisit, now) {
  const nowMs = resolveNow(now);
  const byUrl = collectRecentWorkByUrl(entries, nowMs);
  const entry = sanitizeRecentWorkVisit(rawVisit, nowMs);
  if (entry && nowMs - entry.visitedAt <= RECENT_WORK_TTL_MS) {
    const existing = byUrl.get(entry.url);
    if (!existing || existing.visitedAt <= entry.visitedAt) byUrl.set(entry.url, entry);
  }
  return finalizeRecentWork(byUrl);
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
export function queryRecentWork(entries, rawQuery, options = {}) {
  const nowMs = resolveNow(options.now);
  const pruned = pruneRecentWork(entries, nowMs);
  const limit = Number.isFinite(options.limit)
    ? Math.min(MAX_RECENT_WORK_QUERY_RESULTS, Math.max(0, Math.floor(options.limit)))
    : MAX_RECENT_WORK_QUERY_RESULTS;
  if (limit === 0 || pruned.length === 0) return [];
  const query = collapseText(rawQuery, MAX_RECENT_WORK_QUERY_CHARS);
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
  let fitted = { ...entry, title: entry.title.slice(0, 40) };
  if (JSON.stringify([fitted]).length <= maxChars) return fitted;
  const base = JSON.stringify([{ ...fitted, url: '' }]).length;
  const availableUrlChars = Math.max(0, maxChars - base);
  fitted = { ...fitted, url: fitted.url.slice(0, availableUrlChars) };
  return JSON.stringify([fitted]).length <= maxChars ? fitted : null;
}
export function formatRecentWorkForModel(entries, options = {}) {
  const maxChars = Number.isFinite(options.maxChars)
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
    if (JSON.stringify([...bounded, plain]).length <= maxChars) {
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
