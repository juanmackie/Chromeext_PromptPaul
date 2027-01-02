/** @fileoverview Background sync runtime: storage listeners, debounced single-flight cycles, and privileged sync operations. @module syncRuntime */
import { createSyncEngine, isSyncableKey, isSyncItemKey } from '../sync/index.js';

const DEFAULT_DEBOUNCE_MS = 1200;
const SYNC_FAILURE_WARNING = 'Prompt Paul: Sync cycle did not complete.';

export function createSyncRuntime({
  chromeApi = globalThis.chrome,
  localArea,
  syncArea,
  crypto,
  now,
  kdfIterations,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const engine = createSyncEngine({
    localArea: localArea ?? chromeApi?.storage?.local,
    syncArea: syncArea ?? chromeApi?.storage?.sync,
    crypto,
    now,
    kdfIterations,
  });
  let started = false;
  let stopped = false;
  let timer = null;
  let running = false;
  let pending = false;
  let warned = false;
  let listener = null;

  function schedule() {
    if (stopped || !started || running) {
      if (running && !stopped) pending = true;
      return;
    }
    pending = true;
    if (timer !== null) clearTimeoutFn(timer);
    timer = setTimeoutFn(() => {
      timer = null;
      void runCycle();
    }, debounceMs);
  }

  function handleStorageChanged(changes, areaName) {
    if (stopped || !started || !changes || typeof changes !== 'object') return;
    let relevant = false;
    if (areaName === 'local') {
      relevant = Object.keys(changes).some((key) => isSyncableKey(key));
    } else if (areaName === 'sync') {
      relevant = Object.keys(changes).some((key) => isSyncItemKey(key));
    }
    if (relevant) schedule();
  }

  async function runCycle() {
    if (stopped) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    pending = false;
    try {
      await engine.syncNow();
    } catch (_) {
      if (!warned) {
        warned = true;
        console.warn(SYNC_FAILURE_WARNING);
      }
    } finally {
      running = false;
      if (pending && !stopped) {
        pending = false;
        void runCycle();
      }
    }
  }

  async function start() {
    if (started) return;
    stopped = false;
    started = true;
    const onChanged = chromeApi?.storage?.onChanged;
    listener = (changes, areaName) => {
      try {
        handleStorageChanged(changes, areaName);
      } catch (_) {
        // Never let a listener failure escape to Chrome.
      }
    };
    if (typeof onChanged?.addListener === 'function') onChanged.addListener(listener);
    await runCycle();
  }

  function stop() {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
    const onChanged = chromeApi?.storage?.onChanged;
    if (listener && typeof onChanged?.removeListener === 'function') {
      onChanged.removeListener(listener);
    }
    listener = null;
    pending = false;
    stopped = true;
    started = false;
  }

  function getStatus() {
    return engine.getStatus();
  }

  async function enable(passphrase) {
    const result = await engine.enable(passphrase);
    const status = await engine.getStatus();
    return { result, status };
  }

  async function disable() {
    return engine.disable();
  }

  async function reset() {
    return engine.clearRemote();
  }

  async function syncNow() {
    const result = await engine.syncNow();
    const status = await engine.getStatus();
    return { result, status };
  }

  return { engine, start, stop, getStatus, enable, disable, reset, syncNow };
}
