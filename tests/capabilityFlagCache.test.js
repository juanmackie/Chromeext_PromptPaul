import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAPABILITY_FLAG_STORAGE_KEYS,
  createCapabilityFlagCache,
} from '../src/background/capabilityFlagCache.js';
import { createSearchService } from '../src/background/extraction.js';
import { createCapabilityRegistry } from '../src/orchestrator/RunCapabilities.js';
import { createMemoryStore, MEMORY_ENABLED_KEY, MEMORY_ENTRIES_KEY } from '../src/memory/index.js';
import { isRecentWorkEnabled, RECENT_WORK_ENABLED_KEY } from '../src/context/index.js';

const API_CONFIG = { provider: 'api', modelName: 'gpt-4o' };
const STANDARD_TOOLS = ['read_url', 'look_at_page', 'remember', 'recent_work'];

function createOnChanged() {
  const listeners = [];
  return {
    listeners,
    addListener: vi.fn((listener) => listeners.push(listener)),
    emit(changes, area = 'local') {
      for (const listener of [...listeners]) listener(changes, area);
    },
  };
}

function createStorage(initial = {}) {
  const data = { ...initial };
  const stats = { gets: 0, bytes: 0, keys: [] };
  return {
    data,
    stats,
    async get(keys) {
      stats.gets += 1;
      const requested = Array.isArray(keys) ? keys : [keys];
      stats.keys.push(...requested);
      const result = {};
      for (const key of requested)
        if (Object.prototype.hasOwnProperty.call(data, key)) result[key] = data[key];
      stats.bytes += Buffer.byteLength(JSON.stringify(result));
      return result;
    },
    async set(values) {
      Object.assign(data, values);
    },
  };
}

function installChromeStorage(storage, onChanged) {
  globalThis.chrome = { storage: { local: storage, onChanged } };
}

function createSearchStatusService() {
  return createSearchService({
    ensurePageActionContentScript: vi.fn(),
    executeTabContentExtraction: vi.fn(),
  });
}

function makeRun(overrides = {}) {
  return {
    id: 'run-1',
    config: { ...API_CONFIG },
    pageActions: { enabled: false },
    conversationHistory: [],
    resilience: { wrapUp: false },
    abortController: new AbortController(),
    webSearch: { enabled: false, attempts: 0, outcome: 'idle' },
    ...overrides,
  };
}

function makeHost({ cache, storage, searchService = null }) {
  return {
    webSearchPageReader: vi.fn(),
    pageScreenshotCapture: vi.fn(),
    memoryStore: cache.wrapMemoryStore(createMemoryStore({ storage })),
    recentWorkLoader: vi.fn(async () => []),
    recentWorkEnabledProvider: cache.recentWorkEnabledProvider(() => isRecentWorkEnabled(storage)),
    webSearchStatusProvider: searchService
      ? cache.webSearchStatusProvider(() => searchService.webSearchStatusProvider())
      : null,
    activeRuns: new Map(),
    _terminateRun: vi.fn(),
  };
}

const toolNames = (tools) => tools.map((tool) => tool.function.name);

afterEach(() => {
  delete globalThis.chrome;
  vi.restoreAllMocks();
});

describe('capability flag cache', () => {
  it('tracks only the documented availability storage keys', () => {
    expect(CAPABILITY_FLAG_STORAGE_KEYS).toEqual({
      memory: [MEMORY_ENABLED_KEY],
      recentWork: [RECENT_WORK_ENABLED_KEY],
      webSearch: ['searchProvider', 'braveSearchApiKey', 'exaSearchApiKey'],
    });
  });

  it('caches a flag and dedupes concurrent reads', async () => {
    const onChanged = createOnChanged();
    const cache = createCapabilityFlagCache({ onChanged });
    let resolveLoad;
    const load = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        })
    );
    const provider = cache.memoryEnabledProvider(load);
    const first = provider();
    const second = provider();
    expect(load).toHaveBeenCalledTimes(1);
    resolveLoad(true);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    await expect(provider()).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
    expect(onChanged.addListener).toHaveBeenCalledTimes(1);
  });

  it('clears only the flags whose storage keys changed', async () => {
    const onChanged = createOnChanged();
    const cache = createCapabilityFlagCache({ onChanged });
    const loads = {
      memory: vi.fn(async () => true),
      recentWork: vi.fn(async () => true),
      webSearch: vi.fn(async () => true),
    };
    const memory = cache.memoryEnabledProvider(loads.memory);
    const recentWork = cache.recentWorkEnabledProvider(loads.recentWork);
    const webSearch = cache.webSearchStatusProvider(loads.webSearch);
    await Promise.all([memory(), recentWork(), webSearch()]);
    onChanged.emit({ unrelatedSetting: { newValue: true } });
    onChanged.emit({ [RECENT_WORK_ENABLED_KEY]: { newValue: false } }, 'sync');
    await Promise.all([memory(), recentWork(), webSearch()]);
    expect(
      [loads.memory, loads.recentWork, loads.webSearch].map((load) => load.mock.calls.length)
    ).toEqual([1, 1, 1]);
    onChanged.emit({ [MEMORY_ENTRIES_KEY]: { newValue: [] } });
    await memory();
    // Availability depends only on MEMORY_ENABLED_KEY; entry writes must not evict it.
    expect(loads.memory).toHaveBeenCalledTimes(1);
    onChanged.emit({ [MEMORY_ENABLED_KEY]: { newValue: false } });
    await memory();
    expect(loads.memory).toHaveBeenCalledTimes(2);
    onChanged.emit({ [RECENT_WORK_ENABLED_KEY]: { newValue: false } });
    await recentWork();
    expect(loads.recentWork).toHaveBeenCalledTimes(2);
    onChanged.emit({ exaSearchApiKey: { newValue: 'key' } });
    await webSearch();
    expect(loads.webSearch).toHaveBeenCalledTimes(2);
    onChanged.emit({ braveSearchApiKey: { newValue: 'key' } });
    await webSearch();
    expect(loads.webSearch).toHaveBeenCalledTimes(3);
  });

  it('does not cache failed reads and retries on the next call', async () => {
    const cache = createCapabilityFlagCache();
    const factories = {
      memory: (load) => cache.memoryEnabledProvider(load),
      recentWork: (load) => cache.recentWorkEnabledProvider(load),
      webSearch: (load) => cache.webSearchStatusProvider(load),
    };
    for (const [flag, factory] of Object.entries(factories)) {
      let attempts = 0;
      const load = async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('storage unavailable');
        return true;
      };
      const provider = factory(load);
      await expect(provider(), flag).rejects.toThrow('storage unavailable');
      await expect(provider(), flag).resolves.toBe(true);
      await expect(provider(), flag).resolves.toBe(true);
      expect(attempts, flag).toBe(2);
    }
  });

  it('retries after a synchronously throwing loader', async () => {
    const cache = createCapabilityFlagCache();
    let attempts = 0;
    const load = () => {
      attempts += 1;
      if (attempts === 1) throw new Error('sync storage failure');
      return Promise.resolve(true);
    };
    const provider = cache.memoryEnabledProvider(load);
    await expect(provider()).rejects.toThrow('sync storage failure');
    await expect(provider()).resolves.toBe(true);
    await expect(provider()).resolves.toBe(true);
    expect(attempts).toBe(2);
  });

  it('does not publish an in-flight read invalidated while it loads', async () => {
    const onChanged = createOnChanged();
    const cache = createCapabilityFlagCache({ onChanged });
    let calls = 0;
    const load = vi.fn(async () => {
      calls += 1;
      await Promise.resolve();
      return calls === 1;
    });
    const provider = cache.memoryEnabledProvider(load);
    const pending = provider();
    onChanged.emit({ [MEMORY_ENABLED_KEY]: { newValue: false } });
    await expect(pending).resolves.toBe(true);
    await expect(provider()).resolves.toBe(false);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('normalizes missing or corrupt values to the same boolean as its consumers', async () => {
    const cache = createCapabilityFlagCache();
    expect(await cache.memoryEnabledProvider(async () => 'yes')()).toBe(false);
    expect(await cache.recentWorkEnabledProvider(async () => undefined)()).toBe(true);
    expect(await cache.webSearchStatusProvider(async () => '')()).toBe(false);
    expect(await createCapabilityFlagCache().webSearchStatusProvider(async () => 0)()).toBe(false);
  });

  it('wraps a memory store without caching or losing its other operations', async () => {
    const cache = createCapabilityFlagCache();
    const store = {
      isEnabled: vi.fn(async () => true),
      add: vi.fn(async (text) => ({ ok: true, text })),
      list: vi.fn(async () => []),
    };
    const wrapped = cache.wrapMemoryStore(store);
    expect(await wrapped.isEnabled()).toBe(true);
    expect(await wrapped.isEnabled()).toBe(true);
    expect(store.isEnabled).toHaveBeenCalledTimes(1);
    await wrapped.add('one');
    await wrapped.add('two');
    expect(store.add.mock.calls).toEqual([['one'], ['two']]);
    expect(await wrapped.list()).toEqual([]);
  });

  it('matches stored fallbacks for missing values and does not cache them twice', async () => {
    const storage = createStorage();
    const cache = createCapabilityFlagCache();
    const wrapped = cache.wrapMemoryStore(createMemoryStore({ storage }));
    const recentWork = cache.recentWorkEnabledProvider(() => isRecentWorkEnabled(storage));
    expect(await wrapped.isEnabled()).toBe(true);
    expect(await wrapped.isEnabled()).toBe(true);
    expect(await recentWork()).toBe(true);
    expect(await recentWork()).toBe(true);
    expect(storage.stats.gets).toBe(2);
  });

  it('returns booleans only and never logs stored secrets', async () => {
    const secret = 'sk-live-supersecret-value';
    const storage = createStorage({ searchProvider: 'brave', braveSearchApiKey: secret });
    const onChanged = createOnChanged();
    installChromeStorage(storage, onChanged);
    const cache = createCapabilityFlagCache({ onChanged });
    const searchService = createSearchStatusService();
    const statusProvider = cache.webSearchStatusProvider(() =>
      searchService.webSearchStatusProvider()
    );
    const spies = ['log', 'warn', 'error', 'info'].map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {})
    );
    expect(typeof (await statusProvider())).toBe('boolean');
    expect(await statusProvider()).toBe(true);
    expect(typeof (await statusProvider())).toBe('boolean');
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      expect(spy.mock.calls.flat().join(' ')).not.toContain(secret);
    }
    expect(storage.stats.gets).toBe(2);
  });
});

describe('capability flags across turns', () => {
  it('reuses cached availability across turns and shared runs', async () => {
    const storage = createStorage({
      memoryEnabled: true,
      recentWorkEnabled: true,
      searchProvider: 'exa',
    });
    const onChanged = createOnChanged();
    installChromeStorage(storage, onChanged);
    const cache = createCapabilityFlagCache({ onChanged });
    const host = makeHost({ cache, storage, searchService: createSearchStatusService() });
    const registry = createCapabilityRegistry();
    const turn = async (run) => {
      expect(await registry.runBeforeTurn(run, host, { phase: 'preflight' })).toBe(true);
      return toolNames(await registry.collectTools(run, host, { kind: 'standard' }));
    };
    const run = makeRun({
      id: 'chat-run',
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
    });
    expect(await turn(run)).toEqual(STANDARD_TOOLS);
    expect([run.memoryToolAvailable, run.recentWorkToolAvailable]).toEqual([true, true]);
    const coldGets = storage.stats.gets;
    expect(coldGets).toBe(3);
    for (let index = 0; index < 20; index += 1) await turn(run);
    const secondRun = makeRun({
      id: 'chat-run-2',
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
    });
    await turn(secondRun);
    expect(storage.stats.gets).toBe(coldGets);
    expect(storage.stats.keys).not.toContain('braveSearchApiKey');
  });

  it('dedupes concurrent cold turns into one read per flag', async () => {
    const storage = createStorage({ memoryEnabled: true, recentWorkEnabled: true });
    const onChanged = createOnChanged();
    const cache = createCapabilityFlagCache({ onChanged });
    const host = makeHost({ cache, storage });
    const registry = createCapabilityRegistry();
    const runs = Array.from({ length: 4 }, (_, index) => makeRun({ id: `run-${index}` }));
    const collected = await Promise.all(
      runs.map((run) => registry.collectTools(run, host, { kind: 'standard' }))
    );
    for (const tools of collected) expect(toolNames(tools)).toEqual(STANDARD_TOOLS);
    expect(storage.stats.gets).toBe(2);
  });

  it('invalidates memory and recent work immediately when storage changes', async () => {
    const storage = createStorage({ memoryEnabled: true, recentWorkEnabled: true });
    const onChanged = createOnChanged();
    const cache = createCapabilityFlagCache({ onChanged });
    const host = makeHost({ cache, storage });
    const registry = createCapabilityRegistry();
    const run = makeRun({ id: 'run-change' });
    expect(toolNames(await registry.collectTools(run, host, { kind: 'standard' }))).toEqual(
      STANDARD_TOOLS
    );
    const coldGets = storage.stats.gets;
    storage.data.memoryEnabled = false;
    storage.data.recentWorkEnabled = false;
    onChanged.emit({
      [MEMORY_ENABLED_KEY]: { newValue: false },
      [RECENT_WORK_ENABLED_KEY]: { newValue: false },
    });
    expect(toolNames(await registry.collectTools(run, host, { kind: 'standard' }))).toEqual([
      'read_url',
      'look_at_page',
    ]);
    expect([run.memoryToolAvailable, run.recentWorkToolAvailable]).toEqual([false, false]);
    expect(storage.stats.gets).toBe(coldGets + 2);
  });

  it('toggles web search when the provider or its key changes', async () => {
    const storage = createStorage({ searchProvider: 'exa' });
    const onChanged = createOnChanged();
    installChromeStorage(storage, onChanged);
    const cache = createCapabilityFlagCache({ onChanged });
    const searchService = createSearchStatusService();
    const statusProvider = cache.webSearchStatusProvider(() =>
      searchService.webSearchStatusProvider()
    );
    expect(await statusProvider()).toBe(true);
    expect(await statusProvider()).toBe(true);
    expect(storage.stats.gets).toBe(1);
    storage.data.searchProvider = 'brave';
    onChanged.emit({ searchProvider: { oldValue: 'exa', newValue: 'brave' } });
    expect(await statusProvider()).toBe(false);
    const braveGets = storage.stats.gets;
    expect(await statusProvider()).toBe(false);
    expect(storage.stats.gets).toBe(braveGets);
    storage.data.braveSearchApiKey = 'brave-key';
    onChanged.emit({ braveSearchApiKey: { newValue: 'brave-key' } });
    expect(await statusProvider()).toBe(true);
    delete storage.data.braveSearchApiKey;
    onChanged.emit({ braveSearchApiKey: { oldValue: 'brave-key' } });
    expect(await statusProvider()).toBe(false);
    storage.data.searchProvider = 'exa';
    onChanged.emit({ searchProvider: { newValue: 'exa' } });
    expect(await statusProvider()).toBe(true);
    const exaGets = storage.stats.gets;
    storage.data.exaSearchApiKey = 'exa-key';
    onChanged.emit({ exaSearchApiKey: { newValue: 'exa-key' } });
    expect(await statusProvider()).toBe(true);
    expect(storage.stats.gets).toBeGreaterThan(exaGets);
  });
});
