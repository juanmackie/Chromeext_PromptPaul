/** @fileoverview Local storage adapter and background tab tracker for recent work.
 * @module RecentWorkStore */
import {
  MAX_RECENT_WORK_ENTRIES,
  RECENT_WORK_TTL_MS,
  pruneRecentWork,
  resolveNow,
  sanitizeRecentWorkVisit,
} from './RecentWork.js';
export const RECENT_WORK_ENTRIES_KEY = 'recentWorkEntries';
export const RECENT_WORK_ENABLED_KEY = 'recentWorkEnabled';
export const RECENT_WORK_WRITE_COALESCE_MS = 200;
export const RECENT_WORK_WRITE_RETRY_MS = 1_000;
export const MAX_RECENT_WORK_WRITE_RETRIES = 3;
const MAX_OWN_WRITE_ECHOES = 8;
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
function sameRecentWorkEntries(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const leftEntry = left[index];
    const rightEntry = right[index];
    if (
      !leftEntry ||
      !rightEntry ||
      leftEntry.url !== rightEntry.url ||
      leftEntry.title !== rightEntry.title ||
      leftEntry.host !== rightEntry.host ||
      leftEntry.visitedAt !== rightEntry.visitedAt
    ) {
      return false;
    }
  }
  return true;
}
// Cached entries are already sanitized and deduplicated by URL, so subsequent visits only
// need TTL filtering, ordering, and capping rather than re-parsing every stored URL.
function pruneCachedEntries(entries, nowMs) {
  return entries
    .filter((entry) => nowMs - entry.visitedAt <= RECENT_WORK_TTL_MS)
    .sort((left, right) => right.visitedAt - left.visitedAt || left.url.localeCompare(right.url))
    .slice(0, MAX_RECENT_WORK_ENTRIES);
}
function recordCachedVisit(entries, entry, nowMs) {
  const existing = entries.find((candidate) => candidate.url === entry.url);
  if (existing && existing.visitedAt > entry.visitedAt) return pruneCachedEntries(entries, nowMs);
  return pruneCachedEntries(
    [entry, ...entries.filter((candidate) => candidate.url !== entry.url)],
    nowMs
  );
}
export function createRecentWorkTracker(deps = {}) {
  const { storage, now, isIncognito } = deps;
  const readNow = () => resolveNow(now);
  let lastRecordedKey = '';
  let queue = Promise.resolve();
  let cachedEnabled = null;
  let cachedEntries = null;
  let cacheGeneration = 0;
  let pendingWrite = null;
  let writeTimer = null;
  let drainPromise = null;
  let writeFailures = 0;
  let flushRequests = 0;
  const ownWrites = [];
  const checkIncognito = (tab) => {
    if (tab?.incognito === true) return true;
    if (typeof isIncognito !== 'function') return false;
    try {
      return Boolean(isIncognito(tab));
    } catch (_) {
      return true;
    }
  };
  const removeOwnWrite = (snapshot) => {
    const index = ownWrites.indexOf(snapshot);
    if (index >= 0) ownWrites.splice(index, 1);
  };
  const consumeOwnWrite = (newValue) => {
    const index = ownWrites.findIndex((snapshot) => sameRecentWorkEntries(snapshot, newValue));
    if (index < 0) return false;
    ownWrites.splice(index, 1);
    return true;
  };
  const discardPendingWrite = () => {
    pendingWrite = null;
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
  };
  const ensureState = async (timestamp) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (cachedEnabled === false) return false;
      const needsEnabled = cachedEnabled === null;
      const needsEntries = cachedEntries === null;
      if (!needsEnabled && !needsEntries) return true;
      const keys = [];
      if (needsEnabled) keys.push(RECENT_WORK_ENABLED_KEY);
      if (needsEntries) keys.push(RECENT_WORK_ENTRIES_KEY);
      const generation = cacheGeneration;
      const stored = await readStorage(storage, keys);
      if (generation !== cacheGeneration) continue;
      if (cachedEnabled === null) cachedEnabled = stored[RECENT_WORK_ENABLED_KEY] !== false;
      if (cachedEnabled === false) return false;
      if (cachedEntries === null) {
        cachedEntries = pruneRecentWork(stored[RECENT_WORK_ENTRIES_KEY], timestamp);
      }
      return true;
    }
    return false;
  };
  const writeEntries = (entries) =>
    resolveStorage(storage).set({ [RECENT_WORK_ENTRIES_KEY]: entries });
  const scheduleTimer = (delayMs) => {
    if (writeTimer !== null) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      void drainWrites();
    }, delayMs);
  };
  const ensureWriteScheduled = () => {
    if (pendingWrite === null || drainPromise !== null || writeTimer !== null) return;
    if (writeFailures >= MAX_RECENT_WORK_WRITE_RETRIES) return;
    scheduleTimer(writeFailures === 0 ? RECENT_WORK_WRITE_COALESCE_MS : RECENT_WORK_WRITE_RETRY_MS);
  };
  const scheduleWrite = (entries) => {
    pendingWrite = entries;
    if (writeFailures >= MAX_RECENT_WORK_WRITE_RETRIES) writeFailures = 0;
    ensureWriteScheduled();
  };
  const finishDrain = () => {
    if (pendingWrite === null) return;
    if (writeFailures > 0) {
      if (writeFailures < MAX_RECENT_WORK_WRITE_RETRIES) scheduleTimer(RECENT_WORK_WRITE_RETRY_MS);
      return;
    }
    ensureWriteScheduled();
  };
  const drainWrites = () => {
    if (drainPromise !== null) return drainPromise;
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    const run = (async () => {
      while (pendingWrite !== null) {
        const write = pendingWrite;
        pendingWrite = null;
        const generation = cacheGeneration;
        ownWrites.push(write);
        if (ownWrites.length > MAX_OWN_WRITE_ECHOES) ownWrites.shift();
        try {
          await writeEntries(write);
          writeFailures = 0;
        } catch (_) {
          removeOwnWrite(write);
          if (generation === cacheGeneration && pendingWrite === null) pendingWrite = write;
          writeFailures += 1;
          break;
        }
        if (pendingWrite !== null && flushRequests === 0) break;
      }
    })();
    const settle = () => {
      drainPromise = null;
      finishDrain();
    };
    drainPromise = run.then(settle, settle);
    return drainPromise;
  };
  const enqueue = (entry, key, timestamp) => {
    const operation = queue.then(async () => {
      try {
        if (!(await ensureState(timestamp))) return false;
        if (key === lastRecordedKey) return false;
        const next = recordCachedVisit(cachedEntries, entry, timestamp);
        cachedEntries = next;
        lastRecordedKey = key;
        scheduleWrite(next);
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
  async function flush() {
    await queue;
    flushRequests += 1;
    writeFailures = 0;
    if (writeTimer !== null) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    try {
      while (writeFailures === 0 && (drainPromise !== null || pendingWrite !== null)) {
        const active = drainPromise ?? drainWrites();
        if (!active) break;
        await active;
        if (writeTimer !== null) {
          clearTimeout(writeTimer);
          writeTimer = null;
        }
      }
    } finally {
      flushRequests -= 1;
      if (
        flushRequests === 0 &&
        pendingWrite !== null &&
        drainPromise === null &&
        writeTimer === null
      ) {
        ensureWriteScheduled();
      }
    }
    return undefined;
  }
  function handleStorageChange(changes, area = 'local') {
    if (!changes || typeof changes !== 'object') return;
    if (area && area !== 'local') return;
    if (Object.prototype.hasOwnProperty.call(changes, RECENT_WORK_ENABLED_KEY)) {
      cachedEnabled = changes[RECENT_WORK_ENABLED_KEY]?.newValue !== false;
    }
    if (Object.prototype.hasOwnProperty.call(changes, RECENT_WORK_ENTRIES_KEY)) {
      const change = changes[RECENT_WORK_ENTRIES_KEY];
      if (consumeOwnWrite(change?.newValue)) return;
      cacheGeneration += 1;
      const newValue = change?.newValue;
      cachedEntries = Array.isArray(newValue) && newValue.length === 0 ? [] : null;
      lastRecordedKey = '';
      discardPendingWrite();
    }
  }
  return { track, flush, handleStorageChange };
}
