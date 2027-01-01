import { describe, expect, it } from 'vitest';
import { OPTIONS_STARTUP_LOCAL_KEYS, createOptionsStorage } from '../src/options/OptionsStorage.js';
import { normalizeInstructionRecord } from '../src/options/OptionsInstructions.js';
import { MAX_IMPORTED_RECORDS } from '../src/options/OptionsLimits.js';

function createFakeLocal(initial = {}) {
  const data = new Map(Object.entries(initial));
  const calls = { get: [], set: [], remove: [] };
  const heldSets = [];
  let holdSetsCount = 0;
  let failNextSet = false;
  let holdResolver = null;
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
      for (const key of list) if (data.has(key)) result[key] = data.get(key);
      callback(result);
    },
    set(values, callback) {
      calls.set.push(values);
      if (failNextSet) {
        failNextSet = false;
        throw new Error('Storage write failed.');
      }
      if (holdSetsCount > 0) {
        holdSetsCount -= 1;
        heldSets.push({ values, callback });
        holdResolver?.();
        holdResolver = null;
        return;
      }
      for (const [key, value] of Object.entries(values)) data.set(key, value);
      callback?.();
    },
    remove(key, callback) {
      calls.remove.push(key);
      data.delete(key);
      callback?.();
    },
  };
  return {
    area,
    data,
    calls,
    holdNextSets(count = 1) {
      holdSetsCount = count;
    },
    waitForHeldSet() {
      if (heldSets.length) return Promise.resolve();
      return new Promise((resolve) => {
        holdResolver = resolve;
      });
    },
    releaseNextSet() {
      const entry = heldSets.shift();
      if (!entry) return false;
      for (const [key, value] of Object.entries(entry.values)) data.set(key, value);
      entry.callback?.();
      return true;
    },
    failNextSet() {
      failNextSet = true;
    },
  };
}

function createFakeChanges() {
  const listeners = [];
  return {
    target: {
      addListener: (listener) => listeners.push(listener),
      removeListener: (listener) => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      },
    },
    emit(changes, areaName = 'local') {
      for (const listener of [...listeners]) listener(changes, areaName);
    },
  };
}

const instructions = [
  {
    id: 'a',
    name: 'Instruction A',
    content: 'old content',
    tags: [],
    tool_choice: 'none',
    modalities: ['text'],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUpdated: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'b',
    name: 'Instruction B',
    content: 'keep content',
    tags: [],
    tool_choice: 'none',
    modalities: ['text'],
    createdAt: '2026-01-01T00:00:00.000Z',
    lastUpdated: '2026-01-01T00:00:00.000Z',
  },
];

describe('options coalesced local saves', () => {
  it('coalesces 20 rapid record edits into one read and one normalized write with the last value', async () => {
    const fake = createFakeLocal({ instructions });
    const storage = createOptionsStorage({ storage: fake.area });
    const updates = Array.from({ length: 20 }, (_, index) =>
      storage.mutateRecords(
        'instructions',
        { normalize: normalizeInstructionRecord, maxRecords: MAX_IMPORTED_RECORDS },
        (existing) =>
          existing.map((record) =>
            record.id === 'a'
              ? normalizeInstructionRecord({
                  ...record,
                  content: `edit ${index} ${'x'.repeat(1500)}`,
                  lastUpdated: `2026-01-02T00:00:${String(index).padStart(2, '0')}.000Z`,
                })
              : record
          )
      )
    );
    await Promise.all(updates);
    expect(fake.calls.get).toEqual([['instructions']]);
    expect(fake.calls.set).toHaveLength(1);
    const saved = fake.data.get('instructions');
    expect(saved).toHaveLength(2);
    expect(saved[0].content.startsWith('edit 19 ')).toBe(true);
    expect(saved[1].content).toBe('keep content');
  });

  it('serializes writes and merges edits that arrive while a write is in flight in order', async () => {
    const fake = createFakeLocal({ items: [] });
    fake.holdNextSets(1);
    const storage = createOptionsStorage({ storage: fake.area });
    const pending = [storage.mutateLocal('items', (list) => [...(list || []), 'first'])];
    await fake.waitForHeldSet();
    for (let index = 1; index <= 19; index += 1) {
      pending.push(storage.mutateLocal('items', (list) => [...(list || []), `edit-${index}`]));
    }
    fake.releaseNextSet();
    await Promise.all(pending);
    expect(fake.calls.set).toHaveLength(2);
    expect(fake.data.get('items')).toEqual([
      'first',
      ...Array.from({ length: 19 }, (_, index) => `edit-${index + 1}`),
    ]);
  });

  it('isolates updater errors, rejects failed writes, and persists a retry without losing accepted edits', async () => {
    const fake = createFakeLocal({ items: ['seed'] });
    const storage = createOptionsStorage({ storage: fake.area });
    const results = await Promise.allSettled([
      storage.mutateLocal('items', (list) => [...(list || []), 'accepted']),
      storage.mutateLocal('items', () => {
        throw new Error('Updater rejected');
      }),
      storage.mutateLocal('items', (list) => [...(list || []), 'after']),
    ]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(results[1].reason.message).toBe('Updater rejected');
    expect(fake.calls.set).toHaveLength(1);
    expect(fake.data.get('items')).toEqual(['seed', 'accepted', 'after']);

    fake.failNextSet();
    const failed = await storage
      .mutateLocal('items', (list) => [...(list || []), 'retry-me'])
      .then(
        () => ({ ok: true }),
        (error) => ({ ok: false, error })
      );
    expect(failed.ok).toBe(false);
    expect(failed.error.message).toBe('Storage write failed.');
    expect(fake.data.get('items')).toEqual(['seed', 'accepted', 'after']);
    const retried = await storage.mutateLocal('items', (list) => [...(list || []), 'retry-me']);
    expect(retried).toEqual(['seed', 'accepted', 'after', 'retry-me']);
    expect(fake.data.get('items')).toEqual(['seed', 'accepted', 'after', 'retry-me']);
  });

  it('flushes queued saves on explicit flush and blur/pagehide/beforeunload listeners', async () => {
    const fake = createFakeLocal({ items: [] });
    const storage = createOptionsStorage({ storage: fake.area, scheduleTask: () => {} });
    const explicit = storage.mutateLocal('items', (list) => [...(list || []), 'explicit']);
    expect(storage.pendingCount('items')).toBe(1);
    expect(fake.calls.set).toHaveLength(0);
    await storage.flushLocalSaves('items');
    await explicit;
    expect(fake.calls.set).toHaveLength(1);
    expect(fake.data.get('items')).toEqual(['explicit']);

    const listeners = new Map();
    const target = {
      addEventListener: (type, listener) => listeners.set(type, listener),
      removeEventListener: (type, listener) => {
        if (listeners.get(type) === listener) listeners.delete(type);
      },
    };
    const teardown = storage.installFlushListeners(target);
    expect([...listeners.keys()].sort()).toEqual(['beforeunload', 'blur', 'pagehide']);
    for (const type of ['blur', 'pagehide', 'beforeunload']) {
      const value = `flushed-by-${type}`;
      const pending = storage.mutateLocal('items', (list) => [...(list || []), value]);
      listeners.get(type)();
      await pending;
      expect(fake.data.get('items')).toContain(value);
    }
    teardown();
    expect(listeners.size).toBe(0);
  });
});

describe('options local storage bootstrap cache', () => {
  it('batches startup reads into one get and refreshes cached keys on storage changes', async () => {
    const fake = createFakeLocal({
      profiles: [{ id: 'default', name: 'Default' }],
      lastSelectedProfileId: 'default',
      instructions,
      notchEnabled: true,
      memoryEntries: [],
    });
    const changes = createFakeChanges();
    const storage = createOptionsStorage({
      storage: fake.area,
      getOnChanged: () => changes.target,
    });
    await storage.preloadLocal();
    expect(fake.calls.get).toHaveLength(1);
    expect(fake.calls.get[0]).toEqual([...OPTIONS_STARTUP_LOCAL_KEYS]);
    expect(await storage.getLocal(['profiles', 'lastSelectedProfileId'])).toEqual({
      profiles: [{ id: 'default', name: 'Default' }],
      lastSelectedProfileId: 'default',
    });
    expect(await storage.getLocal(['instructions'])).toEqual({ instructions });
    expect(await storage.getLocal(['exaSearchApiKey'])).toEqual({});
    expect(fake.calls.get).toHaveLength(1);

    changes.emit({ notchEnabled: { oldValue: true, newValue: false } });
    expect(await storage.getLocal(['notchEnabled'])).toEqual({ notchEnabled: false });
    expect(fake.calls.get).toHaveLength(1);

    const all = await storage.getLocal(null);
    expect(all.profiles).toEqual([{ id: 'default', name: 'Default' }]);
    expect(fake.calls.get).toHaveLength(2);
    expect(fake.calls.get[1]).toBeNull();
  });

  it('keeps record limits and normalization unchanged through the queue', async () => {
    const fake = createFakeLocal({
      instructions: [...instructions, { id: 'invalid', name: '', content: '' }],
    });
    const storage = createOptionsStorage({ storage: fake.area });
    const result = await storage.mutateRecords(
      'instructions',
      { normalize: normalizeInstructionRecord, maxRecords: 2 },
      (existing) => [
        ...existing,
        normalizeInstructionRecord({
          id: 'c',
          name: 'Instruction C',
          content: 'new content',
        }),
      ]
    );
    expect(result).toHaveLength(2);
    expect(result.map((record) => record.id)).toEqual(['a', 'b']);
    expect(fake.data.get('instructions')).toHaveLength(2);
  });

  it('does not leak secrets into unrelated reads or save errors', async () => {
    const fake = createFakeLocal({
      profiles: [{ id: 'default', apiKey: 'sk-secret-profile-key' }],
      braveSearchApiKey: 'brave-secret-key',
      exaSearchApiKey: 'exa-secret-key',
      notchEnabled: true,
    });
    const storage = createOptionsStorage({ storage: fake.area });
    await storage.preloadLocal();
    const settings = await storage.getLocal(['notchEnabled']);
    expect(settings).toEqual({ notchEnabled: true });
    expect(JSON.stringify(settings)).not.toContain('secret');

    fake.failNextSet();
    const error = await storage.setLocal({ braveSearchApiKey: 'new-secret-key' }).then(
      () => null,
      (failure) => failure
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toContain('new-secret-key');
    expect(await storage.getLocal(['braveSearchApiKey'])).toEqual({
      braveSearchApiKey: 'brave-secret-key',
    });
  });
  it('isolates cached values from caller mutation and supports object-key defaults', async () => {
    const fake = createFakeLocal({ items: ['seed'] });
    const storage = createOptionsStorage({ storage: fake.area });
    const first = await storage.getLocal(['items']);
    first.items.push('poison');
    expect(await storage.getLocal(['items'])).toEqual({ items: ['seed'] });
    const withDefault = await storage.getLocal({ items: ['fallback'], missing: 'default' });
    expect(withDefault).toEqual({ items: ['seed'], missing: 'default' });
  });
  it('rejects a queued mutation when a required storage read fails', async () => {
    const fake = createFakeLocal({ instructions });
    const originalGet = fake.area.get;
    fake.area.get = (keys, callback) => {
      if (Array.isArray(keys) && keys.includes('instructions')) {
        throw new Error('storage read failed');
      }
      originalGet(keys, callback);
    };
    const storage = createOptionsStorage({ storage: fake.area });
    const error = await storage
      .mutateRecords(
        'instructions',
        { normalize: normalizeInstructionRecord, maxRecords: MAX_IMPORTED_RECORDS },
        (existing) => [...existing, instructions[0]]
      )
      .then(
        () => null,
        (failure) => failure
      );
    expect(error).toBeInstanceOf(Error);
    expect(fake.data.get('instructions')).toHaveLength(2);
  });
  it('merges later preloadLocal key batches instead of returning a stale first result', async () => {
    const fake = createFakeLocal({ a: 1, b: 2 });
    const storage = createOptionsStorage({ storage: fake.area });
    expect(await storage.preloadLocal(['a'])).toEqual({ a: 1 });
    expect(await storage.preloadLocal(['b'])).toEqual({ b: 2 });
    expect(fake.calls.get).toHaveLength(2);
  });
});
