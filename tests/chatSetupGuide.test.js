import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SETUP_PATHS,
  buildPageSuggestions,
  describeConnection,
  formatVerificationResult,
  initChatSetupGuide,
  normalizeTabSummary,
  providerLabel,
} from '../src/chat/ChatSetupGuide.js';
import { createProfileStore } from '../src/chat/ProfileStore.js';
import { eq, match } from './helpers/assertions.js';
it('offers API, Codex, and Hermes paths with setup actions', () => {
  expect(SETUP_PATHS.map((path) => path.provider)).toEqual(['api', 'codex', 'hermes']);
  for (const path of SETUP_PATHS) {
    expect(path.label).toBeTruthy();
    expect(path.title).toBeTruthy();
    expect(path.description).toBeTruthy();
    expect(path.actionLabel).toContain(path.label);
  }
  expect([providerLabel('api'), providerLabel('codex')]).toEqual(['API', 'Codex']);
  expect([providerLabel('hermes'), providerLabel('other')]).toEqual(['Hermes', 'API']);
});
it('uses the supported active page host and title only', () => {
  expect(
    normalizeTabSummary({
      url: 'https://github.com/example/project/pull/2?token=secret',
      title: '  Pull request title  ',
    })
  ).toEqual({
    url: 'https://github.com/example/project/pull/2?token=secret',
    title: 'Pull request title',
    host: 'github.com',
  });
  expect(normalizeTabSummary({ url: 'chrome://extensions/' })).toBeNull();
  expect(normalizeTabSummary({ url: 'chrome-extension://abc/chat.html' })).toBeNull();
  expect(normalizeTabSummary({ url: 'https://chromewebstore.google.com/detail/x' })).toBeNull();
  expect(normalizeTabSummary({ url: 'not a url' })).toBeNull();
  expect(normalizeTabSummary(null)).toBeNull();
});
it('labels suggestions for the page kind without reading page content', () => {
  const github = buildPageSuggestions({ url: 'https://github.com/a/b', host: 'github.com' });
  expect(github.map((item) => item.label)).toEqual([
    'Summarize this repository',
    'Ask about this repository',
    'Act on this page',
  ]);
  const gmail = buildPageSuggestions({
    url: 'https://mail.google.com/mail/u/0/',
    host: 'mail.google.com',
  });
  expect(gmail[0].label).toBe('Summarize this email');
  const generic = buildPageSuggestions({ url: 'https://example.test/a', host: 'example.test' });
  expect(generic[0].label).toBe('Summarize this page');
  expect([generic[1].label, buildPageSuggestions(null)]).toEqual(['Ask about this page', []]);
});
it('describes a usable profile without exposing its credential or endpoint path', () => {
  const profile = {
    id: 'api-1',
    provider: 'api',
    llmEndpoint: 'https://openrouter.ai/api/v1/chat/completions?key=secret',
    apiKey: 'secret-api-key',
    modelName: 'openrouter/free',
  };
  const description = describeConnection(profile);
  expect(description).toMatchObject({
    provider: 'api',
    providerLabel: 'API',
    modelName: 'openrouter/free',
    host: 'openrouter.ai',
    usable: true,
  });
  expect(JSON.stringify(description)).not.toContain('secret');
  eq(describeConnection({ provider: 'api', llmEndpoint: 'https://x.test' }).usable, false);
  expect(describeConnection(null)).toBeNull();
});
it('formats a verified result with safe provider details and failure text', () => {
  expect(
    formatVerificationResult({
      success: true,
      result: {
        connected: true,
        provider: 'api',
        modelName: 'fixture-model',
        endpointHost: '127.0.0.1',
      },
    })
  ).toEqual({ ok: true, message: 'Verified API · fixture-model via 127.0.0.1. Ready to chat.' });
  const hermes = formatVerificationResult({
    success: true,
    result: {
      connected: true,
      provider: 'hermes',
      modelName: '',
      endpointHost: 'gateway.test',
      healthWarning: 'Remote gateway unconfirmed',
      clientToolsAvailable: false,
    },
  });
  expect(hermes.ok).toBe(true);
  expect(hermes.message).toContain('Gateway note: Remote gateway unconfirmed');
  expect(hermes.message).toContain('Act client tools are not advertised');
  expect(formatVerificationResult({ success: false, error: 'HTTP 401.' })).toEqual({
    ok: false,
    message: 'Connection check failed: HTTP 401.',
  });
});
function makeElement(tag = 'div') {
  return {
    tagName: String(tag).toUpperCase(),
    children: [],
    attributes: {},
    listeners: {},
    className: '',
    textContent: '',
    hidden: false,
    disabled: false,
    dataset: {},
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren() {
      this.children = [];
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    addEventListener(type, listener) {
      (this.listeners[type] ||= []).push(listener);
    },
    querySelector() {
      return null;
    },
  };
}
function makeStorage(initial) {
  const state = { data: { ...initial }, listener: null };
  return {
    state,
    get(keys, callback) {
      const result = {};
      for (const key of keys) if (key in state.data) result[key] = state.data[key];
      callback(result);
    },
    onChanged: {
      addListener(listener) {
        state.listener = listener;
      },
      removeListener(listener) {
        if (state.listener === listener) state.listener = null;
      },
    },
    emitChange(changes = { profiles: {} }) {
      state.listener?.(changes, 'local');
    },
  };
}
const makeTabs = () => ({
  query(_query, callback) {
    callback([{ url: 'https://example.test/page', title: 'Example page' }]);
  },
  onActivated: { addListener() {} },
  onUpdated: { addListener() {} },
});
function makeEventTabs() {
  const activated = new Set();
  const updated = new Set();
  return {
    query(_query, callback) {
      callback([{ url: 'https://example.test/page', title: 'Example page' }]);
    },
    onActivated: {
      addListener(listener) {
        activated.add(listener);
      },
      removeListener(listener) {
        activated.delete(listener);
      },
    },
    onUpdated: {
      addListener(listener) {
        updated.add(listener);
      },
      removeListener(listener) {
        updated.delete(listener);
      },
    },
    activate() {
      for (const listener of [...activated]) listener();
    },
    update(changeInfo) {
      for (const listener of [...updated]) listener(1, changeInfo);
    },
  };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const verifiedResponse = (modelName = 'fixture-model-one') => ({
  success: true,
  result: { connected: true, provider: 'api', modelName, endpointHost: 'one.test' },
});
const setupProfile = {
  id: 'profile-1',
  provider: 'api',
  llmEndpoint: 'https://one.test/v1/chat/completions',
  apiKey: 'fixture-key-one',
  modelName: 'fixture-model-one',
};
describe('setup verification ordering', () => {
  let originalDocument;
  beforeEach(() => {
    originalDocument = globalThis.document;
    globalThis.document = { createElement: (tag) => makeElement(tag) };
  });
  afterEach(() => {
    globalThis.document = originalDocument;
  });
  async function initGuide(storage, sendMessage) {
    const guide = initChatSetupGuide({
      container: makeElement(),
      storage,
      tabs: makeTabs(),
      sendMessage,
    });
    await flush();
    return guide;
  }
  it('discards an in-flight check after a same-id model, endpoint, or credential edit', async () => {
    const storage = makeStorage({
      profiles: [setupProfile],
      lastSelectedProfileId: setupProfile.id,
    });
    const holder = {};
    const guide = await initGuide(
      storage,
      () => new Promise((resolve) => (holder.resolve = resolve))
    );
    const pending = guide.verify();
    expect(guide.getState().verification.state).toBe('checking');
    storage.state.data.profiles = [
      {
        ...setupProfile,
        modelName: 'fixture-model-two',
        llmEndpoint: 'https://two.test/v1/chat/completions',
        apiKey: 'fixture-key-two',
      },
    ];
    await guide.refresh();
    expect(guide.getState().verification).toEqual({ profileId: '', state: 'idle', message: '' });
    holder.resolve(verifiedResponse());
    await pending;
    expect(guide.getState().verification.state).toBe('idle');
    expect(JSON.stringify(guide.getState())).not.toContain('fixture-key');
    expect(JSON.stringify(guide.getState())).not.toContain('fixture-model-one');
  });
  it('discards an in-flight check after switching to a different profile', async () => {
    const storage = makeStorage({
      profiles: [
        setupProfile,
        { ...setupProfile, id: 'profile-2', name: 'Second', modelName: 'fixture-model-two' },
      ],
      lastSelectedProfileId: setupProfile.id,
    });
    const holder = {};
    const guide = await initGuide(
      storage,
      () => new Promise((resolve) => (holder.resolve = resolve))
    );
    const pending = guide.verify();
    storage.state.data.lastSelectedProfileId = 'profile-2';
    await guide.refresh();
    expect(guide.getState().profile.modelName).toBe('fixture-model-two');
    holder.resolve(verifiedResponse());
    await pending;
    expect(guide.getState().verification).toEqual({ profileId: '', state: 'idle', message: '' });
  });
  it('reads profiles once and refreshes from the shared store on edits and tab changes', async () => {
    const storage = makeStorage({
      profiles: [
        setupProfile,
        { ...setupProfile, id: 'profile-2', name: 'Second', modelName: 'fixture-model-two' },
      ],
      lastSelectedProfileId: setupProfile.id,
    });
    const originalGet = storage.get.bind(storage);
    let getCalls = 0;
    storage.get = (keys, callback) => {
      getCalls += 1;
      originalGet(keys, callback);
    };
    const tabs = makeEventTabs();
    const baseQuery = tabs.query;
    let tabQueries = 0;
    tabs.query = (query, callback) => {
      tabQueries += 1;
      baseQuery(query, callback);
    };
    const profileStore = createProfileStore({
      getStorage: () => storage,
      getOnChanged: () => storage.onChanged,
    });
    const guide = initChatSetupGuide({
      container: makeElement(),
      tabs,
      storage,
      sendMessage: async () => verifiedResponse(),
      profileStore,
    });
    await flush();
    expect(getCalls).toBe(1);
    expect(guide.getState().profile).toMatchObject({ modelName: 'fixture-model-one' });

    storage.state.data.lastSelectedProfileId = 'profile-2';
    storage.emitChange({
      lastSelectedProfileId: { oldValue: setupProfile.id, newValue: 'profile-2' },
    });
    await flush();
    expect(getCalls).toBe(1);
    expect(guide.getState().profile).toMatchObject({ modelName: 'fixture-model-two' });

    const previousProfiles = storage.state.data.profiles;
    storage.state.data.profiles = [
      previousProfiles[0],
      { ...previousProfiles[1], modelName: 'fixture-model-edited' },
    ];
    storage.emitChange({
      profiles: { oldValue: previousProfiles, newValue: storage.state.data.profiles },
    });
    await flush();
    expect(getCalls).toBe(1);
    expect(guide.getState().profile).toMatchObject({ modelName: 'fixture-model-edited' });

    tabs.activate();
    tabs.update({ status: 'complete' });
    tabs.update({ title: 'Updated title' });
    await flush();
    expect(getCalls).toBe(1);
    expect(guide.getState().tabSummary).toMatchObject({ host: 'example.test' });

    guide.dispose();
    const queriesAfterDispose = tabQueries;
    tabs.activate();
    tabs.update({ status: 'complete' });
    await flush();
    expect(tabQueries).toBe(queriesAfterDispose);
  });
  it('keeps a finished result across unrelated refreshes and shows the current one', async () => {
    const storage = makeStorage({
      profiles: [setupProfile],
      lastSelectedProfileId: setupProfile.id,
    });
    const guide = await initGuide(storage, async () => verifiedResponse());
    await guide.verify();
    match(guide.getState().verification, { profileId: setupProfile.id, state: 'ok' });
    await guide.refresh();
    expect(guide.getState().verification.state).toBe('ok');
    storage.state.data.profiles = [{ ...setupProfile, modelName: 'fixture-model-two' }];
    await guide.refresh();
    expect(guide.getState().verification.state).toBe('idle');
  });
});
