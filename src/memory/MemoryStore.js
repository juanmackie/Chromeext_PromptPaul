/** @fileoverview Bounded chrome.storage.local store for saved memory. Every operation is serialized per store instance. Writes refuse at the entry cap and never evict.
 * @module MemoryStore */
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
const CAPS = MEMORY_CAPS;
const ENTRIES_KEY = MEMORY_ENTRIES_KEY;
const ENABLED_KEY = MEMORY_ENABLED_KEY;
function resolveStorage(storage) {
  if (storage && typeof storage.get === 'function' && typeof storage.set === 'function') {
    return storage;
  }
  const local = globalThis.chrome?.storage?.local;
  if (local && typeof local.get === 'function' && typeof local.set === 'function') return local;
  throw new Error('Chrome local storage is unavailable.');
}
const storageFailure = () => ({
  ok: false,
  error: 'MEMORY_STORAGE_ERROR',
  message: 'Saved memory could not be updated. Try again.',
});
const notFound = () => ({
  ok: false,
  error: 'MEMORY_NOT_FOUND',
  message: 'That saved entry was not found.',
});
export function createMemoryStore({ storage = null, now = () => new Date().toISOString() } = {}) {
  let queue = Promise.resolve();
  const enqueue = (operation) => {
    const pending = queue.then(operation, operation);
    queue = pending.catch(() => {});
    return pending;
  };
  const run = (operation) => {
    // Web Locks serialize contexts; the local queue is the fallback.
    const locks = globalThis.navigator?.locks;
    if (locks && typeof locks.request === 'function') {
      return locks.request(MEMORY_LOCK_NAME, () => enqueue(operation));
    }
    return enqueue(operation);
  };
  const withStorage = (operation) =>
    run(async () => {
      try {
        return await operation();
      } catch (_) {
        return storageFailure();
      }
    });
  const readEntries = async () => {
    const stored = await resolveStorage(storage).get([ENTRIES_KEY]);
    return normalizeStoredMemoryEntries(stored?.[ENTRIES_KEY]);
  };
  const writeEntries = async (entries) => {
    await resolveStorage(storage).set({ [ENTRIES_KEY]: entries });
  };
  const timestamp = () => normalizeMemoryTimestamp(now(), new Date().toISOString());
  return {
    list() {
      return run(readEntries);
    },
    add(rawText) {
      return withStorage(async () => {
        const validation = validateMemoryText(rawText, { maxChars: CAPS.maxTextChars });
        if (!validation.ok) return validation;
        const entries = await readEntries();
        const key = memoryDedupeKey(validation.text);
        const existingIndex = entries.findIndex((entry) => memoryDedupeKey(entry.text) === key);
        const updatedAt = timestamp();
        if (existingIndex >= 0) {
          const updated = { ...entries[existingIndex], text: validation.text, updatedAt };
          const next = [...entries];
          next[existingIndex] = updated;
          await writeEntries(next);
          return { ok: true, entry: updated, duplicate: true, entries: next };
        }
        if (entries.length >= CAPS.maxEntries) {
          return {
            ok: false,
            error: 'MEMORY_LIMIT_REACHED',
            message: `Saved memory is full (${CAPS.maxEntries} entries). Delete an entry before adding another.`,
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
      });
    },
    update(rawId, rawText) {
      return withStorage(async () => {
        const id = normalizeMemoryId(rawId);
        if (!id) return notFound();
        const validation = validateMemoryText(rawText, { maxChars: CAPS.maxTextChars });
        if (!validation.ok) return validation;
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
      });
    },
    remove(rawId) {
      return withStorage(async () => {
        const id = normalizeMemoryId(rawId);
        if (!id) {
          return { ok: true, removed: false, entries: await readEntries().catch(() => []) };
        }
        const entries = await readEntries();
        const next = entries.filter((entry) => entry.id !== id);
        if (next.length === entries.length) return { ok: true, removed: false, entries };
        await writeEntries(next);
        return { ok: true, removed: true, entries: next };
      });
    },
    clear() {
      return withStorage(async () => {
        const entries = await readEntries();
        await writeEntries([]);
        return { ok: true, removedCount: entries.length, entries: [] };
      });
    },
    isEnabled() {
      return run(async () => {
        const stored = await resolveStorage(storage).get([ENABLED_KEY]);
        return stored?.[ENABLED_KEY] !== false;
      });
    },
    setEnabled(enabled) {
      return withStorage(async () => {
        const value = enabled !== false;
        await resolveStorage(storage).set({ [ENABLED_KEY]: value });
        return { ok: true, enabled: value };
      });
    },
  };
}
let defaultStore = null;
export function getDefaultMemoryStore() {
  if (!defaultStore) defaultStore = createMemoryStore();
  return defaultStore;
}
