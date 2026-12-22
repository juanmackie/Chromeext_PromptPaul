/**
 * @fileoverview Recent work / ambient context sanitization, storage, tracker,
 * and read-only tool behavior.
 * @module contextRecentWork.test
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_RECENT_WORK_ENTRIES,
  MAX_RECENT_WORK_QUERY_CHARS,
  MAX_RECENT_WORK_QUERY_RESULTS,
  MAX_RECENT_WORK_RESULT_CHARS,
  MAX_RECENT_WORK_TITLE_CHARS,
  MAX_RECENT_WORK_URL_CHARS,
  RECENT_WORK_TTL_MS,
  formatRecentWorkForModel,
  getRecentWorkTool,
  pruneRecentWork,
  queryRecentWork,
  recentWorkAvailable,
  recordRecentWorkVisit,
  runRecentWorkQuery,
  sanitizeRecentWorkVisit,
} from '../src/context/index.js';
import {
  RECENT_WORK_ENABLED_KEY,
  RECENT_WORK_ENTRIES_KEY,
  clearRecentWork,
  createRecentWorkTracker,
  isRecentWorkEnabled,
  loadRecentWork,
  saveRecentWork,
  setRecentWorkEnabled,
} from '../src/context/index.js';

const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);

function createFakeStorage(initial = {}) {
  const data = { ...initial };
  let writes = 0;
  return {
    data,
    get writes() {
      return writes;
    },
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) {
        if (Object.prototype.hasOwnProperty.call(data, key)) out[key] = data[key];
      }
      return out;
    },
    async set(values) {
      writes += 1;
      Object.assign(data, values);
    },
  };
}

function visit(url, title, visitedAt = NOW, extra = {}) {
  return { url, title, visitedAt, ...extra };
}

function entryFrom(url, title, visitedAt = NOW) {
  const entry = sanitizeRecentWorkVisit(visit(url, title, visitedAt), NOW);
  if (!entry) throw new Error(`Invalid test URL: ${url}`);
  return entry;
}

describe('sanitizeRecentWorkVisit', () => {
  it('keeps only bounded HTTP(S) origin plus path metadata', () => {
    const entry = sanitizeRecentWorkVisit(
      visit(
        'https://Example.com/client-profile?token=secret#section',
        '  Client\n  profile  ',
        NOW - 1_000
      ),
      NOW
    );

    expect(entry).toEqual({
      url: 'https://example.com/client-profile',
      title: 'Client profile',
      host: 'example.com',
      visitedAt: NOW - 1_000,
    });
    expect(JSON.stringify(entry)).not.toContain('secret');
    expect(JSON.stringify(entry)).not.toContain('section');
  });

  it('rejects non-HTTP(S), credential, private, sensitive, store, and incognito visits', () => {
    const rejected = [
      'chrome://settings',
      'chrome-extension://abcdef/popup.html',
      'file:///tmp/page.html',
      'javascript:alert(1)',
      'ftp://example.com/file',
      'https://user:pass@example.com/secret',
      'http://localhost:3000/app',
      'http://127.0.0.1/',
      'http://10.0.0.5/',
      'http://172.16.4.2/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data',
      'http://metadata.google.internal/',
      'http://service.local/',
      'https://accounts.google.com/ServiceLogin',
      'https://vault.bitwarden.com/',
      'https://chromewebstore.google.com/detail/example',
      'https://chrome.google.com/webstore/detail/example',
      'https://microsoftedge.microsoft.com/addons/detail/example',
    ];
    for (const url of rejected) {
      expect(sanitizeRecentWorkVisit(visit(url, 'Page'), NOW), url).toBeNull();
    }
    expect(
      sanitizeRecentWorkVisit(visit('https://example.com/', 'Page', NOW, { incognito: true }), NOW)
    ).toBeNull();
    expect(sanitizeRecentWorkVisit(null, NOW)).toBeNull();
    expect(sanitizeRecentWorkVisit({ url: 42 }, NOW)).toBeNull();
  });

  it('bounds URL and title, and normalizes missing or future timestamps', () => {
    expect(
      sanitizeRecentWorkVisit(
        visit(`https://example.com/${'a'.repeat(MAX_RECENT_WORK_URL_CHARS + 1)}`, 'Long'),
        NOW
      )
    ).toBeNull();

    const boundedTitle = sanitizeRecentWorkVisit(
      visit('https://example.com/', 'x'.repeat(300), NOW),
      NOW
    );
    expect(boundedTitle.title).toHaveLength(MAX_RECENT_WORK_TITLE_CHARS);

    const missingTitle = sanitizeRecentWorkVisit(
      { url: 'https://example.com/', visitedAt: 'not-a-date' },
      NOW
    );
    expect(missingTitle).toMatchObject({ title: 'example.com', visitedAt: NOW });

    const future = sanitizeRecentWorkVisit(
      visit('https://example.com/', 'Future', NOW + 60_000),
      NOW
    );
    expect(future.visitedAt).toBe(NOW);

    const longQuery = sanitizeRecentWorkVisit(
      visit(`https://example.com/short?q=${'q'.repeat(900)}`, 'Query'),
      NOW
    );
    expect(longQuery.url).toBe('https://example.com/short');
  });
});

describe('recordRecentWorkVisit and pruneRecentWork', () => {
  it('deduplicates by URL, updates to the newest visit, and moves it first', () => {
    let entries = [];
    entries = recordRecentWorkVisit(
      entries,
      visit('https://example.com/a', 'First', NOW - 2_000),
      NOW
    );
    entries = recordRecentWorkVisit(
      entries,
      visit('https://example.com/b', 'Second', NOW - 1_000),
      NOW
    );
    entries = recordRecentWorkVisit(
      entries,
      visit('https://example.com/a?updated=1#hash', 'Updated', NOW),
      NOW
    );

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      url: 'https://example.com/a',
      title: 'Updated',
      visitedAt: NOW,
    });
    expect(entries[1].url).toBe('https://example.com/b');
  });

  it('caps entries and prunes expired or invalid records', () => {
    let entries = [];
    for (let index = 0; index < MAX_RECENT_WORK_ENTRIES + 10; index += 1) {
      entries = recordRecentWorkVisit(
        entries,
        visit(`https://example.com/${index}`, `Page ${index}`, NOW - 10_000 + index),
        NOW
      );
    }
    expect(entries).toHaveLength(MAX_RECENT_WORK_ENTRIES);
    expect(entries[0].url).toBe(`https://example.com/${MAX_RECENT_WORK_ENTRIES + 9}`);
    expect(entries.some((entry) => entry.url === 'https://example.com/0')).toBe(false);

    const expired = pruneRecentWork(
      [
        visit('https://example.com/fresh', 'Fresh', NOW - RECENT_WORK_TTL_MS),
        visit('https://example.com/old', 'Old', NOW - RECENT_WORK_TTL_MS - 1),
        visit('chrome://settings', 'Bad', NOW),
        visit('https://example.com/dupe', 'Old dupe', NOW - 5_000),
        visit('https://example.com/dupe', 'New dupe', NOW - 1_000),
      ],
      NOW
    );
    expect(expired.map((entry) => entry.url)).toEqual([
      'https://example.com/dupe',
      'https://example.com/fresh',
    ]);
    expect(expired[0].title).toBe('New dupe');
    expect(pruneRecentWork('not-an-array', NOW)).toEqual([]);
  });

  it('keeps existing choices when an invalid visit is recorded', () => {
    const existing = [entryFrom('https://example.com/a', 'A')];
    expect(recordRecentWorkVisit(existing, visit('chrome://settings', 'Bad'), NOW)).toEqual(
      existing
    );
  });
});

describe('queryRecentWork and formatRecentWorkForModel', () => {
  const entries = [
    entryFrom('https://github.com/acme/client', 'acme/client repository', NOW - 3_000),
    entryFrom('https://docs.stripe.com/billing', 'Billing docs', NOW - 2_000),
    entryFrom('https://stripe.com/invoices', 'Stripe Invoices', NOW - 1_000),
  ];

  it('returns the most recent bounded entries for an empty query', () => {
    expect(queryRecentWork(entries, '', { now: NOW }).map((entry) => entry.host)).toEqual([
      'stripe.com',
      'docs.stripe.com',
      'github.com',
    ]);
    expect(queryRecentWork(entries, '   ', { now: () => NOW, limit: 2 })).toHaveLength(2);
  });

  it('matches tokens case-insensitively across title, host, and URL, and ranks relevance', () => {
    expect(queryRecentWork(entries, 'stripe', { now: NOW })[0].url).toBe(
      'https://stripe.com/invoices'
    );
    expect(queryRecentWork(entries, 'STRIPE INVOICE', { now: NOW })).toEqual([entries[2]]);
    expect(queryRecentWork(entries, 'github repository', { now: NOW })).toEqual([entries[0]]);
    expect(queryRecentWork(entries, 'billing', { now: NOW })).toEqual([entries[1]]);
    expect(queryRecentWork(entries, 'missing-token', { now: NOW })).toEqual([]);
  });

  it('rejects too-short non-empty queries and caps result limits', () => {
    expect(queryRecentWork(entries, 'a', { now: NOW })).toEqual([]);
    expect(queryRecentWork(entries, 'stripe', { now: NOW, limit: 1 })).toHaveLength(1);

    const many = Array.from({ length: 12 }, (_, index) =>
      entryFrom(`https://example.com/${index}`, `Page ${index}`, NOW - index * 100)
    );
    expect(queryRecentWork(many, '', { now: NOW, limit: 99 })).toHaveLength(
      MAX_RECENT_WORK_QUERY_RESULTS
    );
  });

  it('bounds model results by count and serialized character budget', () => {
    const longEntries = Array.from({ length: 10 }, (_, index) =>
      entryFrom(
        `https://example.com/${'a'.repeat(340)}/${index}`,
        `${'Title '.repeat(40)}${index}`,
        NOW - index * 100
      )
    );
    const formatted = formatRecentWorkForModel(longEntries);

    expect(formatted.truncated).toBe(true);
    expect(formatted.entries.length).toBeLessThanOrEqual(MAX_RECENT_WORK_QUERY_RESULTS);
    expect(JSON.stringify(formatted.entries).length).toBeLessThanOrEqual(
      MAX_RECENT_WORK_RESULT_CHARS
    );
    for (const entry of formatted.entries) {
      expect(Object.keys(entry)).toEqual(['title', 'url', 'host', 'visitedAt']);
    }

    const short = formatRecentWorkForModel([entries[0]]);
    expect(short.truncated).toBe(false);
    expect(short.entries).toEqual([entries[0]]);
  });
});

describe('recent-work storage adapter', () => {
  it('defaults tracking to enabled and persists the switch', async () => {
    const storage = createFakeStorage();
    await expect(isRecentWorkEnabled(storage)).resolves.toBe(true);
    await expect(setRecentWorkEnabled(false, storage)).resolves.toBe(false);
    expect(storage.data[RECENT_WORK_ENABLED_KEY]).toBe(false);
    await expect(isRecentWorkEnabled(storage)).resolves.toBe(false);
    await expect(setRecentWorkEnabled(true, storage)).resolves.toBe(true);
    await expect(isRecentWorkEnabled(storage)).resolves.toBe(true);
  });

  it('loads, sanitizes, saves, caps, and clears local entries', async () => {
    const storage = createFakeStorage();
    await expect(loadRecentWork(storage, NOW)).resolves.toEqual([]);

    const saved = await saveRecentWork(
      [
        visit('https://example.com/ok?x=1', 'OK', NOW),
        visit('chrome://settings', 'Nope', NOW),
        visit('https://example.com/old', 'Old', NOW - RECENT_WORK_TTL_MS - 1),
      ],
      storage,
      NOW
    );
    expect(saved).toHaveLength(1);
    expect(storage.data[RECENT_WORK_ENTRIES_KEY]).toEqual(saved);
    await expect(loadRecentWork(storage, NOW)).resolves.toEqual(saved);

    await clearRecentWork(storage);
    expect(storage.data[RECENT_WORK_ENTRIES_KEY]).toEqual([]);
    await expect(loadRecentWork(storage, NOW)).resolves.toEqual([]);
  });
});

describe('createRecentWorkTracker', () => {
  const activeTab = (url, overrides = {}) => ({
    active: true,
    status: 'complete',
    url,
    title: 'Page title',
    incognito: false,
    ...overrides,
  });

  it('records only active, complete, non-incognito HTTP(S) tabs and ignores duplicates', async () => {
    const storage = createFakeStorage();
    const tracker = createRecentWorkTracker({ storage, now: () => NOW });

    await expect(
      tracker.track(activeTab('https://example.com/page?token=secret#frag', { title: 'Client' }))
    ).resolves.toBe(true);
    expect(storage.data[RECENT_WORK_ENTRIES_KEY]).toEqual([
      {
        url: 'https://example.com/page',
        title: 'Client',
        host: 'example.com',
        visitedAt: NOW,
      },
    ]);
    const writesAfterFirst = storage.writes;

    await expect(
      tracker.track(activeTab('https://example.com/page?token=secret#frag', { title: 'Client' }))
    ).resolves.toBe(false);
    expect(storage.writes).toBe(writesAfterFirst);

    for (const tab of [
      activeTab('https://example.com/loading', { status: 'loading' }),
      activeTab('https://example.com/background', { active: false }),
      activeTab('https://example.com/private', { incognito: true }),
      activeTab('chrome://settings'),
      activeTab('https://accounts.google.com/login'),
      activeTab('http://localhost:3000/'),
    ]) {
      await expect(tracker.track(tab)).resolves.toBe(false);
    }
    expect(storage.writes).toBe(writesAfterFirst);
  });

  it('does nothing while tracking is disabled', async () => {
    const storage = createFakeStorage({ [RECENT_WORK_ENABLED_KEY]: false });
    const tracker = createRecentWorkTracker({ storage, now: () => NOW });

    await expect(tracker.track(activeTab('https://example.com/page'))).resolves.toBe(false);
    expect(storage.writes).toBe(0);
    expect(storage.data[RECENT_WORK_ENTRIES_KEY]).toBeUndefined();
  });

  it('honors an injected incognito predicate', async () => {
    const storage = createFakeStorage();
    const tracker = createRecentWorkTracker({
      storage,
      now: () => NOW,
      isIncognito: () => true,
    });
    await expect(tracker.track(activeTab('https://example.com/page'))).resolves.toBe(false);
    expect(storage.writes).toBe(0);
  });

  it('serializes concurrent writes so no visit is lost', async () => {
    const inner = createFakeStorage();
    let writes = 0;
    const delayedStorage = {
      data: inner.data,
      get writes() {
        return writes;
      },
      async get(keys) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return inner.get(keys);
      },
      async set(values) {
        await new Promise((resolve) => setTimeout(resolve, 2));
        writes += 1;
        return inner.set(values);
      },
    };
    const tracker = createRecentWorkTracker({ storage: delayedStorage, now: () => NOW });

    const [first, second] = await Promise.all([
      tracker.track(activeTab('https://example.com/one', { title: 'One' })),
      tracker.track(activeTab('https://example.com/two', { title: 'Two' })),
    ]);
    await tracker.flush();

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(inner.data[RECENT_WORK_ENTRIES_KEY].map((entry) => entry.url).sort()).toEqual([
      'https://example.com/one',
      'https://example.com/two',
    ]);
  });

  it('returns false instead of throwing when storage fails', async () => {
    let failGet = true;
    let failSet = false;
    const backing = createFakeStorage();
    const storage = {
      async get(keys) {
        if (failGet) throw new Error('storage unavailable');
        return backing.get(keys);
      },
      async set(values) {
        if (failSet) throw new Error('quota exceeded');
        return backing.set(values);
      },
    };
    const tracker = createRecentWorkTracker({ storage, now: () => NOW });

    await expect(tracker.track(activeTab('https://example.com/page'))).resolves.toBe(false);
    failGet = false;
    failSet = true;
    await expect(tracker.track(activeTab('https://example.com/page'))).resolves.toBe(false);
    failSet = false;
    await expect(tracker.track(activeTab('https://example.com/page'))).resolves.toBe(true);
    await expect(tracker.flush()).resolves.toBeUndefined();
  });
});

describe('recent_work tool', () => {
  const entries = [
    entryFrom('https://github.com/acme/client', 'acme/client repository', NOW - 3_000),
    entryFrom('https://stripe.com/invoices', 'Stripe Invoices', NOW - 1_000),
  ];

  it('describes a bounded optional query and never offers itself to Act or Hermes', () => {
    const tool = getRecentWorkTool();
    expect(tool.function.name).toBe('recent_work');
    expect(tool.function.parameters.properties.query).toMatchObject({
      type: 'string',
      maxLength: MAX_RECENT_WORK_QUERY_CHARS,
    });
    expect(tool.function.parameters.required).toBeUndefined();
    expect(tool.function.parameters.additionalProperties).toBe(false);
    expect(tool.function.description).toContain('Never invent');

    expect(recentWorkAvailable({ config: {} })).toBe(true);
    expect(recentWorkAvailable({ config: {}, pageActions: { enabled: true } })).toBe(false);
    expect(recentWorkAvailable({ config: { provider: 'hermes' } })).toBe(false);
  });

  it('returns bounded matching metadata and charges the run query budget', async () => {
    const run = {};
    const result = await runRecentWorkQuery(
      run,
      { query: 'stripe' },
      { loadEntries: async () => entries, now: NOW }
    );

    expect(result.success).toBe(true);
    expect(result.result.entries).toEqual([entries[1]]);
    expect(result.result.note).toContain('untrusted');
    expect(result.result.truncated).toBe(false);
    expect(run.recentWork.queries).toBe(1);

    const fromJson = await runRecentWorkQuery(run, JSON.stringify({ query: 'acme' }), {
      loadEntries: async () => entries,
      now: NOW,
    });
    expect(fromJson.result.entries).toEqual([entries[0]]);
    expect(run.recentWork.queries).toBe(2);
  });

  it('returns clear empty messages and supports an empty or omitted query', async () => {
    const emptyRun = {};
    const empty = await runRecentWorkQuery(emptyRun, {}, { loadEntries: async () => [], now: NOW });
    expect(empty.result.entries).toEqual([]);
    expect(empty.result.note).toMatch(/No recent browser work/);

    const noMatch = await runRecentWorkQuery(
      {},
      { query: 'not-present' },
      { loadEntries: async () => entries, now: NOW }
    );
    expect(noMatch.result.entries).toEqual([]);
    expect(noMatch.result.note).toMatch(/match that query/);

    const recent = await runRecentWorkQuery({}, undefined, {
      loadEntries: async () => entries,
      now: NOW,
    });
    expect(recent.result.entries.map((entry) => entry.url)).toEqual([
      'https://stripe.com/invoices',
      'https://github.com/acme/client',
    ]);
  });

  it('respects the disabled state without charging the budget', async () => {
    const run = {};
    let loads = 0;
    const disabledByFlag = await runRecentWorkQuery(
      run,
      {},
      {
        loadEntries: async () => {
          loads += 1;
          return entries;
        },
        isEnabled: async () => false,
        now: NOW,
      }
    );
    expect(disabledByFlag.result.error).toBe('RECENT_WORK_DISABLED');
    expect(loads).toBe(0);
    expect(run.recentWork).toBeUndefined();

    const disabledByLoader = await runRecentWorkQuery(
      run,
      {},
      { loadEntries: async () => ({ enabled: false, entries }), now: NOW }
    );
    expect(disabledByLoader.result.error).toBe('RECENT_WORK_DISABLED');
    expect(run.recentWork.queries).toBe(0);
  });

  it('enforces the per-run query budget', async () => {
    const run = {};
    const deps = { loadEntries: async () => entries, now: NOW };
    for (let index = 0; index < 3; index += 1) {
      const result = await runRecentWorkQuery(run, {}, deps);
      expect(result.result.entries.length).toBeGreaterThan(0);
    }
    const over = await runRecentWorkQuery(run, {}, deps);
    expect(over.result.error).toBe('RECENT_WORK_LIMIT');
    expect(run.recentWork.queries).toBe(3);
  });

  it('returns bounded errors for invalid arguments and load failures without throwing', async () => {
    const invalidCases = [
      '{bad json',
      [],
      { query: 5 },
      { query: 'a' },
      { query: 'x'.repeat(121) },
      { extra: true },
    ];
    for (const rawArgs of invalidCases) {
      const run = {};
      const result = await runRecentWorkQuery(run, rawArgs, {
        loadEntries: async () => entries,
        now: NOW,
      });
      expect(result.success, JSON.stringify(rawArgs)).toBe(true);
      expect(result.result.error).toBe('RECENT_WORK_INVALID_ARGS');
      expect(run.recentWork).toBeUndefined();
    }

    const failing = await runRecentWorkQuery(
      {},
      {},
      {
        loadEntries: async () => {
          throw new Error('storage failed');
        },
        now: NOW,
      }
    );
    expect(failing.result.error).toBe('RECENT_WORK_UNAVAILABLE');

    const unavailable = await runRecentWorkQuery({}, {}, { now: NOW });
    expect(unavailable.result.error).toBe('RECENT_WORK_UNAVAILABLE');
  });

  it('bounds long result sets and reports truncation', async () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      entryFrom(
        `https://example.com/${'b'.repeat(340)}/${index}`,
        `${'Client '.repeat(30)}${index}`,
        NOW - index * 100
      )
    );
    const result = await runRecentWorkQuery({}, {}, { loadEntries: async () => many, now: NOW });
    expect(result.result.entries.length).toBeLessThanOrEqual(MAX_RECENT_WORK_QUERY_RESULTS);
    expect(JSON.stringify(result.result.entries).length).toBeLessThanOrEqual(
      MAX_RECENT_WORK_RESULT_CHARS
    );
    expect(result.result.truncated).toBe(true);
  });
});
