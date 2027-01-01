import { afterEach, describe, expect, it, vi } from 'vitest';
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
  MAX_RECENT_WORK_WRITE_RETRIES,
  RECENT_WORK_ENABLED_KEY,
  RECENT_WORK_ENTRIES_KEY,
  RECENT_WORK_WRITE_COALESCE_MS,
  RECENT_WORK_WRITE_RETRY_MS,
  clearRecentWork,
  createRecentWorkTracker,
  isRecentWorkEnabled,
  loadRecentWork,
  saveRecentWork,
  setRecentWorkEnabled,
} from '../src/context/index.js';
import { createMemoryStorage } from './helpers/storage.js';
import { eq, match as matches, same } from './helpers/assertions.js';
const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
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
  afterEach(() => {
    vi.useRealTimers();
  });
  const activeTab = (url, overrides = {}) => ({
    active: true,
    status: 'complete',
    url,
    title: 'Page title',
    incognito: false,
    ...overrides,
  });
  const countingStorage = (initial, hooks = {}) => {
    const backing = createFakeStorage(initial);
    const counts = { gets: 0, sets: 0, keys: [] };
    const storage = {
      get: async (keys) => {
        counts.gets += 1;
        counts.keys.push(keys);
        if (hooks.beforeGet) await hooks.beforeGet();
        return backing.get(keys);
      },
      set: async (values) => {
        counts.sets += 1;
        return backing.set(values);
      },
    };
    return { backing, counts, storage };
  };
  it('records only active, complete, non-incognito HTTP(S) tabs and ignores duplicates', async () => {
    const storage = createFakeStorage();
    const tracker = createRecentWorkTracker({ storage, now: () => NOW });
    eq(
      await tracker.track(
        activeTab('https://example.com/page?token=secret#frag', { title: 'Client' })
      ),
      true
    );
    await tracker.flush();
    same(storage.data[RECENT_WORK_ENTRIES_KEY], [
      { url: 'https://example.com/page', title: 'Client', host: 'example.com', visitedAt: NOW },
    ]);
    const writesAfterFirst = storage.writes;
    eq(writesAfterFirst, 1);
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
    await tracker.flush();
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
  it('caches enabled state and entries across visits without re-reading storage', async () => {
    const seed = entryFrom('https://example.com/seed', 'Seed', NOW - 5_000);
    const { backing, counts, storage } = countingStorage({
      [RECENT_WORK_ENABLED_KEY]: true,
      [RECENT_WORK_ENTRIES_KEY]: [seed],
    });
    let clock = NOW;
    const tracker = createRecentWorkTracker({ storage, now: () => (clock += 1_000) });
    eq(await tracker.track(activeTab('https://example.com/a', { title: 'A' })), true);
    await tracker.flush();
    eq(counts.gets, 1);
    same(counts.keys[0], [RECENT_WORK_ENABLED_KEY, RECENT_WORK_ENTRIES_KEY]);
    eq(counts.sets, 1);
    eq(await tracker.track(activeTab('https://example.com/b', { title: 'B' })), true);
    eq(await tracker.track(activeTab('https://example.com/b', { title: 'B' })), false);
    eq(await tracker.track(activeTab('https://example.com/a', { title: 'A updated' })), true);
    eq(counts.gets, 1);
    await tracker.flush();
    eq(counts.gets, 1);
    eq(counts.sets, 2);
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), [
      'https://example.com/a',
      'https://example.com/b',
      'https://example.com/seed',
    ]);
    same(backing.data[RECENT_WORK_ENTRIES_KEY][0].title, 'A updated');
    // Our own storage change echo must not invalidate the cache.
    const echo = JSON.parse(JSON.stringify(backing.data[RECENT_WORK_ENTRIES_KEY]));
    tracker.handleStorageChange(
      {
        [RECENT_WORK_ENTRIES_KEY]: {
          oldValue: backing.data[RECENT_WORK_ENTRIES_KEY],
          newValue: echo,
        },
      },
      'local'
    );
    eq(await tracker.track(activeTab('https://example.com/c', { title: 'C' })), true);
    eq(counts.gets, 1);
    await tracker.flush();
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY])[0], 'https://example.com/c');
  });
  it('coalesces rapid SPA updates into one bounded write', async () => {
    vi.useFakeTimers();
    const { backing, counts, storage } = countingStorage({
      [RECENT_WORK_ENABLED_KEY]: true,
      [RECENT_WORK_ENTRIES_KEY]: [],
    });
    let clock = NOW;
    const tracker = createRecentWorkTracker({ storage, now: () => (clock += 1_000) });
    const pending = [];
    for (let index = 0; index < 1_000; index += 1) {
      pending.push(
        tracker.track(
          activeTab(`https://spa.example.com/article/${index}`, { title: `Article ${index}` })
        )
      );
    }
    const results = await Promise.all(pending);
    expect(results.every(Boolean)).toBe(true);
    eq(counts.gets, 1);
    eq(counts.sets, 0);
    same(backing.data[RECENT_WORK_ENTRIES_KEY], []);
    await vi.advanceTimersByTimeAsync(RECENT_WORK_WRITE_COALESCE_MS);
    eq(counts.sets, 1);
    eq(counts.gets, 1);
    const stored = backing.data[RECENT_WORK_ENTRIES_KEY];
    eq(stored.length, MAX_RECENT_WORK_ENTRIES);
    eq(stored[0].url, 'https://spa.example.com/article/999');
    eq(stored[0].title, 'Article 999');
    for (let index = 1; index < stored.length; index += 1) {
      expect(stored[index - 1].visitedAt).toBeGreaterThan(stored[index].visitedAt);
    }
  });
  it('preserves prune, order, TTL, cap, and dedupe semantics when flushing coalesced visits', async () => {
    vi.useFakeTimers();
    const seed = [];
    for (let index = 0; index < MAX_RECENT_WORK_ENTRIES; index += 1) {
      seed.push(
        visit(`https://seed${index}.example.com/page`, `Seed ${index}`, NOW - (index + 1) * 60_000)
      );
    }
    seed.push(visit('https://expired.example.com/gone', 'Expired', NOW - RECENT_WORK_TTL_MS - 1));
    const { backing, counts, storage } = countingStorage({
      [RECENT_WORK_ENABLED_KEY]: true,
      [RECENT_WORK_ENTRIES_KEY]: seed,
    });
    let clock = NOW;
    const tracker = createRecentWorkTracker({ storage, now: () => (clock += 1_000) });
    const rawVisits = [
      visit('https://seed0.example.com/page', 'Seed 0 updated', NOW + 1_000),
      visit('https://example.com/a', 'A one', NOW + 2_000),
      visit('https://example.com/b', 'B one', NOW + 3_000),
      visit('https://example.com/a', 'A two', NOW + 4_000),
    ];
    for (const rawVisit of rawVisits) {
      eq(await tracker.track(activeTab(rawVisit.url, { title: rawVisit.title })), true);
    }
    eq(counts.sets, 0);
    await tracker.flush();
    let expected = seed;
    for (const rawVisit of rawVisits) {
      expected = recordRecentWorkVisit(expected, rawVisit, rawVisit.visitedAt);
    }
    same(backing.data[RECENT_WORK_ENTRIES_KEY], expected);
    eq(backing.data[RECENT_WORK_ENTRIES_KEY][0].url, 'https://example.com/a');
    eq(backing.data[RECENT_WORK_ENTRIES_KEY][0].title, 'A two');
    eq(
      backing.data[RECENT_WORK_ENTRIES_KEY].some((entry) => entry.url.includes('expired')),
      false
    );
    eq(
      backing.data[RECENT_WORK_ENTRIES_KEY].filter((entry) => entry.url === 'https://example.com/a')
        .length,
      1
    );
  });
  it('prunes cached entries past the 24h TTL as visit time advances', async () => {
    const { backing, storage } = countingStorage({
      [RECENT_WORK_ENABLED_KEY]: true,
      [RECENT_WORK_ENTRIES_KEY]: [
        visit('https://example.com/boundary', 'Boundary', NOW - RECENT_WORK_TTL_MS),
        visit('https://example.com/expired', 'Expired', NOW - RECENT_WORK_TTL_MS - 1),
      ],
    });
    let clock = NOW - 1_000;
    const tracker = createRecentWorkTracker({ storage, now: () => (clock += 1_000) });
    eq(await tracker.track(activeTab('https://example.com/a', { title: 'A' })), true);
    await tracker.flush();
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), [
      'https://example.com/a',
      'https://example.com/boundary',
    ]);
    clock = NOW + RECENT_WORK_TTL_MS - 1_000;
    eq(await tracker.track(activeTab('https://example.com/b', { title: 'B' })), true);
    await tracker.flush();
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), [
      'https://example.com/b',
      'https://example.com/a',
    ]);
  });
  it('invalidates cached state immediately on Options pause and clear changes', async () => {
    vi.useFakeTimers();
    const seed = visit('https://example.com/seed', 'Seed', NOW - 1_000);
    const { backing, counts, storage } = countingStorage({
      [RECENT_WORK_ENABLED_KEY]: true,
      [RECENT_WORK_ENTRIES_KEY]: [seed],
    });
    let clock = NOW;
    const tracker = createRecentWorkTracker({ storage, now: () => (clock += 1_000) });
    eq(await tracker.track(activeTab('https://example.com/a', { title: 'A' })), true);
    await tracker.flush();
    eq(counts.gets, 1);
    eq(counts.sets, 1);
    await setRecentWorkEnabled(false, backing);
    tracker.handleStorageChange(
      { [RECENT_WORK_ENABLED_KEY]: { oldValue: true, newValue: false } },
      'local'
    );
    eq(await tracker.track(activeTab('https://example.com/b', { title: 'B' })), false);
    eq(counts.gets, 1);
    eq(counts.sets, 1);
    tracker.handleStorageChange(
      { [RECENT_WORK_ENABLED_KEY]: { oldValue: false, newValue: true } },
      'local'
    );
    eq(await tracker.track(activeTab('https://example.com/b', { title: 'B' })), true);
    const beforeClear = backing.data[RECENT_WORK_ENTRIES_KEY];
    await clearRecentWork(backing);
    tracker.handleStorageChange(
      { [RECENT_WORK_ENTRIES_KEY]: { oldValue: beforeClear, newValue: [] } },
      'local'
    );
    await vi.advanceTimersByTimeAsync(RECENT_WORK_WRITE_COALESCE_MS * 2);
    eq(counts.sets, 1);
    same(backing.data[RECENT_WORK_ENTRIES_KEY], []);
    eq(await tracker.track(activeTab('https://example.com/c', { title: 'C' })), true);
    await tracker.flush();
    eq(counts.gets, 1);
    eq(counts.sets, 2);
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), ['https://example.com/c']);
  });
  it('loads existing entries on a cold start and keeps them across a worker restart', async () => {
    const { backing, counts, storage } = countingStorage({
      [RECENT_WORK_ENABLED_KEY]: true,
      [RECENT_WORK_ENTRIES_KEY]: [
        entryFrom('https://example.com/recent', 'Recent', NOW - 1_000),
        entryFrom('https://example.com/expired', 'Expired', NOW - RECENT_WORK_TTL_MS - 1),
      ],
    });
    let clock = NOW;
    const tracker = createRecentWorkTracker({ storage, now: () => (clock += 1_000) });
    eq(await tracker.track(activeTab('https://example.com/new', { title: 'New' })), true);
    await tracker.flush();
    eq(counts.gets, 1);
    eq(counts.sets, 1);
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), [
      'https://example.com/new',
      'https://example.com/recent',
    ]);
    const restarted = createRecentWorkTracker({ storage, now: () => (clock += 1_000) });
    eq(await restarted.track(activeTab('https://example.com/after-restart', { title: 'R' })), true);
    await restarted.flush();
    eq(counts.gets, 2);
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), [
      'https://example.com/after-restart',
      'https://example.com/new',
      'https://example.com/recent',
    ]);
  });
  it('returns false without throwing when reads fail and recovers on the next visit', async () => {
    const backing = createFakeStorage();
    let failGet = true;
    const storage = {
      get: async (keys) => {
        if (failGet) throw new Error('storage unavailable');
        return backing.get(keys);
      },
      set: (values) => backing.set(values),
    };
    const tracker = createRecentWorkTracker({ storage, now: () => NOW });
    eq(await tracker.track(activeTab('https://example.com/page')), false);
    failGet = false;
    eq(await tracker.track(activeTab('https://example.com/page')), true);
    await tracker.flush();
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), ['https://example.com/page']);
  });
  it('retries failed writes and keeps the latest coalesced entries', async () => {
    vi.useFakeTimers();
    const backing = createFakeStorage({ [RECENT_WORK_ENABLED_KEY]: true });
    let failSet = true;
    let attempts = 0;
    const storage = {
      get: (keys) => backing.get(keys),
      set: async (values) => {
        attempts += 1;
        if (failSet) throw new Error('quota exceeded');
        return backing.set(values);
      },
    };
    let clock = NOW;
    const tracker = createRecentWorkTracker({ storage, now: () => (clock += 1_000) });
    eq(await tracker.track(activeTab('https://example.com/a', { title: 'A' })), true);
    await vi.advanceTimersByTimeAsync(RECENT_WORK_WRITE_COALESCE_MS);
    eq(attempts, 1);
    eq(backing.data[RECENT_WORK_ENTRIES_KEY], undefined);
    eq(await tracker.track(activeTab('https://example.com/b', { title: 'B' })), true);
    failSet = false;
    await vi.advanceTimersByTimeAsync(RECENT_WORK_WRITE_RETRY_MS);
    eq(attempts, 2);
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), [
      'https://example.com/b',
      'https://example.com/a',
    ]);
  });
  it('stops automatic retries after the limit and persists on the next flush', async () => {
    vi.useFakeTimers();
    const backing = createFakeStorage({ [RECENT_WORK_ENABLED_KEY]: true });
    let failSet = true;
    let attempts = 0;
    const storage = {
      get: (keys) => backing.get(keys),
      set: async (values) => {
        attempts += 1;
        if (failSet) throw new Error('quota exceeded');
        return backing.set(values);
      },
    };
    const tracker = createRecentWorkTracker({ storage, now: () => NOW });
    eq(await tracker.track(activeTab('https://example.com/a')), true);
    await vi.advanceTimersByTimeAsync(RECENT_WORK_WRITE_COALESCE_MS);
    for (let index = 1; index < MAX_RECENT_WORK_WRITE_RETRIES; index += 1) {
      await vi.advanceTimersByTimeAsync(RECENT_WORK_WRITE_RETRY_MS);
    }
    eq(attempts, MAX_RECENT_WORK_WRITE_RETRIES);
    await vi.advanceTimersByTimeAsync(RECENT_WORK_WRITE_RETRY_MS * 4);
    eq(attempts, MAX_RECENT_WORK_WRITE_RETRIES);
    failSet = false;
    await tracker.flush();
    eq(attempts, MAX_RECENT_WORK_WRITE_RETRIES + 1);
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), ['https://example.com/a']);
  });
  it('serializes concurrent visits and flush waits for queued visits before writing', async () => {
    vi.useFakeTimers();
    const { backing, counts, storage } = countingStorage({
      [RECENT_WORK_ENABLED_KEY]: true,
      [RECENT_WORK_ENTRIES_KEY]: [],
    });
    let clock = NOW;
    const tracker = createRecentWorkTracker({ storage, now: () => (clock += 1_000) });
    const results = await Promise.all([
      tracker.track(activeTab('https://example.com/one', { title: 'One' })),
      tracker.track(activeTab('https://example.com/two', { title: 'Two' })),
      tracker.flush(),
    ]);
    same(results, [true, true, undefined]);
    eq(counts.sets, 1);
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), [
      'https://example.com/two',
      'https://example.com/one',
    ]);
    const [first, duplicate] = await Promise.all([
      tracker.track(activeTab('https://example.com/three', { title: 'Three' })),
      tracker.track(activeTab('https://example.com/three', { title: 'Three' })),
    ]);
    eq(first, true);
    eq(duplicate, false);
    await tracker.flush();
    eq(counts.sets, 2);
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY])[0], 'https://example.com/three');
  });
  it('flush cancels the coalesce timer and is a no-op when nothing is pending', async () => {
    vi.useFakeTimers();
    const { backing, counts, storage } = countingStorage({
      [RECENT_WORK_ENABLED_KEY]: true,
      [RECENT_WORK_ENTRIES_KEY]: [],
    });
    const tracker = createRecentWorkTracker({ storage, now: () => NOW });
    same(await tracker.flush(), undefined);
    eq(counts.sets, 0);
    eq(await tracker.track(activeTab('https://example.com/a')), true);
    eq(counts.sets, 0);
    same(await tracker.flush(), undefined);
    eq(counts.sets, 1);
    await vi.advanceTimersByTimeAsync(RECENT_WORK_WRITE_COALESCE_MS * 2);
    eq(counts.sets, 1);
    same(urls(backing.data[RECENT_WORK_ENTRIES_KEY]), ['https://example.com/a']);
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
