/** @fileoverview Local storage adapter and background tab tracker for recent work.
 * @module RecentWorkStore */
import { pruneRecentWork, recordRecentWorkVisit, sanitizeRecentWorkVisit } from './RecentWork.js';
import { toEpochMs } from '../utils/timestamps.js';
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
export async function loadRecentWork(storage, now) {
  const stored = await readStorage(storage, [RECENT_WORK_ENTRIES_KEY]);
  return pruneRecentWork(stored[RECENT_WORK_ENTRIES_KEY], now);
}
export async function saveRecentWork(entries, storage, now) {
  const pruned = pruneRecentWork(entries, now);
  await resolveStorage(storage).set({ [RECENT_WORK_ENTRIES_KEY]: pruned });
  return pruned;
}
export async function clearRecentWork(storage) {
  await resolveStorage(storage).set({ [RECENT_WORK_ENTRIES_KEY]: [] });
  return [];
}
export async function isRecentWorkEnabled(storage) {
  const stored = await readStorage(storage, [RECENT_WORK_ENABLED_KEY]);
  return stored[RECENT_WORK_ENABLED_KEY] !== false;
}
export async function setRecentWorkEnabled(enabled, storage) {
  const value = Boolean(enabled);
  await resolveStorage(storage).set({ [RECENT_WORK_ENABLED_KEY]: value });
  return value;
}
function resolveClock(now) {
  return () => {
    try {
      const parsed = toEpochMs(typeof now === 'function' ? now() : now);
      return parsed === null ? Date.now() : parsed;
    } catch (_) {
      return Date.now();
    }
  };
}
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
        { url: tab.url, title: tab.title, visitedAt: timestamp, incognito: false },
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
