import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSyncRuntime } from '../src/background/syncRuntime.js';
import { syncActionHandlers } from '../src/background/syncMessages.js';
import { parseManifest } from '../src/sync/SyncEnvelope.js';
import {
  SYNC_BASELINE_KEY,
  SYNC_DEVICE_KEY,
  SYNC_ITEM_PREFIX,
  SYNC_MANIFEST_KEY,
} from '../src/sync/SyncPolicy.js';

const KDF_ITERATIONS = 1000;
const PASSPHRASE = 'correct horse battery staple';
const DEBOUNCE_MS = 1200;

const SEED = {
  profiles: [
    {
      id: 'p1',
      name: 'Default',
      provider: 'openai',
      apiKey: 'sk-profile-secret-999',
      systemPrompt: 'Be concise.',
    },
  ],
  instructions: [{ id: 'i1', name: 'One', content: 'hello', tags: [] }],
  exaSearchApiKey: 'exa-secret-value-123',
  pinnedQuickActions: ['i1'],
  searchProvider: 'exa',
};

const clone = (value) => structuredClone(value);
const settle = async (rounds = 8) => {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function createFakeArea(initial = {}) {
  const data = new Map(Object.entries(initial).map(([key, value]) => [key, clone(value)]));
  const calls = { get: [], set: [], remove: [] };
  const area = {
    get(keys, callback) {
      calls.get.push(keys);
      const list =
        keys === null || keys === undefined
          ? Array.from(data.keys())
          : Array.isArray(keys)
            ? keys
            : [keys];
      const result = {};
      for (const key of list) if (data.has(key)) result[key] = clone(data.get(key));
      callback?.(result);
    },
    set(values, callback) {
      calls.set.push(clone(values));
      for (const [key, value] of Object.entries(values)) data.set(key, clone(value));
      callback?.();
    },
    remove(keys, callback) {
      calls.remove.push(keys);
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) data.delete(key);
      callback?.();
    },
  };
  return {
    area,
    data,
    calls,
    snapshot: () =>
      Object.fromEntries([...data.entries()].map(([key, value]) => [key, clone(value)])),
  };
}

function createFakeChrome(localArea, syncArea) {
  const listeners = [];
  const onChanged = {
    addListener: vi.fn((listener) => listeners.push(listener)),
    removeListener: vi.fn((listener) => {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    }),
  };
  return {
    chromeApi: { storage: { local: localArea, sync: syncArea, onChanged } },
    listeners,
    onChanged,
    emit(changes, areaName = 'local') {
      for (const listener of [...listeners]) listener(changes, areaName);
    },
  };
}

function createRuntime({ local = {}, sync = {} } = {}) {
  const localFake = createFakeArea(local);
  const syncFake = createFakeArea(sync);
  const chrome = createFakeChrome(localFake.area, syncFake.area);
  const runtime = createSyncRuntime({
    chromeApi: chrome.chromeApi,
    kdfIterations: KDF_ITERATIONS,
    debounceMs: DEBOUNCE_MS,
    setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn: (id) => clearTimeout(id),
  });
  return { runtime, localFake, syncFake, chrome };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createSyncRuntime', () => {
  it('enables sync, writes encrypted remote items, and exposes secret-free status', async () => {
    const { runtime, localFake, syncFake } = createRuntime({ local: SEED });
    await runtime.start();
    const { result, status } = await runtime.enable(PASSPHRASE);

    expect(result).toEqual({
      ok: true,
      uploaded: Object.keys(SEED).length,
      downloaded: 0,
      conflicts: 0,
    });
    expect(status.enabled).toBe(true);
    expect(status.lastError).toBe('');
    expect(typeof status.lastSyncAt).toBe('number');
    expect(status.lastSyncAt).toBeGreaterThan(0);

    const manifest = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    expect(manifest).not.toBeNull();
    expect(manifest.keys.exaSearchApiKey.rev).toBe(1);

    const syncDump = JSON.stringify(syncFake.snapshot());
    expect(syncDump).not.toContain(PASSPHRASE);
    for (const secret of [
      'sk-profile-secret-999',
      'exa-secret-value-123',
      'Be concise.',
      'hello',
    ]) {
      expect(syncDump).not.toContain(secret);
    }
    const device = localFake.data.get(SYNC_DEVICE_KEY);
    expect(typeof device.dek).toBe('string');
    expect(syncDump).not.toContain(device.dek);
    expect(JSON.stringify(device)).not.toContain(PASSPHRASE);

    const statusDump = JSON.stringify(await runtime.getStatus());
    expect(statusDump).not.toContain(PASSPHRASE);
    expect(statusDump).not.toContain(device.dek);
    expect(statusDump).not.toContain('exa-secret-value-123');
    runtime.stop();
  });

  it('rejects a wrong passphrase without mutating local or remote state', async () => {
    const first = createRuntime({ local: SEED });
    await first.runtime.start();
    await first.runtime.enable(PASSPHRASE);
    const remoteBefore = JSON.stringify(first.syncFake.snapshot());

    const secondLocal = createFakeArea();
    const secondChrome = createFakeChrome(secondLocal.area, first.syncFake.area);
    const secondRuntime = createSyncRuntime({
      chromeApi: secondChrome.chromeApi,
      kdfIterations: KDF_ITERATIONS,
      debounceMs: DEBOUNCE_MS,
      setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
      clearTimeoutFn: (id) => clearTimeout(id),
    });
    await secondRuntime.start();
    let thrown;
    try {
      await secondRuntime.enable('wrong-passphrase-123');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).toBe('Incorrect sync passphrase.');
    expect(thrown.message).not.toContain('wrong-passphrase-123');
    expect(secondLocal.data.has(SYNC_DEVICE_KEY)).toBe(false);
    expect(JSON.stringify(first.syncFake.snapshot())).toBe(remoteBefore);
    first.runtime.stop();
    secondRuntime.stop();
  });

  it('debounces one sync for syncable local changes and ignores unrelated keys', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { runtime, chrome } = createRuntime({ local: SEED });
    await runtime.start();
    await runtime.enable(PASSPHRASE);
    const syncNow = vi.fn(async () => ({ ok: true }));
    runtime.engine.syncNow = syncNow;

    chrome.emit({ notchPosition: { newValue: { x: 1 } } }, 'local');
    chrome.emit({ [SYNC_DEVICE_KEY]: { newValue: {} } }, 'local');
    chrome.emit({ [SYNC_BASELINE_KEY]: { newValue: {} } }, 'local');
    chrome.emit({ themePreference: { newValue: 'dark' } }, 'sync');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 100);
    await settle();
    expect(syncNow).not.toHaveBeenCalled();

    chrome.emit({ instructions: { newValue: SEED.instructions } }, 'local');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1);
    await settle();
    expect(syncNow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(syncNow).toHaveBeenCalledTimes(1);

    syncNow.mockClear();
    chrome.emit({ instructions: { newValue: SEED.instructions } }, 'local');
    chrome.emit({ exaSearchApiKey: { newValue: 'x' } }, 'local');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await settle();
    expect(syncNow).toHaveBeenCalledTimes(1);
    runtime.stop();
  });

  it('triggers on sync manifest and chunk changes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { runtime, chrome } = createRuntime({ local: SEED });
    await runtime.start();
    await runtime.enable(PASSPHRASE);
    const syncNow = vi.fn(async () => ({ ok: true }));
    runtime.engine.syncNow = syncNow;

    chrome.emit({ [SYNC_MANIFEST_KEY]: { newValue: {} } }, 'sync');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await settle();
    expect(syncNow).toHaveBeenCalledTimes(1);

    syncNow.mockClear();
    chrome.emit({ [`${SYNC_ITEM_PREFIX}c.exaSearchApiKey.0`]: { newValue: 'x' } }, 'sync');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    await settle();
    expect(syncNow).toHaveBeenCalledTimes(1);
    runtime.stop();
  });

  it('coalesces changes made while a cycle is running into one follow-up cycle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { runtime, chrome } = createRuntime({ local: SEED });
    await runtime.start();
    await runtime.enable(PASSPHRASE);

    let releaseFirst;
    let calls = 0;
    const syncNow = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve({ ok: true, uploaded: 0, downloaded: 0, conflicts: 0 });
        });
      }
      return Promise.resolve({ ok: true, uploaded: 0, downloaded: 0, conflicts: 0 });
    });
    runtime.engine.syncNow = syncNow;

    chrome.emit({ instructions: { newValue: SEED.instructions } }, 'local');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(syncNow).toHaveBeenCalledTimes(1);
    expect(typeof releaseFirst).toBe('function');

    chrome.emit({ instructions: { newValue: SEED.instructions } }, 'local');
    chrome.emit({ exaSearchApiKey: { newValue: 'changed' } }, 'local');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
    expect(syncNow).toHaveBeenCalledTimes(1);

    releaseFirst();
    await settle();
    expect(syncNow).toHaveBeenCalledTimes(2);
    runtime.stop();
  });

  it('stop removes the listener and cancels pending timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { runtime, chrome } = createRuntime({ local: SEED });
    await runtime.start();
    await runtime.enable(PASSPHRASE);
    const syncNow = vi.spyOn(runtime.engine, 'syncNow');
    syncNow.mockClear();
    expect(chrome.listeners.length).toBe(1);

    chrome.emit({ instructions: { newValue: SEED.instructions } }, 'local');
    runtime.stop();
    expect(chrome.listeners.length).toBe(0);
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
    await settle();
    expect(syncNow).not.toHaveBeenCalled();

    chrome.emit({ instructions: { newValue: SEED.instructions } }, 'local');
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2);
    await settle();
    expect(syncNow).not.toHaveBeenCalled();
  });

  it('returns status from disable and clears remote sync items on reset', async () => {
    const { runtime, localFake, syncFake } = createRuntime({
      local: SEED,
      sync: { themePreference: 'dark' },
    });
    await runtime.start();
    await runtime.enable(PASSPHRASE);
    expect([...syncFake.data.keys()].some((key) => key.startsWith(SYNC_ITEM_PREFIX))).toBe(true);

    const disabled = await runtime.disable();
    expect(disabled.enabled).toBe(false);

    const resetStatus = await runtime.reset();
    expect(resetStatus.enabled).toBe(false);
    expect([...syncFake.data.keys()].filter((key) => key.startsWith(SYNC_ITEM_PREFIX))).toEqual([]);
    expect(syncFake.data.get('themePreference')).toBe('dark');
    expect(localFake.data.has(SYNC_BASELINE_KEY)).toBe(false);
    const device = localFake.data.get(SYNC_DEVICE_KEY);
    expect(device.dek).toBeUndefined();
    expect(device.keyEnvelope).toBeUndefined();
    expect(device.enabled).toBe(false);
    runtime.stop();
  });

  it('reports syncNow result and status together', async () => {
    const { runtime } = createRuntime({ local: SEED });
    await runtime.start();
    const disabled = await runtime.syncNow();
    expect(disabled.result).toMatchObject({ ok: false, skipped: true });
    expect(disabled.status.enabled).toBe(false);

    await runtime.enable(PASSPHRASE);
    const enabled = await runtime.syncNow();
    expect(enabled.result).toMatchObject({ ok: true, uploaded: 0, downloaded: 0 });
    expect(enabled.status.enabled).toBe(true);
    runtime.stop();
  });
});

describe('sync message handlers', () => {
  const settleHandler = async () => {
    await new Promise((resolve) => setImmediate(resolve));
  };
  const rejectUnauthorizedMessage = vi.fn((send, error) => (send({ success: false, error }), true));

  function deps(runtime, extensionPageSender = true) {
    return {
      extensionPageSender,
      rejectUnauthorizedMessage,
      sendResponse: vi.fn(),
      syncRuntime: runtime,
    };
  }

  function stubRuntime() {
    const status = {
      enabled: true,
      lastSyncAt: 1000,
      lastError: '',
      bytesUsed: 12,
      conflictCount: 0,
    };
    const result = { ok: true, uploaded: 1, downloaded: 0, conflicts: 0 };
    return {
      status,
      result,
      getStatus: vi.fn(async () => status),
      enable: vi.fn(async () => ({ result, status })),
      disable: vi.fn(async () => status),
      reset: vi.fn(async () => status),
      syncNow: vi.fn(async () => ({ result, status })),
    };
  }

  it('rejects non-extension senders for every action without running work', async () => {
    const runtime = stubRuntime();
    for (const [action, handler] of Object.entries(syncActionHandlers)) {
      const d = deps(runtime, false);
      const returned = handler({ action, passphrase: 'valid passphrase' }, {}, d);
      expect(returned).toBe(true);
      expect(d.sendResponse).toHaveBeenCalledWith({
        success: false,
        error: 'Sync controls must come from Prompt Paul.',
      });
    }
    expect(runtime.getStatus).not.toHaveBeenCalled();
    expect(runtime.enable).not.toHaveBeenCalled();
    expect(runtime.disable).not.toHaveBeenCalled();
    expect(runtime.reset).not.toHaveBeenCalled();
    expect(runtime.syncNow).not.toHaveBeenCalled();
  });

  it('returns the expected response shapes for extension pages', async () => {
    const runtime = stubRuntime();
    const cases = [
      ['syncStatus', { action: 'syncStatus' }, { success: true, status: runtime.status }],
      [
        'syncEnable',
        { action: 'syncEnable', passphrase: 'valid-passphrase' },
        { success: true, result: runtime.result, status: runtime.status },
      ],
      ['syncDisable', { action: 'syncDisable' }, { success: true, status: runtime.status }],
      [
        'syncSyncNow',
        { action: 'syncSyncNow' },
        { success: true, result: runtime.result, status: runtime.status },
      ],
      ['syncReset', { action: 'syncReset' }, { success: true, status: runtime.status }],
    ];
    for (const [name, request, expected] of cases) {
      const d = deps(runtime);
      const returned = syncActionHandlers[name](request, {}, d);
      expect(returned).toBe(true);
      await settleHandler();
      expect(d.sendResponse).toHaveBeenCalledWith(expected);
    }
    expect(runtime.enable).toHaveBeenCalledWith('valid-passphrase');
  });

  it('records one coarse sync feature event only after a successful enable', async () => {
    const runtime = stubRuntime();
    const trackFeatureUsed = vi.fn(async () => {});
    const d = { ...deps(runtime), trackFeatureUsed };
    syncActionHandlers.syncEnable({ action: 'syncEnable', passphrase: 'valid-passphrase' }, {}, d);
    await settleHandler();
    expect(d.sendResponse).toHaveBeenCalledWith({
      success: true,
      result: runtime.result,
      status: runtime.status,
    });
    expect(trackFeatureUsed).toHaveBeenCalledExactlyOnceWith('sync');

    const disabledRuntime = stubRuntime();
    disabledRuntime.enable.mockResolvedValueOnce({
      result: { ok: false, error: 'Sync storage request failed.' },
      status: { ...runtime.status, enabled: false },
    });
    const disabledTracking = vi.fn(async () => {});
    const disabled = { ...deps(disabledRuntime), trackFeatureUsed: disabledTracking };
    syncActionHandlers.syncEnable(
      { action: 'syncEnable', passphrase: 'valid-passphrase' },
      {},
      disabled
    );
    await settleHandler();
    expect(disabledTracking).not.toHaveBeenCalled();

    const errorRuntime = stubRuntime();
    errorRuntime.enable.mockRejectedValueOnce(new Error('Incorrect sync passphrase.'));
    const errorTracking = vi.fn(async () => {});
    const errored = { ...deps(errorRuntime), trackFeatureUsed: errorTracking };
    syncActionHandlers.syncEnable(
      { action: 'syncEnable', passphrase: 'wrong-passphrase-123' },
      {},
      errored
    );
    await settleHandler();
    expect(errorTracking).not.toHaveBeenCalled();
    expect(errored.sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Incorrect sync passphrase.',
    });
  });

  it('never records sync telemetry for unauthorized senders and survives tracking failures', async () => {
    const runtime = stubRuntime();
    const trackFeatureUsed = vi.fn(async () => {});
    const unauthorized = { ...deps(runtime, false), trackFeatureUsed };
    syncActionHandlers.syncEnable(
      { action: 'syncEnable', passphrase: 'valid-passphrase' },
      {},
      unauthorized
    );
    await settleHandler();
    expect(trackFeatureUsed).not.toHaveBeenCalled();
    expect(runtime.enable).not.toHaveBeenCalled();

    const rejecting = vi.fn(async () => {
      throw new Error('analytics unavailable');
    });
    const d = { ...deps(runtime), trackFeatureUsed: rejecting };
    syncActionHandlers.syncEnable({ action: 'syncEnable', passphrase: 'valid-passphrase' }, {}, d);
    await settleHandler();
    expect(rejecting).toHaveBeenCalledWith('sync');
    expect(d.sendResponse).toHaveBeenCalledWith({
      success: true,
      result: runtime.result,
      status: runtime.status,
    });
  });

  it('validates the passphrase type and never echoes passphrases in errors', async () => {
    const runtime = stubRuntime();
    const rejected = deps(runtime);
    syncActionHandlers.syncEnable({ action: 'syncEnable', passphrase: 12345 }, {}, rejected);
    await settleHandler();
    expect(runtime.enable).not.toHaveBeenCalled();
    expect(rejected.sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Passphrase must be 8 to 256 characters.',
    });

    runtime.enable.mockRejectedValueOnce(new Error('Incorrect sync passphrase.'));
    const failed = deps(runtime);
    syncActionHandlers.syncEnable(
      { action: 'syncEnable', passphrase: 'wrong-passphrase-123' },
      {},
      failed
    );
    await settleHandler();
    const payload = failed.sendResponse.mock.calls[0][0];
    expect(payload).toEqual({ success: false, error: 'Incorrect sync passphrase.' });
    expect(JSON.stringify(payload)).not.toContain('wrong-passphrase-123');
  });
});
