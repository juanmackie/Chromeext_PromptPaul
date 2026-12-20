/**
 * @fileoverview Side-panel guided setup contracts: clear API/Codex/Hermes
 * paths, page-aware suggestions, credential-free profile descriptions, and
 * user-initiated verification result wording.
 * @module chatSetupGuide.test
 */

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

describe('setup guide provider paths', () => {
  it('offers API, Codex, and Hermes paths with setup actions', () => {
    expect(SETUP_PATHS.map((path) => path.provider)).toEqual(['api', 'codex', 'hermes']);
    for (const path of SETUP_PATHS) {
      expect(path.label).toBeTruthy();
      expect(path.title).toBeTruthy();
      expect(path.description).toBeTruthy();
      expect(path.actionLabel).toContain(path.label);
    }
    expect(providerLabel('api')).toBe('API');
    expect(providerLabel('codex')).toBe('Codex');
    expect(providerLabel('hermes')).toBe('Hermes');
    expect(providerLabel('other')).toBe('API');
  });
});

describe('page-aware setup suggestions', () => {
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
    expect(generic[1].label).toBe('Ask about this page');
    expect(buildPageSuggestions(null)).toEqual([]);
  });
});

describe('connection descriptions and verification', () => {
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
    expect(describeConnection({ provider: 'api', llmEndpoint: 'https://x.test' }).usable).toBe(
      false
    );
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
    ).toEqual({
      ok: true,
      message: 'Verified API · fixture-model via 127.0.0.1. Ready to chat.',
    });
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
  const state = {
    data: { ...initial },
    listener: null,
  };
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
    },
    emitChange() {
      state.listener?.({ profiles: {} }, 'local');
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

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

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
      toggleButton: makeElement(),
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
    expect(guide.getState().verification).toEqual({
      profileId: '',
      state: 'idle',
      message: '',
    });

    holder.resolve({
      success: true,
      result: {
        connected: true,
        provider: 'api',
        modelName: 'fixture-model-one',
        endpointHost: 'one.test',
      },
    });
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

    holder.resolve({
      success: true,
      result: {
        connected: true,
        provider: 'api',
        modelName: 'fixture-model-one',
        endpointHost: 'one.test',
      },
    });
    await pending;

    expect(guide.getState().verification).toEqual({
      profileId: '',
      state: 'idle',
      message: '',
    });
  });

  it('keeps a finished result across unrelated refreshes and shows the current one', async () => {
    const storage = makeStorage({
      profiles: [setupProfile],
      lastSelectedProfileId: setupProfile.id,
    });
    const guide = await initGuide(storage, async () => ({
      success: true,
      result: {
        connected: true,
        provider: 'api',
        modelName: 'fixture-model-one',
        endpointHost: 'one.test',
      },
    }));

    await guide.verify();
    expect(guide.getState().verification).toMatchObject({
      profileId: setupProfile.id,
      state: 'ok',
    });

    // A tab/title refresh re-reads the same profile and must not clear it.
    await guide.refresh();
    expect(guide.getState().verification.state).toBe('ok');

    storage.state.data.profiles = [{ ...setupProfile, modelName: 'fixture-model-two' }];
    await guide.refresh();
    expect(guide.getState().verification.state).toBe('idle');
  });
});
