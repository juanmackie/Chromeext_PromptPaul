import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDevDiagnostics,
  DEV_DIAGNOSTICS_CONFIG_KEY as CONFIG_KEY,
  DEV_DIAGNOSTICS_STORAGE_KEY as STORAGE_KEY,
  disableDevDiagnostics,
  enableDevDiagnostics,
  getDevDiagnostics,
  getDevDiagnosticsStatus,
  initializeDevDiagnostics,
  isDevDiagnosticsEnabled,
  recordDevDiagnostic,
  recordRemoteDevDiagnostic,
  resetDevDiagnosticsForTests,
} from '../src/utils/devDiagnostics.js';
const MAX_TOTAL_CHARS = 2 * 1024 * 1024;
function createSessionArea(initial = {}) {
  const data = structuredClone(initial);
  const listeners = new Set();
  const stats = {
    entryGets: 0,
    entrySets: 0,
    entryRemoves: 0,
    failNextGet: false,
    failNextSet: false,
  };
  const emit = (changes, areaName) => {
    for (const listener of [...listeners]) listener(changes, areaName);
  };
  const session = {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      if (list.includes(STORAGE_KEY)) stats.entryGets += 1;
      if (stats.failNextGet) {
        stats.failNextGet = false;
        throw new Error('storage get failed');
      }
      const result = {};
      for (const key of list) {
        if (Object.hasOwn(data, key)) result[key] = structuredClone(data[key]);
      }
      return result;
    },
    async set(values) {
      if (Object.hasOwn(values, STORAGE_KEY)) stats.entrySets += 1;
      if (stats.failNextSet) {
        stats.failNextSet = false;
        throw new Error('storage set failed');
      }
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        changes[key] = {
          oldValue: Object.hasOwn(data, key) ? structuredClone(data[key]) : undefined,
          newValue: structuredClone(value),
        };
        data[key] = structuredClone(value);
      }
      emit(changes, 'session');
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      if (list.includes(STORAGE_KEY)) stats.entryRemoves += 1;
      const changes = {};
      for (const key of list) {
        if (!Object.hasOwn(data, key)) continue;
        changes[key] = { oldValue: structuredClone(data[key]), newValue: undefined };
        delete data[key];
      }
      if (Object.keys(changes).length > 0) emit(changes, 'session');
    },
  };
  const onChanged = {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
  };
  return { data, stats, session, onChanged, emit };
}
function installChrome(area) {
  globalThis.chrome = {
    storage: { session: area.session, onChanged: area.onChanged },
    runtime: { sendMessage: vi.fn(async () => null) },
  };
  return area;
}
const seedEntry = (sequence, data = {}) => ({
  schemaVersion: 1,
  sequence,
  timestamp: 1_700_000_000_000 + sequence,
  context: 'background',
  event: 'seed',
  data,
});
const storedSnapshot = (entries) => ({
  schemaVersion: 1,
  updatedAt: 1_700_000_000_000,
  entries,
});
async function startBackground(area) {
  installChrome(area);
  await initializeDevDiagnostics('background');
  await enableDevDiagnostics(60_000);
  return area;
}
describe('dev diagnostics persistence', () => {
  beforeEach(() => {
    resetDevDiagnosticsForTests();
    vi.spyOn(console, 'debug').mockImplementation(() => {});
  });
  afterEach(() => {
    resetDevDiagnosticsForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete globalThis.chrome;
  });
  it('coalesces a synchronous burst into one bounded storage write', async () => {
    vi.useFakeTimers();
    const area = installChrome(createSessionArea());
    await initializeDevDiagnostics('background');
    await enableDevDiagnostics(60_000);
    for (let index = 0; index < 50; index += 1) {
      recordDevDiagnostic('burst', { index });
    }
    expect(area.stats.entrySets).toBe(0);
    await vi.advanceTimersByTimeAsync(250);
    expect(area.stats.entrySets).toBe(1);
    const stored = area.data[STORAGE_KEY];
    expect(stored.schemaVersion).toBe(1);
    expect(typeof stored.updatedAt).toBe('number');
    expect(stored.entries).toHaveLength(50);
    expect(stored.entries[0].data.index).toBe(0);
    expect(stored.entries[49].data.index).toBe(49);
  });
  it('flushes before get and merges entries already in session storage with one load', async () => {
    const area = installChrome(
      createSessionArea({ [STORAGE_KEY]: storedSnapshot([seedEntry(1, { old: true })]) })
    );
    await initializeDevDiagnostics('background');
    await enableDevDiagnostics(60_000);
    recordDevDiagnostic('new_event', { fresh: true });
    expect(area.stats.entrySets).toBe(0);
    const first = await getDevDiagnostics();
    expect(area.stats.entrySets).toBe(1);
    expect(first.entries.map((entry) => entry.event)).toEqual(['seed', 'new_event']);
    expect(area.stats.entryGets).toBe(2);
    recordDevDiagnostic('third_event', { fresh: 2 });
    const second = await getDevDiagnostics();
    expect(second.entries.map((entry) => entry.event)).toEqual([
      'seed',
      'new_event',
      'third_event',
    ]);
    expect(area.stats.entryGets).toBe(3);
  });
  it('reloads stored history after a context restart', async () => {
    const area = installChrome(
      createSessionArea({ [STORAGE_KEY]: storedSnapshot([seedEntry(4, { old: true })]) })
    );
    await startBackground(area);
    recordDevDiagnostic('first_life', {});
    await getDevDiagnostics();
    resetDevDiagnosticsForTests();
    await startBackground(area);
    recordDevDiagnostic('second_life', {});
    const result = await getDevDiagnostics();
    expect(result.entries.map((entry) => entry.event)).toEqual([
      'seed',
      'first_life',
      'second_life',
    ]);
  });
  it('bounds the ring at 2000 entries without re-serializing the ring per event', async () => {
    const seeded = Array.from({ length: 2_000 }, (_, index) =>
      seedEntry(index, { text: 'x'.repeat(20) })
    );
    const area = installChrome(createSessionArea({ [STORAGE_KEY]: storedSnapshot(seeded) }));
    await startBackground(area);
    recordDevDiagnostic('seed_trigger', {});
    await getDevDiagnostics();
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    for (let index = 0; index < 20; index += 1) {
      recordDevDiagnostic('burst_event', { index });
    }
    const result = await getDevDiagnostics();
    const stringifyCalls = stringifySpy.mock.calls.length;
    stringifySpy.mockRestore();
    expect(result.entries).toHaveLength(2_000);
    expect(result.entries[0].event).toBe('seed');
    expect(result.entries[0].sequence).toBe(21);
    expect(result.entries.at(-1).event).toBe('burst_event');
    expect(result.entries.at(-1).data.index).toBe(19);
    expect(stringifyCalls).toBeLessThan(200);
  });
  it('evicts oldest entries to keep the stored snapshot within MAX_TOTAL_CHARS', async () => {
    const seeded = Array.from({ length: 25 }, (_, index) =>
      seedEntry(index, { text: 'x'.repeat(90_000) })
    );
    const area = installChrome(createSessionArea({ [STORAGE_KEY]: storedSnapshot(seeded) }));
    await startBackground(area);
    recordDevDiagnostic('trigger', {});
    const result = await getDevDiagnostics();
    expect(JSON.stringify(result.entries).length).toBeLessThanOrEqual(MAX_TOTAL_CHARS);
    expect(result.entries.length).toBeLessThan(25);
    expect(result.entries[0].sequence).toBeGreaterThan(0);
    expect(result.entries.at(-1).event).toBe('trigger');
  });
  it('flushes pending entries before disable and does not resurrect cleared entries', async () => {
    const area = installChrome(createSessionArea());
    await startBackground(area);
    recordDevDiagnostic('before_disable', {});
    await disableDevDiagnostics();
    expect(area.data[STORAGE_KEY].entries.map((entry) => entry.event)).toEqual(['before_disable']);
    expect(area.data[CONFIG_KEY].enabled).toBe(false);
    expect(getDevDiagnosticsStatus().enabled).toBe(false);
    await enableDevDiagnostics(60_000);
    recordDevDiagnostic('before_clear', {});
    await clearDevDiagnostics();
    expect(area.data[STORAGE_KEY]).toBeUndefined();
    expect(area.data[CONFIG_KEY]).toBeUndefined();
    await vi.waitFor(() => expect(area.stats.entrySets).toBe(2));
    expect(area.stats.entryRemoves).toBe(1);
    expect((await getDevDiagnostics()).entries).toEqual([]);
  });
  it('retries failed loads and writes without losing or corrupting pending entries', async () => {
    const area = installChrome(
      createSessionArea({ [STORAGE_KEY]: storedSnapshot([seedEntry(7, { stored: true })]) })
    );
    await startBackground(area);
    area.stats.failNextGet = true;
    recordDevDiagnostic('first', { n: 1 });
    const afterLoadFailure = await getDevDiagnostics();
    expect(afterLoadFailure.entries.map((entry) => entry.event)).toEqual(['seed']);
    const afterRetry = await getDevDiagnostics();
    expect(afterRetry.entries.map((entry) => entry.event)).toEqual(['seed', 'first']);
    area.stats.failNextSet = true;
    recordDevDiagnostic('second', { n: 2 });
    const afterWriteFailure = await getDevDiagnostics();
    expect(afterWriteFailure.entries.map((entry) => entry.event)).toEqual(['seed', 'first']);
    const afterWriteRetry = await getDevDiagnostics();
    expect(afterWriteRetry.entries.map((entry) => entry.event)).toEqual([
      'seed',
      'first',
      'second',
    ]);
  });
  it('merges pending entries after an external write and drops cached entries after an external clear', async () => {
    const area = await startBackground(installChrome(createSessionArea()));
    recordDevDiagnostic('local_pending', { local: true });
    const external = storedSnapshot([seedEntry(1, { external: true })]);
    area.data[STORAGE_KEY] = structuredClone(external);
    area.emit(
      { [STORAGE_KEY]: { oldValue: undefined, newValue: structuredClone(external) } },
      'session'
    );
    const merged = await getDevDiagnostics();
    expect(merged.entries.map((entry) => entry.event)).toEqual(['seed', 'local_pending']);
    delete area.data[STORAGE_KEY];
    area.emit(
      { [STORAGE_KEY]: { oldValue: structuredClone(merged), newValue: undefined } },
      'session'
    );
    recordDevDiagnostic('after_external_clear', {});
    const after = await getDevDiagnostics();
    expect(after.entries.map((entry) => entry.event)).toEqual(['after_external_clear']);
  });
  it('keeps redaction, entry bounding, and persist:false behavior on record paths', async () => {
    const area = await startBackground(installChrome(createSessionArea()));
    const memoryOnly = recordDevDiagnostic(
      'secret_event',
      {
        apiKey: 'sk-abcdefghijklmnopqrstuvwxyz123456',
        headers: { authorization: 'Bearer token-value', 'x-api-key': 'header-key' },
        message: 'request failed; token=secret-value',
        targetUrl: 'https://example.test/path?token=secret#fragment',
      },
      { persist: false }
    );
    expect(memoryOnly.data).toEqual({
      apiKey: '[REDACTED]',
      headers: { authorization: '[REDACTED]', 'x-api-key': '[REDACTED]' },
      message: 'request failed; token=[REDACTED]',
      targetUrl: 'https://example.test/path',
    });
    expect((await getDevDiagnostics()).entries).toEqual([]);
    expect(area.stats.entrySets).toBe(0);
    expect(
      recordRemoteDevDiagnostic({
        schemaVersion: 1,
        sequence: 99,
        timestamp: 1,
        context: 'chat',
        event: 'remote_event',
        data: { token: 'secret-value', preview: 'ok' },
      })
    ).toBe(true);
    const stored = await getDevDiagnostics();
    expect(stored.entries).toHaveLength(1);
    expect(stored.entries[0].data).toEqual({ token: '[REDACTED]', preview: 'ok' });
    const oversized = recordDevDiagnostic(
      'large_event',
      Array.from({ length: 100 }, () => 'z'.repeat(1_200)),
      { persist: false }
    );
    expect(oversized.data.truncated).toBe(true);
    expect(oversized.data.summary).toEqual({ type: 'array', length: 100 });
  });
  it('routes non-background diagnostics through the runtime message and honors TTL expiry', async () => {
    vi.useFakeTimers();
    const area = installChrome(createSessionArea());
    await initializeDevDiagnostics('chat');
    await enableDevDiagnostics(1_000);
    const sent = [];
    globalThis.chrome.runtime.sendMessage = vi.fn(async (message) => {
      sent.push(message);
      return null;
    });
    const entry = recordDevDiagnostic('chat_loaded', { ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ action: 'devDiagnostic', entry });
    expect(area.stats.entrySets).toBe(0);
    expect(recordDevDiagnostic('quiet', {}, { persist: false })).not.toBeNull();
    expect(sent).toHaveLength(1);
    expect(getDevDiagnosticsStatus().enabled).toBe(true);
    vi.advanceTimersByTime(1_001);
    expect(getDevDiagnosticsStatus()).toEqual({ enabled: false, expiresAt: 0 });
    expect(isDevDiagnosticsEnabled()).toBe(false);
    expect(recordDevDiagnostic('after_expiry', {})).toBeNull();
  });
});

function createRaceArea(initial = {}, options = {}) {
  const data = structuredClone(initial);
  const listeners = new Set();
  const stats = { failNextSet: false };
  const queued = [];
  let deferEmit = options.deferEmit === true;
  const emit = (changes, areaName = 'session') => {
    for (const listener of [...listeners]) listener(changes, areaName);
  };
  const session = {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const result = {};
      for (const key of list)
        if (Object.hasOwn(data, key)) result[key] = structuredClone(data[key]);
      return result;
    },
    async set(values) {
      if (Object.hasOwn(values, STORAGE_KEY)) {
        if (stats.failNextSet) {
          stats.failNextSet = false;
          throw new Error('storage set failed');
        }
        if (options.onSetBeforeWrite) await options.onSetBeforeWrite(values, { emit, data });
      }
      const changes = {};
      for (const [key, value] of Object.entries(values)) {
        changes[key] = {
          oldValue: Object.hasOwn(data, key) ? structuredClone(data[key]) : undefined,
          newValue: structuredClone(value),
        };
        data[key] = structuredClone(value);
      }
      const deliver = () => emit(changes, 'session');
      if (deferEmit) queued.push(deliver);
      else deliver();
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes = {};
      for (const key of list) {
        if (!Object.hasOwn(data, key)) continue;
        changes[key] = { oldValue: structuredClone(data[key]), newValue: undefined };
        delete data[key];
      }
      if (Object.keys(changes).length > 0 && !deferEmit) emit(changes, 'session');
    },
  };
  const onChanged = {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
  };
  return {
    data,
    stats,
    session,
    onChanged,
    emit,
    queued,
    setDeferEmit: (value) => {
      deferEmit = value;
    },
  };
}
describe('dev diagnostics concurrency hardening', () => {
  beforeEach(() => {
    resetDevDiagnosticsForTests();
    vi.spyOn(console, 'debug').mockImplementation(() => {});
  });
  afterEach(() => {
    resetDevDiagnosticsForTests();
    vi.restoreAllMocks();
    delete globalThis.chrome;
  });
  it('ignores stale own-write echoes after many deferred flushes', async () => {
    const area = createRaceArea();
    await startBackground(area);
    area.setDeferEmit(true);
    for (let index = 1; index <= 17; index += 1) {
      recordDevDiagnostic(`e${index}`, { index });
      await getDevDiagnostics();
    }
    for (const deliver of area.queued.splice(0)) deliver();
    recordDevDiagnostic('e18', { index: 18 });
    const result = await getDevDiagnostics();
    expect(result.entries.map((entry) => entry.event)).toEqual(
      Array.from({ length: 18 }, (_, index) => `e${index + 1}`)
    );
  });
  it('merges an external write that arrives during an in-flight flush', async () => {
    let inject = false;
    const area = createRaceArea(
      {},
      {
        onSetBeforeWrite: async (values, context) => {
          if (!inject || !Object.hasOwn(values, STORAGE_KEY)) return;
          inject = false;
          const external = storedSnapshot([seedEntry(99, { external: true })]);
          context.data[STORAGE_KEY] = structuredClone(external);
          context.emit({ [STORAGE_KEY]: { oldValue: undefined, newValue: external } }, 'session');
        },
      }
    );
    await startBackground(area);
    recordDevDiagnostic('local', {});
    inject = true;
    await getDevDiagnostics();
    recordDevDiagnostic('after', {});
    const result = await getDevDiagnostics();
    expect(result.entries.map((entry) => entry.event)).toEqual(['seed', 'local', 'after']);
  });
  it('preserves an external clear that arrives during an in-flight flush', async () => {
    let inject = false;
    const area = createRaceArea(
      {},
      {
        onSetBeforeWrite: async (values, context) => {
          if (!inject || !Object.hasOwn(values, STORAGE_KEY)) return;
          inject = false;
          delete context.data[STORAGE_KEY];
          context.emit(
            {
              [STORAGE_KEY]: {
                oldValue: structuredClone(values[STORAGE_KEY]),
                newValue: undefined,
              },
            },
            'session'
          );
        },
      }
    );
    await startBackground(area);
    recordDevDiagnostic('local', {});
    inject = true;
    const result = await getDevDiagnostics();
    expect(result.entries).toEqual([]);
    expect(area.data[STORAGE_KEY]).toBeUndefined();
  });
  it('keeps local pending entries across two external writes during flush retries', async () => {
    let injections = 0;
    const area = createRaceArea(
      {},
      {
        onSetBeforeWrite: async (values, context) => {
          if (!Object.hasOwn(values, STORAGE_KEY) || injections >= 2) return;
          injections += 1;
          const external = storedSnapshot([seedEntry(100 + injections, { external: true })]);
          context.data[STORAGE_KEY] = structuredClone(external);
          context.emit({ [STORAGE_KEY]: { oldValue: undefined, newValue: external } }, 'session');
        },
      }
    );
    await startBackground(area);
    recordDevDiagnostic('local', {});
    await getDevDiagnostics();
    recordDevDiagnostic('after', {});
    const result = await getDevDiagnostics();
    expect(result.entries.map((entry) => entry.event)).toContain('local');
    expect(result.entries.map((entry) => entry.event)).toContain('after');
  });
  it('retries a failed timer flush automatically', async () => {
    vi.useFakeTimers();
    try {
      const area = createRaceArea();
      await startBackground(area);
      area.stats.failNextSet = true;
      recordDevDiagnostic('one', {});
      await vi.advanceTimersByTimeAsync(250);
      expect(area.data[STORAGE_KEY]).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(area.data[STORAGE_KEY]?.entries.map((entry) => entry.event)).toEqual(['one']);
    } finally {
      vi.useRealTimers();
    }
  });
  it('does not rebuild the diagnostics ring in non-background contexts on storage writes', async () => {
    const entries = Array.from({ length: 2000 }, (_, index) =>
      seedEntry(index, { text: 'x'.repeat(20) })
    );
    const area = createRaceArea({ [STORAGE_KEY]: storedSnapshot(entries) });
    installChrome(area);
    await initializeDevDiagnostics('chat');
    await enableDevDiagnostics(60_000);
    const stringify = vi.spyOn(JSON, 'stringify');
    area.emit(
      { [STORAGE_KEY]: { oldValue: undefined, newValue: structuredClone(area.data[STORAGE_KEY]) } },
      'session'
    );
    expect(stringify.mock.calls.length).toBe(0);
  });
});
