/** @fileoverview Session storage keys and single-run readers for run journal snapshots. @module runJournalStorage */
export const RUN_JOURNAL_STORAGE_KEY = 'promptPaulRunJournalsV2';
export const RUN_JOURNAL_INDEX_KEY = 'promptPaulRunJournalsV2Index';
export const LEGACY_RUN_JOURNAL_STORAGE_KEY = 'promptPaulRunJournalsV1';
export const RUN_JOURNAL_CLEANUP_KEY = 'promptPaulRunJournalsV2Cleanup';
export const RUN_JOURNAL_CLEANUP_MAX_KEYS = 24;
const RUN_JOURNAL_RUN_ID_MAX_CHARS = 200;
const isJournalObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/**
 * Normalizes a run id before using it in a session storage key.
 * @param {*} runId Raw run identifier.
 * @returns {string} Bounded run id, or an empty string when invalid.
 */
export function normalizeRunJournalRunId(runId) {
  if (typeof runId !== 'string' && typeof runId !== 'number') return '';
  const id = String(runId).trim();
  return id && id.length <= RUN_JOURNAL_RUN_ID_MAX_CHARS ? id : '';
}
/**
 * Builds the session storage key that holds one run journal snapshot.
 * @param {*} runId Run identifier.
 * @param {string} [baseKey] Journal storage prefix.
 * @returns {string} Per-run storage key, or an empty string when the run id is invalid.
 */
export function getRunJournalKey(runId, baseKey = RUN_JOURNAL_STORAGE_KEY) {
  const id = normalizeRunJournalRunId(runId);
  return id ? `${baseKey}:${id}` : '';
}
/**
 * Reads one stored run journal from its per-run key, falling back to the legacy map.
 * @param {object} storage Chrome storage area with an async `get(keys)` method.
 * @param {*} runId Run identifier to read.
 * @param {{ baseKey?: string }} [options] Journal storage prefix override.
 * @returns {Promise<object|null>} Stored journal snapshot, or null when absent.
 */
export async function readStoredRunJournal(storage, runId, options = {}) {
  const id = normalizeRunJournalRunId(runId);
  const baseKey = options.baseKey || RUN_JOURNAL_STORAGE_KEY;
  if (!id || !storage || typeof storage.get !== 'function') return null;
  const runKey = getRunJournalKey(id, baseKey);
  const primary = await storage.get([runKey]);
  const primaryJournal = primary?.[runKey];
  if (isJournalObject(primaryJournal)) return primaryJournal;
  const legacy = await storage.get([LEGACY_RUN_JOURNAL_STORAGE_KEY]);
  const legacyMap = legacy?.[LEGACY_RUN_JOURNAL_STORAGE_KEY];
  if (!isJournalObject(legacyMap)) return null;
  if (!Object.hasOwn(legacyMap, id)) return null;
  const legacyJournal = legacyMap[id];
  return isJournalObject(legacyJournal) ? legacyJournal : null;
}
/**
 * Normalizes a persisted journal index into the current bounded shape, dropping shallow or
 * corrupt entries so they do not consume run/byte budgets or mask legacy migration.
 * @param {*} value Raw stored index value.
 * @returns {{ version: number, runs: Record<string, { updatedAt: number, bytes: number }> }}
 */
export function normalizeRunJournalIndex(value) {
  const runs = {};
  if (!isJournalObject(value) || !isJournalObject(value.runs)) return { version: 2, runs };
  for (const [runId, entry] of Object.entries(value.runs)) {
    const id = normalizeRunJournalRunId(runId);
    if (!id || !isJournalObject(entry)) continue;
    const updatedAt = Number(entry.updatedAt);
    const bytes = Number(entry.bytes);
    if (!Number.isFinite(updatedAt) || updatedAt < 0) continue;
    if (!Number.isFinite(bytes) || bytes <= 0) continue;
    runs[id] = { updatedAt, bytes: Math.floor(bytes) };
  }
  return { version: 2, runs };
}
/**
 * Normalizes persisted cleanup tombstones, accepting only bounded run-journal keys this module
 * owns so a corrupt tombstone cannot delete unrelated session data.
 * @param {*} value Raw stored cleanup value.
 * @returns {string[]} Valid cleanup storage keys in stored order.
 */
export function normalizeCleanupKeys(value) {
  if (!Array.isArray(value)) return [];
  const keys = [];
  const seen = new Set();
  const prefix = `${RUN_JOURNAL_STORAGE_KEY}:`;
  for (const key of value) {
    if (typeof key !== 'string' || seen.has(key)) continue;
    if (key !== LEGACY_RUN_JOURNAL_STORAGE_KEY) {
      if (!key.startsWith(prefix)) continue;
      const id = normalizeRunJournalRunId(key.slice(prefix.length));
      if (!id || getRunJournalKey(id) !== key) continue;
    }
    seen.add(key);
    keys.push(key);
    if (keys.length >= RUN_JOURNAL_CLEANUP_MAX_KEYS) break;
  }
  return keys;
}
