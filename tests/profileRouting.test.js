import { describe, expect, it, vi } from 'vitest';
import {
  getHermesEndpoint,
  isProfileUsable,
  modelSupportsVision,
  resolvePreferredProfile,
} from '../src/utils/profileRouting.js';
import {
  initChatModelStatus,
  resolveDisplayedProfile,
  setEffectiveProfile,
} from '../src/chat/ChatModelStatus.js';
vi.mock('../loadingManager.js', () => ({ loadingManager: { showToast: vi.fn() } }));
const { selectOptimalProfile } = await import('../src/chat/ChatAPI.js');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const validProfile = (overrides = {}) => ({
  id: 'profile',
  llmEndpoint: 'https://api.example.com/v1/chat/completions',
  apiKey: 'stored-key',
  modelName: 'new-model',
  ...overrides,
});
const usableApi = (id, modelName) => ({
  id,
  provider: 'api',
  llmEndpoint: `https://api.example.com/${id}`,
  apiKey: 'sk-test',
  modelName,
});
it('imports ChatAPI when a chrome.storage mock has no onChanged', async () => {
  const previousChrome = globalThis.chrome;
  globalThis.chrome = { storage: { local: {} } };
  try {
    vi.resetModules();
    const mod = await import('../src/chat/ChatAPI.js');
    expect(typeof mod.selectOptimalProfile).toBe('function');
  } finally {
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
    vi.resetModules();
  }
});
it('accepts complete HTTP(S) and auth-connected Codex profiles', () => {
  expect(isProfileUsable(validProfile())).toBe(true);
  expect(isProfileUsable({ id: 'codex', provider: 'codex', modelName: 'gpt-5.4' })).toBe(true);
  expect(isProfileUsable(validProfile({ apiKey: '' }))).toBe(false);
});
it('falls back to a valid Default profile when the selected profile is incomplete', () => {
  const selectedProfile = validProfile({ apiKey: '', modelName: 'broken-profile-model' });
  const defaultProfile = validProfile({ id: 'default', modelName: 'default-model' });
  expect(resolvePreferredProfile({ selectedProfile, defaultProfile })).toBe(defaultProfile);
  expect(
    resolvePreferredProfile({
      selectedProfile: validProfile({ modelName: 'selected-model' }),
      defaultProfile,
    }).id
  ).toBe('profile');
});
it('uses the legacy endpoint field for existing Hermes profiles', () => {
  const profile = {
    id: 'hermes',
    provider: 'hermes',
    llmEndpoint: 'https://100.126.237.111:30433',
    hermesEndpoint: '',
  };
  expect(getHermesEndpoint(profile)).toBe('https://100.126.237.111:30433');
  expect(isProfileUsable(profile)).toBe(true);
});
describe('model vision support', () => {
  const endpoint = 'https://api.example.com/v1/chat/completions';
  const profileWithMetadata = (modelName, supportsVision) => ({
    provider: 'api',
    llmEndpoint: endpoint,
    modelName,
    modelToolSupport: { modelName, endpoint, supportsVision },
  });
  it('prefers endpoint-advertised modality over the name heuristic', () => {
    expect(
      modelSupportsVision('acme-private-model', profileWithMetadata('acme-private-model', true))
    ).toBe(true);
    expect(modelSupportsVision('gpt-4o', profileWithMetadata('gpt-4o', false))).toBe(false);
  });
  it('falls back to the name heuristic when the endpoint declares nothing', () => {
    expect(modelSupportsVision('gpt-4o', { provider: 'api', modelToolSupport: null })).toBe(true);
    expect(modelSupportsVision('totally-custom-text-model', { provider: 'api' })).toBe(false);
    expect(modelSupportsVision('gpt-5.4-codex', { provider: 'codex' })).toBe(false);
    expect(modelSupportsVision('gpt-4o', { provider: 'codex' })).toBe(true);
  });
  it('ignores stale metadata from a different model or endpoint', () => {
    expect(
      modelSupportsVision('other-model', {
        provider: 'api',
        llmEndpoint: endpoint,
        modelName: 'other-model',
        modelToolSupport: { modelName: 'old-model', endpoint, supportsVision: true },
      })
    ).toBe(false);
  });
  it('recognizes versioned Claude 4.x and Qwen-VL names in the fallback heuristic', () => {
    for (const modelName of [
      'claude-sonnet-4-5',
      'claude-opus-4-1',
      'claude-haiku-4-5',
      'qwen2.5-vl-72b',
      'qwen-vl-max',
    ]) {
      expect(modelSupportsVision(modelName)).toBe(true);
    }
    expect(modelSupportsVision('qwen2.5-72b')).toBe(false);
  });
});
describe('sidebar model status', () => {
  const profiles = [
    usableApi('default', 'default-model'),
    { id: 'broken', provider: 'api', modelName: 'broken-model' },
    usableApi('selected', 'selected-model'),
  ];
  it('resolves the same effective profile the chat would run', () => {
    expect(resolveDisplayedProfile(profiles, 'selected')).toMatchObject({ id: 'selected' });
    expect(resolveDisplayedProfile(profiles, 'broken')).toMatchObject({ id: 'default' });
  });
  it('shows a vision reroute without changing the stored selection', async () => {
    const previousChrome = globalThis.chrome;
    const stored = { profiles, lastSelectedProfileId: 'selected' };
    globalThis.chrome = {
      runtime: {},
      storage: {
        local: { get: (_keys, callback) => callback({ ...stored }) },
        onChanged: { addListener: vi.fn() },
      },
    };
    const elements = {
      statusElement: { title: '', setAttribute: vi.fn() },
      modeElement: { textContent: '' },
      reasoningElement: { textContent: '' },
      modelElement: { textContent: '' },
    };
    let controller;
    try {
      controller = initChatModelStatus(elements);
      await flush();
      expect(elements.modelElement.textContent).toBe('selected-model');
      setEffectiveProfile({ provider: 'api', modelName: 'gpt-4o' });
      expect(elements.modelElement.textContent).toBe('gpt-4o');
      expect(stored.lastSelectedProfileId).toBe('selected');
    } finally {
      setEffectiveProfile(null);
      controller?.dispose();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
  it('updates the sidebar from profile storage changes without another read', async () => {
    const previousChrome = globalThis.chrome;
    const stored = { profiles, lastSelectedProfileId: 'selected' };
    const listeners = new Set();
    let gets = 0;
    globalThis.chrome = {
      runtime: {},
      storage: {
        local: {
          get: (_keys, callback) => {
            gets += 1;
            callback({ ...stored });
          },
        },
        onChanged: {
          addListener: (listener) => listeners.add(listener),
          removeListener: (listener) => listeners.delete(listener),
        },
      },
    };
    const elements = {
      statusElement: { title: '', setAttribute: vi.fn() },
      modeElement: { textContent: '' },
      reasoningElement: { textContent: '' },
      modelElement: { textContent: '' },
    };
    let controller;
    try {
      controller = initChatModelStatus(elements);
      await flush();
      expect(elements.modelElement.textContent).toBe('selected-model');
      setEffectiveProfile({ provider: 'api', modelName: 'gpt-4o' });
      expect(elements.modelElement.textContent).toBe('gpt-4o');
      stored.lastSelectedProfileId = 'default';
      for (const listener of [...listeners])
        listener({ lastSelectedProfileId: { oldValue: 'selected', newValue: 'default' } }, 'local');
      expect(elements.modelElement.textContent).toBe('default-model');
      expect(gets).toBe(1);
    } finally {
      setEffectiveProfile(null);
      controller?.dispose();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
  it('keeps a later model status controller subscribed when an earlier controller is disposed', async () => {
    const previousChrome = globalThis.chrome;
    const stored = { profiles, lastSelectedProfileId: 'selected' };
    const listeners = new Set();
    globalThis.chrome = {
      runtime: {},
      storage: {
        local: { get: (_keys, callback) => callback({ ...stored }) },
        onChanged: {
          addListener: (listener) => listeners.add(listener),
          removeListener: (listener) => listeners.delete(listener),
        },
      },
    };
    const makeElements = () => ({
      statusElement: { title: '', setAttribute: vi.fn() },
      modeElement: { textContent: '' },
      reasoningElement: { textContent: '' },
      modelElement: { textContent: '' },
    });
    const first = makeElements();
    const second = makeElements();
    let firstController;
    let secondController;
    try {
      firstController = initChatModelStatus(first);
      secondController = initChatModelStatus(second);
      await flush();
      firstController.dispose();
      stored.lastSelectedProfileId = 'default';
      for (const listener of [...listeners])
        listener({ lastSelectedProfileId: { oldValue: 'selected', newValue: 'default' } }, 'local');
      expect(second.modelElement.textContent).toBe('default-model');
    } finally {
      setEffectiveProfile(null);
      secondController?.dispose();
      if (previousChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = previousChrome;
    }
  });
});
it('reroutes to a usable vision-capable alternate profile', async () => {
  const current = usableApi('current', 'gpt-3.5-turbo');
  const alt = usableApi('alt', 'gpt-4o');
  const result = await selectOptimalProfile([current, alt], 'current', { type: 'image' });
  expect([result.rerouted, result.config.id]).toEqual([true, 'alt']);
});
it('keeps the current profile when no usable vision alternative exists', async () => {
  const current = usableApi('current', 'gpt-3.5-turbo');
  const incompleteVision = { id: 'alt', provider: 'api', modelName: 'gpt-4o' };
  for (const media of [{ type: 'image' }, { type: 'video' }]) {
    const result = await selectOptimalProfile([current, incompleteVision], 'current', media);
    expect(result).toMatchObject({ rerouted: false, config: { id: 'current' } });
  }
});
it('does not reroute when no vision is needed or the current profile already has it', async () => {
  expect(
    await selectOptimalProfile([usableApi('current', 'gpt-4o-mini')], 'current', { type: 'text' })
  ).toMatchObject({ rerouted: false });
  expect(
    await selectOptimalProfile([usableApi('current', 'gpt-4o')], 'current', { type: 'image' })
  ).toMatchObject({ rerouted: false, config: { id: 'current' } });
});
