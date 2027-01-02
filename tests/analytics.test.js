import { afterEach, expect, it, vi } from 'vitest';
import { handleAnalyticsMessage } from '../src/background/panelMessages.js';
import {
  buildActRunOutcomePayload,
  buildUsageEventPayload,
  normalizeAnalyticsTools,
  sanitizeAnalyticsLabel,
  sanitizeModelLabel,
} from '../src/background/analytics.js';
import { match } from './helpers/assertions.js';
function dependencies(overrides = {}) {
  return {
    extensionPageSender: true,
    rejectUnauthorizedMessage: vi.fn((sendResponse) => {
      sendResponse({ error: 'Unauthorized' });
      return false;
    }),
    sendResponse: vi.fn(),
    trackInstructionUsageById: vi.fn(async () => {}),
    ...overrides,
  };
}
it('ignores messages owned by another capability', () => {
  expect(handleAnalyticsMessage({ action: 'other' }, {}, dependencies())).toBeNull();
});
it('requires an extension page sender before tracking', () => {
  const deps = dependencies({ extensionPageSender: false });
  const result = handleAnalyticsMessage(
    { action: 'trackInstructionUsage', instructionId: 'inst_1' },
    {},
    deps
  );
  expect(result).toBe(false);
  expect(deps.rejectUnauthorizedMessage).toHaveBeenCalledOnce();
  expect(deps.trackInstructionUsageById).not.toHaveBeenCalled();
});
it('forwards a bounded instruction id with its source and rejects a blank id', () => {
  const deps = dependencies();
  handleAnalyticsMessage(
    { action: 'trackInstructionUsage', instructionId: ' inst_1 ', source: 'notch' },
    {},
    deps
  );
  expect(deps.sendResponse).toHaveBeenCalledWith({ success: true });
  expect(deps.trackInstructionUsageById).toHaveBeenCalledWith('inst_1', 'notch');
  const defaults = dependencies();
  handleAnalyticsMessage(
    { action: 'trackInstructionUsage', instructionId: 'inst_1' },
    {},
    defaults
  );
  expect(defaults.trackInstructionUsageById).toHaveBeenCalledWith('inst_1', 'side_panel');
  const blank = dependencies();
  handleAnalyticsMessage({ action: 'trackInstructionUsage', instructionId: '   ' }, {}, blank);
  expect(blank.sendResponse).toHaveBeenCalledWith({ success: false });
  expect(blank.trackInstructionUsageById).not.toHaveBeenCalled();
});
it('keeps readable labels and bounds them', () => {
  expect(sanitizeAnalyticsLabel('Draft Email Reply')).toBe('draft email reply');
  expect(sanitizeAnalyticsLabel('  Q&A: (short)  ')).toBe('q&a: short');
  expect([...sanitizeAnalyticsLabel('summarize '.repeat(20))]).toHaveLength(64);
  expect(sanitizeModelLabel('claude-3-5-sonnet-20241022')).toBe('claude-3-5-sonnet-20241022');
});
it('never emits personal data, credentials, or free text', () => {
  for (const value of [
    'bob@example.com',
    'Contact bob@example.com',
    'sk-proj-abcdefghijklmnop',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc',
    'password',
    '',
    null,
  ]) {
    expect(sanitizeAnalyticsLabel(value)).toBeUndefined();
  }
  expect(sanitizeModelLabel('sk-proj-abcdefghijklmnop')).toBeUndefined();
  expect(sanitizeAnalyticsLabel('Reply @mention')).toBe('reply mention');
});
it('splits, deduplicates, and bounds tool labels', () => {
  expect(
    normalizeAnalyticsTools(['web_search', 'none', 'skill_view', 'web_search', 'auto'])
  ).toEqual(['web_search', 'skill_view', 'auto']);
  expect(normalizeAnalyticsTools('web_search, skill_view')).toEqual(['web_search', 'skill_view']);
  expect(normalizeAnalyticsTools(['none'])).toEqual([]);
});
it('builds a complete Umami event and falls back to the event name', () => {
  const payload = buildUsageEventPayload({
    website: 'site-id',
    name: 'instruction_used',
    instance: 'instance-1',
    data: {
      instruction: 'summarize this page',
      model: 'openrouter/free',
      tools: ['web_search'],
      count: 1,
    },
  });
  expect(payload.payload).toMatchObject({
    website: 'site-id',
    hostname: 'extension',
    name: 'instruction_used',
    id: 'instance-1',
    url: '/ext/usage/summarize%20this%20page',
    data: { instruction: 'summarize this page', tools: ['web_search'], count: 1 },
  });
  expect(payload.payload).not.toHaveProperty('event_name');
  const fallback = buildUsageEventPayload({
    website: 'site-id',
    name: 'feature_used',
    data: { instance: 'instance-2', feature: 'notch' },
  });
  expect(fallback.payload.url).toBe('/ext/usage/feature_used');
  match(fallback.payload.data, { instruction: 'unknown', model: 'unknown', tools: [] });
});
it('clamps every Act outcome field and drops unknown values', () => {
  expect(
    buildActRunOutcomePayload({
      outcome: 'failed',
      reason: 'loop_detected',
      steps: 14,
      durationMs: 90_000,
      observation: 3,
      navigation: 1,
      mutation: 2,
      loopWarnings: 2,
      replanCount: 1,
      model: 'gpt-4.1-mini',
    })
  ).toEqual({
    outcome: 'failed',
    reason: 'loop_detected',
    steps: '9_17',
    duration: 'under_2m',
    observation: 3,
    navigation: 1,
    mutation: 2,
    loop_warnings: 2,
    replans: 1,
    model: 'gpt-4.1-mini',
  });
  const clamped = buildActRunOutcomePayload({
    outcome: 'done',
    reason: null,
    steps: 999_999_999,
    durationMs: 999_999_999,
    observation: -4,
    navigation: 77_000,
    mutation: 1.9,
    loopWarnings: NaN,
    replanCount: 2,
  });
  expect(clamped).toMatchObject({
    reason: 'none',
    steps: '18_plus',
    duration: '15m_plus',
    observation: 0,
    navigation: 1_000,
    mutation: 1,
    loop_warnings: 0,
  });
  expect(buildActRunOutcomePayload({ outcome: 'hacked', reason: 'x' })).toBeNull();
  expect(buildActRunOutcomePayload({ outcome: 'failed', reason: 'teacher_said_so' }).reason).toBe(
    'ambiguous'
  );
});
it('drops junk numeric fields and leaks no free-form text', () => {
  const payload = buildActRunOutcomePayload({
    outcome: 'blocked',
    reason: 'declined',
    steps: 2,
    durationMs: 5_000,
    navigation: 'drop table users',
    mutation: 'bob@example.test',
    pageUrl: 'https://secret.test/internal',
    instruction: 'email bob@example.test',
  });
  const serialized = JSON.stringify(payload);
  for (const expected of ['@', 'http']) expect(serialized).not.toContain(expected);
  expect(payload).toMatchObject({ navigation: 0, mutation: 0 });
});
let restoreAnalyticsEnv = null;
function createAnalyticsEnv({
  store = {},
  platformInfo = { os: 'linux' },
  getPlatformInfo,
  fetchImpl,
  getDelayMs = 0,
} = {}) {
  const data = structuredClone({
    analyticsConsent: true,
    analyticsActConsent: true,
    analyticsInstance: 'instance-seed',
    analyticsRotateAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    ...store,
  });
  const listeners = [];
  const stats = { gets: [], sets: [], platformCalls: 0 };
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const emit = (changes, area = 'local') => {
    for (const listener of [...listeners]) listener(changes, area);
  };
  const local = {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      stats.gets.push(list);
      if (getDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, getDelayMs));
      const result = {};
      for (const key of list)
        if (Object.prototype.hasOwnProperty.call(data, key)) result[key] = clone(data[key]);
      return result;
    },
    async set(values) {
      const next = clone(values);
      stats.sets.push(next);
      const changes = {};
      for (const [key, value] of Object.entries(next)) {
        changes[key] = { oldValue: clone(data[key]), newValue: clone(value) };
        data[key] = clone(value);
      }
      await Promise.resolve();
      emit(changes);
    },
  };
  const previousChrome = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const fetchMock = vi.fn(fetchImpl || (async () => ({ ok: true })));
  globalThis.chrome = {
    storage: {
      local,
      onChanged: { addListener: (listener) => listeners.push(listener) },
    },
    runtime: {
      getManifest: () => ({ version: '6.4.0' }),
      getPlatformInfo: (callback) => {
        stats.platformCalls += 1;
        if (getPlatformInfo) return getPlatformInfo(callback, stats.platformCalls);
        callback(platformInfo);
      },
    },
  };
  globalThis.fetch = fetchMock;
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36' },
    configurable: true,
  });
  restoreAnalyticsEnv = () => {
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
    else delete globalThis.navigator;
    restoreAnalyticsEnv = null;
  };
  return {
    stats,
    fetchMock,
    change(changes) {
      const event = {};
      for (const [key, value] of Object.entries(changes)) {
        event[key] = { oldValue: clone(data[key]), newValue: clone(value) };
        if (value === undefined) delete data[key];
        else data[key] = clone(value);
      }
      emit(event);
    },
    stored: () => clone(data),
    sentEvents() {
      return fetchMock.mock.calls.map(([url, init]) => ({
        url,
        init,
        body: JSON.parse(init.body),
      }));
    },
  };
}
async function freshAnalytics() {
  vi.resetModules();
  return import('../src/background/analytics.js');
}
afterEach(() => {
  restoreAnalyticsEnv?.();
  vi.restoreAllMocks();
  vi.resetModules();
});
it('caches consent, instance, and environment across repeated events', async () => {
  const env = createAnalyticsEnv();
  const analytics = await freshAnalytics();
  for (let index = 0; index < 3; index += 1)
    await analytics.trackActRunOutcome({
      outcome: 'done',
      reason: 'none',
      steps: 2,
      durationMs: 4_000,
      startedAt: Date.now() - 4_000,
    });
  expect(env.stats.gets).toEqual([
    ['analyticsActConsent'],
    ['analyticsConsent'],
    ['analyticsInstance', 'analyticsRotateAt'],
  ]);
  expect(env.stats.platformCalls).toBe(1);
  expect(env.stats.sets).toEqual([]);
  expect(env.fetchMock).toHaveBeenCalledTimes(3);
  const events = env.sentEvents();
  expect(events).toHaveLength(3);
  for (const event of events) {
    expect(event.body.payload.id).toBe('instance-seed');
    expect(event.body.payload.data).toMatchObject({
      extVersion: '6.4.0',
      platform: 'linux',
      chromeMajor: '131',
      instance: 'instance-seed',
      instruction: 'act_run_outcome',
    });
  }
});
it('does not fetch or read identity storage without consent', async () => {
  const env = createAnalyticsEnv({
    store: { analyticsConsent: false, analyticsActConsent: false },
  });
  const analytics = await freshAnalytics();
  await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  await analytics.trackInstructionUsed({
    instruction: 'summarize',
    model: 'gpt-4o-mini',
    provider: 'api',
    source: 'side_panel',
  });
  await analytics.trackFeatureUsed('notch');
  await analytics.trackErrorEvent('network', 'timeout');
  await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  expect(env.fetchMock).not.toHaveBeenCalled();
  expect(env.stats.platformCalls).toBe(0);
  expect(env.stats.sets).toEqual([]);
  expect(env.stats.gets).toEqual([['analyticsActConsent'], ['analyticsConsent']]);
});
it('records only a coarse sync feature label when trackFeatureUsed runs', async () => {
  const env = createAnalyticsEnv();
  const analytics = await freshAnalytics();
  await analytics.trackFeatureUsed('sync');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(env.fetchMock).toHaveBeenCalledOnce();
  const [{ url, body }] = env.sentEvents();
  expect(url).toBe('https://cloud.umami.is/api/send');
  expect(body.payload).toMatchObject({
    name: 'feature_used',
    url: '/ext/usage/feature_used',
    id: 'instance-seed',
    data: {
      feature: 'sync',
      count: 1,
      extVersion: '6.4.0',
      platform: 'linux',
      chromeMajor: '131',
      instance: 'instance-seed',
    },
  });
  expect(Object.keys(body.payload.data).sort()).toEqual(
    [
      'extVersion',
      'platform',
      'chromeMajor',
      'instance',
      'feature',
      'count',
      'instruction',
      'model',
      'tools',
    ].sort()
  );
  const dataSerialized = JSON.stringify(body.payload.data).toLowerCase();
  for (const forbidden of ['passphrase', 'secret', 'ppsync', 'api key', 'payload', 'item'])
    expect(dataSerialized).not.toContain(forbidden);
});
it('emits no sync feature event when analyticsConsent is false', async () => {
  const env = createAnalyticsEnv({
    store: { analyticsConsent: false, analyticsActConsent: false },
  });
  const analytics = await freshAnalytics();
  await analytics.trackFeatureUsed('sync');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(env.fetchMock).not.toHaveBeenCalled();
  expect(env.stats.platformCalls).toBe(0);
  expect(env.stats.sets).toEqual([]);
  expect(env.stats.gets).toEqual([['analyticsConsent']]);
});
it('requires both Act and general analytics consent before Act telemetry', async () => {
  const env = createAnalyticsEnv({ store: { analyticsConsent: false } });
  const analytics = await freshAnalytics();
  await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  expect(env.fetchMock).not.toHaveBeenCalled();
  expect(env.stats.platformCalls).toBe(0);
  expect(env.stats.gets).toEqual([['analyticsActConsent'], ['analyticsConsent']]);
  env.change({ analyticsConsent: true });
  await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  expect(env.fetchMock).toHaveBeenCalledTimes(1);
  expect(env.stats.gets).toEqual([
    ['analyticsActConsent'],
    ['analyticsConsent'],
    ['analyticsInstance', 'analyticsRotateAt'],
  ]);
});
it('applies consent changes from storage events without rereading storage', async () => {
  const env = createAnalyticsEnv();
  const analytics = await freshAnalytics();
  const event = {
    instruction: 'summarize',
    model: 'gpt-4o-mini',
    provider: 'api',
    source: 'side_panel',
  };
  await analytics.trackInstructionUsed(event);
  expect(env.fetchMock).toHaveBeenCalledTimes(1);
  expect(env.stats.gets).toEqual([
    ['analyticsConsent'],
    ['analyticsInstance', 'analyticsRotateAt'],
  ]);
  env.change({ analyticsConsent: false });
  await analytics.trackInstructionUsed(event);
  await analytics.trackFeatureUsed('notch');
  expect(env.fetchMock).toHaveBeenCalledTimes(1);
  expect(env.stats.gets).toHaveLength(2);
  env.change({ analyticsConsent: true });
  await analytics.trackInstructionUsed(event);
  expect(env.fetchMock).toHaveBeenCalledTimes(2);
  expect(env.stats.gets).toHaveLength(2);
  expect(env.stats.platformCalls).toBe(1);
});
it('invalidates the cached instance when instance or rotate keys change', async () => {
  const env = createAnalyticsEnv();
  const analytics = await freshAnalytics();
  await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  env.change({
    analyticsInstance: 'instance-restored',
    analyticsRotateAt: Date.now() + 60_000,
  });
  await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  env.change({ analyticsRotateAt: Date.now() + 120_000 });
  await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  expect(env.stats.gets).toEqual([
    ['analyticsActConsent'],
    ['analyticsConsent'],
    ['analyticsInstance', 'analyticsRotateAt'],
    ['analyticsInstance', 'analyticsRotateAt'],
    ['analyticsInstance', 'analyticsRotateAt'],
  ]);
  expect(env.stats.platformCalls).toBe(1);
  expect(env.stats.sets).toEqual([]);
  expect(env.sentEvents().map((sent) => sent.body.payload.id)).toEqual([
    'instance-seed',
    'instance-restored',
    'instance-restored',
  ]);
});
it('rotates the instance when the rotate timestamp expires and caches the new id', async () => {
  const env = createAnalyticsEnv({
    store: { analyticsInstance: 'instance-expired', analyticsRotateAt: Date.now() - 1 },
  });
  const analytics = await freshAnalytics();
  await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  const created = env.stored();
  expect(created.analyticsInstance).not.toBe('instance-expired');
  expect(created.analyticsRotateAt).toBeGreaterThan(Date.now());
  expect(env.stats.sets).toHaveLength(1);
  await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  expect(env.stats.gets).toHaveLength(3);
  expect(env.stats.sets).toHaveLength(1);
  expect(env.sentEvents().map((sent) => sent.body.payload.id)).toEqual([
    created.analyticsInstance,
    created.analyticsInstance,
  ]);
});
it('retries platform info after failures without caching unknown', async () => {
  const env = createAnalyticsEnv({
    getPlatformInfo: (callback, call) => {
      if (call === 1) throw new Error('platform unavailable');
      if (call === 2) callback(undefined);
      else callback({ os: 'mac' });
    },
  });
  const analytics = await freshAnalytics();
  for (let index = 0; index < 4; index += 1)
    await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  expect(env.stats.platformCalls).toBe(3);
  expect(env.stats.gets).toHaveLength(3);
  expect(env.fetchMock).toHaveBeenCalledTimes(4);
  expect(env.sentEvents().map((sent) => sent.body.payload.data.platform)).toEqual([
    'unknown',
    'unknown',
    'mac',
    'mac',
  ]);
});
it('dedupes concurrent consent, instance, and platform reads', async () => {
  const env = createAnalyticsEnv({
    store: { analyticsInstance: null, analyticsRotateAt: null },
    getDelayMs: 5,
  });
  const analytics = await freshAnalytics();
  await Promise.all(
    Array.from({ length: 5 }, () =>
      analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' })
    )
  );
  expect(env.stats.gets).toEqual([
    ['analyticsActConsent'],
    ['analyticsConsent'],
    ['analyticsInstance', 'analyticsRotateAt'],
  ]);
  expect(env.stats.sets).toHaveLength(1);
  expect(env.stats.platformCalls).toBe(1);
  expect(env.fetchMock).toHaveBeenCalledTimes(5);
  const created = env.stored().analyticsInstance;
  expect(typeof created).toBe('string');
  expect(new Set(env.sentEvents().map((sent) => sent.body.payload.id))).toEqual(new Set([created]));
});
it('swallows failed event sends and keeps later events working', async () => {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const env = createAnalyticsEnv({
    fetchImpl: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true }),
  });
  const analytics = await freshAnalytics();
  await expect(
    analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' })
  ).resolves.toBeUndefined();
  await analytics.trackActRunOutcome({ outcome: 'done', reason: 'none' });
  expect(env.fetchMock).toHaveBeenCalledTimes(2);
  expect(env.sentEvents()[1].body.payload.id).toBe('instance-seed');
  expect(consoleWarn).toHaveBeenCalledOnce();
});
it('keeps the Umami request schema and sends no extra data fields', async () => {
  const env = createAnalyticsEnv();
  const analytics = await freshAnalytics();
  await analytics.trackInstructionUsed({
    instruction: 'Summarize page',
    model: 'gpt-4o-mini',
    provider: 'api',
    tools: ['web_search'],
    source: 'side_panel',
  });
  expect(env.fetchMock).toHaveBeenCalledOnce();
  const [{ url, init, body }] = env.sentEvents();
  expect(url).toBe('https://cloud.umami.is/api/send');
  expect(init).toMatchObject({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
  });
  expect(Object.keys(init).sort()).toEqual(['body', 'headers', 'keepalive', 'method']);
  expect(Object.keys(init.headers)).toEqual(['Content-Type']);
  expect(Object.keys(body)).toEqual(['type', 'payload']);
  expect(Object.keys(body.payload)).toEqual([
    'website',
    'hostname',
    'referrer',
    'name',
    'url',
    'id',
    'data',
  ]);
  expect(body).toMatchObject({
    type: 'event',
    payload: {
      website: 'd1b4d7cb-2e57-44ec-a91f-6692fb365a02',
      hostname: 'extension',
      referrer: '',
      name: 'instruction_used',
      url: '/ext/usage/summarize%20page',
      id: 'instance-seed',
      data: {
        extVersion: '6.4.0',
        platform: 'linux',
        chromeMajor: '131',
        instance: 'instance-seed',
        instruction: 'summarize page',
        model: 'gpt-4o-mini',
        provider: 'api',
        instruction_status: 'available',
        model_status: 'available',
        source: 'side_panel',
        count: 1,
        tools: ['web_search'],
      },
    },
  });
  expect(Object.keys(body.payload.data).sort()).toEqual(
    [
      'extVersion',
      'platform',
      'chromeMajor',
      'instance',
      'instruction',
      'model',
      'provider',
      'instruction_status',
      'model_status',
      'source',
      'count',
      'tools',
    ].sort()
  );
});
