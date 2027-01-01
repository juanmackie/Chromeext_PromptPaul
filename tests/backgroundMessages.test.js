import { describe, expect, it, vi } from 'vitest';
import { MAX_PROMPT_INSTRUCTION_CHARS } from '../src/prompts.js';
import { GENERIC_ACT_CONTINUATION_INSTRUCTION } from '../src/utils/pageActionCheckpoint.js';
import { isRuntimeMessageUndelivered } from '../src/utils/runtimeErrors.js';
import {
  handleDevDiagnosticsMessage,
  handleExternalPanelMessage,
  handleImproveInstructionMessage,
  handlePageContentMessage,
  handlePanelMessage,
  handleSearchMessage,
  handleSkillMessage,
} from '../src/background/panelMessages.js';
import { handleNotchMessage } from '../src/background/notch.js';
import { handlePageActionMessage, handleRunMessage } from '../src/background/runMessages.js';
import {
  handleProviderMessage,
  improveInstructionForProfile,
} from '../src/background/providerMessages.js';
import { callUserDefinedEndpoint } from '../src/background/tools.js';
import { pageActionAvailabilityProvider } from '../src/background/pageAction.js';
const EXT = 'chrome-extension://prompt-paul';
const eq = (actual, expected) => expect(actual).toBe(expected);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const responded = (deps, payload) => expect(deps.sendResponse).toHaveBeenCalledWith(payload);
const lastResponded = (deps, payload) =>
  expect(deps.sendResponse).toHaveBeenLastCalledWith(payload);
const rejectPlain = (sendResponse) => (sendResponse({ error: 'Unauthorized' }), false);
const rejectArg = (sendResponse, error) => (sendResponse({ success: false, error }), false);
const rejectHardcoded = (sendResponse) => (
  sendResponse({ success: false, error: 'Unauthorized' }),
  false
);
const rejectAllow = (sendResponse, error) => (sendResponse({ success: false, error }), true);
async function accepted(handler, request, deps, sender = {}) {
  const result = handler(request, sender, deps);
  await tick();
  return result;
}
const pageDeps = (overrides = {}) => ({
  extensionPageSender: true,
  rejectUnauthorizedMessage: rejectPlain,
  sendResponse: vi.fn(),
  ...overrides,
});
function dependencies(overrides = {}) {
  return {
    extensionOrigin: EXT,
    isExtensionSender: (sender, origin) => sender.origin === origin,
    isContentScriptSender: (sender) => sender.contentScript === true,
    requestMatchesSenderTab: (sender, tabId) => sender.tab?.id === tabId,
    rejectUnauthorizedMessage: rejectPlain,
    recordRemoteDevDiagnostic: vi.fn(() => true),
    getDevDiagnosticsStatus: vi.fn(() => ({ enabled: true })),
    sendResponse: vi.fn(),
    ...overrides,
  };
}
function chromeStub({ tabsGet, ...overrides } = {}) {
  return {
    storage: {
      local: { get: vi.fn(async () => ({})) },
      session: { get: vi.fn(async () => ({})) },
    },
    ...(tabsGet ? { tabs: { get: vi.fn(tabsGet) } } : {}),
    ...overrides,
  };
}
async function missingSavedTab(tabId) {
  if (tabId === 12) throw new Error('No tab with id: 12');
  return { id: tabId, title: 'Open page', url: 'https://open.example/queue' };
}
describe('background capability message handlers', () => {
  it('accepts diagnostics from extension pages', () => {
    const deps = dependencies();
    const result = handleDevDiagnosticsMessage(
      { action: 'devDiagnostic', entry: { message: 'ok' } },
      { origin: EXT },
      deps
    );
    eq(result, false);
    expect(deps.recordRemoteDevDiagnostic).toHaveBeenCalledWith({ message: 'ok' });
    responded(deps, { success: true });
  });
  it('binds content-script diagnostics to their sender tab', () => {
    const sender = { contentScript: true, tab: { id: 7 } };
    const deps = dependencies();
    handleDevDiagnosticsMessage({ action: 'devDiagnostic', tabId: 8 }, sender, deps);
    expect(deps.recordRemoteDevDiagnostic).not.toHaveBeenCalled();
    responded(deps, { error: 'Unauthorized' });
  });
  it('returns null for messages owned by another capability', () => {
    const deps = dependencies();
    eq(handleDevDiagnosticsMessage({ action: 'other' }, {}, deps), null);
    expect(deps.sendResponse).not.toHaveBeenCalled();
  });
  it('requires an extension page before extracting active-tab content', () => {
    const executeTabContentExtraction = vi.fn();
    const deps = {
      chrome: { tabs: { query: vi.fn() } },
      extensionPageSender: false,
      executeTabContentExtraction,
      rejectUnauthorizedMessage: rejectArg,
      sendResponse: vi.fn(),
    };
    eq(handlePageContentMessage({ action: 'getLoadContent' }, {}, deps), false);
    expect(executeTabContentExtraction).not.toHaveBeenCalled();
    responded(deps, {
      success: false,
      error: 'Page extraction must come from Prompt Paul.',
    });
  });
  it('returns built-in skill listings only to extension pages', () => {
    const skillManager = {
      getSkillsList: vi.fn(),
      getSlashCommands: vi.fn(),
      getSkillsRevision: vi.fn(() => 3),
    };
    const deps = pageDeps({ rejectUnauthorizedMessage: vi.fn(), skillManager });
    eq(handleSkillMessage({ action: 'getSkills' }, {}, deps), true);
    expect(skillManager.getSkillsList).toHaveBeenCalledOnce();
    expect(skillManager.getSlashCommands).toHaveBeenCalledOnce();
    responded(deps, { skills: undefined, slashCommands: undefined, revision: 3 });
  });
  it('awaits pending skill reloads before answering getSkills', async () => {
    let releaseReload;
    const whenSettled = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseReload = () => {
            resolve();
          };
        })
    );
    const skillManager = {
      whenSettled,
      getSkillsList: vi.fn(() => ['fresh-skill']),
      getSlashCommands: vi.fn(() => []),
    };
    const deps = pageDeps({ rejectUnauthorizedMessage: vi.fn(), skillManager });
    eq(handleSkillMessage({ action: 'getSkills' }, {}, deps), true);
    expect(deps.sendResponse).not.toHaveBeenCalled();
    releaseReload();
    await Promise.resolve();
    await Promise.resolve();
    expect(whenSettled).toHaveBeenCalledOnce();
    responded(deps, { skills: ['fresh-skill'], slashCommands: [] });
  });
  it('saves a workflow skill for extension pages and refuses other senders', async () => {
    const skillManager = {
      saveCustomSkill: vi.fn(async () => ({ success: true, name: 'archive-builds' })),
    };
    const deps = pageDeps({ skillManager });
    const skillMd = '---\nname: "archive-builds"\ndescription: "Archives builds."\n---\n\nArchive.';
    eq(await accepted(handleSkillMessage, { action: 'saveCustomSkill', skillMd }, deps), true);
    expect(skillManager.saveCustomSkill).toHaveBeenCalledWith(skillMd);
    responded(deps, { success: true, name: 'archive-builds' });
    const denied = pageDeps({ extensionPageSender: false, skillManager });
    eq(handleSkillMessage({ action: 'saveCustomSkill', skillMd }, {}, denied), false);
    expect(skillManager.saveCustomSkill).toHaveBeenCalledTimes(1);
    responded(denied, { error: 'Unauthorized' });
  });
  it('binds panel selection handoff to its sender tab', () => {
    const openPromptPaulForSelection = vi.fn();
    const deps = {
      extensionOrigin: EXT,
      extensionPageSender: false,
      isContentScriptSender: vi.fn(() => true),
      openPromptPaulForSelection,
      rejectUnauthorizedMessage: rejectArg,
      requestMatchesSenderTab: vi.fn(() => false),
      sendResponse: vi.fn(),
    };
    eq(
      handlePanelMessage(
        { action: 'openPromptPaulFromSelection', tabId: 8, selectedText: 'text' },
        { tab: { id: 7 } },
        deps
      ),
      false
    );
    expect(openPromptPaulForSelection).not.toHaveBeenCalled();
    responded(deps, { success: false, error: 'Selection handoff must come from its tab.' });
  });
  it('rejects external panel links without a browser tab', () => {
    const openChatWithContext = vi.fn();
    const deps = { openChatWithContext, sendResponse: vi.fn() };
    eq(
      handleExternalPanelMessage(
        { action: 'openChat', context: { selectedText: 'text' } },
        {},
        deps
      ),
      false
    );
    expect(openChatWithContext).not.toHaveBeenCalled();
    responded(deps, {
      success: false,
      error: 'External chat links must come from a browser tab.',
    });
  });
  it('binds external panel links to the sending browser tab', () => {
    const openChatWithContext = vi.fn(() => Promise.resolve({ success: true }));
    const deps = { openChatWithContext, sendResponse: vi.fn() };
    eq(
      handleExternalPanelMessage(
        { action: 'openChat', context: { selectedText: 'text', tabId: 999 } },
        { tab: { id: 7 } },
        deps
      ),
      true
    );
    expect(openChatWithContext).toHaveBeenCalledWith({ selectedText: 'text', tabId: 7 });
  });
  it('returns web-search readiness without exposing its stored key', () => {
    const deps = pageDeps({
      chrome: {
        storage: {
          local: {
            get: vi.fn((_keys, callback) =>
              callback({ searchProvider: 'brave', braveSearchApiKey: 'secret-value' })
            ),
          },
        },
      },
      rejectUnauthorizedMessage: vi.fn(),
    });
    eq(handleSearchMessage({ action: 'getWebSearchStatus' }, {}, deps), true);
    responded(deps, { configured: true, provider: 'brave' });
    expect(JSON.stringify(deps.sendResponse.mock.calls)).not.toContain('secret-value');
  });
  it('returns diagnostics status only to an authorized sender', () => {
    const deps = dependencies();
    handleDevDiagnosticsMessage({ action: 'devDiagnosticsStatus' }, { contentScript: true }, deps);
    expect(deps.getDevDiagnosticsStatus).toHaveBeenCalledOnce();
    responded(deps, { enabled: true });
  });
  it('answers the Act glow lease only for the content script of the tracked tab', () => {
    const deps = dependencies({
      isNotchActRunActive: vi.fn((runId, tabId) => runId === 'run-a' && tabId === 7),
    });
    const query = (extra, sender) =>
      handleNotchMessage({ action: 'notchActRunStateQuery', ...extra }, sender, deps);
    eq(query({ runId: 'run-a' }, { contentScript: true, tab: { id: 7 } }), true);
    lastResponded(deps, { active: true });
    // Another tab, an extension page, or a missing run id never learns state.
    query({ runId: 'run-a' }, { contentScript: true, tab: { id: 8 } });
    lastResponded(deps, { active: false });
    query({ runId: 'run-a' }, { origin: EXT });
    lastResponded(deps, { active: false });
    query({}, { contentScript: true, tab: { id: 7 } });
    lastResponded(deps, { active: false });
  });
  it('routes notch actions and reports capability errors', async () => {
    const handleNotchAction = vi.fn().mockRejectedValue(new Error('Notch unavailable'));
    const trackFeatureUsed = vi.fn(async () => {});
    const deps = dependencies({ handleNotchAction, trackFeatureUsed });
    eq(await accepted(handleNotchMessage, { action: 'notchAction' }, deps), true);
    responded(deps, { success: false, error: 'Notch unavailable' });
    expect(trackFeatureUsed).not.toHaveBeenCalled();
  });
  it('tracks a successful Notch action', async () => {
    const trackFeatureUsed = vi.fn(async () => {});
    const deps = dependencies({
      handleNotchAction: vi.fn(async () => ({ success: true })),
      trackFeatureUsed,
    });
    eq(await accepted(handleNotchMessage, { action: 'notchAction' }, deps), true);
    expect(trackFeatureUsed).toHaveBeenCalledExactlyOnceWith('notch');
    responded(deps, { success: true });
  });
  it('requires an extension page to improve instructions', async () => {
    const improveInstructionForProfile = vi.fn().mockResolvedValue('Improved');
    const deps = dependencies({ improveInstructionForProfile });
    const request = { action: 'improveInstruction', prompt: 'Make this clearer' };
    eq(await accepted(handleImproveInstructionMessage, request, deps, { origin: EXT }), true);
    expect(improveInstructionForProfile).toHaveBeenCalledWith('Make this clearer');
    responded(deps, { success: true, content: 'Improved' });
  });
  it('rejects over-limit instruction improvements before calling the provider', () => {
    const improveInstructionForProfile = vi.fn();
    const deps = dependencies({ improveInstructionForProfile });
    const request = {
      action: 'improveInstruction',
      prompt: 'x'.repeat(MAX_PROMPT_INSTRUCTION_CHARS + 1),
    };
    eq(handleImproveInstructionMessage(request, { origin: EXT }, deps), true);
    expect(improveInstructionForProfile).not.toHaveBeenCalled();
    responded(deps, {
      success: false,
      error: `Prompt must be ${MAX_PROMPT_INSTRUCTION_CHARS} characters or fewer.`,
    });
  });
  it('returns null when a message belongs to another capability', () => {
    eq(handlePageActionMessage({ action: 'startRun' }, {}, {}), null);
  });
  it('routes run execution through the authorized run handler', () => {
    const runOrchestrator = {
      getRun: vi.fn(() => ({ id: 'run-1' })),
      execute: vi.fn().mockResolvedValue(undefined),
    };
    const deps = runDependencies({ runOrchestrator });
    const request = { action: 'executeRun', runId: 'run-1', requestConfig: { messages: [] } };
    eq(handleRunMessage(request, {}, deps), false);
    expect(runOrchestrator.execute).toHaveBeenCalledWith('run-1', request.requestConfig);
    responded(deps, { success: true, accepted: true });
  });
  it('tracks Hermes only after a Hermes run starts successfully', async () => {
    const trackFeatureUsed = vi.fn(async () => {});
    const runOrchestrator = {
      getRun: vi.fn(() => ({ sourceTabId: 7 })),
      startRun: vi.fn(async () => 'hermes-run-1'),
    };
    const deps = runDependencies({
      resolveStoredRunConfig: vi.fn(async () => ({ provider: 'hermes', profileId: 'hermes-1' })),
      runOrchestrator,
      trackFeatureUsed,
    });
    eq(await accepted(handleRunMessage, { action: 'startRun', config: {} }, deps), true);
    expect(trackFeatureUsed).toHaveBeenCalledExactlyOnceWith('hermes');
    expect(runOrchestrator.startRun).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'hermes' }),
      'owner-1'
    );
    responded(deps, { runId: 'hermes-run-1', ownerToken: 'owner-1', sourceTabId: 7 });
  });
  it('records the resolved Act source tab origin for startRun', async () => {
    const runOrchestrator = {
      getRun: vi.fn(() => ({ sourceTabId: 12 })),
      startRun: vi.fn(async () => 'run-1'),
    };
    const deps = runDependencies({
      chrome: chromeStub({
        tabsGet: async (tabId) => ({ id: tabId, url: 'https://saved.example/form' }),
      }),
      resolveStoredRunConfig: vi.fn(async (config) => ({ ...config, provider: 'api' })),
      runOrchestrator,
    });
    const request = { action: 'startRun', config: { pageActions: true, sourceTabId: 12 } };
    eq(await accepted(handleRunMessage, request, deps), true);
    expect(runOrchestrator.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        pageActions: true,
        sourceTabId: 12,
        sourceTabOrigin: 'https://saved.example',
      }),
      'owner-1'
    );
    responded(deps, { runId: 'run-1', ownerToken: 'owner-1', sourceTabId: 12 });
  });
  it('rejects unauthorized run execution before accessing run state', () => {
    const runOrchestrator = { getRun: vi.fn(), execute: vi.fn() };
    const deps = runDependencies({
      isAuthorizedRunRequest: vi.fn(() => false),
      rejectUnauthorizedMessage: rejectArg,
      runOrchestrator,
    });
    eq(handleRunMessage({ action: 'executeRun', runId: 'run-1' }, {}, deps), false);
    expect(runOrchestrator.getRun).not.toHaveBeenCalled();
    responded(deps, { success: false, error: 'Run execution is not authorized.' });
  });
  it('returns null when a message belongs to a different capability', () => {
    eq(handleRunMessage({ action: 'not-owned' }, {}, {}), null);
  });
  it('reads only the requested run journal key for an inactive run', async () => {
    const journal = { runId: 'run-1', status: 'complete', events: [] };
    const sessionGet = vi.fn(async ([key]) =>
      key === 'run-journals:run-1' ? { [key]: journal } : {}
    );
    const deps = runDependencies({
      chrome: { storage: { session: { get: sessionGet } } },
      runOrchestrator: { getRun: vi.fn(() => null), getRunJournal: vi.fn() },
    });
    eq(await accepted(handleRunMessage, { action: 'getRunJournal', runId: 'run-1' }, deps), true);
    responded(deps, { success: true, journal, active: false });
    expect(sessionGet.mock.calls).toEqual([[['run-journals:run-1']]]);
  });
  it('falls back to the legacy journal map when the per-run key is absent', async () => {
    const legacyJournal = { runId: 'older-run', status: 'complete', events: [] };
    const sessionGet = vi.fn(async ([key]) => {
      if (key === 'promptPaulRunJournalsV1') return { [key]: { 'older-run': legacyJournal } };
      return {};
    });
    const deps = runDependencies({
      chrome: { storage: { session: { get: sessionGet } } },
      runOrchestrator: { getRun: vi.fn(() => null), getRunJournal: vi.fn() },
    });
    eq(
      await accepted(handleRunMessage, { action: 'getRunJournal', runId: 'older-run' }, deps),
      true
    );
    responded(deps, { success: true, journal: legacyJournal, active: false });
    expect(sessionGet.mock.calls).toEqual([
      [['run-journals:older-run']],
      [['promptPaulRunJournalsV1']],
    ]);
  });
  it('returns the live snapshot for an active run without reading session storage', async () => {
    const activeRun = { id: 'run-live', ownerToken: 'owner-1' };
    const liveJournal = { runId: 'run-live', status: 'running', events: [] };
    const sessionGet = vi.fn(async () => ({}));
    const deps = runDependencies({
      chrome: { storage: { session: { get: sessionGet } } },
      runOrchestrator: {
        getRun: vi.fn((runId) => (runId === 'run-live' ? activeRun : null)),
        getRunJournal: vi.fn(() => liveJournal),
      },
    });
    eq(
      await accepted(handleRunMessage, { action: 'getRunJournal', runId: 'run-live' }, deps),
      true
    );
    responded(deps, {
      success: true,
      journal: liveJournal,
      active: true,
      ownerToken: 'owner-1',
    });
    expect(sessionGet).not.toHaveBeenCalled();
  });
  it('returns a null journal for a missing run', async () => {
    const sessionGet = vi.fn(async () => ({}));
    const deps = runDependencies({
      chrome: { storage: { session: { get: sessionGet } } },
      runOrchestrator: { getRun: vi.fn(() => null), getRunJournal: vi.fn() },
    });
    eq(await accepted(handleRunMessage, { action: 'getRunJournal', runId: 'missing' }, deps), true);
    responded(deps, { success: true, journal: null, active: false });
  });
  it('keeps provider account messages behind the extension-page boundary', () => {
    const setHermesCredential = vi.fn();
    const deps = providerDependencies({
      extensionPageSender: false,
      rejectUnauthorizedMessage: rejectHardcoded,
      setHermesCredential,
    });
    eq(
      handleProviderMessage({ action: 'hermesKeySet', profileId: 'p1', value: 'secret' }, {}, deps),
      false
    );
    expect(setHermesCredential).not.toHaveBeenCalled();
    responded(deps, { success: false, error: 'Unauthorized' });
  });
  it('never returns a saved Hermes credential in the response', async () => {
    const setHermesCredential = vi.fn(async () => {});
    const deps = providerDependencies({ setHermesCredential });
    const request = { action: 'hermesKeySet', profileId: 'p1', value: 'secret-value' };
    eq(await accepted(handleProviderMessage, request, deps), true);
    expect(setHermesCredential).toHaveBeenCalledWith('p1', 'secret-value');
    responded(deps, { success: true });
    expect(JSON.stringify(deps.sendResponse.mock.calls)).not.toContain('secret-value');
  });
  it('does not store invalid Hermes credentials', () => {
    const setHermesCredential = vi.fn();
    const deps = providerDependencies({
      setHermesCredential,
      validateHermesKey: vi.fn(() => ({ ok: false, error: 'Invalid key.' })),
    });
    eq(
      handleProviderMessage(
        { action: 'hermesKeySet', profileId: 'p1', value: 'bad key' },
        {},
        deps
      ),
      true
    );
    expect(setHermesCredential).not.toHaveBeenCalled();
    responded(deps, { success: false, error: 'Invalid key.' });
  });
  it('reports only whether a Hermes credential is configured', async () => {
    const deps = providerDependencies({ getHermesCredential: vi.fn(async () => 'secret-value') });
    eq(
      await accepted(handleProviderMessage, { action: 'hermesKeyStatus', profileId: 'p1' }, deps),
      true
    );
    responded(deps, { success: true, configured: true });
    expect(JSON.stringify(deps.sendResponse.mock.calls)).not.toContain('secret-value');
  });
  it('clears Hermes state through the provider handler on profile deletion', async () => {
    const chrome = { storage: { local: {} } };
    const removeProfileHermesState = vi.fn(async () => {});
    const deps = providerDependencies({ chrome, removeProfileHermesState });
    eq(
      await accepted(
        handleProviderMessage,
        { action: 'hermesProfileDeleted', profileId: 'p1' },
        deps
      ),
      true
    );
    expect(removeProfileHermesState).toHaveBeenCalledWith('p1', chrome);
  });
  it('only returns Act model support to an extension page', () => {
    const deps = actDependencies({ extensionPageSender: false });
    eq(handlePageActionMessage({ action: 'getActModelSupport' }, {}, deps), true);
    responded(deps, {
      success: false,
      error: 'Model support status requires a Prompt Paul extension page.',
    });
  });
  it('binds page input answers to the active run source tab', () => {
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    const deps = actDependencies({ runOrchestrator });
    eq(
      handlePageActionMessage(
        { action: 'pageUserInputResponse', runId: 'run-1', sourceTabId: 8 },
        { origin: EXT },
        deps
      ),
      true
    );
    expect(runOrchestrator.resolvePageUserInput).not.toHaveBeenCalled();
    responded(deps, { success: false, error: 'User input response does not match the run.' });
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
    chrome: chromeStub(),
    extensionPageSender: true,
    getPageActionSiteOrigin: vi.fn(),
    getProfileToolSupport: vi.fn(() => true),
    isAuthorizedRunRequest: vi.fn(() => true),
    pageActionDocumentProvider: vi.fn(),
    pageActionSitePolicyStore: { update: vi.fn(async () => ({})) },
    rejectUnauthorizedMessage: rejectAllow,
    resolvePreferredProfile: vi.fn(() => null),
    runOrchestrator: actRunOrchestrator({ sourceTabId: 7 }),
    sendResponse: vi.fn(),
    ...overrides,
  };
}
function runDependencies(overrides = {}) {
  return {
    chrome: chromeStub(),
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
    chrome: chromeStub({ tabsGet: async () => ({ id: 12 }) }),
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
  const missionRequest = (overrides = {}) => ({
    action: 'resumeActRun',
    checkpointRunId: 'mission-1',
    ...overrides,
  });
  const sendMission = (deps, overrides = {}) =>
    accepted(handleRunMessage, missionRequest(overrides), deps);
  it('resumes on the saved tab when it still exists', async () => {
    const deps = resumeDependencies();
    eq(await sendMission(deps), true);
    expect(deps.chrome.tabs.get).toHaveBeenCalledWith(12);
    expect(deps.resolvePanelTabId).not.toHaveBeenCalled();
    expect(deps.resolveStoredRunConfig).toHaveBeenCalledWith(
      expect.objectContaining({ sourceTabId: 12 })
    );
    expect(deps.clearPageActionCheckpoint).toHaveBeenCalledWith('mission-1');
    responded(deps, expect.objectContaining({ success: true, runId: 'new-run' }));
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
    eq(await sendMission(deps), true);
    expect(deps.resolveStoredRunConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        userInstruction: GENERIC_ACT_CONTINUATION_INSTRUCTION,
        messages: [{ role: 'user', content: GENERIC_ACT_CONTINUATION_INSTRUCTION }],
      })
    );
    responded(deps, expect.objectContaining({ success: true, runId: 'new-run' }));
  });
  it('does not retarget to the open page when the saved tab is gone', async () => {
    const deps = resumeDependencies({
      chrome: chromeStub({ tabsGet: missingSavedTab }),
      resolvePanelTabId: vi.fn(async () => 21),
      runOrchestrator: {
        startRun: vi.fn(async () => 'new-run-2'),
        getRun: vi.fn(() => ({ sourceTabId: 21 })),
      },
    });
    eq(await sendMission(deps), true);
    responded(
      deps,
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
      chrome: chromeStub({ tabsGet: missingSavedTab }),
      resolvePanelTabId: vi.fn(async () => 21),
    });
    eq(await sendMission(deps, { confirmedSourceTabId: 21 }), true);
    expect(deps.resolveStoredRunConfig).toHaveBeenCalledWith(
      expect.objectContaining({ sourceTabId: 21 })
    );
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    responded(deps, expect.objectContaining({ success: true, runId: 'new-run' }));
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
      chrome: chromeStub({
        tabsGet: async (tabId) => ({
          id: tabId,
          title: tabId === 12 ? 'Saved page' : 'Open page',
          url: tabId === 12 ? 'https://other.example/login' : 'https://open.example/queue',
        }),
      }),
      resolvePanelTabId: vi.fn(async () => 21),
    });
    eq(await sendMission(deps), true);
    responded(
      deps,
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
      chrome: chromeStub({
        tabsGet: async (tabId) => ({ id: tabId, url: 'https://open.example/queue' }),
      }),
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
    eq(await sendMission(deps), true);
    expect(deps.chrome.tabs.get).toHaveBeenCalledWith(21);
    expect(deps.resolvePanelTabId).toHaveBeenCalledWith(null, { rejectUnsupportedActive: true });
    expect(deps.resolveStoredRunConfig).toHaveBeenCalledWith(
      expect.objectContaining({ sourceTabId: 21, sourceTabOrigin: 'https://open.example' })
    );
    responded(deps, expect.objectContaining({ success: true, runId: 'new-run-2' }));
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
    eq(await sendMission(deps), true);
    responded(deps, { success: false, error: 'checkpoint storage quota exceeded' });
    expect(deps.clearPageActionCheckpoint).not.toHaveBeenCalled();
  });
  it('rejects a duplicate concurrent resume of the same mission', async () => {
    let resolveStartRun;
    const deps = resumeDependencies({
      runOrchestrator: {
        startRun: vi.fn(() => new Promise((resolve) => (resolveStartRun = resolve))),
        getRun: vi.fn(() => ({ sourceTabId: 12 })),
      },
    });
    for (const expected of [true, true]) eq(await sendMission(deps), expected);
    responded(
      deps,
      expect.objectContaining({
        success: false,
        error: expect.stringMatching(/already being resumed/),
      })
    );
    await tick();
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    resolveStartRun('new-run');
    await tick();
    responded(deps, expect.objectContaining({ success: true, runId: 'new-run' }));
    expect(deps.clearPageActionCheckpoint).toHaveBeenCalledTimes(1);
    eq(await sendMission(deps, { checkpointRunId: 'mission-2' }), true);
    await tick();
    resolveStartRun('new-run-2');
    await tick();
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(2);
    responded(deps, expect.objectContaining({ success: true, runId: 'new-run-2' }));
  });
  it('reports success when only the predecessor clear fails after the run started', async () => {
    const deps = resumeDependencies({
      clearPageActionCheckpoint: vi.fn(async () => {
        throw new Error('storage unavailable');
      }),
      logger: { error: vi.fn(), warn: vi.fn() },
    });
    eq(await sendMission(deps), true);
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    responded(deps, expect.objectContaining({ success: true, runId: 'new-run' }));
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
    chrome: chromeStub({
      tabsGet: async (tabId) => ({
        id: tabId,
        title: 'Saved page',
        url: 'https://saved.example/form',
      }),
    }),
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
  const correctionRequest = (overrides = {}) => ({
    action: 'resumeActCorrection',
    checkpointRunId: 'mission-1',
    instruction: 'Find Brisbane only',
    ...overrides,
  });
  const sendCorrection = (deps, overrides = {}) =>
    accepted(handleRunMessage, correctionRequest(overrides), deps);
  const mockAt = (deps, path) => path.split('.').reduce((value, key) => value[key], deps);
  it('requires an extension page to pause a running Act task', () => {
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    const deps = actDependencies({ extensionPageSender: false, runOrchestrator });
    eq(
      handlePageActionMessage(
        { action: 'pauseActRunForChange', runId: 'run-1' },
        { origin: EXT },
        deps
      ),
      true
    );
    expect(runOrchestrator.pauseActRunForChange).not.toHaveBeenCalled();
    responded(deps, { success: false, error: 'Act task changes must come from Prompt Paul.' });
  });
  it('reports an expired Act task before authorizing or pausing a missing run', () => {
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    runOrchestrator.activeRuns.delete('run-1');
    const isAuthorizedRunRequest = vi.fn(() => true);
    const deps = actDependencies({ runOrchestrator, isAuthorizedRunRequest });
    eq(
      handlePageActionMessage(
        { action: 'pauseActRunForChange', runId: 'run-1' },
        { origin: EXT },
        deps
      ),
      true
    );
    expect(isAuthorizedRunRequest).not.toHaveBeenCalled();
    expect(runOrchestrator.pauseActRunForChange).not.toHaveBeenCalled();
    responded(deps, {
      success: false,
      expired: true,
      error: 'This Act task is no longer running.',
    });
  });
  it('rejects pauseActRunForChange when the sender does not own the run', () => {
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    const deps = actDependencies({
      isAuthorizedRunRequest: vi.fn(() => false),
      runOrchestrator,
    });
    eq(
      handlePageActionMessage(
        { action: 'pauseActRunForChange', runId: 'run-1', ownerToken: 'wrong' },
        { origin: EXT },
        deps
      ),
      true
    );
    expect(runOrchestrator.pauseActRunForChange).not.toHaveBeenCalled();
    responded(deps, { success: false, error: 'Act task change is not authorized.' });
  });
  it('pauses an authorized running Act task and returns its instruction', async () => {
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    const paused = { success: true, checkpointRunId: 'run-1', instruction: 'Archive Cedar only' };
    runOrchestrator.pauseActRunForChange.mockResolvedValue(paused);
    const deps = actDependencies({ runOrchestrator });
    eq(
      await accepted(
        handlePageActionMessage,
        { action: 'pauseActRunForChange', runId: 'run-1', ownerToken: 'owner-1' },
        deps,
        { origin: EXT }
      ),
      true
    );
    expect(runOrchestrator.pauseActRunForChange).toHaveBeenCalledWith('run-1');
    responded(deps, paused);
  });
  it('reports pauseActRunForChange handler errors without throwing', async () => {
    const runOrchestrator = actRunOrchestrator({ sourceTabId: 7 });
    runOrchestrator.pauseActRunForChange.mockRejectedValue(new Error('pause failed'));
    const deps = actDependencies({ runOrchestrator });
    eq(
      await accepted(
        handlePageActionMessage,
        { action: 'pauseActRunForChange', runId: 'run-1' },
        deps,
        { origin: EXT }
      ),
      true
    );
    responded(deps, { success: false, error: 'pause failed' });
  });
  it('requires an extension page to resume a corrected Act task', () => {
    const deps = correctionDependencies({
      extensionPageSender: false,
      rejectUnauthorizedMessage: rejectAllow,
    });
    eq(handleRunMessage(correctionRequest(), {}, deps), true);
    expect(deps.getPageActionCheckpoint).not.toHaveBeenCalled();
    expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
    responded(deps, {
      success: false,
      error: 'Act task correction must come from Prompt Paul.',
    });
  });
  const invalidRequestCases = [
    [
      'requires a checkpoint run id for resumeActCorrection',
      ['', '   ', 42, null],
      (checkpointRunId) => ({
        action: 'resumeActCorrection',
        checkpointRunId,
        instruction: 'Do it',
      }),
      'A checkpoint run id is required.',
      false,
    ],
    [
      'rejects an empty corrected instruction before reading the checkpoint',
      ['', '   ', undefined],
      (instruction) => ({
        action: 'resumeActCorrection',
        checkpointRunId: 'mission-1',
        instruction,
      }),
      'Enter the changed instruction to continue the Act task.',
      true,
    ],
    [
      'rejects an oversized corrected instruction',
      ['x'.repeat(4001)],
      (instruction) => ({
        action: 'resumeActCorrection',
        checkpointRunId: 'mission-1',
        instruction,
      }),
      'The changed instruction must be 4000 characters or fewer.',
      false,
    ],
  ];
  it.each(invalidRequestCases)('%s', (name, inputs, makeRequest, error, perInputDeps) => {
    for (const input of inputs) {
      const deps = correctionDependencies();
      eq(handleRunMessage(makeRequest(input), {}, deps), true);
      expect(deps.getPageActionCheckpoint).not.toHaveBeenCalled();
      responded(deps, { success: false, error });
      if (perInputDeps) expect(deps.runOrchestrator.startRun).not.toHaveBeenCalled();
    }
    const finalDeps = correctionDependencies();
    eq(handleRunMessage(makeRequest(inputs[0]), {}, finalDeps), true);
    expect(finalDeps.getPageActionCheckpoint).not.toHaveBeenCalled();
    expect(finalDeps.runOrchestrator.startRun).not.toHaveBeenCalled();
  });
  const rejectedCheckpointCases = [
    {
      name: 'rejects a missing paused checkpoint',
      overrides: { getPageActionCheckpoint: vi.fn(async () => null) },
      error: 'The paused Act task is no longer available. Send a new message to continue.',
      notCalled: ['runOrchestrator.startRun'],
    },
    {
      name: 'rejects a checkpoint whose run is still active',
      overrides: {
        runOrchestrator: {
          activeRuns: new Map([['mission-1', { sourceTabId: 12 }]]),
          startRun: vi.fn(async () => 'new-run'),
          getRun: vi.fn(() => ({ sourceTabId: 12 })),
        },
      },
      error: 'This Act task is still running. Stop it before changing the task.',
      notCalled: ['resolveStoredRunConfig', 'runOrchestrator.startRun'],
    },
    {
      name: 'rejects a checkpoint without its saved connection',
      overrides: {
        getPageActionCheckpoint: vi.fn(async () => correctionCheckpoint({ profileId: '' })),
      },
      error: 'The paused Act task is missing its saved connection. Send a new message to continue.',
      notCalled: ['resolveStoredRunConfig', 'runOrchestrator.startRun'],
    },
    {
      name: 'rejects a checkpoint with no saved tab instead of binding the active tab',
      overrides: {
        getPageActionCheckpoint: vi.fn(async () => correctionCheckpoint({ sourceTabId: null })),
      },
      error:
        'The paused Act task has no saved page. Return to the page and send the changed instruction again.',
      notCalled: ['chrome.tabs.get', 'resolvePanelTabId', 'runOrchestrator.startRun'],
    },
    {
      name: 'rejects a corrected task when the saved tab is gone',
      overrides: {
        chrome: chromeStub({ tabsGet: () => Promise.reject(new Error('No tab with id: 12')) }),
      },
      error:
        'The saved page for this Act task is no longer open. Reopen it and send the changed instruction again.',
      notCalled: [
        'resolveStoredRunConfig',
        'runOrchestrator.startRun',
        'clearPageActionCheckpoint',
      ],
    },
    {
      name: 'rejects a corrected task when the saved page shows a different origin',
      overrides: {
        chrome: chromeStub({
          tabsGet: async (tabId) => ({
            id: tabId,
            title: 'Other site',
            url: 'https://other.example/login',
          }),
        }),
      },
      error:
        'The saved page now shows a different site. Return to the original page and send the changed instruction again.',
      notCalled: [
        'resolveStoredRunConfig',
        'runOrchestrator.startRun',
        'clearPageActionCheckpoint',
      ],
    },
  ];
  it.each(rejectedCheckpointCases)('$name', async ({ overrides, error, notCalled }) => {
    const deps = correctionDependencies(overrides);
    eq(await sendCorrection(deps), true);
    responded(deps, { success: false, error });
    for (const path of notCalled) expect(mockAt(deps, path)).not.toHaveBeenCalled();
  });
  it('rejects a corrected task when the saved page origin cannot be verified', async () => {
    const scenarios = [
      { checkpoint: correctionCheckpoint({ sourceTabOrigin: null }) },
      {
        checkpoint: correctionCheckpoint(),
        chrome: chromeStub({
          tabsGet: async (tabId) => ({ id: tabId, title: 'Saved page', url: 'about:blank' }),
        }),
      },
    ];
    for (const scenario of scenarios) {
      const deps = correctionDependencies({
        getPageActionCheckpoint: vi.fn(async () => scenario.checkpoint),
        ...(scenario.chrome ? { chrome: scenario.chrome } : {}),
      });
      eq(await sendCorrection(deps), true);
      responded(deps, {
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
    eq(await sendCorrection(deps, { instruction: '  Find Brisbane only  ' }), true);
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
    eq(configArg.actCheckpoint.planner, null);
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
    responded(deps, {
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
    eq(await sendCorrection(deps, { instruction }), true);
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
    eq(await sendCorrection(deps), true);
    expect(trackFeatureUsed).toHaveBeenCalledExactlyOnceWith('hermes');
    responded(deps, expect.objectContaining({ success: true, resumed: true, runId: 'new-run' }));
  });
  it('rejects a duplicate concurrent correction resume of the same checkpoint', async () => {
    let resolveStartRun;
    const deps = correctionDependencies({
      runOrchestrator: {
        activeRuns: new Map(),
        startRun: vi.fn(() => new Promise((resolve) => (resolveStartRun = resolve))),
        getRun: vi.fn(() => ({ sourceTabId: 12 })),
      },
    });
    const request = {
      action: 'resumeActCorrection',
      checkpointRunId: 'mission-1',
      instruction: 'Find Brisbane only',
    };
    eq(handleRunMessage(request, {}, deps), true);
    eq(handleRunMessage(request, {}, deps), true);
    responded(deps, {
      success: false,
      error: expect.stringMatching(/already being resumed/),
    });
    await tick();
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    resolveStartRun('new-run');
    await tick();
    responded(deps, expect.objectContaining({ success: true, resumed: true, runId: 'new-run' }));
  });
  it('releases the correction guard after a failed resume so the user can retry', async () => {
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
    eq(handleRunMessage(request, {}, deps), true);
    await tick();
    responded(deps, {
      success: false,
      error: 'The paused Act task is no longer available. Send a new message to continue.',
    });
    eq(handleRunMessage(request, {}, deps), true);
    await tick();
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    responded(deps, expect.objectContaining({ success: true, resumed: true }));
  });
  it('reports success when only the corrected predecessor clear fails', async () => {
    const warn = vi.fn();
    const deps = correctionDependencies({
      clearPageActionCheckpoint: vi.fn(async () => {
        throw new Error('storage unavailable');
      }),
      logger: { error: vi.fn(), warn },
    });
    eq(await sendCorrection(deps), true);
    expect(deps.runOrchestrator.startRun).toHaveBeenCalledTimes(1);
    responded(deps, expect.objectContaining({ success: true, resumed: true, runId: 'new-run' }));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Could not clear corrected Act task/));
  });
});
describe('side-panel connection verification', () => {
  function profilesChrome(profiles, lastSelectedProfileId = profiles[0]?.id || 'default') {
    return {
      runtime: { getManifest: vi.fn(() => ({ version: '6.4.0' })) },
      storage: {
        local: { get: vi.fn((_keys, callback) => callback({ profiles, lastSelectedProfileId })) },
      },
    };
  }
  it('verifies an API profile with a bounded model check and never returns the key', async () => {
    const fetchAvailableModels = vi.fn(async () => [{ id: 'fixture-model' }]);
    const deps = providerDependencies({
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
    eq(
      await accepted(
        handleProviderMessage,
        { action: 'verifyProfileConnection', profileId: 'api-1' },
        deps
      ),
      true
    );
    expect(fetchAvailableModels).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({ id: 'api-1' }),
        auth: null,
        timeoutMs: 12_000,
      })
    );
    responded(deps, {
      success: true,
      result: {
        connected: true,
        provider: 'api',
        modelName: 'openrouter/free',
        endpointHost: 'openrouter.ai',
        modelCount: 1,
      },
    });
    expect(JSON.stringify(deps.sendResponse.mock.calls)).not.toContain('secret-api-key');
  });
  it('refuses to verify from a content script or an incomplete profile', async () => {
    const fetchAvailableModels = vi.fn();
    const rejected = providerDependencies({
      extensionPageSender: false,
      fetchAvailableModels,
      rejectUnauthorizedMessage: rejectHardcoded,
    });
    eq(
      handleProviderMessage(
        { action: 'verifyProfileConnection', profileId: 'api-1' },
        {},
        rejected
      ),
      false
    );
    responded(rejected, { success: false, error: 'Unauthorized' });
    expect(fetchAvailableModels).not.toHaveBeenCalled();
    const deps = providerDependencies({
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
    eq(
      await accepted(
        handleProviderMessage,
        { action: 'verifyProfileConnection', profileId: 'api-1' },
        deps
      ),
      true
    );
    expect(fetchAvailableModels).not.toHaveBeenCalled();
    responded(deps, {
      success: false,
      error: 'Save a complete API profile (endpoint, key, and model) before checking.',
    });
  });
  it('verifies Hermes and Codex connections through existing background routes', async () => {
    const checkConnection = vi.fn(async () => ({
      capabilities: {
        features: { run_client_tools: true },
        endpoints: { run_tool_result: { method: 'POST', path: '/v1/runs/{run_id}/tool-result' } },
      },
      healthWarning: null,
    }));
    const hermesDeps = providerDependencies({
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
    eq(
      await accepted(
        handleProviderMessage,
        { action: 'verifyProfileConnection', profileId: 'hermes-1' },
        hermesDeps
      ),
      true
    );
    expect(checkConnection).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'hermes-1', hermesEndpoint: 'https://gateway.test' })
    );
    responded(hermesDeps, {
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
    const fetchAvailableModels = vi.fn(async () => [{ id: 'gpt-5-codex' }]);
    const codexDeps = providerDependencies({
      fetchAvailableModels,
      codexAuthManager: {
        getValidAuth: vi.fn(async () => ({ accessToken: 'token', accountId: 'acct' })),
      },
      chrome: profilesChrome([
        { id: 'codex-1', provider: 'codex', llmEndpoint: '', modelName: 'gpt-5-codex' },
      ]),
    });
    eq(
      await accepted(
        handleProviderMessage,
        { action: 'verifyProfileConnection', profileId: 'codex-1' },
        codexDeps
      ),
      true
    );
    expect(fetchAvailableModels).toHaveBeenCalledWith(
      expect.objectContaining({
        profile: expect.objectContaining({ id: 'codex-1' }),
        auth: expect.objectContaining({ accessToken: 'token' }),
        timeoutMs: 12_000,
      })
    );
    responded(codexDeps, {
      success: true,
      result: {
        connected: true,
        provider: 'codex',
        modelName: 'gpt-5-codex',
        endpointHost: '',
        modelCount: 1,
      },
    });
    expect(JSON.stringify(codexDeps.sendResponse.mock.calls)).not.toContain('token');
  });
  it('opens Options with an allowlisted setup query for connection guidance', () => {
    const create = vi.fn();
    const deps = dependencies({
      chrome: {
        runtime: { getURL: vi.fn((path) => `chrome-extension://prompt-paul/${path}`) },
        tabs: { create },
      },
      extensionPageSender: true,
    });
    eq(handlePanelMessage({ action: 'openOptionsPage', setup: 'codex' }, {}, deps), true);
    expect(create).toHaveBeenCalledWith({
      url: 'chrome-extension://prompt-paul/options.html?setup=codex#connection',
    });
    responded(deps, { success: true });
    create.mockClear();
    eq(handlePanelMessage({ action: 'openOptionsPage', setup: 'javascript:' }, {}, deps), true);
    expect(create).toHaveBeenCalledWith({ url: 'chrome-extension://prompt-paul/options.html' });
  });
});
describe('runtime message delivery classification', () => {
  it('only marks a missing receiver as definitely not delivered', () => {
    eq(
      isRuntimeMessageUndelivered('Could not establish connection. Receiving end does not exist.'),
      true
    );
    eq(
      isRuntimeMessageUndelivered('The message port closed before a response was received.'),
      false
    );
    eq(isRuntimeMessageUndelivered(new Error('Unrelated failure')), false);
  });
});
describe('background bug fixes and authorization guards', () => {
  it('preserves HTTP status when a user tool endpoint returns a non-OK response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 503,
        headers: new Headers(),
      })
    );
    try {
      await expect(
        callUserDefinedEndpoint('https://tools.example/run', { q: 'hi' }, 'POST')
      ).rejects.toMatchObject({
        message: 'User tool request failed with HTTP 503.',
        httpStatus: 503,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('preserves PAGE_ACTION_UNAVAILABLE when a page cannot host page actions', async () => {
    const previousChrome = globalThis.chrome;
    globalThis.chrome = chromeStub({
      tabsGet: async () => ({ id: 9, url: 'chrome://extensions' }),
    });
    try {
      await expect(pageActionAvailabilityProvider(9)).rejects.toMatchObject({
        code: 'PAGE_ACTION_UNAVAILABLE',
        message:
          'Act is on, but this page cannot host page actions. Open a regular web page and try again.',
      });
    } finally {
      globalThis.chrome = previousChrome;
    }
  });
  it('tags missing message content errors in improveInstructionForProfile', async () => {
    const previousChrome = globalThis.chrome;
    globalThis.chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({
            lastSelectedProfileId: 'api-1',
            profiles: [
              {
                id: 'api-1',
                provider: 'api',
                llmEndpoint: 'https://api.example/v1/chat/completions',
                apiKey: 'test-key',
                modelName: 'test-model',
              },
            ],
          })),
        },
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ choices: [{ message: { content: '   ' } }] }),
      })
    );
    try {
      await expect(improveInstructionForProfile('Improve this')).rejects.toMatchObject({
        code: 'MISSING_MESSAGE_CONTENT',
        message: 'Invalid response format from API: Missing message content.',
      });
    } finally {
      vi.unstubAllGlobals();
      globalThis.chrome = previousChrome;
    }
  });
  it('guards startRun, getRunJournal, and pageActionDecision via extensionOnly', () => {
    const startDeps = runDependencies({
      extensionPageSender: false,
      rejectUnauthorizedMessage: rejectArg,
    });
    eq(handleRunMessage({ action: 'startRun', config: {} }, {}, startDeps), false);
    responded(startDeps, { success: false, error: 'Runs must start from a Prompt Paul page.' });
    const journalDeps = runDependencies({
      extensionPageSender: false,
      rejectUnauthorizedMessage: rejectArg,
    });
    eq(handleRunMessage({ action: 'getRunJournal', runId: 'run-1' }, {}, journalDeps), false);
    responded(journalDeps, {
      success: false,
      error: 'Run journals are available only to Prompt Paul pages.',
    });
    const decisionDeps = actDependencies({ extensionPageSender: false });
    eq(
      handlePageActionMessage({ action: 'pageActionDecision', runId: 'run-1' }, {}, decisionDeps),
      true
    );
    responded(decisionDeps, {
      success: false,
      error: 'Approval decisions must come from the Prompt Paul extension.',
    });
  });
});
