/** @fileoverview Small keyed operation locks for browser runtime concurrency.
 * @module keyedOperationLock */
const normalizeKey = (key) => String(key ?? '').trim();
function requireOperation(key, operation) {
  const normalizedKey = normalizeKey(key);
  if (!normalizedKey || typeof operation !== 'function') {
    throw new Error('A keyed operation requires a key and function.');
  }
  return normalizedKey;
}
export function createKeyedOperationLock() {
  const active = new Map();
  function isLocked(key) {
    const normalizedKey = normalizeKey(key);
    return Boolean(normalizedKey && active.has(normalizedKey));
  }
  function start(key, operation) {
    const normalizedKey = requireOperation(key, operation);
    if (active.has(normalizedKey)) return null;
    const promise = Promise.resolve()
      .then(operation)
      .finally(() => {
        if (active.get(normalizedKey) === promise) active.delete(normalizedKey);
      });
    active.set(normalizedKey, promise);
    return promise;
  }
  function run(key, operation) {
    const normalizedKey = requireOperation(key, operation);
    return active.get(normalizedKey) || start(normalizedKey, operation);
  }
  return { run, tryRun: start, isLocked };
}
