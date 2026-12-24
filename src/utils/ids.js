/** @fileoverview Shared identifier helpers: deterministic hashing and random IDs.
 * @module ids */
export function hashString(value) {
  let hash = 5381;
  for (const character of String(value || '')) {
    hash = (hash * 33) ^ character.codePointAt(0);
  }
  return (hash >>> 0).toString(36);
}
export function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
export const createUniqueId = (prefix) => `${prefix}_${randomId()}`;
