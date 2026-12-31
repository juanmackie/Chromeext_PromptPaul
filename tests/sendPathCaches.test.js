import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../loadingManager.js', () => ({ loadingManager: { showToast: vi.fn() } }));

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const apiProfile = (overrides = {}) => ({
  id: 'profile-0',
  name: 'Default',
  provider: 'api',
  llmEndpoint: 'https://api.example.test/v1/chat/completions',
  apiKey: 'sk-profile-secret',
  modelName: 'fixture-model',
  reasoningLevel: 'medium',
  systemPrompt: 'Profile system prompt.',
  ...overrides,
});
const hermesProfile = (overrides = {}) => ({
  id: 'hermes-1',
  name: 'Hermes',
  provider: 'hermes',
  llmEndpoint: 'https://hermes.example.test:30433',
  hermesProfile: 'default',
  hermesRemoteConfirmed: true,
  modelName: 'hermes-model',
  ...overrides,
});
const userTool = (overrides = {}) => ({
  id: 'tool-0',
  name: 'user_tool_0',
  description: 'User tool description',
  parameters: '{"type":"object","properties":{}}',
  endpointUrl: 'https://tools.example.test/api/run',
  httpMethod: 'POST',
  ...overrides,
});

function createChromeStub(initial = {}) {
  const data = clone(initial);
  const listeners = [];
  const getCalls = [];
  const runtime = { lastError: null, sendMessage: vi.fn(async () => ({})) };
  const local = {
    get: vi.fn((keys, callback) => {
      getCalls.push(keys);
      const result = {};
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        if (Object.prototype.hasOwnProperty.call(data, key)) result[key] = clone(data[key]);
      }
      if (typeof callback === 'function') {
        callback(result);
        return undefined;
      }
      return Promise.resolve(result);
    }),
    set: vi.fn((values, callback) => {
      Object.assign(data, clone(values));
      if (typeof callback === 'function') {
        callback();
        return undefined;
      }
      return Promise.resolve();
    }),
  };
  const chrome = {
    runtime,
    storage: {
      local,
      onChanged: { addListener: vi.fn((listener) => listeners.push(listener)) },
    },
  };
  const applyChanges = (changes, area = 'local') => {
    if (area === 'local') {
      for (const [key, change] of Object.entries(changes)) {
        if (Object.prototype.hasOwnProperty.call(change, 'newValue'))
          data[key] = clone(change.newValue);
        else delete data[key];
      }
    }
    for (const listener of listeners) listener(changes, area);
  };
  return { chrome, runtime, local, data, listeners, getCalls, applyChanges };
}

async function importWithCaches(modulePath, initial) {
  const stub = createChromeStub(initial);
  vi.stubGlobal('chrome', stub.chrome);
  vi.resetModules();
  const module = await import(modulePath);
  return { stub, module };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete globalThis.chrome;
  vi.resetModules();
});

describe('background run config snapshot cache', () => {
  it('reads stored run config once and reuses the snapshot', async () => {
    const { stub, module } = await importWithCaches('../src/background/providerRuntime.js', {
      profiles: [apiProfile()],
      lastSelectedProfileId: 'profile-0',
      promptPaulTools: [userTool()],
    });
    const first = await module.resolveStoredRunConfig({ profileId: 'profile-0', messages: [] });
    const second = await module.resolveStoredRunConfig({ profileId: 'profile-0', messages: [] });
    expect(stub.getCalls).toEqual([['profiles', 'promptPaulTools']]);
    expect(stub.listeners).toHaveLength(1);
    for (const config of [first, second]) {
      expect(config).toMatchObject({
        provider: 'api',
        profileId: 'profile-0',
        modelName: 'fixture-model',
        llmEndpoint: 'https://api.example.test/v1/chat/completions',
        apiKey: 'sk-profile-secret',
        reasoningLevel: 'medium',
        systemPrompt: 'Profile system prompt.',
      });
      expect(config.tools).toEqual([
        expect.objectContaining({
          name: 'user_tool_0',
          endpointUrl: 'https://tools.example.test/api/run',
        }),
      ]);
    }
  });

  it('resolves provider-specific profile fields from the cached snapshot', async () => {
    const { module } = await importWithCaches('../src/background/providerRuntime.js', {
      profiles: [
        apiProfile(),
        hermesProfile(),
        { id: 'codex-1', name: 'Codex', provider: 'codex', modelName: 'gpt-5.4' },
      ],
      promptPaulTools: [],
    });
    const hermes = await module.resolveStoredRunConfig({ profileId: 'hermes-1' });
    expect(hermes).toMatchObject({
      provider: 'hermes',
      llmEndpoint: '',
      apiKey: '',
      hermesEndpoint: 'https://hermes.example.test:30433',
      hermesProfile: 'default',
      hermesRemoteConfirmed: true,
    });
    const codex = await module.resolveStoredRunConfig({ profileId: 'codex-1' });
    expect(codex).toMatchObject({ provider: 'codex', llmEndpoint: '', apiKey: '' });
    expect(codex).not.toHaveProperty('hermesEndpoint');
  });

  it('invalidates and refreshes immediately when profiles, selection, or tools change', async () => {
    const { stub, module } = await importWithCaches('../src/background/providerRuntime.js', {
      profiles: [apiProfile()],
      lastSelectedProfileId: 'profile-0',
      promptPaulTools: [userTool()],
    });
    const initial = await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    expect(initial.modelName).toBe('fixture-model');
    expect(stub.getCalls).toHaveLength(1);

    stub.applyChanges({
      profiles: { newValue: [apiProfile({ modelName: 'updated-model' })] },
    });
    const updatedProfile = await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    expect(updatedProfile.modelName).toBe('updated-model');
    expect(stub.getCalls).toHaveLength(2);

    stub.applyChanges({
      promptPaulTools: { newValue: [userTool({ name: 'user_tool_1', id: 'tool-1' })] },
    });
    const updatedTools = await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    expect(updatedTools.tools.map((tool) => tool.name)).toEqual(['user_tool_1']);
    expect(stub.getCalls).toHaveLength(3);

    stub.applyChanges({ sync: { newValue: 1 } }, 'sync');
    await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    expect(stub.getCalls).toHaveLength(3);

    stub.applyChanges({ lastSelectedProfileId: { newValue: 'profile-0' } });
    await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    expect(stub.getCalls).toHaveLength(4);
  });

  it('does not cache a failed storage read and retries on the next call', async () => {
    const { stub, module } = await importWithCaches('../src/background/providerRuntime.js', {
      profiles: [apiProfile()],
      promptPaulTools: [],
    });
    stub.local.get.mockRejectedValueOnce(new Error('storage read failed'));
    await expect(module.resolveStoredRunConfig({ profileId: 'profile-0' })).rejects.toThrow(
      'storage read failed'
    );
    const config = await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    expect(config.modelName).toBe('fixture-model');
    await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    expect(stub.local.get).toHaveBeenCalledTimes(2);
  });

  it('keeps the cached snapshot when a storage write fails without a change event', async () => {
    const { stub, module } = await importWithCaches('../src/background/providerRuntime.js', {
      profiles: [apiProfile()],
      promptPaulTools: [],
    });
    const first = await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    stub.local.set.mockRejectedValueOnce(new Error('storage write failed'));
    await expect(
      stub.local.set({ profiles: [apiProfile({ modelName: 'other-model' })] })
    ).rejects.toThrow('storage write failed');
    const second = await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    expect(first.modelName).toBe('fixture-model');
    expect(second.modelName).toBe('fixture-model');
    expect(stub.getCalls).toHaveLength(1);
  });

  it('preserves missing, corrupt, and invalid stored value fallbacks', async () => {
    const { stub, module } = await importWithCaches('../src/background/providerRuntime.js', {
      promptPaulTools: [userTool()],
    });
    await expect(module.resolveStoredRunConfig({ profileId: 'missing' })).rejects.toThrow(
      'The selected connection profile was not found.'
    );
    await expect(module.resolveStoredRunConfig({})).rejects.toThrow(
      'A saved connection profile is required.'
    );
    expect(
      await module.resolveStoredRunConfig({ pageActions: true, userInstruction: 'act' })
    ).toEqual({ pageActions: true, userInstruction: 'act' });

    stub.applyChanges({
      profiles: { newValue: [apiProfile()] },
      promptPaulTools: { oldValue: [userTool()] },
    });
    expect((await module.resolveStoredRunConfig({ profileId: 'profile-0' })).tools).toEqual([]);

    stub.applyChanges({
      profiles: { newValue: [apiProfile()] },
      promptPaulTools: { newValue: 'not-an-array' },
    });
    expect((await module.resolveStoredRunConfig({ profileId: 'profile-0' })).tools).toEqual([]);

    stub.applyChanges({
      profiles: { newValue: [apiProfile({ llmEndpoint: 'ftp://invalid.example.test' })] },
    });
    await expect(module.resolveStoredRunConfig({ profileId: 'profile-0' })).rejects.toThrow(
      'Profile endpoint URL must use http or https.'
    );
  });

  it('does not publish an in-flight read invalidated before it resolved', async () => {
    const { stub, module } = await importWithCaches('../src/background/providerRuntime.js', {
      profiles: [apiProfile()],
      promptPaulTools: [],
    });
    let resolveRead;
    stub.local.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        })
    );
    const pending = module.resolveStoredRunConfig({ profileId: 'profile-0' });
    stub.applyChanges({ profiles: { newValue: [apiProfile({ modelName: 'fresh-model' })] } });
    resolveRead({ profiles: [apiProfile()], promptPaulTools: [] });
    expect((await pending).modelName).toBe('fixture-model');
    expect((await module.resolveStoredRunConfig({ profileId: 'profile-0' })).modelName).toBe(
      'fresh-model'
    );
  });

  it('returns cloned tool lists that cannot mutate the cached snapshot', async () => {
    const { module } = await importWithCaches('../src/background/providerRuntime.js', {
      profiles: [apiProfile()],
      promptPaulTools: [userTool()],
    });
    const first = await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    first.tools.push(userTool({ id: 'injected', name: 'injected_tool' }));
    first.tools[0].name = 'mutated_tool';
    first.modelName = 'mutated-model';
    const second = await module.resolveStoredRunConfig({ profileId: 'profile-0' });
    expect(second.modelName).toBe('fixture-model');
    expect(second.tools.map((tool) => tool.name)).toEqual(['user_tool_0']);
  });
});

describe('side panel storage caches', () => {
  it('normalizes user tools once and serves cache hits without storage reads', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {
      profiles: [apiProfile()],
      promptPaulTools: [
        userTool({ apiKey: 'sk-tool-secret' }),
        userTool({ id: 'bad', name: 'web_search', description: 'Reserved tool' }),
      ],
    });
    const first = await module.getTools();
    const second = await module.getTools();
    expect(stub.getCalls).toEqual([['promptPaulTools']]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('Skipping invalid user-defined tool');
    for (const tools of [first, second]) {
      expect(tools).toEqual([
        expect.objectContaining({
          name: 'user_tool_0',
          description: 'User tool description',
          endpointUrl: 'https://tools.example.test/api/run',
          httpMethod: 'POST',
        }),
      ]);
    }
    expect(JSON.stringify([first, second])).not.toContain('sk-');
    expect(JSON.stringify([first, second])).not.toContain('apiKey');
  });

  it('invalidates the tools cache on promptPaulTools changes only', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {
      profiles: [apiProfile()],
      promptPaulTools: [userTool()],
    });
    expect((await module.getTools()).map((tool) => tool.name)).toEqual(['user_tool_0']);
    stub.applyChanges({ profiles: { newValue: [apiProfile({ modelName: 'other' })] } });
    stub.applyChanges({ customSkills: { newValue: [] } });
    await module.getTools();
    expect(stub.getCalls).toHaveLength(1);

    stub.applyChanges({
      promptPaulTools: { newValue: [userTool({ id: 'tool-1', name: 'updated_tool' })] },
    });
    expect((await module.getTools()).map((tool) => tool.name)).toEqual(['updated_tool']);
    expect(stub.getCalls).toHaveLength(2);
  });

  it('falls back on missing or corrupt stored tools and refreshes after a change', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {});
    expect(await module.getTools()).toEqual([]);
    expect(await module.getTools()).toEqual([]);
    expect(stub.getCalls).toHaveLength(1);

    stub.applyChanges({ promptPaulTools: { newValue: 'corrupt' } });
    expect(await module.getTools()).toEqual([]);
    expect(stub.getCalls).toHaveLength(2);

    stub.applyChanges({ promptPaulTools: { newValue: [userTool()] } });
    expect((await module.getTools()).map((tool) => tool.name)).toEqual(['user_tool_0']);
    expect(stub.getCalls).toHaveLength(3);
  });

  it('returns no tools on a failed read without caching the failure', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {
      promptPaulTools: [userTool()],
    });
    const workingGet = stub.local.get.getMockImplementation();
    stub.local.get.mockImplementationOnce((keys, callback) => {
      stub.runtime.lastError = { message: 'storage read failed' };
      callback({});
      stub.runtime.lastError = null;
    });
    expect(await module.getTools()).toEqual([]);

    stub.local.get.mockImplementation(workingGet);
    expect((await module.getTools()).map((tool) => tool.name)).toEqual(['user_tool_0']);
    await module.getTools();
    expect(stub.local.get).toHaveBeenCalledTimes(2);
  });

  it('does not publish an in-flight tools read invalidated before it completed', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {
      promptPaulTools: [userTool()],
    });
    let finishRead;
    stub.local.get.mockImplementationOnce((keys, callback) => {
      finishRead = callback;
    });
    const pending = module.getTools();
    stub.applyChanges({
      promptPaulTools: { newValue: [userTool({ id: 'tool-1', name: 'fresh_tool' })] },
    });
    finishRead({ promptPaulTools: [userTool()] });
    expect((await pending).map((tool) => tool.name)).toEqual(['user_tool_0']);
    expect((await module.getTools()).map((tool) => tool.name)).toEqual(['fresh_tool']);
  });

  it('returns cloned tool definitions that cannot mutate the cache', async () => {
    const { module } = await importWithCaches('../src/chat/ChatAPI.js', {
      promptPaulTools: [userTool()],
    });
    const first = await module.getTools();
    first.push(userTool({ id: 'injected', name: 'injected_tool' }));
    first[0].name = 'mutated_tool';
    const second = await module.getTools();
    expect(second.map((tool) => tool.name)).toEqual(['user_tool_0']);
  });

  it('invalidates the cached API config on profiles and selection changes', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {
      profiles: [
        apiProfile({ id: 'profile-0', modelName: 'first-model' }),
        apiProfile({ id: 'profile-1', modelName: 'second-model' }),
      ],
      lastSelectedProfileId: 'profile-0',
    });
    const cached = await module.getApiConfigCached();
    expect(cached.modelName).toBe('first-model');
    cached.modelName = 'mutated-model';
    expect((await module.getApiConfigCached()).modelName).toBe('first-model');
    stub.applyChanges({
      profiles: {
        newValue: [
          apiProfile({ id: 'profile-0', modelName: 'edited-model' }),
          apiProfile({ id: 'profile-1', modelName: 'second-model' }),
        ],
      },
    });
    expect((await module.getApiConfigCached()).modelName).toBe('edited-model');
    stub.applyChanges({ lastSelectedProfileId: { newValue: 'profile-1' } });
    expect((await module.getApiConfigCached()).modelName).toBe('second-model');
  });

  it('caches the getSkills IPC payload and invalidates on customSkills changes', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {});
    const skillsResponse = {
      skills: [{ name: 'humanizer', description: 'Makes text natural', userInvocable: true }],
      slashCommands: [{ name: 'humanizer', description: 'Makes text natural' }],
    };
    stub.runtime.sendMessage.mockResolvedValue(skillsResponse);
    const first = await module.getSkillsCached();
    const second = await module.getSkillsCached();
    expect(stub.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(stub.runtime.sendMessage).toHaveBeenCalledWith({ action: 'getSkills' });
    expect(stub.listeners).toHaveLength(1);
    for (const response of [first, second]) expect(response).toEqual(skillsResponse);

    stub.applyChanges({ customSkills: { newValue: [{ name: 'new-skill' }] } });
    stub.runtime.sendMessage.mockResolvedValue({
      skills: [{ name: 'new-skill', description: 'Fresh skill' }],
      slashCommands: [],
    });
    const updated = await module.getSkillsCached();
    expect(stub.runtime.sendMessage).toHaveBeenCalledTimes(2);
    expect(updated.skills).toEqual([{ name: 'new-skill', description: 'Fresh skill' }]);
  });

  it('does not cache failed, unauthorized, or startup-empty getSkills responses', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {});
    stub.runtime.sendMessage.mockRejectedValueOnce(new Error('runtime unavailable'));
    expect(await module.getSkillsCached()).toEqual({ skills: [], slashCommands: [] });
    stub.runtime.sendMessage.mockResolvedValueOnce({
      success: false,
      error: 'Prompt Paul authorization is required.',
    });
    expect(await module.getSkillsCached()).toEqual({ skills: [], slashCommands: [] });
    stub.runtime.sendMessage.mockResolvedValueOnce({ skills: [], slashCommands: [] });
    expect(await module.getSkillsCached()).toEqual({ skills: [], slashCommands: [] });
    stub.runtime.sendMessage.mockResolvedValue({
      skills: [{ name: 'humanizer', description: 'Makes text natural' }],
      slashCommands: [],
    });
    expect((await module.getSkillsCached()).skills).toHaveLength(1);
    await module.getSkillsCached();
    expect(stub.runtime.sendMessage).toHaveBeenCalledTimes(4);
    expect(stub.getCalls).toEqual([]);
  });

  it('does not publish an in-flight skills response invalidated before it completed', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {});
    let resolveSkills;
    stub.runtime.sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSkills = resolve;
        })
    );
    const pending = module.getSkillsCached();
    stub.applyChanges({ customSkills: { newValue: [] } });
    resolveSkills({ skills: [{ name: 'old-skill' }], slashCommands: [] });
    expect((await pending).skills.map((skill) => skill.name)).toEqual(['old-skill']);
    stub.runtime.sendMessage.mockResolvedValue({
      skills: [{ name: 'fresh-skill' }],
      slashCommands: [],
    });
    expect((await module.getSkillsCached()).skills.map((skill) => skill.name)).toEqual([
      'fresh-skill',
    ]);
  });

  it('returns cloned skill metadata without credential fields', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {
      profiles: [apiProfile()],
    });
    stub.runtime.sendMessage.mockResolvedValue({
      skills: [{ name: 'humanizer', description: 'Makes text natural', allowedTools: [] }],
      slashCommands: [],
    });
    const first = await module.getSkillsCached();
    first.skills.push({ name: 'injected', description: 'Injected skill' });
    first.skills[0].name = 'mutated-skill';
    first.slashCommands.push({ name: 'injected' });
    const second = await module.getSkillsCached();
    expect(stub.runtime.sendMessage).toHaveBeenCalledTimes(1);
    expect(second).toEqual({
      skills: [{ name: 'humanizer', description: 'Makes text natural', allowedTools: [] }],
      slashCommands: [],
    });
    expect(stub.getCalls).toEqual([]);
    expect(JSON.stringify(second)).not.toContain('apiKey');
  });
});

describe('send-path cache hardening', () => {
  it('deep-clones nested tool and skill metadata returned from caches', async () => {
    const { stub: toolStub, module: toolModule } = await importWithCaches(
      '../src/chat/ChatAPI.js',
      { promptPaulTools: [userTool()] }
    );
    const tools = await toolModule.getTools();
    tools[0].name = 'mutated';
    expect((await toolModule.getTools())[0].name).toBe('user_tool_0');
    toolStub.local.get.mockClear();

    const { stub: skillStub, module: skillModule } = await importWithCaches(
      '../src/chat/ChatAPI.js',
      {}
    );
    const skillsResponse = {
      skills: [
        {
          name: 'humanizer',
          description: 'Makes text natural',
          allowedTools: ['read_url'],
          metadata: { tags: ['style'] },
        },
      ],
      slashCommands: [],
    };
    skillStub.runtime.sendMessage.mockResolvedValue(skillsResponse);
    const first = await skillModule.getSkillsCached();
    first.skills[0].allowedTools.push('mutated');
    first.skills[0].metadata.tags.push('mutated');
    const second = await skillModule.getSkillsCached();
    expect(second.skills[0].allowedTools).toEqual(['read_url']);
    expect(second.skills[0].metadata.tags).toEqual(['style']);
  });

  it('does not publish an in-flight API config read invalidated before it resolved', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {
      profiles: [apiProfile({ id: 'profile-0', modelName: 'old-model' })],
      lastSelectedProfileId: 'profile-0',
    });
    let finishRead;
    stub.local.get.mockImplementationOnce((keys, callback) => {
      finishRead = callback;
    });
    const pending = module.getApiConfigCached();
    stub.applyChanges({
      profiles: { newValue: [apiProfile({ id: 'profile-0', modelName: 'new-model' })] },
    });
    finishRead({
      profiles: [apiProfile({ id: 'profile-0', modelName: 'old-model' })],
      lastSelectedProfileId: 'profile-0',
    });
    expect((await pending).modelName).toBe('old-model');
    expect((await module.getApiConfigCached()).modelName).toBe('new-model');
  });

  it('does not cache a pre-change skills response immediately after customSkills invalidation', async () => {
    const { stub, module } = await importWithCaches('../src/chat/ChatAPI.js', {});
    stub.runtime.sendMessage.mockResolvedValue({
      skills: [{ name: 'old-skill' }],
      slashCommands: [],
    });
    await module.getSkillsCached();
    stub.applyChanges({ customSkills: { newValue: [] } });
    // First response after the change is treated as potentially pre-reload and not cached.
    const firstAfterChange = await module.getSkillsCached();
    expect(firstAfterChange.skills.map((skill) => skill.name)).toEqual(['old-skill']);
    stub.runtime.sendMessage.mockResolvedValue({
      skills: [{ name: 'fresh-skill' }],
      slashCommands: [],
    });
    expect((await module.getSkillsCached()).skills.map((skill) => skill.name)).toEqual([
      'fresh-skill',
    ]);
  });
});
