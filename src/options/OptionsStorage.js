/** @fileoverview Options local-storage bootstrap cache and per-key coalesced save queue. Keeps one Options page's startup reads in a single batched get, serves cached reads, invalidates on storage changes, and serializes record-array read-modify-write saves so rapid edits coalesce into one bounded write per key. @module OptionsStorage */
import { storageGet, storageSet } from '../utils/chromeStorageAccess.js';

export const OPTIONS_STARTUP_LOCAL_KEYS = Object.freeze([
  'profiles',
  'lastSelectedProfileId',
  'analyticsConsent',
  'analyticsActConsent',
  'voiceInputEnabled',
  'voiceInputPermissionState',
  'voiceInputPermissionLastChecked',
  'instructions',
  'pinnedQuickActions',
  'promptPaulTools',
  'customSkills',
  'searchProvider',
  'braveSearchApiKey',
  'exaSearchApiKey',
  'pageActionSitePolicies',
  'pageActionsStrictMode',
  'notchEnabled',
  'notchPlacement',
  'recentWorkEnabled',
  'recentWorkEntries',
  'memoryEntries',
  'memoryEnabled',
]);

const normalizeKeys = (keys) => {
  if (keys === null || keys === undefined) return null;
  if (typeof keys === 'string') return [keys];
  if (Array.isArray(keys)) return keys.map((key) => String(key));
  return [];
};
const hasOwn = (value, key) => Boolean(value && Object.prototype.hasOwnProperty.call(value, key));
const runtimeStorageError = () =>
  typeof chrome !== 'undefined' ? chrome.runtime?.lastError : null;

export function createOptionsStorage({
  storage = null,
  getStorage = () => storage || (typeof chrome !== 'undefined' ? chrome.storage?.local : null),
  getOnChanged = () => (typeof chrome !== 'undefined' ? chrome.storage?.onChanged : null),
  scheduleTask = (fn) => Promise.resolve().then(fn),
} = {}) {
  const cache = new Map();
  const entries = new Map();
  let preloadPromise = null;
  let changeListener = null;
  let changeListenerTarget = null;

  const recordSnapshot = (keys, result) => {
    for (const key of keys) {
      cache.set(key, {
        present: hasOwn(result, key),
        value: hasOwn(result, key) ? result[key] : undefined,
      });
    }
  };
  const cachedResult = (keys) => {
    const result = {};
    for (const key of keys) {
      const entry = cache.get(key);
      if (!entry || !entry.present) continue;
      result[key] = entry.value;
    }
    return result;
  };
  const installChangeListener = () => {
    if (changeListener) return;
    const target = getOnChanged();
    if (typeof target?.addListener !== 'function') return;
    changeListenerTarget = target;
    changeListener = (changes, areaName) => {
      if (areaName && areaName !== 'local') return;
      if (!changes) return;
      for (const [key, change] of Object.entries(changes)) {
        const next = change?.newValue;
        cache.set(key, {
          present: next !== undefined,
          value: next,
        });
      }
    };
    target.addListener(changeListener);
  };
  const resolveStorage = () => getStorage();

  function preloadLocal(keys = OPTIONS_STARTUP_LOCAL_KEYS) {
    installChangeListener();
    if (preloadPromise) return preloadPromise;
    const list = normalizeKeys(keys) || [];
    preloadPromise = (async () => {
      const area = resolveStorage();
      if (!area) return {};
      try {
        const result = await storageGet(area, list);
        recordSnapshot(list, result);
        return result;
      } catch (_) {
        return {};
      }
    })();
    return preloadPromise;
  }

  async function getLocal(keys) {
    if (keys === null || keys === undefined) {
      const area = resolveStorage();
      if (!area) return {};
      return storageGet(area, keys).catch(() => ({}));
    }
    installChangeListener();
    const list = normalizeKeys(keys);
    if (preloadPromise) await preloadPromise.catch(() => {});
    const missing = list.filter((key) => !cache.has(key));
    if (missing.length) {
      const area = resolveStorage();
      if (area) {
        try {
          const result = await storageGet(area, missing);
          recordSnapshot(missing, result);
        } catch (_) {
          return cachedResult(list);
        }
      }
    }
    return cachedResult(list);
  }

  async function setLocal(values) {
    const area = resolveStorage();
    if (!area) throw new Error('Local storage is unavailable.');
    const keys = values && typeof values === 'object' ? Object.keys(values) : [];
    try {
      await storageSet(area, values);
    } catch (error) {
      for (const key of keys) cache.delete(key);
      throw error;
    }
    for (const key of keys) {
      cache.set(key, { present: true, value: values[key] });
    }
  }

  async function removeLocal(key) {
    installChangeListener();
    const area = resolveStorage();
    if (!area) throw new Error('Local storage is unavailable.');
    try {
      await new Promise((resolve, reject) => {
        try {
          area.remove(key, () => {
            const error = runtimeStorageError();
            if (error) reject(new Error(error.message || 'Storage delete failed.'));
            else resolve();
          });
        } catch (error) {
          reject(error);
        }
      });
    } catch (error) {
      cache.delete(key);
      throw error;
    }
    cache.set(key, { present: false, value: undefined });
  }

  const getEntry = (key) => {
    let entry = entries.get(key);
    if (!entry) {
      entry = {
        pending: [],
        flushing: false,
        flushPromise: null,
        scheduled: false,
      };
      entries.set(key, entry);
    }
    return entry;
  };

  const readBase = async (key, config) => {
    const result = await getLocal([key]);
    let value = result[key];
    if (config?.normalize) {
      const raw = Array.isArray(value) ? value : [];
      value = raw.map(config.normalize).filter(Boolean);
      if (config.maxRecords !== undefined) value = value.slice(0, config.maxRecords);
    } else if (config?.maxRecords !== undefined && Array.isArray(value)) {
      value = value.slice(0, config.maxRecords);
    }
    return value;
  };

  const flushBatch = async (key, batch) => {
    let working;
    try {
      working = await readBase(key, batch[0].config);
    } catch (error) {
      for (const item of batch) item.reject(error);
      return;
    }
    let normalizedAs = batch[0].config?.normalize
      ? { normalize: batch[0].config.normalize, maxRecords: batch[0].config.maxRecords }
      : null;
    const applied = [];
    for (const item of batch) {
      const config = item.config || {};
      try {
        let input = working;
        if (config.normalize) {
          if (
            !normalizedAs ||
            normalizedAs.normalize !== config.normalize ||
            normalizedAs.maxRecords !== config.maxRecords
          ) {
            const raw = Array.isArray(input) ? input : [];
            input = raw.map(config.normalize).filter(Boolean);
            if (config.maxRecords !== undefined) input = input.slice(0, config.maxRecords);
          }
        } else if (config.maxRecords !== undefined && Array.isArray(input)) {
          input = input.slice(0, config.maxRecords);
        }
        const next = item.updater(input);
        if (config.normalize && !Array.isArray(next)) {
          throw new Error(`${key} update must return an array.`);
        }
        working =
          config.maxRecords !== undefined && Array.isArray(next)
            ? next.slice(0, config.maxRecords)
            : next;
        normalizedAs = config.normalize
          ? { normalize: config.normalize, maxRecords: config.maxRecords }
          : null;
        applied.push({ item, result: working });
      } catch (error) {
        item.reject(error);
      }
    }
    if (!applied.length) return;
    try {
      await setLocal({ [key]: working });
      for (const { item, result } of applied) item.resolve(result);
    } catch (error) {
      for (const { item } of applied) item.reject(error);
    }
  };

  const runFlush = async (key, entry) => {
    while (entry.pending.length) {
      await Promise.resolve();
      if (!entry.pending.length) break;
      const batch = entry.pending.splice(0);
      await flushBatch(key, batch);
    }
  };

  const startFlush = (key, entry) => {
    entry.scheduled = false;
    if (entry.flushing) return entry.flushPromise;
    if (!entry.pending.length) return Promise.resolve();
    entry.flushing = true;
    entry.flushPromise = runFlush(key, entry).finally(() => {
      entry.flushing = false;
      entry.flushPromise = null;
      if (entry.pending.length) scheduleFlush(key, entry);
    });
    return entry.flushPromise;
  };

  const scheduleFlush = (key, entry) => {
    if (entry.flushing || entry.scheduled) return;
    entry.scheduled = true;
    scheduleTask(() => startFlush(key, entry));
  };

  const enqueueMutation = (key, updater, config = {}) => {
    if (typeof key !== 'string' || !key || typeof updater !== 'function') {
      return Promise.reject(new Error('A storage mutation requires a key and updater.'));
    }
    installChangeListener();
    return new Promise((resolve, reject) => {
      const entry = getEntry(key);
      entry.pending.push({ updater, config, resolve, reject });
      scheduleFlush(key, entry);
    });
  };

  const mutateLocal = (key, updater, config = {}) => enqueueMutation(key, updater, config);
  const mutateRecords = (key, config, updater) => enqueueMutation(key, updater, config || {});

  async function flushLocalSaves(keys) {
    const list =
      keys === null || keys === undefined ? Array.from(entries.keys()) : normalizeKeys(keys) || [];
    for (const key of list) {
      const entry = entries.get(key);
      if (!entry) continue;
      while (entry.pending.length || entry.flushing) {
        if (entry.flushing) await entry.flushPromise;
        else await startFlush(key, entry);
        if (!entry.pending.length && !entry.flushing) break;
      }
    }
  }

  const installFlushListeners = (target = typeof window !== 'undefined' ? window : null) => {
    if (!target || typeof target.addEventListener !== 'function') return () => {};
    const flush = () => {
      void flushLocalSaves();
    };
    const events = ['blur', 'pagehide', 'beforeunload'];
    for (const type of events) target.addEventListener(type, flush);
    return () => {
      if (typeof target.removeEventListener !== 'function') return;
      for (const type of events) target.removeEventListener(type, flush);
    };
  };

  const localStorageAdapter = () => ({
    get: getLocal,
    set: setLocal,
    remove: removeLocal,
  });

  const reset = () => {
    cache.clear();
    entries.clear();
    preloadPromise = null;
    if (changeListener && typeof changeListenerTarget?.removeListener === 'function') {
      changeListenerTarget.removeListener(changeListener);
    }
    changeListener = null;
    changeListenerTarget = null;
  };

  return {
    preloadLocal,
    getLocal,
    setLocal,
    removeLocal,
    mutateLocal,
    mutateRecords,
    flushLocalSaves,
    installFlushListeners,
    localStorageAdapter,
    reset,
    isCached: (key) => cache.has(key),
    pendingCount: (key) => entries.get(key)?.pending.length || 0,
  };
}

const defaultStorage = createOptionsStorage();

export const preloadLocal = (keys) => defaultStorage.preloadLocal(keys);
export const getLocal = (keys) => defaultStorage.getLocal(keys);
export const setLocal = (values) => defaultStorage.setLocal(values);
export const removeLocal = (key) => defaultStorage.removeLocal(key);
export const mutateLocal = (key, updater, config) =>
  defaultStorage.mutateLocal(key, updater, config);
export const mutateRecords = (key, config, updater) =>
  defaultStorage.mutateRecords(key, config, updater);
export const flushLocalSaves = (keys) => defaultStorage.flushLocalSaves(keys);
export const installOptionsFlushListeners = (target) =>
  defaultStorage.installFlushListeners(target);
export const createLocalStorageAdapter = () => defaultStorage.localStorageAdapter();
export const resetOptionsStorageForTests = () => defaultStorage.reset();
