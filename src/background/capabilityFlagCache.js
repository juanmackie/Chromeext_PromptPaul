/** @fileoverview Background-only in-memory cache for per-turn capability availability flags.
 * Caches only booleans, drops entries whose storage keys change, and never caches failures or
 * stale in-flight reads.
 * @module capabilityFlagCache */
import { RECENT_WORK_ENABLED_KEY } from '../context/index.js';
import { MEMORY_ENABLED_KEY, MEMORY_ENTRIES_KEY } from '../utils/memoryEntries.js';

const SEARCH_PROVIDER_KEY = 'searchProvider';
const BRAVE_SEARCH_API_KEY = 'braveSearchApiKey';
const EXA_SEARCH_API_KEY = 'exaSearchApiKey';

export const CAPABILITY_FLAG_STORAGE_KEYS = Object.freeze({
  memory: Object.freeze([MEMORY_ENABLED_KEY, MEMORY_ENTRIES_KEY]),
  recentWork: Object.freeze([RECENT_WORK_ENABLED_KEY]),
  webSearch: Object.freeze([SEARCH_PROVIDER_KEY, BRAVE_SEARCH_API_KEY, EXA_SEARCH_API_KEY]),
});

const createFlagState = (keys) => ({
  keys,
  hasValue: false,
  value: false,
  pending: null,
  generation: 0,
});

export function createCapabilityFlagCache({
  onChanged = globalThis.chrome?.storage?.onChanged,
} = {}) {
  const states = new Map(
    Object.entries(CAPABILITY_FLAG_STORAGE_KEYS).map(([flag, keys]) => [
      flag,
      createFlagState(keys),
    ])
  );
  const clearFlag = (state) => {
    state.generation += 1;
    state.hasValue = false;
    state.value = false;
    state.pending = null;
  };
  const invalidateStorageChanges = (changes, area) => {
    if (area !== 'local' || !changes || typeof changes !== 'object') return;
    for (const state of states.values()) {
      if (state.keys.some((key) => Object.hasOwn(changes, key))) clearFlag(state);
    }
  };
  if (typeof onChanged?.addListener === 'function') onChanged.addListener(invalidateStorageChanges);
  const readFlag = (state, load, normalize) => {
    if (state.hasValue) return Promise.resolve(state.value);
    if (state.pending) return state.pending;
    const generation = state.generation;
    state.pending = (async () => {
      try {
        const value = normalize(await load());
        if (state.generation === generation) {
          state.value = value;
          state.hasValue = true;
        }
        return value;
      } finally {
        if (state.generation === generation) state.pending = null;
      }
    })();
    return state.pending;
  };
  const flagProvider = (flag, load, normalize) => () => readFlag(states.get(flag), load, normalize);
  return {
    // Matches RunCapabilities.isMemoryAvailable's `=== true` check.
    memoryEnabledProvider: (load) => flagProvider('memory', load, (value) => value === true),
    // Matches RunCapabilities.isRecentWorkOffered's `!== false` check.
    recentWorkEnabledProvider: (load) =>
      flagProvider('recentWork', load, (value) => value !== false),
    webSearchStatusProvider: (load) => flagProvider('webSearch', load, Boolean),
    wrapMemoryStore(store) {
      if (!store || typeof store.isEnabled !== 'function') return store;
      const isEnabled = flagProvider(
        'memory',
        () => store.isEnabled(),
        (value) => value === true
      );
      return new Proxy(store, {
        get(target, property, receiver) {
          if (property === 'isEnabled') return isEnabled;
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
}
