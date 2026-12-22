/**
 * @fileoverview Saved-memory validation, caps, dedupe, CRUD, concurrency, and
 * backup normalization contracts.
 * @module memoryStore.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MEMORY_CAPS,
  MEMORY_ENABLED_KEY,
  MEMORY_ENTRIES_KEY,
  createMemoryStore,
  memoryDedupeKey,
  normalizeMemoryEntriesForBackup,
  validateMemoryText,
} from '../src/memory/index.js';

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createMemoryStorage(initial = {}, { delay = 0 } = {}) {
  let data = clone(initial);
  let writesInFlight = 0;
  const wait = () => (delay > 0 ? new Promise((resolve) => setTimeout(resolve, delay)) : null);
  return {
    async get(keys) {
      const snapshot = clone(data);
      if (delay > 0) await wait();
      const result = {};
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(snapshot, key)) result[key] = snapshot[key];
      }
      return result;
    },
    async set(values) {
      writesInFlight += 1;
      if (delay > 0) await wait();
      data = { ...data, ...clone(values) };
      writesInFlight -= 1;
    },
    peek() {
      return clone(data);
    },
    get writesInFlight() {
      return writesInFlight;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('memory text validation', () => {
  it('normalizes whitespace and control characters and enforces the text cap', () => {
    expect(validateMemoryText('  Prefers\u0000 concise \n\n answers  ')).toEqual({
      ok: true,
      text: 'Prefers concise answers',
    });
    expect(validateMemoryText('   \n\t ')).toMatchObject({ ok: false, error: 'MEMORY_EMPTY' });
    expect(validateMemoryText('x'.repeat(MEMORY_CAPS.maxTextChars + 1))).toMatchObject({
      ok: false,
      error: 'MEMORY_TOO_LONG',
    });
    expect(validateMemoryText(`${'word '.repeat(47)}words`)).toMatchObject({
      ok: true,
    });
  });

  it('rejects secret-shaped and sensitive content', () => {
    const rejected = [
      'My password is hunter2',
      'The API key is sk-1234567890abcdefghijklmnop',
      'Bearer eyabcdefghijklmnopqrstuvwxyz',
      '-----BEGIN PRIVATE KEY----- abc',
      'My 2FA code is 123456',
      'OTP: 839201',
      'Recovery code alpha-beta-gamma',
      'Card number 4111 1111 1111 1111',
      'Bank account number 12345678',
      'SSN is 123-45-6789',
      'Authorization: bearer abcdef1234567890',
    ];
    for (const text of rejected) {
      expect(validateMemoryText(text), text).toMatchObject({
        ok: false,
        error: 'MEMORY_SENSITIVE',
      });
    }
  });

  it('rejects URL-only and pasted dump content', () => {
    expect(validateMemoryText('https://example.com/a/long/path?q=1')).toMatchObject({
      ok: false,
      error: 'MEMORY_UNSUPPORTED_CONTENT',
    });
    expect(validateMemoryText('See https://example.com/a and https://example.com/b')).toMatchObject(
      {
        ok: false,
        error: 'MEMORY_UNSUPPORTED_CONTENT',
      }
    );
    expect(validateMemoryText('line one\nline two\nline three\nline four')).toMatchObject({
      ok: false,
      error: 'MEMORY_UNSUPPORTED_CONTENT',
    });
  });

  it('dedupes by case-insensitive normalized text', () => {
    expect(memoryDedupeKey('  Uses   DARK   theme ')).toBe(memoryDedupeKey('uses dark theme'));
  });
});

describe('memory store', () => {
  it('adds, updates timestamps for duplicates, edits, deletes, and clears entries', async () => {
    let tick = 0;
    const storage = createMemoryStorage();
    const store = createMemoryStore({
      storage,
      now: () => `2026-01-0${++tick}T00:00:00.000Z`,
    });

    const first = await store.add('Prefers concise answers');
    expect(first.ok).toBe(true);
    expect(first.duplicate).toBe(false);
    expect(first.entry).toMatchObject({
      text: 'Prefers concise answers',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(first.entry.id.length).toBeLessThanOrEqual(MEMORY_CAPS.maxIdChars);

    const duplicate = await store.add('  prefers   CONCISE answers ');
    expect(duplicate).toMatchObject({ ok: true, duplicate: true });
    expect(duplicate.entry.id).toBe(first.entry.id);
    expect(duplicate.entry.createdAt).toBe(first.entry.createdAt);
    expect(duplicate.entry.updatedAt).toBe('2026-01-02T00:00:00.000Z');
    expect(await store.list()).toHaveLength(1);

    const updated = await store.update(first.entry.id, 'Prefers short answers');
    expect(updated.ok).toBe(true);
    expect(updated.entry.text).toBe('Prefers short answers');
    expect(updated.entry.createdAt).toBe(first.entry.createdAt);

    const second = await store.add('Uses dark mode');
    expect(second.ok).toBe(true);
    const conflict = await store.update(second.entry.id, 'Prefers short answers');
    expect(conflict).toMatchObject({ ok: false, error: 'MEMORY_DUPLICATE' });

    const removed = await store.remove(first.entry.id);
    expect(removed).toMatchObject({ ok: true, removed: true });
    expect(removed.entries.map((entry) => entry.id)).toEqual([second.entry.id]);

    const cleared = await store.clear();
    expect(cleared).toMatchObject({ ok: true, removedCount: 1, entries: [] });
    expect(await store.list()).toEqual([]);
  });

  it('refuses writes at the entry cap without evicting existing entries', async () => {
    const existing = Array.from({ length: MEMORY_CAPS.maxEntries }, (_, index) => ({
      id: `mem_existing_${index}`,
      text: `Existing fact number ${index}`,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const storage = createMemoryStorage({ [MEMORY_ENTRIES_KEY]: existing });
    const store = createMemoryStore({ storage });

    const result = await store.add('One fact too many');
    expect(result).toMatchObject({ ok: false, error: 'MEMORY_LIMIT_REACHED' });
    expect(await store.list()).toHaveLength(MEMORY_CAPS.maxEntries);
    expect(storage.peek()[MEMORY_ENTRIES_KEY]).toHaveLength(MEMORY_CAPS.maxEntries);

    const duplicate = await store.add('existing fact number 3');
    expect(duplicate.ok).toBe(true);
    expect(duplicate.duplicate).toBe(true);
    expect(await store.list()).toHaveLength(MEMORY_CAPS.maxEntries);
  });

  it('serializes concurrent writes so no update is lost', async () => {
    const storage = createMemoryStorage({}, { delay: 5 });
    const store = createMemoryStore({ storage });
    const results = await Promise.all([
      store.add('Fact alpha'),
      store.add('Fact beta'),
      store.add('Fact gamma'),
      store.add('Fact delta'),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    const texts = (await store.list()).map((entry) => entry.text).sort();
    expect(texts).toEqual(['Fact alpha', 'Fact beta', 'Fact delta', 'Fact gamma']);
    expect(storage.peek()[MEMORY_ENTRIES_KEY]).toHaveLength(4);
  });

  it('uses Web Locks so separate store instances serialize concurrent writes', async () => {
    let tail = Promise.resolve();
    const lockCalls = [];
    vi.stubGlobal('navigator', {
      locks: {
        request(name, callback) {
          lockCalls.push(name);
          const pending = tail.then(() => callback());
          tail = pending.catch(() => {});
          return pending;
        },
      },
    });
    const storage = createMemoryStorage({}, { delay: 5 });
    const firstStore = createMemoryStore({ storage });
    const secondStore = createMemoryStore({ storage });
    const results = await Promise.all([
      firstStore.add('Fact one'),
      secondStore.add('Fact two'),
      firstStore.add('Fact three'),
      secondStore.add('Fact four'),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(lockCalls.length).toBe(4);
    expect(lockCalls.every((name) => name === 'promptPaulMemoryStore')).toBe(true);
    expect((await firstStore.list()).map((entry) => entry.text).sort()).toEqual([
      'Fact four',
      'Fact one',
      'Fact three',
      'Fact two',
    ]);
  });

  it('defaults memory enabled to true and persists the toggle', async () => {
    const storage = createMemoryStorage();
    const store = createMemoryStore({ storage });
    expect(await store.isEnabled()).toBe(true);
    expect(await store.setEnabled(false)).toEqual({ ok: true, enabled: false });
    expect(storage.peek()[MEMORY_ENABLED_KEY]).toBe(false);
    expect(await store.isEnabled()).toBe(false);
  });

  it('skips corrupted or disallowed stored entries when reading', async () => {
    const storage = createMemoryStorage({
      [MEMORY_ENTRIES_KEY]: [
        { id: 'ok', text: 'Valid saved fact', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'bad', text: 'My password is hunter2' },
        'not an object',
        null,
      ],
    });
    const store = createMemoryStore({ storage });
    expect(await store.list()).toEqual([
      {
        id: 'ok',
        text: 'Valid saved fact',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });

  it('reports storage failures as bounded error results', async () => {
    const failing = {
      async get() {
        throw new Error('storage unavailable');
      },
      async set() {
        throw new Error('storage unavailable');
      },
    };
    const store = createMemoryStore({ storage: failing });
    expect(await store.add('A fact')).toMatchObject({
      ok: false,
      error: 'MEMORY_STORAGE_ERROR',
    });
    expect(await store.clear()).toMatchObject({ ok: false, error: 'MEMORY_STORAGE_ERROR' });
    expect(await store.setEnabled(true)).toMatchObject({
      ok: false,
      error: 'MEMORY_STORAGE_ERROR',
    });
  });
});

describe('backup normalization', () => {
  it('bounds imported entries, drops invalid or secret records, and dedupes text', () => {
    const result = normalizeMemoryEntriesForBackup([
      {
        id: 'keep-1',
        text: '  Uses   dark mode ',
        createdAt: '2026-01-02T03:04:05.000Z',
        updatedAt: '2026-01-03T03:04:05.000Z',
      },
      { id: 'dup', text: 'uses dark mode' },
      { id: 'secret', text: 'My API key is sk-1234567890abcdefghijklmnop' },
      { id: 'empty', text: '   ' },
      { id: 'bad id!', text: 'Second valid fact' },
      null,
    ]);
    expect(result.valid).toBe(true);
    expect(result.value).toHaveLength(2);
    expect(result.value[0]).toEqual({
      id: 'keep-1',
      text: 'Uses dark mode',
      createdAt: '2026-01-02T03:04:05.000Z',
      updatedAt: '2026-01-03T03:04:05.000Z',
    });
    expect(result.value[1].text).toBe('Second valid fact');
    expect(result.value[1].id.length).toBeLessThanOrEqual(MEMORY_CAPS.maxIdChars);
  });

  it('rejects malformed or over-cap backup arrays', () => {
    expect(normalizeMemoryEntriesForBackup('nope')).toMatchObject({ valid: false });
    expect(
      normalizeMemoryEntriesForBackup(
        Array.from({ length: MEMORY_CAPS.maxEntries + 1 }, (_, index) => ({
          text: `Fact ${index}`,
        }))
      )
    ).toMatchObject({ valid: false });
  });
});
