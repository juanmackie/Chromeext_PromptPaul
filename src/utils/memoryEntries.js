/** @fileoverview Bounds, sanitization, and validation for user-visible saved memory. Entries are small, explicit facts or preferences; secrets, dumps, and URL-only content are refused instead of stored or truncated.
 * @module utils */
import { hashString } from './ids.js';
export const MEMORY_ENTRIES_KEY = 'memoryEntries';
export const MEMORY_ENABLED_KEY = 'memoryEnabled';
export const MEMORY_CAPS = Object.freeze({
  maxEntries: 40,
  maxTextChars: 280,
  maxToolTextChars: 240,
  maxIdChars: 64,
  maxTimestampChars: 40,
  maxSelectedEntries: 6,
  maxSelectedChars: 900,
});
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/gu; // eslint-disable-line no-control-regex
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{12,}\b/,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{10,}=*/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\b[a-fA-F0-9]{32,}\b/,
  /\b(?:password|passwords|passwd|passcode|pwd)\b/i,
  /\b(?:api|access|refresh|auth|secret|private|client)[ _-]?(?:key|token|secret)\b/i,
  /\b(?:recovery|backup)[ _-]?codes?\b/i,
  /\b(?:seed|mnemonic)[ _-]?phrase\b/i,
  /\b(?:cvv|cvc|security[ _-]?code)\b/i,
  /\b(?:card|credit|debit)[ _-]?(?:number|no\.?|#|details)\b/i,
  /\b(?:bank[ _-]?account|account[ _-]?(?:number|no\.?|#)|routing[ _-]?(?:number|no\.?|#))\b/i,
  /\b(?:ssn|social[ _-]?security)\b/i,
  /\b\d{3}-\d{2}-\d{4}\b/,
  /\b(?:\d[ -]?){12,18}\d\b/,
  /\b\d{8,19}\b/,
];
const WEAK_SECRET_PATTERN =
  /\b(?:2fa|two[ _-]?factor|mfa|otp|one[ _-]?time(?:[ _-]?(?:code|pin|password))?|verification[ _-]?code|auth(?:entication)?[ _-]?code|pin)\b/i;
const CODE_VALUE_PATTERN = /\d{3,}|[:=]|\b(?:code|pin)\b\s+[A-Za-z0-9-]{4,}/i;
const URL_PATTERN = /https?:\/\/\S+/gi;
const ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const failure = (error, message) => ({ ok: false, error, message });
function normalizeMemoryText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS, ' ').replace(/\s+/gu, ' ').trim();
}
export const memoryDedupeKey = (value) => normalizeMemoryText(value).toLowerCase();
function isMostlyUrlOrDump(raw, text) {
  const urls = text.match(URL_PATTERN) || [];
  if (urls.length >= 2 || (urls.length === 1 && urls[0].length / Math.max(1, text.length) >= 0.5)) {
    return true;
  }
  if ((raw.match(/\r?\n/gu) || []).length >= 3) return true;
  if (text.length >= 80) {
    return (text.match(/[^\p{L}\p{N}\s]/gu) || []).length / text.length > 0.4;
  }
  return false;
}
export function validateMemoryText(raw, options = {}) {
  const rawMax = Number(options.maxChars);
  const maxChars =
    Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : MEMORY_CAPS.maxTextChars;
  if (typeof raw !== 'string') {
    return failure('MEMORY_INVALID', 'Enter a fact or preference as text.');
  }
  const tooLong = failure(
    'MEMORY_TOO_LONG',
    `Saved memory entries must be ${maxChars} characters or fewer.`
  );
  if (raw.length > 10_000) return tooLong;
  const text = normalizeMemoryText(raw);
  if (!text) return failure('MEMORY_EMPTY', 'Enter a fact or preference to save.');
  if (text.length > maxChars) return tooLong;
  if (
    SECRET_PATTERNS.some((pattern) => pattern.test(text)) ||
    (WEAK_SECRET_PATTERN.test(text) && CODE_VALUE_PATTERN.test(text))
  ) {
    return failure(
      'MEMORY_SENSITIVE',
      'That looks like a secret, credential, code, or sensitive number and was not saved.'
    );
  }
  if (isMostlyUrlOrDump(raw, text)) {
    return failure(
      'MEMORY_UNSUPPORTED_CONTENT',
      'Save one concise fact or preference, not a URL or pasted dump.'
    );
  }
  return { ok: true, text };
}
export function normalizeMemoryId(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(CONTROL_CHARS, '').trim();
  if (!cleaned || cleaned.length > MEMORY_CAPS.maxIdChars) return '';
  return ID_PATTERN.test(cleaned) ? cleaned : '';
}
export function normalizeMemoryTimestamp(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MEMORY_CAPS.maxTimestampChars) return fallback;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}
function normalizeEntryCandidate(raw, fallbackTimestamp) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const validation = validateMemoryText(raw.text);
  if (!validation.ok) return null;
  const createdAt =
    normalizeMemoryTimestamp(raw.createdAt, '') ||
    normalizeMemoryTimestamp(raw.updatedAt, '') ||
    fallbackTimestamp;
  const updatedAt = normalizeMemoryTimestamp(raw.updatedAt, createdAt);
  const id =
    normalizeMemoryId(raw.id) ||
    `mem_${hashString(`${validation.text}\n${createdAt}`).slice(0, 32)}`;
  return { id, text: validation.text, createdAt, updatedAt };
}
function normalizeEntryList(raw, fallbackTimestamp) {
  if (!Array.isArray(raw)) return [];
  const entries = [];
  const seenIds = new Set();
  const seenText = new Set();
  for (const item of raw) {
    if (entries.length >= MEMORY_CAPS.maxEntries) break;
    const entry = normalizeEntryCandidate(item, fallbackTimestamp);
    if (!entry) continue;
    const textKey = memoryDedupeKey(entry.text);
    if (seenText.has(textKey)) continue;
    let id = entry.id;
    if (seenIds.has(id)) {
      id = `mem_${hashString(`${id}\n${entry.text}\n${entry.createdAt}`).slice(0, 32)}`;
    }
    seenIds.add(id);
    seenText.add(textKey);
    entries.push({ ...entry, id });
  }
  return entries;
}
const STORED_EPOCH = new Date(0).toISOString();
let storedMemoryNormalizationCache = null;
export function invalidateStoredMemoryEntriesCache() {
  storedMemoryNormalizationCache = null;
}
function matchesNormalizedEntries(raw, normalized) {
  if (!Array.isArray(raw) || raw.length !== normalized.length) return false;
  for (let index = 0; index < normalized.length; index += 1) {
    const candidate = raw[index];
    const entry = normalized[index];
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
    if (
      candidate.id !== entry.id ||
      candidate.text !== entry.text ||
      candidate.createdAt !== entry.createdAt ||
      candidate.updatedAt !== entry.updatedAt
    ) {
      return false;
    }
  }
  return true;
}
function freezeNormalizedEntries(entries) {
  for (const entry of entries) Object.freeze(entry);
  return Object.freeze(entries);
}
export function normalizeStoredMemoryEntries(raw) {
  const cached = storedMemoryNormalizationCache;
  if (cached) {
    if (raw === cached || matchesNormalizedEntries(raw, cached)) return cached;
  }
  const normalized = freezeNormalizedEntries(normalizeEntryList(raw, STORED_EPOCH));
  storedMemoryNormalizationCache = normalized;
  return normalized;
}
export function normalizeMemoryEntriesForBackup(raw) {
  if (!Array.isArray(raw)) return { valid: false, error: 'Saved memory must be an array.' };
  if (raw.length > MEMORY_CAPS.maxEntries) {
    return {
      valid: false,
      error: `Saved memory must contain at most ${MEMORY_CAPS.maxEntries} entries.`,
    };
  }
  return { valid: true, value: normalizeEntryList(raw, new Date().toISOString()) };
}
