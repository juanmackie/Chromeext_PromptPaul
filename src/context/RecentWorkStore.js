/**
 * @fileoverview Local storage adapter and background tab tracker for recent work.
 *
 * Storage is extension-local only. The tracker records at most one sanitized
 * visit per active, complete, non-incognito HTTP(S) tab while tracking is
 * enabled, serializes read-modify-write operations, ignores duplicate events,
 * and never throws into browser listeners.
 *
 * @module RecentWorkStore
 */

import { pruneRecentWork, recordRecentWorkVisit, sanitizeRecentWorkVisit } from './RecentWork.js';

export const RECENT_WORK_ENTRIES_KEY = 'recentWorkEntries';
export const RECENT_WORK_ENABLED_KEY = 'recentWorkEnabled';

function resolveStorage(storage) {
  const resolved = storage ?? globalThis.chrome?.storage?.local;
  if (!resolved || typeof resolved.get !== 'function' || typeof resolved.set !== 'function') {
    throw new Error('Recent work storage is unavailable.');
  }
  return resolved;
}

async function readStorage(storage, keys) {
  const result = await resolveStorage(storage).get(keys);
  return result && typeof result === 'object' ? result : {};
}

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Read and sanitize stored recent work. Defaults to an empty list when the key
 * is missing or malformed.
 * @param {object} [storage] - Chrome storage.local-like area (injectable for tests).
 * @param {number|string|Date} [now] - Clock value used for expiry pruning.
 * @returns {Promise<Array<{url: string, title: string, host: string, visitedAt: number}>>}
 */
export async function loadRecentWork(storage, now) {
  const stored = await readStorage(storage, [RECENT_WORK_ENTRIES_KEY]);
  return pruneRecentWork(stored[RECENT_WORK_ENTRIES_KEY], now);
}

/**
 * Persist sanitized, pruned, capped entries.
 * @param {unknown} entries - Entries to save.
 * @param {object} [storage] - Chrome storage.local-like area.
 * @param {number|string|Date} [now] - Clock value used for expiry pruning.
 * @returns {Promise<Array<{url: string, title: string, host: string, visitedAt: number}>>}
 */
export async function saveRecentWork(entries, storage, now) {
  const pruned = pruneRecentWork(entries, now);
  await resolveStorage(storage).set({ [RECENT_WORK_ENTRIES_KEY]: pruned });
  return pruned;
}

/**
 * Clear all stored recent work.
 * @param {object} [storage] - Chrome storage.local-like area.
 * @returns {Promise<Array<never>>}
 */
export async function clearRecentWork(storage) {
  await resolveStorage(storage).set({ [RECENT_WORK_ENTRIES_KEY]: [] });
  return [];
}

/**
 * Whether recent-work tracking is enabled. Missing or malformed values default
 * to enabled.
 * @param {object} [storage] - Chrome storage.local-like area.
 * @returns {Promise<boolean>}
 */
export async function isRecentWorkEnabled(storage) {
  const stored = await readStorage(storage, [RECENT_WORK_ENABLED_KEY]);
  return stored[RECENT_WORK_ENABLED_KEY] !== false;
}

/**
 * Persist the tracking switch.
 * @param {unknown} enabled - New enabled state.
 * @param {object} [storage] - Chrome storage.local-like area.
 * @returns {Promise<boolean>}
 */
export async function setRecentWorkEnabled(enabled, storage) {
  const value = Boolean(enabled);
  await resolveStorage(storage).set({ [RECENT_WORK_ENABLED_KEY]: value });
  return value;
}

function resolveClock(now) {
  if (typeof now !== 'function')
    return () => {
      const parsed = toEpochMs(now);
      return parsed === null ? Date.now() : parsed;
    };
  return () => {
    try {
      const parsed = toEpochMs(now());
      return parsed === null ? Date.now() : parsed;
    } catch (_) {
      return Date.now();
    }
  };
}

/**
 * Create a serialized recent-work tracker for background tab listeners.
 *
 * `track(tab)` accepts a Chrome tab-like object and records it only when it is
 * the active, complete, non-incognito tab on a supported HTTP(S) page and
 * tracking is enabled. `flush()` waits for queued storage work (useful in
 * tests). Both never reject, so listeners can call `void tracker.track(tab)`.
 *
 * @param {object} [deps]
 * @param {object} [deps.storage] - Chrome storage.local-like area.
 * @param {number|string|Date|Function} [deps.now] - Clock value or clock function.
 * @param {(tab: object) => boolean} [deps.isIncognito] - Incognito check override.
 * @returns {{track: (tab: object) => Promise<boolean>, flush: () => Promise<void>}}
 */
export function createRecentWorkTracker(deps = {}) {
  const { storage, now, isIncognito } = deps || {};
  const readNow = resolveClock(now);
  let lastRecordedKey = '';
  let queue = Promise.resolve();

  const checkIncognito = (tab) => {
    if (tab?.incognito === true) return true;
    if (typeof isIncognito !== 'function') return false;
    try {
      return Boolean(isIncognito(tab));
    } catch (_) {
      return true;
    }
  };

  const enqueue = (entry, key, timestamp) => {
    const operation = queue.then(async () => {
      try {
        if (!(await isRecentWorkEnabled(storage))) return false;
        if (key === lastRecordedKey) return false;
        const current = await loadRecentWork(storage, timestamp);
        const next = recordRecentWorkVisit(current, entry, timestamp);
        await saveRecentWork(next, storage, timestamp);
        lastRecordedKey = key;
        return true;
      } catch (_) {
        return false;
      }
    });
    queue = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  };

  async function track(tab) {
    try {
      if (!tab || typeof tab !== 'object') return false;
      if (tab.active !== true || tab.status !== 'complete') return false;
      if (checkIncognito(tab)) return false;
      if (typeof tab.url !== 'string') return false;

      const timestamp = readNow();
      const entry = sanitizeRecentWorkVisit(
        {
          url: tab.url,
          title: tab.title,
          visitedAt: timestamp,
          incognito: false,
        },
        timestamp
      );
      if (!entry) return false;

      const key = `${entry.url}\n${entry.title}`;
      if (key === lastRecordedKey) return false;
      return await enqueue(entry, key, timestamp);
    } catch (_) {
      return false;
    }
  }

  function flush() {
    return queue.then(
      () => undefined,
      () => undefined
    );
  }

  return { track, flush };
}
