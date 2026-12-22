/**
 * @fileoverview Bounds, sanitization, and validation for user-visible saved
 * memory. Entries are small, explicit, editable facts or preferences; secrets,
 * dumps, and URL-only content are refused instead of stored or truncated.
 * @module utils/memoryEntries
 */

import { hashString } from '../utils/ids.js';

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

function failure(error, message) {
  return { ok: false, error, message };
}

/**
 * Collapse whitespace, strip control characters, and trim. Does not truncate.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeMemoryText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS, ' ').replace(/\s+/gu, ' ').trim();
}

/**
 * Case-insensitive normalized text used to detect duplicate entries.
 * @param {unknown} value
 * @returns {string}
 */
export function memoryDedupeKey(value) {
  return normalizeMemoryText(value).toLowerCase();
}

function containsSecretShape(text) {
  if (SECRET_PATTERNS.some((pattern) => pattern.test(text))) return true;
  return WEAK_SECRET_PATTERN.test(text) && CODE_VALUE_PATTERN.test(text);
}

function isMostlyUrlOrDump(raw, text) {
  const urls = text.match(URL_PATTERN) || [];
  if (urls.length >= 2) return true;
  if (urls.length === 1 && urls[0].length / Math.max(1, text.length) >= 0.5) return true;
  const lineBreaks = (String(raw).match(/\r?\n/gu) || []).length;
  if (lineBreaks >= 3) return true;
  if (text.length >= 80) {
    const symbols = (text.match(/[^\p{L}\p{N}\s]/gu) || []).length;
    if (symbols / text.length > 0.4) return true;
  }
  return false;
}

/**
 * Validate one memory text candidate.
 * @param {unknown} raw
 * @param {{maxChars?: number}} [options]
 * @returns {{ok: true, text: string}|{ok: false, error: string, message: string}}
 */
export function validateMemoryText(raw, options = {}) {
  const maxChars =
    Number.isFinite(Number(options.maxChars)) && Number(options.maxChars) > 0
      ? Math.floor(Number(options.maxChars))
      : MEMORY_CAPS.maxTextChars;
  if (typeof raw !== 'string') {
    return failure('MEMORY_INVALID', 'Enter a fact or preference as text.');
  }
  if (raw.length > 10_000) {
    return failure(
      'MEMORY_TOO_LONG',
      `Saved memory entries must be ${maxChars} characters or fewer.`
    );
  }
  const text = normalizeMemoryText(raw);
  if (!text) {
    return failure('MEMORY_EMPTY', 'Enter a fact or preference to save.');
  }
  if (text.length > maxChars) {
    return failure(
      'MEMORY_TOO_LONG',
      `Saved memory entries must be ${maxChars} characters or fewer.`
    );
  }
  if (containsSecretShape(text)) {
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

/**
 * Normalize a stored or imported memory identifier.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeMemoryId(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(CONTROL_CHARS, '').trim();
  if (!cleaned || cleaned.length > MEMORY_CAPS.maxIdChars) return '';
  return ID_PATTERN.test(cleaned) ? cleaned : '';
}

/**
 * Normalize a stored or imported timestamp to an ISO string.
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function normalizeMemoryTimestamp(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MEMORY_CAPS.maxTimestampChars) return fallback;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return new Date(parsed).toISOString();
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

/**
 * Read stored memory entries defensively. Invalid or secret-shaped records are
 * skipped so corrupted storage can never inject disallowed content.
 * @param {unknown} raw
 * @returns {Array<{id: string, text: string, createdAt: string, updatedAt: string}>}
 */
export function normalizeStoredMemoryEntries(raw) {
  return normalizeEntryList(raw, new Date(0).toISOString());
}

/**
 * Validate and bound imported backup memory entries.
 * @param {unknown} raw
 * @returns {{valid: true, value: Array<object>}|{valid: false, error: string}}
 */
export function normalizeMemoryEntriesForBackup(raw) {
  if (!Array.isArray(raw)) {
    return { valid: false, error: 'Saved memory must be an array.' };
  }
  if (raw.length > MEMORY_CAPS.maxEntries) {
    return {
      valid: false,
      error: `Saved memory must contain at most ${MEMORY_CAPS.maxEntries} entries.`,
    };
  }
  return { valid: true, value: normalizeEntryList(raw, new Date().toISOString()) };
}
