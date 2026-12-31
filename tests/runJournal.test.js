import { afterEach, describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  getRunJournalKey,
  LEGACY_RUN_JOURNAL_STORAGE_KEY,
  readStoredRunJournal,
  RUN_JOURNAL_CAPS,
  RUN_JOURNAL_INDEX_KEY,
  RUN_JOURNAL_STORAGE_KEY,
} from '../src/orchestrator/RunJournal.js';
import { eq, match, same } from './helpers/assertions.js';
const journalKey = (runId) => getRunJournalKey(runId);
const journalBytes = (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
function readStorageKeys(storageData, keys) {
  const list =
    keys === null || keys === undefined
      ? Object.keys(storageData)
      : Array.isArray(keys)
        ? keys
        : [keys];
  const out = {};
  for (const key of list)
    if (Object.hasOwn(storageData, key)) out[key] = structuredClone(storageData[key]);
  return out;
}
function seedStoredJournal(storageData, runId, journal) {
  storageData[journalKey(runId)] = structuredClone(journal);
  const index = storageData[RUN_JOURNAL_INDEX_KEY] || { version: 2, runs: {} };
  index.runs = {
    ...(index.runs || {}),
    [runId]: { updatedAt: Number(journal.updatedAt) || 0, bytes: journalBytes(journal) },
  };
  storageData[RUN_JOURNAL_INDEX_KEY] = index;
}
const probe = () => ({ type: 'tool_start', toolCall: { function: { name: 'probe' } } });
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
function createStorageMock() {
  const storageData = {};
  const session = {
    get: vi.fn(async (keys) => readStorageKeys(storageData, keys)),
    getKeys: vi.fn(async () => Object.keys(storageData)),
    set: vi.fn(async (value) => Object.assign(storageData, structuredClone(value))),
    remove: vi.fn(async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete storageData[key];
    }),
  };
  return { storageData, session };
}
function createQuotaStorageMock(limitBytes) {
  const storageData = {};
  const totalBytes = (data) =>
    Object.values(data).reduce((sum, value) => sum + journalBytes(value), 0);
  const session = {
    get: vi.fn(async (keys) => readStorageKeys(storageData, keys)),
    getKeys: vi.fn(async () => Object.keys(storageData)),
    set: vi.fn(async (value) => {
      const next = { ...structuredClone(storageData), ...structuredClone(value) };
      if (totalBytes(next) > limitBytes) throw new Error('QUOTA_BYTES quota exceeded');
      for (const key of Object.keys(storageData)) delete storageData[key];
      Object.assign(storageData, next);
    }),
    remove: vi.fn(async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete storageData[key];
    }),
  };
  return { storageData, session };
}
function journalReadCount(session) {
  return session.get.mock.calls.length;
}
function journalWriteCount(session) {
  return session.set.mock.calls.length;
}
function createRun(id) {
  return {
    id,
    status: 'running',
    objective: 'Explain the page.',
    startedAt: 1,
    eventSequence: 0,
    journalUpdatedAt: 0,
    eventJournal: [],
    resilience: null,
    pageActions: null,
    terminal: false,
  };
}
function setupRuntime(store = createStorageMock()) {
  const { storageData, session } = store;
  globalThis.chrome = { runtime: { sendMessage: vi.fn(async () => {}) }, storage: { session } };
  return { storageData, session, orch: new RunOrchestrator({}) };
}
function setupJournal(id, store) {
  const ctx = setupRuntime(store);
  const run = createRun(id);
  ctx.orch.activeRuns.set(run.id, run);
  return { ...ctx, run };
}
const streamBurst = (orch, run) => {
  for (let index = 0; index < 250; index += 1) {
    orch._emitEvent(run.id, { type: index % 2 ? 'content' : 'reasoning', data: 'x' });
  }
};
const journalBounded = (session) =>
  [journalReadCount(session), journalWriteCount(session)].every((count) => count <= 2);
describe('run journal persistence', () => {
  afterEach(() => {
    delete globalThis.chrome;
  });
  it('coalesces a synchronous lifecycle-event burst into one storage batch', async () => {
    const { storageData, session, orch, run } = setupJournal('burst-run');
    for (let index = 0; index < 20; index += 1) {
      orch._emitEvent(run.id, {
        type: 'tool_start',
        toolCall: { function: { name: `tool-${index}` } },
      });
    }
    await orch.runJournal.writePromise;
    same([journalReadCount(session), journalWriteCount(session)], [1, 1]);
    eq(storageData[journalKey(run.id)].eventSequence, 20);
  });
  it('coalesces stream events while storage is blocked and persists the terminal snapshot', async () => {
    const firstGet = deferred();
    const store = createStorageMock();
    store.session.get.mockImplementationOnce(async () => {
      await firstGet.promise;
      return readStorageKeys(store.storageData, [
        RUN_JOURNAL_INDEX_KEY,
        LEGACY_RUN_JOURNAL_STORAGE_KEY,
      ]);
    });
    const { storageData, session, orch, run } = setupJournal('streamed-run', store);
    orch._emitEvent(run.id, probe());
    await vi.waitFor(() => eq(journalReadCount(session), 1));
    streamBurst(orch, run);
    orch._terminateRun(run.id, { type: 'complete', content: 'Finished.' });
    firstGet.resolve();
    await orch.runJournal.writePromise;
    expect(journalBounded(session)).toBe(true);
    const journal = storageData[journalKey(run.id)];
    match(journal, { status: 'complete', terminal: true });
    eq(journal.eventSequence, run.eventSequence);
    match(journal.events.at(-1), { type: 'complete' });
  });
  it('coalesces events that arrive while storage is writing', async () => {
    const firstSet = deferred();
    const store = createStorageMock();
    store.session.set.mockImplementationOnce(async (value) => {
      await firstSet.promise;
      Object.assign(store.storageData, structuredClone(value));
    });
    const { storageData, session, orch, run } = setupJournal('set-burst-run', store);
    orch._emitEvent(run.id, probe());
    await vi.waitFor(() => eq(journalWriteCount(session), 1));
    streamBurst(orch, run);
    orch._terminateRun(run.id, { type: 'complete', content: 'Finished.' });
    firstSet.resolve();
    await orch.runJournal.writePromise;
    expect(journalBounded(session)).toBe(true);
    match(storageData[journalKey(run.id)], {
      status: 'complete',
      terminal: true,
      eventSequence: run.eventSequence,
    });
  });
  it('flushes a snapshot emitted in the microtask after a write completes', async () => {
    const firstSet = deferred();
    const store = createStorageMock();
    store.session.set.mockImplementationOnce(async (value) => {
      await firstSet.promise;
      Object.assign(store.storageData, structuredClone(value));
    });
    const { storageData, session, orch, run } = setupJournal('microtask-run', store);
    orch._emitEvent(run.id, probe());
    await vi.waitFor(() => eq(journalWriteCount(session), 1));
    firstSet.resolve();
    await new Promise((resolve) => {
      queueMicrotask(() => {
        orch._emitEvent(run.id, { type: 'tool_ready', toolCall: { function: { name: 'probe' } } });
        resolve();
      });
    });
    await orch.runJournal.writePromise;
    eq(storageData[journalKey(run.id)].eventSequence, run.eventSequence);
    eq(journalReadCount(session), 2);
  });
  it('preserves existing and concurrent run journals in a storage batch', async () => {
    const store = createStorageMock();
    const existing = { runId: 'existing', status: 'complete', updatedAt: Date.now() };
    seedStoredJournal(store.storageData, 'existing', existing);
    const { storageData, orch } = setupRuntime(store);
    const first = createRun('first-run');
    const second = createRun('second-run');
    orch.activeRuns.set(first.id, first);
    orch.activeRuns.set(second.id, second);
    orch._emitEvent(first.id, { type: 'content', data: 'private first text' });
    orch._emitEvent(second.id, { type: 'content', data: 'private second text' });
    orch._terminateRun(first.id, { type: 'complete', content: 'First answer.' });
    orch._terminateRun(second.id, { type: 'complete', content: 'Second answer.' });
    await orch.runJournal.writePromise;
    same(storageData[journalKey('existing')], existing);
    match(storageData[journalKey(first.id)], { status: 'complete', terminal: true });
    match(storageData[journalKey(second.id)], { status: 'complete', terminal: true });
    const journals = Object.entries(storageData)
      .filter(([key]) => key.startsWith(`${journalKey(first.id).split(':')[0]}:`))
      .map(([, value]) => value);
    expect(JSON.stringify(journals)).not.toContain('private first text');
    expect(JSON.stringify(journals)).not.toContain('private second text');
  });
  it('bounds pending snapshots during a sustained storage failure', async () => {
    const store = createStorageMock();
    store.session.get.mockRejectedValue(new Error('storage unavailable'));
    const { orch } = setupRuntime(store);
    for (let index = 0; index < 30; index += 1) {
      const run = createRun(`pending-run-${index}`);
      orch.activeRuns.set(run.id, run);
      orch._emitEvent(run.id, probe());
    }
    await orch.runJournal.writePromise;
    expect(orch.runJournal.pendingSnapshots.size).toBeLessThanOrEqual(RUN_JOURNAL_CAPS.maxRuns);
    expect([...orch.runJournal.pendingSnapshots.keys()]).toContain('pending-run-29');
    expect(
      [...orch.runJournal.pendingSnapshots.values()].every(
        (snapshot) =>
          snapshot.runId && !('config' in snapshot) && !('conversationHistory' in snapshot)
      )
    ).toBe(true);
  });
  it.each(['get', 'set'])(
    'preserves events arriving during a failed %s and retries on a later event',
    async (method) => {
      const blockedOperation = deferred();
      const store = createStorageMock();
      store.session[method].mockImplementationOnce(async () => {
        await blockedOperation.promise;
        throw new Error('storage unavailable');
      });
      const { storageData, session, orch, run } = setupJournal(`${method}-failure-run`, store);
      orch._emitEvent(run.id, probe());
      await vi.waitFor(() => {
        eq(method === 'get' ? journalReadCount(session) : journalWriteCount(session), 1);
      });
      orch._terminateRun(run.id, { type: 'complete', content: 'Recovered.' });
      blockedOperation.reject(new Error('storage unavailable'));
      await orch.runJournal.writePromise;
      match(storageData[journalKey(run.id)], { status: 'complete', terminal: true });
      expect(
        method === 'get' ? journalReadCount(session) : journalWriteCount(session)
      ).toBeLessThanOrEqual(2);
    }
  );
  it.each(['get', 'set'])(
    'does not loop on an unchanged %s failure and recovers on a later event',
    async (method) => {
      const store = createStorageMock();
      store.session[method].mockRejectedValueOnce(new Error('storage unavailable'));
      const { storageData, session, orch, run } = setupJournal(`${method}-later-retry-run`, store);
      orch._emitEvent(run.id, probe());
      await orch.runJournal.writePromise;
      eq(method === 'get' ? journalReadCount(session) : journalWriteCount(session), 1);
      orch._terminateRun(run.id, { type: 'complete', content: 'Recovered later.' });
      await orch.runJournal.writePromise;
      expect(
        method === 'get' ? journalReadCount(session) : journalWriteCount(session)
      ).toBeLessThanOrEqual(2);
      match(storageData[journalKey(run.id)], { status: 'complete', terminal: true });
    }
  );
  it('does not require browser storage and keeps the event and answer caps', async () => {
    delete globalThis.chrome;
    const orch = new RunOrchestrator({});
    const run = createRun('bounded-run');
    orch.activeRuns.set(run.id, run);
    expect(() => orch._persistRunJournal(run)).not.toThrow();
    const { storageData, orch: boundedOrch } = setupRuntime();
    const boundedRun = createRun('bounded-run-with-storage');
    boundedOrch.activeRuns.set(boundedRun.id, boundedRun);
    for (let index = 0; index < 140; index += 1) {
      boundedOrch._emitEvent(boundedRun.id, {
        type: 'content',
        data: `private stream value ${index}`,
      });
    }
    boundedOrch._terminateRun(boundedRun.id, { type: 'complete', content: 'x'.repeat(10_000) });
    await boundedOrch.runJournal.writePromise;
    const journal = storageData[journalKey(boundedRun.id)];
    expect([journal.events.length, journal.events.at(-1).type]).toEqual([1, 'complete']);
    eq(journal.events.at(-1).content.length, 8_000);
    expect(JSON.stringify(journal)).not.toContain('private stream value');
  });
  it('strips extracted page text from complete grounding while keeping page metadata', async () => {
    const orch = new RunOrchestrator({});
    const safe = orch.runJournal.sanitizeEvent({
      sequence: 4,
      timestamp: 10,
      type: 'complete',
      content: 'Answer',
      grounding: {
        enabled: true,
        outcome: 'succeeded',
        attempts: 1,
        queries: ['latest'],
        sources: [{ id: 'src-1', title: 'Page', url: 'https://x.test/page' }],
        extractedPages: [
          {
            id: 'page-1',
            title: 'Page',
            url: 'https://x.test/page',
            markdown: 'PRIVATE PAGE TEXT',
            chars: 17,
            truncated: true,
          },
        ],
        extractionOutcomes: [{ url: 'https://x.test/page', status: 'success' }],
        extraction: { successful: 1, partial: true, totalPages: 1 },
      },
    });
    expect(JSON.stringify(safe)).not.toContain('PRIVATE PAGE TEXT');
    match(safe.grounding, {
      enabled: true,
      outcome: 'succeeded',
      attempts: 1,
      queries: ['latest'],
      sources: [{ id: 'src-1', title: 'Page', url: 'https://x.test/page' }],
      extractedPages: [
        {
          id: 'page-1',
          title: 'Page',
          url: 'https://x.test/page',
          chars: 17,
          truncated: true,
        },
      ],
      extractionOutcomes: [{ url: 'https://x.test/page', status: 'success' }],
      extraction: { successful: 1, partial: true, totalPages: 1 },
    });
    expect(safe.grounding.extractedPages[0]).not.toHaveProperty('markdown');
  });
  it('preserves the sensitive-site trust flag on confirmation events', () => {
    const orch = new RunOrchestrator({});
    const safe = orch.runJournal.sanitizeEvent({
      sequence: 1,
      timestamp: 1,
      type: 'page_action_confirmation',
      confirmationId: 'confirm-1',
      action: 'page_click',
      siteOrigin: 'https://mail.example.com',
      siteTrustAllowed: false,
    });
    eq(safe.siteTrustAllowed, false);
  });
  it('records a stopped run status for aborted runs', async () => {
    const { storageData, orch, run } = setupJournal('stopped-run');
    orch._emitEvent(run.id, { type: 'aborted' });
    await orch.runJournal.writePromise;
    eq(run.status, 'stopped');
    eq(storageData[journalKey(run.id)].status, 'stopped');
  });
  it('keeps the canonical run journal schema', async () => {
    const { storageData, orch, run } = setupJournal('schema-run');
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    const journal = storageData[journalKey(run.id)];
    same(Object.keys(journal).sort(), [
      'eventSequence',
      'events',
      'objective',
      'pageActions',
      'resilience',
      'runId',
      'sourceTabId',
      'startedAt',
      'status',
      'terminal',
      'updatedAt',
      'version',
    ]);
    match(journal, {
      version: 1,
      runId: run.id,
      status: 'running',
      terminal: false,
      pageActions: null,
      resilience: null,
    });
  });
  it('skips storage round-trips for unchanged snapshots and writes changed ones', async () => {
    const { storageData, session, orch, run } = setupJournal('unchanged-run');
    run.journalUpdatedAt = 1234;
    orch._persistRunJournal(run);
    await orch.runJournal.writePromise;
    same([journalReadCount(session), journalWriteCount(session)], [1, 1]);
    const written = structuredClone(storageData[journalKey(run.id)]);
    orch._persistRunJournal(run);
    await orch.runJournal.writePromise;
    same([journalReadCount(session), journalWriteCount(session)], [1, 1]);
    same(storageData[journalKey(run.id)], written);
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    same([journalReadCount(session), journalWriteCount(session)], [2, 2]);
    eq(storageData[journalKey(run.id)].eventSequence, 1);
  });
  it('caps persisted events at the journal event limit', async () => {
    const { storageData, orch, run } = setupJournal('event-cap-run');
    for (let index = 0; index < 140; index += 1) orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    const journal = storageData[journalKey(run.id)];
    eq(journal.events.length, RUN_JOURNAL_CAPS.maxEvents);
    eq(journal.events[0].sequence, 13);
    eq(journal.events.at(-1).sequence, 140);
  });
  it('truncates oversized snapshot events to the last 32 while staying under the byte cap', async () => {
    const { storageData, orch, run } = setupJournal('oversized-run');
    run.eventJournal = Array.from({ length: 100 }, (_, index) => ({
      sequence: index + 1,
      timestamp: index,
      type: 'complete',
      content: 'x'.repeat(8_000),
    }));
    orch._persistRunJournal(run);
    await orch.runJournal.writePromise;
    const journal = storageData[journalKey(run.id)];
    eq(journal.events.length, 32);
    eq(journal.events[0].sequence, 69);
    expect(new TextEncoder().encode(JSON.stringify(journal)).byteLength).toBeLessThanOrEqual(
      RUN_JOURNAL_CAPS.maxBytes
    );
  });
  it('writes only the changed run and index while leaving prior runs untouched', async () => {
    const store = createStorageMock();
    const priorSnapshots = new Map();
    for (let index = 0; index < 23; index += 1) {
      const prior = {
        version: 1,
        runId: `prior-${index}`,
        status: 'complete',
        updatedAt: 1_000 + index,
        terminal: true,
        events: [{ sequence: 1, timestamp: 1, type: 'complete', content: 'x'.repeat(2_000) }],
      };
      seedStoredJournal(store.storageData, prior.runId, prior);
      priorSnapshots.set(journalKey(prior.runId), structuredClone(prior));
    }
    const { storageData, session, orch, run } = setupJournal('live-run', store);
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    const [readKeys] = session.get.mock.calls[0];
    same(readKeys, [RUN_JOURNAL_INDEX_KEY, LEGACY_RUN_JOURNAL_STORAGE_KEY]);
    const [writePayload] = session.set.mock.calls[0];
    same(Object.keys(writePayload).sort(), [RUN_JOURNAL_INDEX_KEY, journalKey(run.id)].sort());
    expect(session.remove).not.toHaveBeenCalled();
    for (const [key, snapshot] of priorSnapshots) same(storageData[key], snapshot);
    match(storageData[journalKey(run.id)], { runId: run.id, status: 'running' });
    eq(Object.keys(storageData[RUN_JOURNAL_INDEX_KEY].runs).length, 24);
  });
  it('reads one run from its key and uses the legacy map only when that key is absent', async () => {
    const store = createStorageMock();
    const current = { runId: 'new-run', status: 'complete', events: [] };
    const legacy = { runId: 'old-run', status: 'complete', events: [] };
    seedStoredJournal(store.storageData, 'new-run', current);
    store.storageData[LEGACY_RUN_JOURNAL_STORAGE_KEY] = { 'old-run': legacy };
    same(await readStoredRunJournal(store.session, 'new-run'), current);
    same(store.session.get.mock.calls, [[[journalKey('new-run')]]]);
    store.session.get.mockClear();
    same(await readStoredRunJournal(store.session, 'old-run'), legacy);
    same(store.session.get.mock.calls, [
      [[journalKey('old-run')]],
      [[LEGACY_RUN_JOURNAL_STORAGE_KEY]],
    ]);
    store.session.get.mockClear();
    eq(await readStoredRunJournal(store.session, 'missing-run'), null);
  });
  it('migrates legacy journals into per-run keys and removes the legacy map', async () => {
    const store = createStorageMock();
    const legacyA = { runId: 'legacy-a', status: 'complete', updatedAt: 10, events: [] };
    const legacyB = { runId: 'legacy-b', status: 'complete', updatedAt: 20, events: [] };
    store.storageData[LEGACY_RUN_JOURNAL_STORAGE_KEY] = {
      'legacy-a': legacyA,
      'legacy-b': legacyB,
    };
    const { storageData, session, orch, run } = setupJournal('new-run', store);
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    expect(storageData).not.toHaveProperty(LEGACY_RUN_JOURNAL_STORAGE_KEY);
    same(storageData[journalKey('legacy-a')], legacyA);
    same(storageData[journalKey('legacy-b')], legacyB);
    match(storageData[journalKey(run.id)], { runId: 'new-run' });
    same(Object.keys(storageData[RUN_JOURNAL_INDEX_KEY].runs).sort(), [
      'legacy-a',
      'legacy-b',
      'new-run',
    ]);
    expect(session.remove).toHaveBeenCalledWith([LEGACY_RUN_JOURNAL_STORAGE_KEY]);
    session.get.mockClear();
    session.set.mockClear();
    session.remove.mockClear();
    orch._emitEvent(run.id, { type: 'tool_ready', toolCall: { function: { name: 'probe' } } });
    await orch.runJournal.writePromise;
    const [writePayload] = session.set.mock.calls[0];
    same(Object.keys(writePayload).sort(), [RUN_JOURNAL_INDEX_KEY, journalKey(run.id)].sort());
    expect(session.remove).not.toHaveBeenCalled();
  });
  it('preserves legacy journals when the first migrated write fails and migrates on retry', async () => {
    const store = createStorageMock();
    const legacy = { runId: 'legacy-keep', status: 'complete', updatedAt: 10, events: [] };
    store.storageData[LEGACY_RUN_JOURNAL_STORAGE_KEY] = { 'legacy-keep': legacy };
    const { storageData, session, orch, run } = setupJournal('migration-failure-run', store);
    session.set.mockRejectedValueOnce(new Error('storage unavailable'));
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    same(storageData[LEGACY_RUN_JOURNAL_STORAGE_KEY], { 'legacy-keep': legacy });
    expect(storageData).not.toHaveProperty(RUN_JOURNAL_INDEX_KEY);
    expect(session.remove).not.toHaveBeenCalled();
    orch._terminateRun(run.id, { type: 'complete', content: 'Recovered.' });
    await orch.runJournal.writePromise;
    expect(storageData).not.toHaveProperty(LEGACY_RUN_JOURNAL_STORAGE_KEY);
    same(storageData[journalKey('legacy-keep')], legacy);
    match(storageData[journalKey(run.id)], { status: 'complete', terminal: true });
  });
  it('shrinks legacy migration repeatedly under quota and completes it on a later drain', async () => {
    const store = createStorageMock();
    const legacyA = { runId: 'legacy-a', status: 'complete', updatedAt: 10, events: [] };
    const legacyB = { runId: 'legacy-b', status: 'complete', updatedAt: 20, events: [] };
    const legacyC = { runId: 'legacy-c', status: 'complete', updatedAt: 30, events: [] };
    store.storageData[LEGACY_RUN_JOURNAL_STORAGE_KEY] = {
      'legacy-a': legacyA,
      'legacy-b': legacyB,
      'legacy-c': legacyC,
    };
    const { storageData, session, orch, run } = setupJournal('quota-run', store);
    session.set
      .mockRejectedValueOnce(new Error('QUOTA_BYTES quota exceeded'))
      .mockRejectedValueOnce(new Error('QUOTA_BYTES quota exceeded'));
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    expect(storageData).toHaveProperty(LEGACY_RUN_JOURNAL_STORAGE_KEY);
    same(storageData[LEGACY_RUN_JOURNAL_STORAGE_KEY], {
      'legacy-a': legacyA,
      'legacy-b': legacyB,
      'legacy-c': legacyC,
    });
    match(storageData[journalKey('legacy-c')], { runId: 'legacy-c' });
    match(storageData[journalKey(run.id)], { runId: 'quota-run' });
    expect(storageData).not.toHaveProperty(journalKey('legacy-a'));
    expect(storageData).not.toHaveProperty(journalKey('legacy-b'));
    orch._emitEvent(run.id, { type: 'tool_ready', toolCall: { function: { name: 'probe' } } });
    await orch.runJournal.writePromise;
    match(storageData[journalKey('legacy-a')], { runId: 'legacy-a' });
    match(storageData[journalKey('legacy-b')], { runId: 'legacy-b' });
    match(storageData[journalKey('legacy-c')], { runId: 'legacy-c' });
    expect(storageData).not.toHaveProperty(LEGACY_RUN_JOURNAL_STORAGE_KEY);
  });
  it('retries failed cleanup key removal on a later drain', async () => {
    const store = createStorageMock();
    const legacy = { runId: 'legacy-keep', status: 'complete', updatedAt: 10, events: [] };
    store.storageData[LEGACY_RUN_JOURNAL_STORAGE_KEY] = { 'legacy-keep': legacy };
    const { storageData, session, orch, run } = setupJournal('cleanup-retry-run', store);
    session.remove.mockRejectedValueOnce(new Error('remove failed'));
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    expect(storageData).toHaveProperty(LEGACY_RUN_JOURNAL_STORAGE_KEY);
    expect([...orch.runJournal.pendingCleanupKeys]).toContain(LEGACY_RUN_JOURNAL_STORAGE_KEY);
    expect(storageData).toHaveProperty(RUN_JOURNAL_INDEX_KEY);
    match(storageData[journalKey('legacy-keep')], { runId: 'legacy-keep' });
    orch._emitEvent(run.id, { type: 'tool_ready', toolCall: { function: { name: 'probe' } } });
    await orch.runJournal.writePromise;
    expect(storageData).not.toHaveProperty(LEGACY_RUN_JOURNAL_STORAGE_KEY);
    expect(orch.runJournal.pendingCleanupKeys.size).toBe(0);
    expect(session.remove).toHaveBeenCalledTimes(2);
  });
  it.each(['get', 'set', 'remove'])(
    'completes legacy migration on a restarted worker after a %s failure',
    async (method) => {
      const store = createStorageMock();
      const legacy = { runId: 'legacy-restart', status: 'complete', updatedAt: 10, events: [] };
      store.storageData[LEGACY_RUN_JOURNAL_STORAGE_KEY] = { 'legacy-restart': legacy };
      const { storageData, session, orch, run } = setupJournal(`crash-${method}-run`, store);
      session[method].mockRejectedValueOnce(new Error('injected crash'));
      orch._emitEvent(run.id, probe());
      await orch.runJournal.writePromise;
      const restarted = setupRuntime(store);
      const nextRun = createRun(`restarted-after-${method}`);
      restarted.orch.activeRuns.set(nextRun.id, nextRun);
      restarted.orch._emitEvent(nextRun.id, probe());
      await restarted.orch.runJournal.writePromise;
      const runs = storageData[RUN_JOURNAL_INDEX_KEY].runs;
      expect(runs).toHaveProperty('legacy-restart');
      expect(runs).toHaveProperty(nextRun.id);
      same(storageData[journalKey('legacy-restart')], legacy);
      expect(storageData).not.toHaveProperty(LEGACY_RUN_JOURNAL_STORAGE_KEY);
    }
  );
  it('keeps a concurrent two-run batch under total-byte pressure', async () => {
    const store = createStorageMock();
    const content = 'z'.repeat(8_000);
    for (let index = 0; index < 9; index += 1) {
      const runId = `budget-stored-${index}`;
      seedStoredJournal(store.storageData, runId, {
        version: 1,
        runId,
        status: 'complete',
        updatedAt: 1_000 + index,
        terminal: true,
        events: Array.from({ length: 60 }, (_, eventIndex) => ({
          sequence: eventIndex + 1,
          timestamp: eventIndex,
          type: 'complete',
          content,
        })),
      });
    }
    const { storageData, session, orch } = setupRuntime(store);
    const first = createRun('budget-live-a');
    const second = createRun('budget-live-b');
    first.journalUpdatedAt = 1;
    second.journalUpdatedAt = 2;
    for (const run of [first, second]) {
      run.eventJournal = Array.from({ length: 40 }, (_, eventIndex) => ({
        sequence: eventIndex + 1,
        timestamp: eventIndex,
        type: 'complete',
        content: run.id.repeat(400).slice(0, 8_000),
      }));
      orch.activeRuns.set(run.id, run);
    }
    orch._emitEvent(first.id, probe());
    orch._emitEvent(second.id, probe());
    await orch.runJournal.writePromise;
    const runs = storageData[RUN_JOURNAL_INDEX_KEY].runs;
    expect(runs).toHaveProperty(first.id);
    expect(runs).toHaveProperty(second.id);
    const total = Object.values(runs).reduce((sum, entry) => sum + entry.bytes, 0);
    expect(total).toBeLessThanOrEqual(RUN_JOURNAL_CAPS.maxTotalBytes);
    expect(runs).not.toHaveProperty('budget-stored-0');
    expect(storageData).not.toHaveProperty(journalKey('budget-stored-0'));
    expect(session.remove).toHaveBeenCalledWith(
      expect.arrayContaining([journalKey('budget-stored-0')])
    );
    match(storageData[journalKey(first.id)], { runId: first.id });
    match(storageData[journalKey(second.id)], { runId: second.id });
  });
  it('defers the oldest prepared snapshots when one batch exceeds the total-byte budget', async () => {
    const store = createStorageMock();
    const { storageData, session, orch } = setupRuntime(store);
    const runIds = [];
    for (let index = 0; index < 10; index += 1) {
      const run = createRun(`batch-large-${index}`);
      run.journalUpdatedAt = 1_000 + index;
      run.terminal = true;
      run.eventJournal = Array.from({ length: 60 }, (_, eventIndex) => ({
        sequence: eventIndex + 1,
        timestamp: eventIndex,
        type: 'complete',
        content: 'q'.repeat(8_000),
      }));
      runIds.push(run.id);
      orch.runJournal.pendingSnapshots.set(run.id, orch.runJournal.getSnapshot(run));
    }
    orch.runJournal._beginDrain();
    await orch.runJournal.writePromise;
    const runs = storageData[RUN_JOURNAL_INDEX_KEY].runs;
    same(Object.keys(runs).sort(), runIds.slice(2).sort());
    same([...orch.runJournal.deferredSnapshots.keys()].sort(), runIds.slice(0, 2).sort());
    expect(orch.runJournal.pendingSnapshots.size).toBe(0);
    const total = Object.values(runs).reduce((sum, entry) => sum + entry.bytes, 0);
    expect(total).toBeLessThanOrEqual(RUN_JOURNAL_CAPS.maxTotalBytes);
    for (const runId of runIds.slice(0, 2)) {
      expect(storageData).not.toHaveProperty(journalKey(runId));
      expect(orch.runJournal.deferredSnapshots.get(runId)?.runId).toBe(runId);
    }
    for (const runId of runIds.slice(2)) expect(storageData).toHaveProperty(journalKey(runId));
    const writesAfterFirstDrain = journalWriteCount(session);
    const live = createRun('newer-live');
    live.journalUpdatedAt = 9_000;
    orch.activeRuns.set(live.id, live);
    orch._emitEvent(live.id, probe());
    await orch.runJournal.writePromise;
    const runsAfter = storageData[RUN_JOURNAL_INDEX_KEY].runs;
    same(Object.keys(runsAfter).sort(), [...runIds.slice(2), live.id].sort());
    expect(journalWriteCount(session)).toBe(writesAfterFirstDrain + 1);
    same([...orch.runJournal.deferredSnapshots.keys()].sort(), runIds.slice(0, 2).sort());
  });
  it.each(['missing', 'corrupt'])(
    'recovers per-run keys and cleans corrupt orphans when the index is %s',
    async (state) => {
      const store = createStorageMock();
      const orphan = {
        version: 1,
        runId: 'orphan-1',
        status: 'complete',
        updatedAt: 50,
        terminal: true,
        events: [],
      };
      store.storageData[journalKey('orphan-1')] = orphan;
      store.storageData[`${RUN_JOURNAL_STORAGE_KEY}:broken`] = 'not-a-journal';
      if (state === 'corrupt') store.storageData[RUN_JOURNAL_INDEX_KEY] = { version: 2, runs: [] };
      same(await readStoredRunJournal(store.session, 'orphan-1'), orphan);
      same(store.session.get.mock.calls, [[[journalKey('orphan-1')]]]);
      const { storageData, orch, run } = setupJournal('live-after-index-loss', store);
      orch._emitEvent(run.id, probe());
      await orch.runJournal.writePromise;
      const runs = storageData[RUN_JOURNAL_INDEX_KEY].runs;
      expect(runs).toHaveProperty('orphan-1');
      expect(runs).toHaveProperty(run.id);
      same(storageData[journalKey('orphan-1')], orphan);
      expect(storageData).not.toHaveProperty(`${RUN_JOURNAL_STORAGE_KEY}:broken`);
    }
  );
  it('keeps secrets and page text out of the index and per-run keys', async () => {
    const { storageData, orch, run } = setupJournal('secret-page-run');
    orch.runJournal.recordEvent(run, {
      sequence: 1,
      timestamp: 1,
      type: 'error',
      error: 'Provider error: api_key=sk-secret-value-1234567890',
    });
    orch._emitEvent(run.id, {
      type: 'complete',
      content: 'Final answer',
      grounding: {
        enabled: true,
        outcome: 'succeeded',
        extractedPages: [
          {
            id: 'p1',
            url: 'https://example.com/a',
            title: 'Page',
            markdown: 'PRIVATE PAGE TEXT',
            chars: 17,
          },
        ],
      },
    });
    await orch.runJournal.writePromise;
    const stored = JSON.stringify(storageData);
    expect(stored).not.toContain('sk-secret-value');
    expect(stored).not.toContain('PRIVATE PAGE TEXT');
    const index = storageData[RUN_JOURNAL_INDEX_KEY];
    same(Object.keys(index).sort(), ['runs', 'version']);
    for (const entry of Object.values(index.runs))
      same(Object.keys(entry).sort(), ['bytes', 'updatedAt']);
    same(Object.keys(storageData).sort(), [RUN_JOURNAL_INDEX_KEY, journalKey(run.id)].sort());
  });
  it('frees pruned V2 keys before retrying a quota-blocked write', async () => {
    const quotaLimit = 4_300_000;
    const store = createQuotaStorageMock(quotaLimit);
    const priorIds = [];
    for (let index = 0; index < 10; index += 1) {
      const runId = `quota-stored-${index}`;
      priorIds.push(runId);
      seedStoredJournal(store.storageData, runId, {
        version: 1,
        runId,
        status: 'complete',
        updatedAt: 1_000 + index,
        terminal: true,
        events: Array.from({ length: 60 }, (_, eventIndex) => ({
          sequence: eventIndex + 1,
          timestamp: eventIndex,
          type: 'complete',
          content: 'q'.repeat(8_000),
        })),
      });
    }
    const seededBytes = Object.values(store.storageData).reduce(
      (sum, value) => sum + journalBytes(value),
      0
    );
    expect(seededBytes).toBeGreaterThan(quotaLimit);
    const { storageData, session, orch, run } = setupJournal('quota-v2-live', store);
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    const runs = storageData[RUN_JOURNAL_INDEX_KEY].runs;
    expect(runs).toHaveProperty(run.id);
    expect(runs).not.toHaveProperty(priorIds[0]);
    expect(runs).not.toHaveProperty(priorIds[1]);
    expect(storageData).not.toHaveProperty(journalKey(priorIds[0]));
    const storedBytes = Object.values(storageData).reduce(
      (sum, value) => sum + journalBytes(value),
      0
    );
    expect(storedBytes).toBeLessThanOrEqual(quotaLimit);
    expect(session.set.mock.calls.length).toBeGreaterThan(1);
  });
  it('shrinks an over-quota legacy map to kept entries before writing V2', async () => {
    const store = createQuotaStorageMock(8_000_000);
    const legacy = {};
    const runIds = [];
    for (let index = 0; index < 17; index += 1) {
      const runId = `quota-legacy-${String(index).padStart(2, '0')}`;
      runIds.push(runId);
      legacy[runId] = {
        version: 1,
        runId,
        status: 'complete',
        updatedAt: 1_000 + index,
        terminal: true,
        events: Array.from({ length: 60 }, (_, eventIndex) => ({
          sequence: eventIndex + 1,
          timestamp: eventIndex,
          type: 'complete',
          content: 'q'.repeat(8_000),
        })),
      };
    }
    store.storageData[LEGACY_RUN_JOURNAL_STORAGE_KEY] = legacy;
    const seededBytes = Object.values(store.storageData).reduce(
      (sum, value) => sum + journalBytes(value),
      0
    );
    expect(seededBytes).toBeGreaterThan(8_000_000);
    const { storageData, orch, run } = setupJournal('quota-legacy-live', store);
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    const runs = storageData[RUN_JOURNAL_INDEX_KEY].runs;
    expect(runs).toHaveProperty(run.id);
    expect(runs).not.toHaveProperty(runIds[0]);
    expect(runs).toHaveProperty(runIds.at(-1));
    expect(storageData).not.toHaveProperty(LEGACY_RUN_JOURNAL_STORAGE_KEY);
    expect(storageData).toHaveProperty(journalKey(runIds.at(-1)));
    const storedBytes = Object.values(storageData).reduce(
      (sum, value) => sum + journalBytes(value),
      0
    );
    expect(storedBytes).toBeLessThanOrEqual(8_000_000);
  });
  it('protects every run persisted in the same batch from pruning', async () => {
    const store = createStorageMock();
    for (let index = 0; index < 24; index += 1) {
      const runId = `stored-${String(index).padStart(2, '0')}`;
      seedStoredJournal(store.storageData, runId, {
        runId,
        status: 'complete',
        updatedAt: 1_000 + index,
        terminal: true,
        events: [],
      });
    }
    const { storageData, orch } = setupRuntime(store);
    const first = createRun('live-a');
    const second = createRun('live-b');
    first.journalUpdatedAt = 1;
    second.journalUpdatedAt = 2;
    orch.activeRuns.set(first.id, first);
    orch.activeRuns.set(second.id, second);
    orch._emitEvent(first.id, probe());
    orch._emitEvent(second.id, probe());
    await orch.runJournal.writePromise;
    const runs = storageData[RUN_JOURNAL_INDEX_KEY].runs;
    eq(Object.keys(runs).length, RUN_JOURNAL_CAPS.maxRuns);
    expect(runs).toHaveProperty('live-a');
    expect(runs).toHaveProperty('live-b');
    expect(runs).not.toHaveProperty('stored-00');
    expect(runs).not.toHaveProperty('stored-01');
    match(storageData[journalKey('live-a')], { runId: 'live-a' });
    match(storageData[journalKey('live-b')], { runId: 'live-b' });
  });
  it('does not read inherited Object properties from the legacy map', async () => {
    const store = createStorageMock();
    store.storageData[LEGACY_RUN_JOURNAL_STORAGE_KEY] = {};
    eq(await readStoredRunJournal(store.session, '__proto__'), null);
  });
  it('keeps the newest live snapshot and prunes to maxRuns in run-id order on ties', async () => {
    const store = createStorageMock();
    for (let index = 0; index < 24; index += 1) {
      const runId = index === 0 ? 'run-a' : index === 1 ? 'run-b' : `run-${index}`;
      const updatedAt = index < 2 ? 100 : 100 + index;
      const journal = { runId, status: 'complete', updatedAt, terminal: true, events: [] };
      seedStoredJournal(store.storageData, runId, journal);
    }
    const { storageData, session, orch, run } = setupJournal('live-old-clock-run', store);
    run.journalUpdatedAt = 1;
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    const runs = storageData[RUN_JOURNAL_INDEX_KEY].runs;
    eq(Object.keys(runs).length, RUN_JOURNAL_CAPS.maxRuns);
    expect(runs).toHaveProperty(run.id);
    expect(runs).toHaveProperty('run-b');
    expect(runs).not.toHaveProperty('run-a');
    expect(storageData).not.toHaveProperty(journalKey('run-a'));
    expect(session.remove).toHaveBeenCalledWith([journalKey('run-a')]);
  });
  it('prunes the oldest runs deterministically to stay within the total-byte budget', async () => {
    const store = createStorageMock();
    const content = 'y'.repeat(8_000);
    for (let index = 0; index < 10; index += 1) {
      const runId = `large-${index}`;
      const journal = {
        version: 1,
        runId,
        status: 'complete',
        updatedAt: 1_000 + index,
        terminal: true,
        events: Array.from({ length: 60 }, (_, eventIndex) => ({
          sequence: eventIndex + 1,
          timestamp: eventIndex,
          type: 'complete',
          content,
        })),
      };
      seedStoredJournal(store.storageData, runId, journal);
    }
    const { storageData, session, orch, run } = setupJournal('budget-live-run', store);
    orch._emitEvent(run.id, probe());
    await orch.runJournal.writePromise;
    const runs = storageData[RUN_JOURNAL_INDEX_KEY].runs;
    const total = Object.values(runs).reduce((sum, entry) => sum + entry.bytes, 0);
    expect(total).toBeLessThanOrEqual(RUN_JOURNAL_CAPS.maxTotalBytes);
    expect(runs).toHaveProperty(run.id);
    expect(runs).not.toHaveProperty('large-0');
    expect(runs).not.toHaveProperty('large-1');
    expect(runs).toHaveProperty('large-9');
    expect(storageData).not.toHaveProperty(journalKey('large-0'));
    expect(storageData).not.toHaveProperty(journalKey('large-1'));
    expect(session.remove).toHaveBeenCalledWith([journalKey('large-0'), journalKey('large-1')]);
    const storedBytes = Object.entries(storageData)
      .filter(([key]) => key.startsWith(`${RUN_JOURNAL_STORAGE_KEY}:`))
      .reduce((sum, [, value]) => sum + journalBytes(value), 0);
    expect(storedBytes).toBeLessThanOrEqual(RUN_JOURNAL_CAPS.maxTotalBytes);
    expect(storedBytes).toBeLessThan(10 * 1024 * 1024);
  });
});
describe('stream event coalescing', () => {
  function createStreamRun(id) {
    return { ...createRun(id), status: 'running' };
  }
  it('coalesces a long stream burst into one ordered batch without journaling text', async () => {
    vi.useFakeTimers();
    const sent = [];
    const { session } = createStorageMock();
    globalThis.chrome = {
      runtime: { sendMessage: vi.fn(async (message) => sent.push(message.event)) },
      storage: { session },
    };
    try {
      const orch = new RunOrchestrator({});
      const run = createStreamRun('coalesced-run');
      orch.activeRuns.set(run.id, run);
      for (let index = 0; index < 1_000; index += 1) {
        orch._emitEvent(run.id, {
          type: index % 2 === 0 ? 'content' : 'reasoning',
          data: `${index},`,
        });
      }
      eq(sent.length, 0);
      await vi.advanceTimersByTimeAsync(100);
      expect([sent.length, sent[0].type]).toEqual([1, 'stream_batch']);
      eq(
        sent[0].events.map((event) => event.data).join(''),
        Array.from({ length: 1_000 }, (_, index) => `${index},`).join('')
      );
      same([sent[0].sequence, run.eventJournal], [1, []]);
      expect(session.set).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it('flushes pending text before lifecycle events and drops expired run buffers', async () => {
    vi.useFakeTimers();
    const sent = [];
    globalThis.chrome = {
      runtime: { sendMessage: vi.fn(async (message) => sent.push(message.event)) },
      storage: { session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
    };
    try {
      const orch = new RunOrchestrator({});
      const run = createStreamRun('ordered-run');
      orch.activeRuns.set(run.id, run);
      orch._emitEvent(run.id, { type: 'content', data: 'answer' });
      orch._emitEvent(run.id, { type: 'tool_start', toolCall: { function: { name: 'next' } } });
      orch._terminateRun(run.id, { type: 'complete', content: 'answer' });
      same(
        sent.map((event) => event.type),
        ['stream_batch', 'tool_start', 'complete']
      );
      same(
        sent.map((event) => event.sequence),
        [1, 2, 3]
      );
      same(
        run.eventJournal.map((event) => event.type),
        ['tool_start', 'complete']
      );
      eq(orch.streamEventBuffers.size, 0);
      const dropped = createStreamRun('dropped-run');
      orch.activeRuns.set(dropped.id, dropped);
      orch._emitEvent(dropped.id, { type: 'content', data: 'x'.repeat(8_000) });
      eq(sent.at(-1).type, 'stream_batch');
      orch._emitEvent(dropped.id, { type: 'content', data: 'later' });
      orch.activeRuns.delete(dropped.id);
      await vi.advanceTimersByTimeAsync(100);
      eq(orch.streamEventBuffers.size, 0);
    } finally {
      vi.useRealTimers();
    }
  });
});
