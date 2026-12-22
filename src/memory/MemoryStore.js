/**
 * @fileoverview Bounded chrome.storage.local store for saved memory. Every
 * operation is serialized per store instance so concurrent tool and Options
 * writes cannot lose updates. Writes refuse at the entry cap and never evict.
 * @module MemoryStore
 */

import { createUniqueId } from '../utils/ids.js';
import {
  MEMORY_CAPS,
  MEMORY_ENABLED_KEY,
  MEMORY_ENTRIES_KEY,
  memoryDedupeKey,
  normalizeMemoryId,
  normalizeMemoryTimestamp,
  normalizeStoredMemoryEntries,
  validateMemoryText,
} from '../utils/memoryEntries.js';

const MEMORY_LOCK_NAME = 'promptPaulMemoryStore';

function resolveStorage(storage) {
  if (storage && typeof storage.get === 'function' && typeof storage.set === 'function') {
    return storage;
  }
  const local = globalThis.chrome?.storage?.local;
  if (local && typeof local.get === 'function' && typeof local.set === 'function') {
    return local;
  }
  throw new Error('Chrome local storage is unavailable.');
}

function storageFailure() {
  return {
    ok: false,
    error: 'MEMORY_STORAGE_ERROR',
    message: 'Saved memory could not be updated. Try again.',
  };
}

function notFound() {
  return { ok: false, error: 'MEMORY_NOT_FOUND', message: 'That saved entry was not found.' };
}

/**
 * Create a serialized memory store over injectable storage.
 * @param {{storage?: {get: Function, set: Function}, now?: () => string}} [options]
 * @returns {{
 *   list: () => Promise<Array<object>>,
 *   add: (text: unknown) => Promise<object>,
 *   update: (id: unknown, text: unknown) => Promise<object>,
 *   remove: (id: unknown) => Promise<object>,
 *   clear: () => Promise<object>,
 *   isEnabled: () => Promise<boolean>,
 *   setEnabled: (enabled: boolean) => Promise<object>
 * }}
 */
export function createMemoryStore({ storage = null, now = () => new Date().toISOString() } = {}) {
  let queue = Promise.resolve();
  const enqueue = (operation) => {
    const pending = queue.then(operation, operation);
    queue = pending.catch(() => {});
    return pending;
  };
  const run = (operation) => {
    // Extension pages and the service worker are separate JS contexts, so the
    // in-process queue alone cannot serialize tool and Options writes. Web Locks
    // share one lock per extension origin; fall back to the local queue when the
    // runtime lacks the API.
    const locks = globalThis.navigator?.locks;
    if (locks && typeof locks.request === 'function') {
      return locks.request(MEMORY_LOCK_NAME, () => enqueue(operation));
    }
    return enqueue(operation);
  };
  const readEntries = async () => {
    const area = resolveStorage(storage);
    const stored = await area.get([MEMORY_ENTRIES_KEY]);
    return normalizeStoredMemoryEntries(stored?.[MEMORY_ENTRIES_KEY]);
  };
  const writeEntries = async (entries) => {
    const area = resolveStorage(storage);
    await area.set({ [MEMORY_ENTRIES_KEY]: entries });
  };
  const timestamp = () => normalizeMemoryTimestamp(now(), new Date().toISOString());

  return {
    list() {
      return run(readEntries);
    },

    add(rawText) {
      return run(async () => {
        const validation = validateMemoryText(rawText, { maxChars: MEMORY_CAPS.maxTextChars });
        if (!validation.ok) return validation;
        try {
          const entries = await readEntries();
          const key = memoryDedupeKey(validation.text);
          const existingIndex = entries.findIndex((entry) => memoryDedupeKey(entry.text) === key);
          const updatedAt = timestamp();
          if (existingIndex >= 0) {
            const existing = entries[existingIndex];
            const updated = { ...existing, text: validation.text, updatedAt };
            const next = [...entries];
            next[existingIndex] = updated;
            await writeEntries(next);
            return { ok: true, entry: updated, duplicate: true, entries: next };
          }
          if (entries.length >= MEMORY_CAPS.maxEntries) {
            return {
              ok: false,
              error: 'MEMORY_LIMIT_REACHED',
              message: `Saved memory is full (${MEMORY_CAPS.maxEntries} entries). Delete an entry before adding another.`,
            };
          }
          const entry = {
            id: createUniqueId('mem'),
            text: validation.text,
            createdAt: updatedAt,
            updatedAt,
          };
          const next = [...entries, entry];
          await writeEntries(next);
          return { ok: true, entry, duplicate: false, entries: next };
        } catch (_) {
          return storageFailure();
        }
      });
    },

    update(rawId, rawText) {
      return run(async () => {
        const id = normalizeMemoryId(rawId);
        if (!id) return notFound();
        const validation = validateMemoryText(rawText, { maxChars: MEMORY_CAPS.maxTextChars });
        if (!validation.ok) return validation;
        try {
          const entries = await readEntries();
          const index = entries.findIndex((entry) => entry.id === id);
          if (index < 0) return notFound();
          const key = memoryDedupeKey(validation.text);
          const conflict = entries.some(
            (entry, entryIndex) => entryIndex !== index && memoryDedupeKey(entry.text) === key
          );
          if (conflict) {
            return {
              ok: false,
              error: 'MEMORY_DUPLICATE',
              message: 'That fact is already saved in another entry.',
            };
          }
          const updated = { ...entries[index], text: validation.text, updatedAt: timestamp() };
          const next = [...entries];
          next[index] = updated;
          await writeEntries(next);
          return { ok: true, entry: updated, entries: next };
        } catch (_) {
          return storageFailure();
        }
      });
    },

    remove(rawId) {
      return run(async () => {
        const id = normalizeMemoryId(rawId);
        if (!id) return { ok: true, removed: false, entries: await readEntries().catch(() => []) };
        try {
          const entries = await readEntries();
          const next = entries.filter((entry) => entry.id !== id);
          if (next.length === entries.length) {
            return { ok: true, removed: false, entries };
          }
          await writeEntries(next);
          return { ok: true, removed: true, entries: next };
        } catch (_) {
          return storageFailure();
        }
      });
    },

    clear() {
      return run(async () => {
        try {
          const entries = await readEntries();
          await writeEntries([]);
          return { ok: true, removedCount: entries.length, entries: [] };
        } catch (_) {
          return storageFailure();
        }
      });
    },

    isEnabled() {
      return run(async () => {
        const area = resolveStorage(storage);
        const stored = await area.get([MEMORY_ENABLED_KEY]);
        return stored?.[MEMORY_ENABLED_KEY] !== false;
      });
    },

    setEnabled(enabled) {
      return run(async () => {
        try {
          const value = enabled !== false;
          const area = resolveStorage(storage);
          await area.set({ [MEMORY_ENABLED_KEY]: value });
          return { ok: true, enabled: value };
        } catch (_) {
          return storageFailure();
        }
      });
    },
  };
}

let defaultStore = null;

/**
 * Shared store over the extension's local storage, so tool, chat, and Options
 * writes share one serialization queue.
 * @returns {ReturnType<typeof createMemoryStore>}
 */
export function getDefaultMemoryStore() {
  if (!defaultStore) defaultStore = createMemoryStore();
  return defaultStore;
}
