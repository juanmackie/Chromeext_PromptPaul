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
import { createMemoryStorage } from './helpers/storage.js';
const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
const eq = (actual, expected) => expect(actual).toBe(expected);
const same = (actual, expected) => expect(actual).toEqual(expected);
const matches = (actual, expected) => expect(actual).toMatchObject(expected);
const createFakeStorage = (initial = {}) => createMemoryStorage(initial);
const visit = (url, title, visitedAt = NOW, extra = {}) => ({ url, title, visitedAt, ...extra });
const sanitized = (url, title, visitedAt = NOW, extra = {}) =>
  sanitizeRecentWorkVisit(visit(url, title, visitedAt, extra), NOW);
function entryFrom(url, title, visitedAt = NOW) {
  const entry = sanitizeRecentWorkVisit(visit(url, title, visitedAt), NOW);
  if (!entry) throw new Error(`Invalid test URL: ${url}`);
  return entry;
}
const urls = (entries) => entries.map((entry) => entry.url);
describe('sanitizeRecentWorkVisit', () => {
  it('keeps only bounded HTTP(S) origin plus path metadata', () => {
    const entry = sanitized(
      'https://Example.com/client-profile?token=secret#section',
      '  Client\n  profile  ',
      NOW - 1_000
    );
    same(entry, {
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
    for (const url of rejected) eq(sanitizeRecentWorkVisit(visit(url, 'Page'), NOW), null);
    eq(sanitized('https://example.com/', 'Page', NOW, { incognito: true }), null);
    eq(sanitizeRecentWorkVisit(null, NOW), null);
    eq(sanitizeRecentWorkVisit({ url: 42 }, NOW), null);
  });
  it('bounds URL and title, and normalizes missing or future timestamps', () => {
    const longUrl = `https://example.com/${'a'.repeat(MAX_RECENT_WORK_URL_CHARS + 1)}`;
    eq(sanitized(longUrl, 'Long'), null);
    const boundedTitle = sanitized('https://example.com/', 'x'.repeat(300));
    eq(boundedTitle.title.length, MAX_RECENT_WORK_TITLE_CHARS);
    const missingTitle = sanitizeRecentWorkVisit(
      { url: 'https://example.com/', visitedAt: 'not-a-date' },
      NOW
    );
    matches(missingTitle, { title: 'example.com', visitedAt: NOW });
    const future = sanitized('https://example.com/', 'Future', NOW + 60_000);
    eq(future.visitedAt, NOW);
    const longQuery = sanitizeRecentWorkVisit(
      visit(`https://example.com/short?q=${'q'.repeat(900)}`, 'Query'),
      NOW
    );
    eq(longQuery.url, 'https://example.com/short');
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
    eq(entries.length, 2);
    matches(entries[0], { url: 'https://example.com/a', title: 'Updated', visitedAt: NOW });
    eq(entries[1].url, 'https://example.com/b');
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
    eq(entries.length, MAX_RECENT_WORK_ENTRIES);
    eq(entries[0].url, `https://example.com/${MAX_RECENT_WORK_ENTRIES + 9}`);
    eq(
      entries.some((entry) => entry.url === 'https://example.com/0'),
      false
    );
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
    same(urls(expired), ['https://example.com/dupe', 'https://example.com/fresh']);
    eq(expired[0].title, 'New dupe');
    same(pruneRecentWork('not-an-array', NOW), []);
  });
  it('keeps existing choices when an invalid visit is recorded', () => {
    const existing = [entryFrom('https://example.com/a', 'A')];
    same(recordRecentWorkVisit(existing, visit('chrome://settings', 'Bad'), NOW), existing);
  });
});
describe('queryRecentWork and formatRecentWorkForModel', () => {
  const entries = [
    entryFrom('https://github.com/acme/client', 'acme/client repository', NOW - 3_000),
    entryFrom('https://docs.stripe.com/billing', 'Billing docs', NOW - 2_000),
    entryFrom('https://stripe.com/invoices', 'Stripe Invoices', NOW - 1_000),
  ];
  const query = (text, options = {}) => queryRecentWork(entries, text, { now: NOW, ...options });
  it('returns the most recent bounded entries for an empty query', () => {
    same(
      query('').map((entry) => entry.host),
      ['stripe.com', 'docs.stripe.com', 'github.com']
    );
    eq(query('   ', { now: () => NOW, limit: 2 }).length, 2);
  });
  it('matches tokens case-insensitively across title, host, and URL, and ranks relevance', () => {
    eq(query('stripe')[0].url, 'https://stripe.com/invoices');
    same(query('STRIPE INVOICE'), [entries[2]]);
    same(query('github repository'), [entries[0]]);
    same(query('billing'), [entries[1]]);
    same(query('missing-token'), []);
  });
  it('rejects too-short non-empty queries and caps result limits', () => {
    same(query('a'), []);
    eq(query('stripe', { limit: 1 }).length, 1);
    const many = Array.from({ length: 12 }, (_, index) =>
      entryFrom(`https://example.com/${index}`, `Page ${index}`, NOW - index * 100)
    );
    eq(queryRecentWork(many, '', { now: NOW, limit: 99 }).length, MAX_RECENT_WORK_QUERY_RESULTS);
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
    eq(formatted.truncated, true);
    expect(formatted.entries.length).toBeLessThanOrEqual(MAX_RECENT_WORK_QUERY_RESULTS);
    expect(JSON.stringify(formatted.entries).length).toBeLessThanOrEqual(
      MAX_RECENT_WORK_RESULT_CHARS
    );
    for (const entry of formatted.entries) {
      same(Object.keys(entry), ['title', 'url', 'host', 'visitedAt']);
    }
    const short = formatRecentWorkForModel([entries[0]]);
    eq(short.truncated, false);
    same(short.entries, [entries[0]]);
  });
});
describe('recent-work storage adapter', () => {
  it('defaults tracking to enabled and persists the switch', async () => {
    const storage = createFakeStorage();
    eq(await isRecentWorkEnabled(storage), true);
    eq(await setRecentWorkEnabled(false, storage), false);
    eq(storage.data[RECENT_WORK_ENABLED_KEY], false);
    eq(await isRecentWorkEnabled(storage), false);
    eq(await setRecentWorkEnabled(true, storage), true);
    eq(await isRecentWorkEnabled(storage), true);
  });
  it('loads, sanitizes, saves, caps, and clears local entries', async () => {
    const storage = createFakeStorage();
    same(await loadRecentWork(storage, NOW), []);
    const saved = await saveRecentWork(
      [
        visit('https://example.com/ok?x=1', 'OK', NOW),
        visit('chrome://settings', 'Nope', NOW),
        visit('https://example.com/old', 'Old', NOW - RECENT_WORK_TTL_MS - 1),
      ],
      storage,
      NOW
    );
    eq(saved.length, 1);
    same(storage.data[RECENT_WORK_ENTRIES_KEY], saved);
    same(await loadRecentWork(storage, NOW), saved);
    await clearRecentWork(storage);
    same(storage.data[RECENT_WORK_ENTRIES_KEY], []);
    same(await loadRecentWork(storage, NOW), []);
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
    eq(
      await tracker.track(
        activeTab('https://example.com/page?token=secret#frag', { title: 'Client' })
      ),
      true
    );
    same(storage.data[RECENT_WORK_ENTRIES_KEY], [
      { url: 'https://example.com/page', title: 'Client', host: 'example.com', visitedAt: NOW },
    ]);
    const writesAfterFirst = storage.writes;
    eq(
      await tracker.track(
        activeTab('https://example.com/page?token=secret#frag', { title: 'Client' })
      ),
      false
    );
    eq(storage.writes, writesAfterFirst);
    for (const tab of [
      activeTab('https://example.com/loading', { status: 'loading' }),
      activeTab('https://example.com/background', { active: false }),
      activeTab('https://example.com/private', { incognito: true }),
      activeTab('chrome://settings'),
      activeTab('https://accounts.google.com/login'),
      activeTab('http://localhost:3000/'),
    ]) {
      eq(await tracker.track(tab), false);
    }
    eq(storage.writes, writesAfterFirst);
  });
  it('does nothing while tracking is disabled', async () => {
    const storage = createFakeStorage({ [RECENT_WORK_ENABLED_KEY]: false });
    const tracker = createRecentWorkTracker({ storage, now: () => NOW });
    eq(await tracker.track(activeTab('https://example.com/page')), false);
    eq(storage.writes, 0);
    eq(storage.data[RECENT_WORK_ENTRIES_KEY], undefined);
  });
  it('honors an injected incognito predicate', async () => {
    const storage = createFakeStorage();
    const tracker = createRecentWorkTracker({ storage, now: () => NOW, isIncognito: () => true });
    eq(await tracker.track(activeTab('https://example.com/page')), false);
    eq(storage.writes, 0);
  });
  it('serializes concurrent writes so no visit is lost', async () => {
    const storage = createMemoryStorage({}, { delay: 2 });
    const tracker = createRecentWorkTracker({ storage, now: () => NOW });
    const [first, second] = await Promise.all([
      tracker.track(activeTab('https://example.com/one', { title: 'One' })),
      tracker.track(activeTab('https://example.com/two', { title: 'Two' })),
    ]);
    await tracker.flush();
    eq(first, true);
    eq(second, true);
    same(urls(storage.data[RECENT_WORK_ENTRIES_KEY]).sort(), [
      'https://example.com/one',
      'https://example.com/two',
    ]);
  });
  it('returns false instead of throwing when storage fails', async () => {
    let failGet = true;
    let failSet = false;
    const backing = createFakeStorage();
    const storage = {
      get: async (keys) => {
        if (failGet) throw new Error('storage unavailable');
        return backing.get(keys);
      },
      set: async (values) => {
        if (failSet) throw new Error('quota exceeded');
        return backing.set(values);
      },
    };
    const tracker = createRecentWorkTracker({ storage, now: () => NOW });
    eq(await tracker.track(activeTab('https://example.com/page')), false);
    failGet = false;
    failSet = true;
    eq(await tracker.track(activeTab('https://example.com/page')), false);
    failSet = false;
    eq(await tracker.track(activeTab('https://example.com/page')), true);
    same(await tracker.flush(), undefined);
  });
});
describe('recent_work tool', () => {
  const entries = [
    entryFrom('https://github.com/acme/client', 'acme/client repository', NOW - 3_000),
    entryFrom('https://stripe.com/invoices', 'Stripe Invoices', NOW - 1_000),
  ];
  it('describes a bounded optional query and never offers itself to Act or Hermes', () => {
    const tool = getRecentWorkTool();
    eq(tool.function.name, 'recent_work');
    matches(tool.function.parameters.properties.query, {
      type: 'string',
      maxLength: MAX_RECENT_WORK_QUERY_CHARS,
    });
    eq(tool.function.parameters.required, undefined);
    eq(tool.function.parameters.additionalProperties, false);
    expect(tool.function.description).toContain('Never invent');
    eq(recentWorkAvailable({ config: {} }), true);
    eq(recentWorkAvailable({ config: {}, pageActions: { enabled: true } }), false);
    eq(recentWorkAvailable({ config: { provider: 'hermes' } }), false);
  });
  it('returns bounded matching metadata and charges the run query budget', async () => {
    const run = {};
    const result = await runRecentWorkQuery(
      run,
      { query: 'stripe' },
      { loadEntries: async () => entries, now: NOW }
    );
    eq(result.success, true);
    same(result.result.entries, [entries[1]]);
    expect(result.result.note).toContain('untrusted');
    eq(result.result.truncated, false);
    eq(run.recentWork.queries, 1);
    const fromJson = await runRecentWorkQuery(run, JSON.stringify({ query: 'acme' }), {
      loadEntries: async () => entries,
      now: NOW,
    });
    same(fromJson.result.entries, [entries[0]]);
    eq(run.recentWork.queries, 2);
  });
  it('returns clear empty messages and supports an empty or omitted query', async () => {
    const empty = await runRecentWorkQuery({}, {}, { loadEntries: async () => [], now: NOW });
    same(empty.result.entries, []);
    expect(empty.result.note).toMatch(/No recent browser work/);
    const noMatch = await runRecentWorkQuery(
      {},
      { query: 'not-present' },
      { loadEntries: async () => entries, now: NOW }
    );
    same(noMatch.result.entries, []);
    expect(noMatch.result.note).toMatch(/match that query/);
    const recent = await runRecentWorkQuery({}, undefined, {
      loadEntries: async () => entries,
      now: NOW,
    });
    same(urls(recent.result.entries), [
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
    eq(disabledByFlag.result.error, 'RECENT_WORK_DISABLED');
    eq(loads, 0);
    eq(run.recentWork, undefined);
    const disabledByLoader = await runRecentWorkQuery(
      run,
      {},
      {
        loadEntries: async () => ({ enabled: false, entries }),
        now: NOW,
      }
    );
    eq(disabledByLoader.result.error, 'RECENT_WORK_DISABLED');
    eq(run.recentWork.queries, 0);
  });
  it('enforces the per-run query budget', async () => {
    const run = {};
    const deps = { loadEntries: async () => entries, now: NOW };
    for (let index = 0; index < 3; index += 1) {
      const result = await runRecentWorkQuery(run, {}, deps);
      expect(result.result.entries.length).toBeGreaterThan(0);
    }
    const over = await runRecentWorkQuery(run, {}, deps);
    eq(over.result.error, 'RECENT_WORK_LIMIT');
    eq(run.recentWork.queries, 3);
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
      eq(result.success, true);
      eq(result.result.error, 'RECENT_WORK_INVALID_ARGS');
      eq(run.recentWork, undefined);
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
    eq(failing.result.error, 'RECENT_WORK_UNAVAILABLE');
    const unavailable = await runRecentWorkQuery({}, {}, { now: NOW });
    eq(unavailable.result.error, 'RECENT_WORK_UNAVAILABLE');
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
    eq(result.result.truncated, true);
  });
});
