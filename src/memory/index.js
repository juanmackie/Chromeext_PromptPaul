/**
 * @fileoverview Public entry for user-visible saved memory: bounded store,
 * validation, injection context entry, and the `remember` model tool.
 * @module memory
 */

export {
  MEMORY_CAPS,
  MEMORY_ENABLED_KEY,
  MEMORY_ENTRIES_KEY,
  memoryDedupeKey,
  normalizeMemoryEntriesForBackup,
  normalizeMemoryId,
  normalizeMemoryText,
  normalizeMemoryTimestamp,
  normalizeStoredMemoryEntries,
  validateMemoryText,
} from '../utils/memoryEntries.js';
export { createMemoryStore, getDefaultMemoryStore } from './MemoryStore.js';
export {
  buildMemoryContextEntry,
  loadMemoryContextEntry,
  selectMemoryForInstruction,
} from './MemoryContext.js';
export { executeRemember, getRememberTool } from './MemoryTool.js';
