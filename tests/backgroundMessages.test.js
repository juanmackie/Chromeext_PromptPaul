import { describe, expect, it, vi } from 'vitest';
import { MAX_PROMPT_INSTRUCTION_CHARS } from '../src/prompts.js';
import { GENERIC_ACT_CONTINUATION_INSTRUCTION } from '../src/utils/pageActionCheckpoint.js';
import { isRuntimeMessageUndelivered } from '../src/utils/runtimeErrors.js';
import {
  handleDevDiagnosticsMessage,
  handleExternalPanelMessage,
  handleImproveInstructionMessage,
  handleNotchMessage,
  handlePageActionMessage,
  handlePageContentMessage,
  handlePanelMessage,
  handleProviderMessage,
  handleRunMessage,
  handleSearchMessage,
  handleSkillMessage,
} from '../src/background/index.js';

function dependencies(overrides = {}) {
  return {
    extensionOrigin: 'chrome-extension://prompt-paul',
    isExtensionSender: (sender, origin) => sender.origin === origin,
    isContentScriptSender: (sender) => sender.contentScript === true,
    requestMatchesSenderTab: (sender, tabId) => sender.tab?.id === tabId,
    rejectUnauthorizedMessage: (sendResponse) => {
      sendResponse({ error: 'Unauthorized' });
      return false;
    },
    recordRemoteDevDiagnostic: vi.fn(() => true),
    getDevDiagnosticsStatus: vi.fn(() => ({ enabled: true })),
    sendResponse: vi.fn(),
    ...overrides,
  };
}

describe('background capability message handlers', () => {
  it('accepts diagnostics from extension pages', () => {
    const deps = dependencies();
    const result = handleDevDiagnosticsMessage(
      { action: 'devDiagnostic', entry: { message: 'ok' } },
      { origin: deps.extensionOrigin },
      deps
    );

    expect(result).toBe(false);
    expect(deps.recordRemoteDevDiagnostic).toHaveBeenCalledWith({ message: 'ok' });
    expect(deps.sendResponse).toHaveBeenCalledWith({ success: true });
  });

  it('binds content-script diagnostics to their sender tab', () => {
    const sender = { contentScript: true, tab: { id: 7 } };
    const deps = dependencies();

    handleDevDiagnosticsMessage({ action: 'devDiagnostic', tabId: 8 }, sender, deps);

    expect(deps.recordRemoteDevDiagnostic).not.toHaveBeenCalled();
    expect(deps.sendResponse).toHaveBeenCalledWith({ error: 'Unauthorized' });
  });

  it('returns null for messages owned by another capability', () => {
    const deps = dependencies();

    expect(handleDevDiagnosticsMessage({ action: 'other' }, {}, deps)).toBeNull();
    expect(deps.sendResponse).not.toHaveBeenCalled();
  });

  it('requires an extension page before extracting active-tab content', () => {
    const sendResponse = vi.fn();
    const executeTabContentExtraction = vi.fn();
    const deps = {
      chrome: { tabs: { query: vi.fn() } },
      extensionPageSender: false,
      executeTabContentExtraction,
      rejectUnauthorizedMessage: (response, error) => {
        response({ success: false, error });
        return false;
      },
      sendResponse,
    };

    expect(handlePageContentMessage({ action: 'getLoadContent' }, {}, deps)).toBe(false);
    expect(executeTabContentExtraction).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Page extraction must come from Prompt Paul.',
    });
  });

  it('returns built-in skill listings only to extension pages', () => {
    const sendResponse = vi.fn();
    const skillManager = { getSkillsList: vi.fn(), getSlashCommands: vi.fn() };
    const deps = {
      extensionPageSender: true,
      rejectUnauthorizedMessage: vi.fn(),
      sendResponse,
      skillManager,
    };

    expect(handleSkillMessage({ action: 'getSkills' }, {}, deps)).toBe(true);
    expect(skillManager.getSkillsList).toHaveBeenCalledOnce();
    expect(skillManager.getSlashCommands).toHaveBeenCalledOnce();
    expect(sendResponse).toHaveBeenCalledWith({ skills: undefined, slashCommands: undefined });
  });

  it('saves a workflow skill for extension pages and refuses other senders', async () => {
    const sendResponse = vi.fn();
    const skillManager = {
      saveCustomSkill: vi.fn(async () => ({ success: true, name: 'archive-builds' })),
    };
    const deps = {
      extensionPageSender: true,
      rejectUnauthorizedMessage: vi.fn(),
      sendResponse,
      skillManager,
    };
    const skillMd = '---\nname: "archive-builds"\ndescription: "Archives builds."\n---\n\nArchive.';

    expect(handleSkillMessage({ action: 'saveCustomSkill', skillMd }, {}, deps)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(skillManager.saveCustomSkill).toHaveBeenCalledWith(skillMd);
    expect(sendResponse).toHaveBeenCalledWith({ success: true, name: 'archive-builds' });

    const deniedResponse = vi.fn();
    const denied = {
      extensionPageSender: false,
      rejectUnauthorizedMessage: (response) => {
        response({ error: 'Unauthorized' });
        return false;
      },
      sendResponse: deniedResponse,
      skillManager,
    };
    expect(handleSkillMessage({ action: 'saveCustomSkill', skillMd }, {}, denied)).toBe(false);
    expect(skillManager.saveCustomSkill).toHaveBeenCalledTimes(1);
    expect(deniedResponse).toHaveBeenCalledWith({ error: 'Unauthorized' });
  });

  it('binds panel selection handoff to its sender tab', () => {
    const sendResponse = vi.fn();
    const openPromptPaulForSelection = vi.fn();
    const deps = {
      extensionOrigin: 'chrome-extension://prompt-paul',
      extensionPageSender: false,
      isContentScriptSender: vi.fn(() => true),
      openPromptPaulForSelection,
      rejectUnauthorizedMessage: (response, error) => {
        response({ success: false, error });
        return false;
      },
      requestMatchesSenderTab: vi.fn(() => false),
      sendResponse,
    };

    expect(
      handlePanelMessage(
        { action: 'openPromptPaulFromSelection', tabId: 8, selectedText: 'text' },
        { tab: { id: 7 } },
        deps
      )
    ).toBe(false);
    expect(openPromptPaulForSelection).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Selection handoff must come from its tab.',
    });
  });

  it('tracks an Outlook selection handoff without sending the selected text to analytics', async () => {
    const openPromptPaulForSelection = vi.fn(async () => {});
    const trackFeatureUsed = vi.fn(async () => {});
    const sendResponse = vi.fn();
    const deps = dependencies({
      openPromptPaulForSelection,
      trackFeatureUsed,
      sendResponse,
      requestMatchesSenderTab: (sender, tabId) => tabId == null || sender.tab?.id === tabId,
    });

    expect(
      handlePanelMessage(
        {
          action: 'openPromptPaulFromSelection',
          source: 'outlook-compose',
          selectedText: 'private message text',
        },
        { contentScript: true, tab: { id: 7, windowId: 2 } },
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(trackFeatureUsed).toHaveBeenCalledExactlyOnceWith('outlook-compose');
    expect(JSON.stringify(trackFeatureUsed.mock.calls)).not.toContain('private message text');
    expect(sendResponse).toHaveBeenCalledWith({ success: true });
  });

  it('rejects external panel links without a browser tab', () => {
    const sendResponse = vi.fn();
    const openChatWithContext = vi.fn();

    expect(
      handleExternalPanelMessage(
        { action: 'openChat', context: { selectedText: 'text' } },
        {},
        { openChatWithContext, sendResponse }
      )
    ).toBe(false);
    expect(openChatWithContext).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'External chat links must come from a browser tab.',
    });
  });

  it('binds external panel links to the sending browser tab', () => {
    const sendResponse = vi.fn();
    const openChatWithContext = vi.fn(() => Promise.resolve({ success: true }));

    expect(
      handleExternalPanelMessage(
        { action: 'openChat', context: { selectedText: 'text', tabId: 999 } },
        { tab: { id: 7 } },
        { openChatWithContext, sendResponse }
      )
    ).toBe(true);
    expect(openChatWithContext).toHaveBeenCalledWith({ selectedText: 'text', tabId: 7 });
  });

  it('returns web-search readiness without exposing its stored key', () => {
    const sendResponse = vi.fn();
    const deps = {
      chrome: {
        storage: {
          local: {
            get: vi.fn((_keys, callback) =>
              callback({ searchProvider: 'brave', braveSearchApiKey: 'secret-value' })
            ),
          },
        },
      },
      extensionPageSender: true,
      rejectUnauthorizedMessage: vi.fn(),
      sendResponse,
    };

    expect(handleSearchMessage({ action: 'getWebSearchStatus' }, {}, deps)).toBe(true);
    expect(sendResponse).toHaveBeenCalledWith({ configured: true, provider: 'brave' });
    expect(JSON.stringify(sendResponse.mock.calls)).not.toContain('secret-value');
  });

  it('returns diagnostics status only to an authorized sender', () => {
    const deps = dependencies();

    handleDevDiagnosticsMessage({ action: 'devDiagnosticsStatus' }, { contentScript: true }, deps);

    expect(deps.getDevDiagnosticsStatus).toHaveBeenCalledOnce();
    expect(deps.sendResponse).toHaveBeenCalledWith({ enabled: true });
  });

  it('answers the Act glow lease only for the content script of the tracked tab', () => {
    const isNotchActRunActive = vi.fn((runId, tabId) => runId === 'run-a' && tabId === 7);
    const deps = dependencies({ isNotchActRunActive });

    expect(
      handleNotchMessage(
        { action: 'notchActRunStateQuery', runId: 'run-a' },
        { contentScript: true, tab: { id: 7 } },
        deps
      )
    ).toBe(true);
    expect(deps.sendResponse).toHaveBeenLastCalledWith({ active: true });

    // Another tab, an extension page, or a missing run id never learns state.
    handleNotchMessage(
      { action: 'notchActRunStateQuery', runId: 'run-a' },
      { contentScript: true, tab: { id: 8 } },
      deps
    );
    expect(deps.sendResponse).toHaveBeenLastCalledWith({ active: false });
    handleNotchMessage(
      { action: 'notchActRunStateQuery', runId: 'run-a' },
      { origin: deps.extensionOrigin },
      deps
    );
    expect(deps.sendResponse).toHaveBeenLastCalledWith({ active: false });
    handleNotchMessage(
      { action: 'notchActRunStateQuery' },
      { contentScript: true, tab: { id: 7 } },
      deps
    );
    expect(deps.sendResponse).toHaveBeenLastCalledWith({ active: false });
  });

  it('routes notch actions and reports capability errors', async () => {
    const handleNotchAction = vi.fn().mockRejectedValue(new Error('Notch unavailable'));
    const trackFeatureUsed = vi.fn(async () => {});
    const deps = dependencies({ handleNotchAction, trackFeatureUsed });

    expect(handleNotchMessage({ action: 'notchAction' }, {}, deps)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Notch unavailable',
    });
    expect(trackFeatureUsed).not.toHaveBeenCalled();
  });

  it('tracks a successful Notch action', async () => {
    const trackFeatureUsed = vi.fn(async () => {});
    const deps = dependencies({
      handleNotchAction: vi.fn(async () => ({ success: true })),
      trackFeatureUsed,
    });

    handleNotchMessage({ action: 'notchAction' }, {}, deps);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(trackFeatureUsed).toHaveBeenCalledExactlyOnceWith('notch');
    expect(deps.sendResponse).toHaveBeenCalledWith({ success: true });
  });

  it('requires an extension page to improve instructions', async () => {
    const improveInstructionForProfile = vi.fn().mockResolvedValue('Improved');
    const deps = dependencies({ improveInstructionForProfile });

    expect(
      handleImproveInstructionMessage(
        { action: 'improveInstruction', prompt: 'Make this clearer' },
        { origin: deps.extensionOrigin },
        deps
      )
    ).toBe(true);
    await Promise.resolve();
    expect(improveInstructionForProfile).toHaveBeenCalledWith('Make this clearer');
    expect(deps.sendResponse).toHaveBeenCalledWith({ success: true, content: 'Improved' });
  });

  it('rejects over-limit instruction improvements before calling the provider', () => {
    const improveInstructionForProfile = vi.fn();
    const deps = dependencies({ improveInstructionForProfile });

    expect(
      handleImproveInstructionMessage(
        { action: 'improveInstruction', prompt: 'x'.repeat(MAX_PROMPT_INSTRUCTION_CHARS + 1) },
        { origin: deps.extensionOrigin },
        deps
      )
    ).toBe(true);
    expect(improveInstructionForProfile).not.toHaveBeenCalled();
    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error: `Prompt must be ${MAX_PROMPT_INSTRUCTION_CHARS} characters or fewer.`,
    });
  });

  it('returns null when a message belongs to another capability', () => {
    expect(handlePageActionMessage({ action: 'startRun' }, {}, {})).toBeNull();
  });

  it('routes run execution through the authorized run handler', () => {
    const runOrchestrator = {
      getRun: vi.fn(() => ({ id: 'run-1' })),
      execute: vi.fn().mockResolvedValue(undefined),
    };
    const sendResponse = vi.fn();
    const deps = runDependencies({ runOrchestrator, sendResponse });
    const request = { action: 'executeRun', runId: 'run-1', requestConfig: { messages: [] } };

    expect(handleRunMessage(request, {}, deps)).toBe(false);
    expect(runOrchestrator.execute).toHaveBeenCalledWith('run-1', request.requestConfig);
    expect(sendResponse).toHaveBeenCalledWith({ success: true, accepted: true });
  });

  it('tracks Hermes only after a Hermes run starts successfully', async () => {
    const trackFeatureUsed = vi.fn(async () => {});
    const runOrchestrator = {
      getRun: vi.fn(() => ({ sourceTabId: 7 })),
      startRun: vi.fn(async () => 'hermes-run-1'),
    };
    const sendResponse = vi.fn();
    const deps = runDependencies({
      resolveStoredRunConfig: vi.fn(async () => ({ provider: 'hermes', profileId: 'hermes-1' })),
      runOrchestrator,
      sendResponse,
      trackFeatureUsed,
    });

    expect(handleRunMessage({ action: 'startRun', config: {} }, {}, deps)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(trackFeatureUsed).toHaveBeenCalledExactlyOnceWith('hermes');
    expect(runOrchestrator.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'hermes' }),
      'owner-1'
    );
    expect(sendResponse).toHaveBeenCalledWith({
      runId: 'hermes-run-1',
      ownerToken: 'owner-1',
      sourceTabId: 7,
    });
  });

  it('records the resolved Act source tab origin for startRun', async () => {
    const runOrchestrator = {
      getRun: vi.fn(() => ({ sourceTabId: 12 })),
      startRun: vi.fn(async () => 'run-1'),
    };
    const sendResponse = vi.fn();
    const deps = runDependencies({
      chrome: {
        storage: {
          local: { get: vi.fn(async () => ({})) },
          session: { get: vi.fn(async () => ({})) },
        },
        tabs: {
          get: vi.fn(async (tabId) => ({
            id: tabId,
            url: 'https://saved.example/form',
          })),
        },
      },
      resolveStoredRunConfig: vi.fn(async (config) => ({ ...config, provider: 'api' })),
      runOrchestrator,
      sendResponse,
    });

    expect(
      handleRunMessage(
        { action: 'startRun', config: { pageActions: true, sourceTabId: 12 } },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runOrchestrator.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        pageActions: true,
        sourceTabId: 12,
        sourceTabOrigin: 'https://saved.example',
      }),
      'owner-1'
    );
    expect(sendResponse).toHaveBeenCalledWith({
      runId: 'run-1',
      ownerToken: 'owner-1',
      sourceTabId: 12,
    });
  });

  it('rejects unauthorized run execution before accessing run state', () => {
    const runOrchestrator = { getRun: vi.fn(), execute: vi.fn() };
    const sendResponse = vi.fn();
    const deps = runDependencies({
      isAuthorizedRunRequest: vi.fn(() => false),
      rejectUnauthorizedMessage: (response, error) => {
        response({ success: false, error });
        return false;
      },
      runOrchestrator,
      sendResponse,
    });

    expect(handleRunMessage({ action: 'executeRun', runId: 'run-1' }, {}, deps)).toBe(false);
    expect(runOrchestrator.getRun).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Run execution is not authorized.',
    });
  });

  it('returns null when a message belongs to a different capability', () => {
    expect(handleRunMessage({ action: 'not-owned' }, {}, {})).toBeNull();
  });

  it('keeps provider account messages behind the extension-page boundary', () => {
    const sendResponse = vi.fn();
    const setHermesCredential = vi.fn();
    const deps = providerDependencies({
      extensionPageSender: false,
      rejectUnauthorizedMessage: (response) => {
        response({ success: false, error: 'Unauthorized' });
        return false;
      },
      sendResponse,
      setHermesCredential,
    });

    expect(
      handleProviderMessage({ action: 'hermesKeySet', profileId: 'p1', value: 'secret' }, {}, deps)
    ).toBe(false);
    expect(setHermesCredential).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({ success: false, error: 'Unauthorized' });
  });

  it('never returns a saved Hermes credential in the response', async () => {
    const sendResponse = vi.fn();
    const setHermesCredential = vi.fn(async () => {});
    const deps = providerDependencies({ sendResponse, setHermesCredential });

    expect(
      handleProviderMessage(
        { action: 'hermesKeySet', profileId: 'p1', value: 'secret-value' },
        {},
        deps
      )
    ).toBe(true);
    await Promise.resolve();
    expect(setHermesCredential).toHaveBeenCalledWith('p1', 'secret-value');
    expect(sendResponse).toHaveBeenCalledWith({ success: true });
    expect(JSON.stringify(sendResponse.mock.calls)).not.toContain('secret-value');
  });

  it('does not store invalid Hermes credentials', () => {
    const sendResponse = vi.fn();
    const setHermesCredential = vi.fn();
    const deps = providerDependencies({
      sendResponse,
      setHermesCredential,
      validateHermesKey: vi.fn(() => ({ ok: false, error: 'Invalid key.' })),
    });

    expect(
      handleProviderMessage({ action: 'hermesKeySet', profileId: 'p1', value: 'bad key' }, {}, deps)
    ).toBe(true);
    expect(setHermesCredential).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({ success: false, error: 'Invalid key.' });
  });

  it('reports only whether a Hermes credential is configured', async () => {
    const sendResponse = vi.fn();
    const deps = providerDependencies({
      getHermesCredential: vi.fn(async () => 'secret-value'),
      sendResponse,
    });

    expect(handleProviderMessage({ action: 'hermesKeyStatus', profileId: 'p1' }, {}, deps)).toBe(
      true
    );
    await Promise.resolve();
    expect(sendResponse).toHaveBeenCalledWith({ success: true, configured: true });
    expect(JSON.stringify(sendResponse.mock.calls)).not.toContain('secret-value');
  });

  it('clears Hermes state through the provider handler on profile deletion', async () => {
    const chrome = { storage: { local: {} } };
    const removeProfileHermesState = vi.fn(async () => {});
    const deps = providerDependencies({ chrome, removeProfileHermesState });

    expect(
      handleProviderMessage({ action: 'hermesProfileDeleted', profileId: 'p1' }, {}, deps)
    ).toBe(true);
    await Promise.resolve();
    expect(removeProfileHermesState).toHaveBeenCalledWith('p1', chrome);
  });

  it('only returns Act model support to an extension page', async () => {
    const sendResponse = vi.fn();
    const deps = actDependencies({ extensionPageSender: false, sendResponse });

    expect(handlePageActionMessage({ action: 'getActModelSupport' }, {}, deps)).toBe(true);
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Model support status requires a Prompt Paul extension page.',
    });
  });

  it('binds page input answers to the active run source tab', () => {
    const run = { sourceTabId: 7 };
    const runOrchestrator = actRunOrchestrator(run);
    const sendResponse = vi.fn();
    const deps = actDependencies({ runOrchestrator, sendResponse });

    expect(
      handlePageActionMessage(
        { action: 'pageUserInputResponse', runId: 'run-1', sourceTabId: 8 },
        { origin: 'chrome-extension://prompt-paul' },
        deps
      )
    ).toBe(true);
    expect(runOrchestrator.resolvePageUserInput).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'User input response does not match the run.',
    });
  });
});

function actRunOrchestrator(run) {
  return {
    activeRuns: new Map([['run-1', run]]),
    resolvePageUserInput: vi.fn(() => true),
    resolvePageManualIntervention: vi.fn(() => true),
    resolvePageActionDecision: vi.fn(() => true),
    abort: vi.fn(async () => true),
    pauseActRunForChange: vi.fn(async () => ({
      success: true,
      checkpointRunId: 'run-1',
      instruction: 'Do the task',
    })),
  };
}

function actDependencies(overrides = {}) {
  return {
    chrome: { storage: { local: { get: vi.fn(async () => ({})) } } },
    extensionPageSender: true,
    getPageActionSiteOrigin: vi.fn(),
    getProfileToolSupport: vi.fn(() => true),
    isAuthorizedRunRequest: vi.fn(() => true),
    pageActionDocumentProvider: vi.fn(),
    pageActionSitePolicyStore: { update: vi.fn(async () => ({})) },
    rejectUnauthorizedMessage: (sendResponse, error) => {
      sendResponse({ success: false, error });
      return true;
    },
    resolvePreferredProfile: vi.fn(() => null),
    runOrchestrator: actRunOrchestrator({ sourceTabId: 7 }),
    sendResponse: vi.fn(),
    ...overrides,
  };
}

function runDependencies(overrides = {}) {
  return {
    chrome: {
      storage: {
        local: { get: vi.fn(async () => ({})) },
        session: { get: vi.fn(async () => ({})) },
      },
    },
    clearPageActionCheckpoint: vi.fn(async () => {}),
    extensionPageSender: true,
    getPageActionCheckpoint: vi.fn(async () => null),
    getRunJournalStorageKey: vi.fn(() => 'run-journals'),
    hermesSessionResetLock: { isLocked: vi.fn(() => false) },
    isAuthorizedRunRequest: vi.fn(() => true),
    randomId: vi.fn(() => 'owner-1'),
    rejectUnauthorizedMessage: vi.fn(() => false),
    resolvePanelTabId: vi.fn(async () => 7),
    resolveStoredRunConfig: vi.fn(async (config) => config),
    runOrchestrator: { getRun: vi.fn(), execute: vi.fn() },
    sendResponse: vi.fn(),
    logger: { error: vi.fn() },
    ...overrides,
  };
}

function providerDependencies(overrides = {}) {
  return {
    chrome: {
      runtime: { getManifest: vi.fn(() => ({ version: '6.4.0' })) },
      storage: { local: { get: vi.fn((_keys, callback) => callback({ profiles: [] })) } },
    },
    codexAuthManager: {
      getAuthStatus: vi.fn(async () => ({})),
      getValidAuth: vi.fn(async () => null),
      startLogin: vi.fn(async () => ({})),
      pollLogin: vi.fn(async () => ({})),
      logout: vi.fn(async () => {}),
    },
    extensionPageSender: true,
    fetchAvailableModels: vi.fn(async () => []),
    getHermesCredential: vi.fn(async () => null),
    getHermesEndpoint: vi.fn(() => 'https://gateway.test'),
    hermesSessionResetLock: { tryRun: vi.fn(), isLocked: vi.fn(() => false) },
    hermesTransport: {
      checkConnection: vi.fn(async () => ({})),
      getStoredSession: vi.fn(async () => null),
      endSession: vi.fn(async () => {}),
      clearStoredSession: vi.fn(async () => {}),
    },
    removeHermesCredential: vi.fn(async () => {}),
    removeProfileHermesState: vi.fn(async () => {}),
    rejectUnauthorizedMessage: vi.fn(() => false),
    runOrchestrator: { activeRuns: new Map() },
    sendResponse: vi.fn(),
    setHermesCredential: vi.fn(async () => {}),
    supportsHermesClientTools: vi.fn(() => true),
    validateHermesKey: vi.fn((value) => ({ ok: true, value })),
    ...overrides,
  };
}

function resumeDependencies(overrides = {}) {
  return runDependencies({
    chrome: {
      storage: {
        local: { get: vi.fn(async () => ({})) },
        session: { get: vi.fn(async () => ({})) },
      },
      tabs: { get: vi.fn(async () => ({ id: 12 })) },
    },
    getPageActionCheckpoint: vi.fn(async () => ({
      runId: 'mission-1',
      sourceTabId: 12,
      profileId: 'default',
      instruction: 'Finish the form',
    })),
    runOrchestrator: {
      startRun: vi.fn(async () => 'new-run'),
      getRun: vi.fn(() => ({ sourceTabId: 12 })),
    },
    ...overrides,
  });
}

describe('Act mission resume', () => {
  it('resumes on the saved tab when it still exists', async () => {
    const deps = resumeDependencies();

    expect(
      handleRunMessage({ action: 'resumeActRun', checkpointRunId: 'mission-1' }, {}, deps)
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.chrome.tabs.get).toHaveBeenCalledWith(12);
    expect(deps.resolvePanelTabId).not.toHaveBeenCalled();
    expect(deps.resolveStoredRunConfig).toHaveBeenCalledWith(
      expect.objectContaining({ sourceTabId: 12 })
    );
    expect(deps.clearPageActionCheckpoint).toHaveBeenCalledWith('mission-1');
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, runId: 'new-run' })
    );
  });

  it('resumes a redacted mission with the generic continuation, never the placeholder', async () => {
    const deps = resumeDependencies({
      getPageActionCheckpoint: vi.fn(async () => ({
        runId: 'mission-1',
        sourceTabId: 12,
        profileId: 'default',
        instruction: '[Sensitive task detail omitted.]',
      })),
    });

    expect(
      handleRunMessage({ action: 'resumeActRun', checkpointRunId: 'mission-1' }, {}, deps)
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.resolveStoredRunConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        userInstruction: GENERIC_ACT_CONTINUATION_INSTRUCTION,
        messages: [{ role: 'user', content: GENERIC_ACT_CONTINUATION_INSTRUCTION }],
      })
    );
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, runId: 'new-run' })
    );
  });

  it('does not retarget to the open page when the saved tab is gone', async () => {
    const deps = resumeDependencies({
      chrome: {
        storage: {
          local: { get: vi.fn(async () => ({})) },
          session: { get: vi.fn(async () => ({})) },
        },
        tabs: {
          get: vi.fn(async (tabId) => {
            if (tabId === 12) throw new Error('No tab with id: 12');
            return { id: tabId, title: 'Open page', url: 'https://open.example/queue' };
          }),
        },
      },
      resolvePanelTabId: vi.fn(async () => 21),
      runOrchestrator: {
        startRun: vi.fn(async () => 'new-run-2'),
        getRun: vi.fn(() => ({ sourceTabId: 21 })),
      },
    });

    expect(
      handleRunMessage({ action: 'resumeActRun', checkpointRunId: 'mission-1' }, {}, deps)
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Finding 4: a mission with a saved tab must never silently bind to the
    // panel's active tab. The proposed destination is shown and the user
    // must choose before anything starts.
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        requiresDestinationChoice: true,
        missionRunId: 'mission-1',
        reason: 'missing',
        savedTab: expect.objectContaining({ id: 12 }),
        proposedTab: expect.objectContaining({ id: 21 }),
      })
    );
    expect(deps.resolveStoredRunConfig).not.toHaveBeenCalled();
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
    expect(deps.clearPageActionCheckpoint).not.toHaveBeenCalled();
  });

  it('resumes on the destination the user confirmed', async () => {
    const deps = resumeDependencies({
      chrome: {
        storage: {
          local: { get: vi.fn(async () => ({})) },
          session: { get: vi.fn(async () => ({})) },
        },
        tabs: {
          get: vi.fn(async (tabId) => {
            if (tabId === 12) throw new Error('No tab with id: 12');
            return { id: tabId, title: 'Open page', url: 'https://open.example/queue' };
          }),
        },
      },
      resolvePanelTabId: vi.fn(async () => 21),
    });

    expect(
      handleRunMessage(
        { action: 'resumeActRun', checkpointRunId: 'mission-1', confirmedSourceTabId: 21 },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.resolveStoredRunConfig).toHaveBeenCalledWith(
      expect.objectContaining({ sourceTabId: 21 })
    );
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, runId: 'new-run' })
    );
  });

  it('asks before resuming when the saved page now shows a different origin', async () => {
    const deps = resumeDependencies({
      getPageActionCheckpoint: vi.fn(async () => ({
        runId: 'mission-1',
        sourceTabId: 12,
        sourceTabOrigin: 'https://mail.example',
        profileId: 'default',
        instruction: 'Finish the form',
      })),
      chrome: {
        storage: {
          local: { get: vi.fn(async () => ({})) },
          session: { get: vi.fn(async () => ({})) },
        },
        tabs: {
          get: vi.fn(async (tabId) => ({
            id: tabId,
            title: tabId === 12 ? 'Saved page' : 'Open page',
            url: tabId === 12 ? 'https://other.example/login' : 'https://open.example/queue',
          })),
        },
      },
      resolvePanelTabId: vi.fn(async () => 21),
    });

    expect(
      handleRunMessage({ action: 'resumeActRun', checkpointRunId: 'mission-1' }, {}, deps)
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        requiresDestinationChoice: true,
        reason: 'changed',
        savedTab: expect.objectContaining({ id: 12 }),
        proposedTab: expect.objectContaining({ id: 21 }),
      })
    );
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
  });

  it('falls back to the open page only for legacy checkpoints without a saved tab', async () => {
    const deps = resumeDependencies({
      chrome: {
        storage: {
          local: { get: vi.fn(async () => ({})) },
          session: { get: vi.fn(async () => ({})) },
        },
        tabs: {
          get: vi.fn(async (tabId) => ({ id: tabId, url: 'https://open.example/queue' })),
        },
      },
      getPageActionCheckpoint: vi.fn(async () => ({
        runId: 'mission-1',
        sourceTabId: null,
        profileId: 'default',
        instruction: 'Finish the form',
      })),
      resolvePanelTabId: vi.fn(async () => 21),
      runOrchestrator: {
        startRun: vi.fn(async () => 'new-run-2'),
        getRun: vi.fn(() => ({ sourceTabId: 21 })),
      },
    });

    expect(
      handleRunMessage({ action: 'resumeActRun', checkpointRunId: 'mission-1' }, {}, deps)
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.chrome.tabs.get).toHaveBeenCalledWith(21);
    expect(deps.resolvePanelTabId).toHaveBeenCalledWith(null, { rejectUnsupportedActive: true });
    expect(deps.resolveStoredRunConfig).toHaveBeenCalledWith(
      expect.objectContaining({ sourceTabId: 21, sourceTabOrigin: 'https://open.example' })
    );
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, runId: 'new-run-2' })
    );
  });

  it('keeps the predecessor and reports failure when the resumed run cannot start', async () => {
    const deps = resumeDependencies({
      runOrchestrator: {
        startRun: vi.fn(async () => {
          throw new Error('checkpoint storage quota exceeded');
        }),
        getRun: vi.fn(() => ({ sourceTabId: 12 })),
      },
    });

    expect(
      handleRunMessage({ action: 'resumeActRun', checkpointRunId: 'mission-1' }, {}, deps)
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'checkpoint storage quota exceeded',
    });
    expect(deps.clearPageActionCheckpoint).not.toHaveBeenCalled();
  });

  it('rejects a duplicate concurrent resume of the same mission', async () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    let resolveStartRun;
    const deps = resumeDependencies({
      runOrchestrator: {
        startRun: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveStartRun = resolve;
            })
        ),
        getRun: vi.fn(() => ({ sourceTabId: 12 })),
      },
    });

    expect(
      handleRunMessage({ action: 'resumeActRun', checkpointRunId: 'mission-1' }, {}, deps)
    ).toBe(true);
    expect(
      handleRunMessage({ action: 'resumeActRun', checkpointRunId: 'mission-1' }, {}, deps)
    ).toBe(true);
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: expect.stringMatching(/already being resumed/),
      })
    );

    await flush();
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    resolveStartRun('new-run');
    await flush();
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, runId: 'new-run' })
    );
    expect(deps.clearPageActionCheckpoint).toHaveBeenCalledTimes(1);

    // The in-flight guard is released once the first resume settles. A
    // different mission is used because the first checkpoint is cleared by
    // the resume handoff and no longer exists in production.
    expect(
      handleRunMessage({ action: 'resumeActRun', checkpointRunId: 'mission-2' }, {}, deps)
    ).toBe(true);
    await flush();
    resolveStartRun('new-run-2');
    await flush();
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(2);
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, runId: 'new-run-2' })
    );
  });

  it('reports success when only the predecessor clear fails after the run started', async () => {
    const deps = resumeDependencies({
      clearPageActionCheckpoint: vi.fn(async () => {
        throw new Error('storage unavailable');
      }),
      logger: { error: vi.fn(), warn: vi.fn() },
    });

    expect(
      handleRunMessage({ action: 'resumeActRun', checkpointRunId: 'mission-1' }, {}, deps)
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, runId: 'new-run' })
    );
    expect(deps.logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/Could not clear resumed Act mission/)
    );
  });
});

function correctionCheckpoint(overrides = {}) {
  return {
    runId: 'mission-1',
    sourceTabId: 12,
    sourceTabOrigin: 'https://saved.example',
    profileId: 'default',
    instruction: 'Finish the form',
    budgets: { observation: 4, navigation: 2, mutation: 1 },
    planner: { active: true, subGoals: [{ description: 'Old step', status: 'in_progress' }] },
    ...overrides,
  };
}

function correctionDependencies(overrides = {}) {
  return resumeDependencies({
    chrome: {
      storage: {
        local: { get: vi.fn(async () => ({})) },
        session: { get: vi.fn(async () => ({})) },
      },
      tabs: {
        get: vi.fn(async (tabId) => ({
          id: tabId,
          title: 'Saved page',
          url: 'https://saved.example/form',
        })),
      },
    },
    getPageActionCheckpoint: vi.fn(async () => correctionCheckpoint()),
    runOrchestrator: {
      activeRuns: new Map(),
      startRun: vi.fn(async () => 'new-run'),
      getRun: vi.fn(() => ({ sourceTabId: 12 })),
    },
    ...overrides,
  });
}

describe('Act task correction messages', () => {
  it('requires an extension page to pause a running Act task', () => {
    const sendResponse = vi.fn();
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    const deps = actDependencies({ extensionPageSender: false, runOrchestrator, sendResponse });

    expect(
      handlePageActionMessage(
        { action: 'pauseActRunForChange', runId: 'run-1' },
        { origin: 'chrome-extension://prompt-paul' },
        deps
      )
    ).toBe(true);
    expect(runOrchestrator.pauseActRunForChange).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Act task changes must come from Prompt Paul.',
    });
  });

  it('reports an expired Act task before authorizing or pausing a missing run', () => {
    const sendResponse = vi.fn();
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    runOrchestrator.activeRuns.delete('run-1');
    const isAuthorizedRunRequest = vi.fn(() => true);
    const deps = actDependencies({ runOrchestrator, sendResponse, isAuthorizedRunRequest });

    expect(
      handlePageActionMessage(
        { action: 'pauseActRunForChange', runId: 'run-1' },
        { origin: 'chrome-extension://prompt-paul' },
        deps
      )
    ).toBe(true);
    expect(isAuthorizedRunRequest).not.toHaveBeenCalled();
    expect(runOrchestrator.pauseActRunForChange).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      expired: true,
      error: 'This Act task is no longer running.',
    });
  });

  it('rejects pauseActRunForChange when the sender does not own the run', () => {
    const sendResponse = vi.fn();
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    const deps = actDependencies({
      isAuthorizedRunRequest: vi.fn(() => false),
      runOrchestrator,
      sendResponse,
    });

    expect(
      handlePageActionMessage(
        { action: 'pauseActRunForChange', runId: 'run-1', ownerToken: 'wrong' },
        { origin: 'chrome-extension://prompt-paul' },
        deps
      )
    ).toBe(true);
    expect(runOrchestrator.pauseActRunForChange).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Act task change is not authorized.',
    });
  });

  it('pauses an authorized running Act task and returns its instruction', async () => {
    const sendResponse = vi.fn();
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    const paused = {
      success: true,
      checkpointRunId: 'run-1',
      instruction: 'Archive Cedar only',
    };
    runOrchestrator.pauseActRunForChange.mockResolvedValue(paused);
    const deps = actDependencies({ runOrchestrator, sendResponse });

    expect(
      handlePageActionMessage(
        { action: 'pauseActRunForChange', runId: 'run-1', ownerToken: 'owner-1' },
        { origin: 'chrome-extension://prompt-paul' },
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runOrchestrator.pauseActRunForChange).toHaveBeenCalledWith('run-1');
    expect(sendResponse).toHaveBeenCalledWith(paused);
  });

  it('reports pauseActRunForChange handler errors without throwing', async () => {
    const sendResponse = vi.fn();
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    runOrchestrator.pauseActRunForChange.mockRejectedValue(new Error('pause failed'));
    const deps = actDependencies({ runOrchestrator, sendResponse });

    expect(
      handlePageActionMessage(
        { action: 'pauseActRunForChange', runId: 'run-1' },
        { origin: 'chrome-extension://prompt-paul' },
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sendResponse).toHaveBeenCalledWith({ success: false, error: 'pause failed' });
  });

  it('requires an extension page to resume a corrected Act task', () => {
    const sendResponse = vi.fn();
    const deps = correctionDependencies({
      extensionPageSender: false,
      rejectUnauthorizedMessage: (response, error) => {
        response({ success: false, error });
        return true;
      },
      sendResponse,
    });

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: 'Find Brisbane only',
        },
        {},
        deps
      )
    ).toBe(true);
    expect(deps.getPageActionCheckpoint).not.toHaveBeenCalled();
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Act task correction must come from Prompt Paul.',
    });
  });

  it('requires a checkpoint run id for resumeActCorrection', () => {
    const sendResponse = vi.fn();
    const deps = correctionDependencies({ sendResponse });

    for (const checkpointRunId of ['', '   ', 42, null]) {
      sendResponse.mockClear();
      expect(
        handleRunMessage(
          { action: 'resumeActCorrection', checkpointRunId, instruction: 'Do it' },
          {},
          deps
        )
      ).toBe(true);
      expect(sendResponse).toHaveBeenCalledWith({
        success: false,
        error: 'A checkpoint run id is required.',
      });
    }
    expect(deps.getPageActionCheckpoint).not.toHaveBeenCalled();
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
  });

  it('rejects an empty corrected instruction before reading the checkpoint', () => {
    for (const instruction of ['', '   ', undefined]) {
      const sendResponse = vi.fn();
      const deps = correctionDependencies({ sendResponse });

      expect(
        handleRunMessage(
          { action: 'resumeActCorrection', checkpointRunId: 'mission-1', instruction },
          {},
          deps
        )
      ).toBe(true);
      expect(deps.getPageActionCheckpoint).not.toHaveBeenCalled();
      expect(sendResponse).toHaveBeenCalledWith({
        success: false,
        error: 'Enter the changed instruction to continue the Act task.',
      });
    }
  });

  it('rejects an oversized corrected instruction', () => {
    const sendResponse = vi.fn();
    const deps = correctionDependencies({ sendResponse });

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: 'x'.repeat(4001),
        },
        {},
        deps
      )
    ).toBe(true);
    expect(deps.getPageActionCheckpoint).not.toHaveBeenCalled();
    expect(sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'The changed instruction must be 4000 characters or fewer.',
    });
  });

  it('rejects a missing paused checkpoint', async () => {
    const deps = correctionDependencies({
      getPageActionCheckpoint: vi.fn(async () => null),
    });

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: 'Find Brisbane only',
        },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'The paused Act task is no longer available. Send a new message to continue.',
    });
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
  });

  it('rejects a checkpoint whose run is still active', async () => {
    const deps = correctionDependencies({
      runOrchestrator: {
        activeRuns: new Map([['mission-1', { sourceTabId: 12 }]]),
        startRun: vi.fn(async () => 'new-run'),
        getRun: vi.fn(() => ({ sourceTabId: 12 })),
      },
    });

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: 'Find Brisbane only',
        },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'This Act task is still running. Stop it before changing the task.',
    });
    expect(deps.resolveStoredRunConfig).not.toHaveBeenCalled();
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
  });

  it('rejects a checkpoint without its saved connection', async () => {
    const deps = correctionDependencies({
      getPageActionCheckpoint: vi.fn(async () => correctionCheckpoint({ profileId: '' })),
    });

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: 'Find Brisbane only',
        },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'The paused Act task is missing its saved connection. Send a new message to continue.',
    });
    expect(deps.resolveStoredRunConfig).not.toHaveBeenCalled();
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
  });

  it('rejects a checkpoint with no saved tab instead of binding the active tab', async () => {
    const deps = correctionDependencies({
      getPageActionCheckpoint: vi.fn(async () => correctionCheckpoint({ sourceTabId: null })),
    });

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: 'Find Brisbane only',
        },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.chrome.tabs.get).not.toHaveBeenCalled();
    expect(deps.resolvePanelTabId).not.toHaveBeenCalled();
    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error:
        'The paused Act task has no saved page. Return to the page and send the changed instruction again.',
    });
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
  });

  it('rejects a corrected task when the saved tab is gone', async () => {
    const deps = correctionDependencies({
      chrome: {
        storage: {
          local: { get: vi.fn(async () => ({})) },
          session: { get: vi.fn(async () => ({})) },
        },
        tabs: {
          get: vi.fn(async () => {
            throw new Error('No tab with id: 12');
          }),
        },
      },
    });

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: 'Find Brisbane only',
        },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error:
        'The saved page for this Act task is no longer open. Reopen it and send the changed instruction again.',
    });
    expect(deps.resolveStoredRunConfig).not.toHaveBeenCalled();
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
    expect(deps.clearPageActionCheckpoint).not.toHaveBeenCalled();
  });

  it('rejects a corrected task when the saved page shows a different origin', async () => {
    const deps = correctionDependencies({
      chrome: {
        storage: {
          local: { get: vi.fn(async () => ({})) },
          session: { get: vi.fn(async () => ({})) },
        },
        tabs: {
          get: vi.fn(async (tabId) => ({
            id: tabId,
            title: 'Other site',
            url: 'https://other.example/login',
          })),
        },
      },
    });

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: 'Find Brisbane only',
        },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error:
        'The saved page now shows a different site. Return to the original page and send the changed instruction again.',
    });
    expect(deps.resolveStoredRunConfig).not.toHaveBeenCalled();
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
    expect(deps.clearPageActionCheckpoint).not.toHaveBeenCalled();
  });

  it('rejects a corrected task when the saved page origin cannot be verified', async () => {
    for (const scenario of [
      { checkpoint: correctionCheckpoint({ sourceTabOrigin: null }) },
      {
        checkpoint: correctionCheckpoint(),
        chrome: {
          storage: {
            local: { get: vi.fn(async () => ({})) },
            session: { get: vi.fn(async () => ({})) },
          },
          tabs: {
            get: vi.fn(async (tabId) => ({ id: tabId, title: 'Saved page', url: 'about:blank' })),
          },
        },
      },
    ]) {
      const deps = correctionDependencies({
        getPageActionCheckpoint: vi.fn(async () => scenario.checkpoint),
        ...(scenario.chrome ? { chrome: scenario.chrome } : {}),
      });

      expect(
        handleRunMessage(
          {
            action: 'resumeActCorrection',
            checkpointRunId: 'mission-1',
            instruction: 'Find Brisbane only',
          },
          {},
          deps
        )
      ).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(deps.sendResponse).toHaveBeenCalledWith({
        success: false,
        error:
          'The saved page could not be verified. Return to the original page and send the changed instruction again.',
      });
      expect(deps.resolveStoredRunConfig).not.toHaveBeenCalled();
      expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
    }
  });

  it('starts a corrected successor with the saved profile, edited instruction and paused checkpoint', async () => {
    const deps = correctionDependencies();

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: '  Find Brisbane only  ',
        },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.chrome.tabs.get).toHaveBeenCalledWith(12);
    expect(deps.resolveStoredRunConfig).toHaveBeenCalledWith({
      profileId: 'default',
      pageActions: true,
      pageActionsMultiTab: true,
      sourceTabId: 12,
      sourceTabOrigin: 'https://saved.example',
      tool_choice: 'auto',
      webSearch: false,
      userInstruction: 'Find Brisbane only',
      messages: [{ role: 'user', content: 'Find Brisbane only' }],
      actCheckpoint: expect.objectContaining({
        runId: 'mission-1',
        sourceTabId: 12,
        sourceTabOrigin: 'https://saved.example',
        profileId: 'default',
        budgets: { observation: 4, navigation: 2, mutation: 1 },
        planner: null,
      }),
    });
    const configArg = deps.resolveStoredRunConfig.mock.calls[0][0];
    expect(configArg.actCheckpoint.planner).toBeNull();
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: 'default',
        pageActions: true,
        pageActionsMultiTab: true,
        sourceTabId: 12,
        tool_choice: 'auto',
        webSearch: false,
        messages: [{ role: 'user', content: 'Find Brisbane only' }],
      }),
      'owner-1'
    );
    expect(deps.clearPageActionCheckpoint).toHaveBeenCalledWith('mission-1');
    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: true,
      resumed: true,
      runId: 'new-run',
      ownerToken: 'owner-1',
      sourceTabId: 12,
    });
  });

  it('accepts a corrected instruction at the 4000 character bound', async () => {
    const deps = correctionDependencies();
    const instruction = 'x'.repeat(4000);

    expect(
      handleRunMessage(
        { action: 'resumeActCorrection', checkpointRunId: 'mission-1', instruction },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.resolveStoredRunConfig).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ role: 'user', content: instruction }] })
    );
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
  });

  it('tracks Hermes after a corrected Hermes task starts', async () => {
    const trackFeatureUsed = vi.fn(async () => {});
    const deps = correctionDependencies({
      resolveStoredRunConfig: vi.fn(async (config) => ({ ...config, provider: 'hermes' })),
      trackFeatureUsed,
    });

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: 'Find Brisbane only',
        },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(trackFeatureUsed).toHaveBeenCalledExactlyOnceWith('hermes');
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, resumed: true, runId: 'new-run' })
    );
  });

  it('rejects a duplicate concurrent correction resume of the same checkpoint', async () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    let resolveStartRun;
    const deps = correctionDependencies({
      runOrchestrator: {
        activeRuns: new Map(),
        startRun: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveStartRun = resolve;
            })
        ),
        getRun: vi.fn(() => ({ sourceTabId: 12 })),
      },
    });
    const request = {
      action: 'resumeActCorrection',
      checkpointRunId: 'mission-1',
      instruction: 'Find Brisbane only',
    };

    expect(handleRunMessage(request, {}, deps)).toBe(true);
    expect(handleRunMessage(request, {}, deps)).toBe(true);
    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error: expect.stringMatching(/already being resumed/),
    });

    await flush();
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    resolveStartRun('new-run');
    await flush();
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, resumed: true, runId: 'new-run' })
    );
  });

  it('releases the correction guard after a failed resume so the user can retry', async () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const getPageActionCheckpoint = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(correctionCheckpoint());
    const deps = correctionDependencies({ getPageActionCheckpoint });
    const request = {
      action: 'resumeActCorrection',
      checkpointRunId: 'mission-1',
      instruction: 'Find Brisbane only',
    };

    expect(handleRunMessage(request, {}, deps)).toBe(true);
    await flush();
    expect(deps.sendResponse).toHaveBeenCalledWith({
      success: false,
      error: 'The paused Act task is no longer available. Send a new message to continue.',
    });

    expect(handleRunMessage(request, {}, deps)).toBe(true);
    await flush();
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, resumed: true })
    );
  });

  it('reports success when only the corrected predecessor clear fails', async () => {
    const warn = vi.fn();
    const deps = correctionDependencies({
      clearPageActionCheckpoint: vi.fn(async () => {
        throw new Error('storage unavailable');
      }),
      logger: { error: vi.fn(), warn },
    });

    expect(
      handleRunMessage(
        {
          action: 'resumeActCorrection',
          checkpointRunId: 'mission-1',
          instruction: 'Find Brisbane only',
        },
        {},
        deps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    expect(deps.sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, resumed: true, runId: 'new-run' })
    );
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Could not clear corrected Act task/));
  });
});

describe('side-panel connection verification', () => {
  function profilesChrome(profiles, lastSelectedProfileId = profiles[0]?.id || 'default') {
    return {
      runtime: { getManifest: vi.fn(() => ({ version: '6.4.0' })) },
      storage: {
        local: {
          get: vi.fn((_keys, callback) => callback({ profiles, lastSelectedProfileId })),
        },
      },
    };
  }

  it('verifies an API profile with a bounded model check and never returns the key', async () => {
    const sendResponse = vi.fn();
    const fetchAvailableModels = vi.fn(async () => [{ id: 'fixture-model' }]);
    const deps = providerDependencies({
      sendResponse,
      fetchAvailableModels,
      chrome: profilesChrome([
        {
          id: 'api-1',
          provider: 'api',
          llmEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
          apiKey: 'secret-api-key',
          modelName: 'openrouter/free',
        },
      ]),
    });

    expect(
      handleProviderMessage({ action: 'verifyProfileConnection', profileId: 'api-1' }, {}, deps)
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchAvailableModels).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({ id: 'api-1' }),
        auth: null,
        timeoutMs: 12_000,
      })
    );
    expect(sendResponse).toHaveBeenCalledWith({
      success: true,
      result: {
        connected: true,
        provider: 'api',
        modelName: 'openrouter/free',
        endpointHost: 'openrouter.ai',
        modelCount: 1,
      },
    });
    expect(JSON.stringify(sendResponse.mock.calls)).not.toContain('secret-api-key');
  });

  it('refuses to verify from a content script or an incomplete profile', async () => {
    const sendResponse = vi.fn();
    const fetchAvailableModels = vi.fn();
    const rejected = providerDependencies({
      extensionPageSender: false,
      sendResponse,
      fetchAvailableModels,
      rejectUnauthorizedMessage: (response) => {
        response({ success: false, error: 'Unauthorized' });
        return false;
      },
    });
    expect(
      handleProviderMessage({ action: 'verifyProfileConnection', profileId: 'api-1' }, {}, rejected)
    ).toBe(false);
    expect(sendResponse).toHaveBeenCalledWith({ success: false, error: 'Unauthorized' });
    expect(fetchAvailableModels).not.toHaveBeenCalled();

    const missingKeyResponse = vi.fn();
    const deps = providerDependencies({
      sendResponse: missingKeyResponse,
      fetchAvailableModels,
      chrome: profilesChrome([
        {
          id: 'api-1',
          provider: 'api',
          llmEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
          apiKey: '',
          modelName: 'openrouter/free',
        },
      ]),
    });
    expect(
      handleProviderMessage({ action: 'verifyProfileConnection', profileId: 'api-1' }, {}, deps)
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchAvailableModels).not.toHaveBeenCalled();
    expect(missingKeyResponse).toHaveBeenCalledWith({
      success: false,
      error: 'Save a complete API profile (endpoint, key, and model) before checking.',
    });
  });

  it('verifies Hermes and Codex connections through existing background routes', async () => {
    const hermesResponse = vi.fn();
    const checkConnection = vi.fn(async () => ({
      capabilities: {
        features: { run_client_tools: true },
        endpoints: {
          run_tool_result: {
            method: 'POST',
            path: '/v1/runs/{run_id}/tool-result',
          },
        },
      },
      healthWarning: null,
    }));
    const hermesDeps = providerDependencies({
      sendResponse: hermesResponse,
      hermesTransport: { checkConnection },
      chrome: profilesChrome([
        {
          id: 'hermes-1',
          provider: 'hermes',
          hermesEndpoint: 'https://gateway.test/v1',
          hermesProfile: 'paul',
          modelName: '',
        },
      ]),
    });
    expect(
      handleProviderMessage(
        { action: 'verifyProfileConnection', profileId: 'hermes-1' },
        {},
        hermesDeps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(checkConnection).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'hermes-1', hermesEndpoint: 'https://gateway.test' })
    );
    expect(hermesResponse).toHaveBeenCalledWith({
      success: true,
      result: {
        connected: true,
        provider: 'hermes',
        modelName: '',
        endpointHost: 'gateway.test',
        healthWarning: null,
        clientToolsAvailable: true,
      },
    });

    const codexResponse = vi.fn();
    const fetchAvailableModels = vi.fn(async () => [{ id: 'gpt-5-codex' }]);
    const codexDeps = providerDependencies({
      sendResponse: codexResponse,
      fetchAvailableModels,
      codexAuthManager: {
        getValidAuth: vi.fn(async () => ({ accessToken: 'token', accountId: 'acct' })),
      },
      chrome: profilesChrome([
        {
          id: 'codex-1',
          provider: 'codex',
          llmEndpoint: '',
          modelName: 'gpt-5-codex',
        },
      ]),
    });
    expect(
      handleProviderMessage(
        { action: 'verifyProfileConnection', profileId: 'codex-1' },
        {},
        codexDeps
      )
    ).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchAvailableModels).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({ id: 'codex-1' }),
        auth: expect.objectContaining({ accessToken: 'token' }),
        timeoutMs: 12_000,
      })
    );
    expect(codexResponse).toHaveBeenCalledWith({
      success: true,
      result: {
        connected: true,
        provider: 'codex',
        modelName: 'gpt-5-codex',
        endpointHost: '',
        modelCount: 1,
      },
    });
    expect(JSON.stringify(codexResponse.mock.calls)).not.toContain('token');
  });

  it('opens Options with an allowlisted setup query for connection guidance', () => {
    const sendResponse = vi.fn();
    const create = vi.fn();
    const deps = dependencies({
      chrome: {
        runtime: {
          getURL: vi.fn((path) => `chrome-extension://prompt-paul/${path}`),
        },
        tabs: { create },
      },
      extensionPageSender: true,
      sendResponse,
    });

    expect(handlePanelMessage({ action: 'openOptionsPage', setup: 'codex' }, {}, deps)).toBe(true);
    expect(create).toHaveBeenCalledWith({
      url: 'chrome-extension://prompt-paul/options.html?setup=codex#connection',
    });
    expect(sendResponse).toHaveBeenCalledWith({ success: true });

    create.mockClear();
    expect(handlePanelMessage({ action: 'openOptionsPage', setup: 'javascript:' }, {}, deps)).toBe(
      true
    );
    expect(create).toHaveBeenCalledWith({
      url: 'chrome-extension://prompt-paul/options.html',
    });
  });
});

describe('runtime message delivery classification', () => {
  it('only marks a missing receiver as definitely not delivered', () => {
    expect(
      isRuntimeMessageUndelivered('Could not establish connection. Receiving end does not exist.')
    ).toBe(true);
    expect(
      isRuntimeMessageUndelivered('The message port closed before a response was received.')
    ).toBe(false);
    expect(isRuntimeMessageUndelivered(new Error('Unrelated failure'))).toBe(false);
  });
});
