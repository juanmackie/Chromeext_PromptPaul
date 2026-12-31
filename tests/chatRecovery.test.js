import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  shouldGateActRetry,
  selectActRecoveryOutcome,
  discardActMission,
  inspectRunLiveness,
  loadActRecovery,
  loadSelectedActCheckpoint,
  resolveActMissionRunId,
  restoreRunJournal,
  clearActiveRun,
  renderRunRecoveryNotice,
} from '../src/chat/ChatRunRecovery.js';
import {
  clearPageActionCheckpoint,
  GENERIC_ACT_CONTINUATION_INSTRUCTION,
  getPageActionCheckpoint,
  listPageActionCheckpoints,
  resetPageActionCheckpointsForTests,
  savePageActionCheckpoint,
} from '../src/utils/pageActionCheckpoint.js';
import { FakeElement as DomElement } from './helpers/fakeDom.js';
vi.mock('../loadingManager.js', () => ({ loadingManager: { showToast: vi.fn() } }));
import { loadingManager } from '../loadingManager.js';
import { eq, match as matches, same } from './helpers/assertions.js';
const {
  startRun,
  executeRun,
  getRunAuth,
  refreshRunOwnerToken,
  setRunOwnerToken,
  clearRunOwnerToken,
  resumeActRun,
  abortRun,
  pauseActRunForChange,
} = await import('../src/chat/ChatAPI.js');
const { friendlyRuntimeErrorMessage } = await import('../src/utils/runtimeErrors.js');
const { createRunController } = await import('../src/chat/ChatRunController.js');
const rejects = (promise, expected) => expect(promise).rejects.toMatchObject(expected);
const rejectsThrow = (promise, pattern) => expect(promise).rejects.toThrow(pattern);
const resolvesSame = (promise, expected) => expect(promise).resolves.toEqual(expected);
const resolvesMatch = (promise, expected) => expect(promise).resolves.toMatchObject(expected);
class RecoveryElement extends DomElement {
  constructor(tag) {
    super(tag);
    this.className = '';
    this.dataset = {};
    this.parent = null;
    this.classList = { add: vi.fn(), remove: vi.fn() };
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  setAttribute(name, value) {
    super.setAttribute(name, value);
    if (name.startsWith('data-'))
      this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = String(value);
  }
  querySelectorAll(selector) {
    const matchesNode = (node) =>
      selector === '[data-act-mission]'
        ? node.dataset?.actMission !== undefined
        : selector === '[data-run-recovery]'
          ? node.dataset?.runRecovery !== undefined
          : false;
    const found = [];
    const visit = (node) => {
      for (const child of node.children || []) {
        if (matchesNode(child)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}
const realDocument = globalThis.document;
const installFakeDocument = () => {
  globalThis.document = { createElement: (tag) => new RecoveryElement(tag) };
  return new RecoveryElement('div');
};
const findButton = (card, label) => {
  if (card.textContent === label && card.listeners?.click?.[0]) return card;
  for (const child of card.children || []) {
    const found = findButton(child, label);
    if (found) return found;
  }
  return null;
};
const textOf = (node) => node.text();
afterEach(() => {
  vi.unstubAllGlobals();
  delete globalThis.chrome;
});
function stubChrome({ response, sendError } = {}) {
  const sendMessage = vi.fn(() =>
    sendError ? Promise.reject(sendError) : Promise.resolve(response)
  );
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  return { sendMessage };
}
describe('Act retry gating', () => {
  it('gates unverified, in-flight, and interrupted-checkpoint outcomes', () => {
    for (const outcome of [
      { unverified: true },
      { status: 'in_flight' },
      { status: 'uncertain_delivery' },
      { lastReceipt: { disposition: 'delivered_unverified' } },
      { disposition: 'in_flight' },
      { verified: true, completedSteps: 5, unverified: true },
    ]) {
      eq(shouldGateActRetry(outcome), true);
    }
  });
  it('does not gate ordinary, verified, or not-delivered outcomes', () => {
    for (const outcome of [
      null,
      undefined,
      {},
      { status: 'complete', verified: true },
      { disposition: 'delivered_verified' },
      { notDelivered: true, status: 'complete' },
      { lastReceipt: { disposition: 'not_delivered' }, status: 'complete' },
      { status: 'paused', verified: true },
    ]) {
      eq(shouldGateActRetry(outcome), false);
    }
  });
});
describe('Act recovery outcome selection', () => {
  it('maps active and waiting runs onto existing controls', () => {
    eq(selectActRecoveryOutcome({ status: 'running', active: true }).recoveryAction, 'watch');
    eq(selectActRecoveryOutcome({ waiting: 'manual' }).recoveryAction, 'resume');
    matches(selectActRecoveryOutcome({ status: 'running', waiting: 'approval' }), {
      recoveryAction: 'approve',
      gated: false,
    });
    eq(selectActRecoveryOutcome({ waiting: 'answer' }).recoveryAction, 'answer');
  });
  it('allows a plain retry only when nothing was changed on the page', () => {
    matches(selectActRecoveryOutcome({ status: 'error' }), {
      recoveryAction: 'retry',
      gated: false,
      hasVerifiedWork: false,
    });
    matches(selectActRecoveryOutcome({ status: 'stopped', remainingSteps: 3 }), {
      recoveryAction: 'retry-or-continue',
      gated: false,
    });
  });
  it('never suggests replaying unverified or interrupted work', () => {
    const unverified = selectActRecoveryOutcome({
      status: 'error',
      unverified: true,
      completedSteps: 1,
    });
    matches(unverified, { recoveryAction: 'fresh-inspection', gated: true });
    expect(unverified.unresolved).toContain('unverified-mutation');
    expect(selectActRecoveryOutcome({ status: 'paused' }).recoveryAction).not.toBe(
      'fresh-inspection'
    );
    matches(selectActRecoveryOutcome({ status: 'paused', unverified: true }), {
      recoveryAction: 'fresh-inspection',
      gated: true,
    });
    eq(
      selectActRecoveryOutcome({ status: 'error', blockedSteps: 2 }).recoveryAction,
      'fresh-inspection'
    );
    const mutation = selectActRecoveryOutcome({
      status: 'complete',
      unverified: true,
      completedSteps: 2,
    });
    eq(mutation.hasVerifiedWork, true);
    expect(mutation.recoveryAction).not.toBe('retry');
    expect(mutation.recoveryAction).not.toBe('retry-or-continue');
  });
  it('reports finished only when no unresolved work remains', () => {
    matches(selectActRecoveryOutcome({ status: 'complete', taskComplete: true }), {
      hasVerifiedWork: false,
      unresolved: [],
      recoveryAction: 'finished',
      gated: false,
    });
  });
  it('treats background live statuses as watch, never as a terminal retry', () => {
    // PageTaskProgress sends the raw background status (ready between turns,
    // executing_tool during a tool call) with no `active` flag; those runs
    // are still live and must not be offered a retry.
    for (const status of ['ready', 'executing_tool', 'streaming', 'stopping']) {
      eq(selectActRecoveryOutcome({ status, remainingSteps: 2 }).recoveryAction, 'watch');
    }
    eq(selectActRecoveryOutcome({ status: 'executing_tool' }).recoveryAction, 'watch');
    for (const status of ['complete', 'error', 'aborted', 'stopped']) {
      eq(
        selectActRecoveryOutcome({ status, remainingSteps: 2 }).recoveryAction,
        'retry-or-continue'
      );
    }
  });
});
describe('run liveness inspection', () => {
  it('reports active and inactive ownership with the persisted journal', async () => {
    const journal = { runId: 'run-1', events: [] };
    stubChrome({ response: { success: true, active: true, journal } });
    await resolvesSame(inspectRunLiveness('run-1'), { state: 'active', journal });
    const { sendMessage } = stubChrome({
      response: { success: true, active: false, journal: null },
    });
    await resolvesSame(inspectRunLiveness('older-run'), { state: 'inactive', journal: null });
    expect(sendMessage).toHaveBeenCalledWith({ action: 'getRunJournal', runId: 'older-run' });
  });
  it('never clears state when messaging cannot answer', async () => {
    same(await inspectRunLiveness(''), { state: 'unknown', journal: null });
    stubChrome({ sendError: new Error('worker unavailable') });
    await resolvesSame(inspectRunLiveness('run-1'), { state: 'unknown', journal: null });
    stubChrome({ response: { success: false, error: 'not an extension page' } });
    await resolvesSame(inspectRunLiveness('run-1'), { state: 'unknown', journal: null });
  });
});
describe('Act mission inbox and exact recovery identity', () => {
  afterEach(() => {
    resetPageActionCheckpointsForTests();
    globalThis.document = realDocument;
    delete globalThis.chrome;
  });
  async function seedMission(runId, savedAt, instruction) {
    await savePageActionCheckpoint({
      runId,
      sourceTabId: 12,
      profileId: 'default',
      instruction,
      status: 'paused',
      savedAt,
      planner: { active: true, subGoals: [{ description: 'Finish step', status: 'pending' }] },
    });
  }
  async function seedOlderAndNewerMissions() {
    delete globalThis.chrome;
    resetPageActionCheckpointsForTests();
    const now = Date.now();
    await seedMission('mission-a', now - 60_000, 'Older mission A');
    await seedMission('mission-b', now - 1_000, 'Newer mission B');
  }
  const missionCards = (chatArea) => chatArea.querySelectorAll('[data-act-mission]');
  it('shows the generic continuation for a redacted mission, never the placeholder', async () => {
    delete globalThis.chrome;
    resetPageActionCheckpointsForTests();
    await seedMission('mission-redacted', Date.now(), 'Enter the password hunter2');
    const chatArea = installFakeDocument();
    await restoreRunJournal(
      chatArea,
      vi.fn(async () => {}),
      vi.fn(),
      vi.fn()
    );
    const text = textOf(missionCards(chatArea)[0]);
    expect(text).toContain(GENERIC_ACT_CONTINUATION_INSTRUCTION);
    expect(text).not.toContain('Sensitive task detail');
    expect(text).not.toContain('hunter2');
  });
  it('returns every eligible checkpoint newest first, excluding only the active run pointer', async () => {
    await seedOlderAndNewerMissions();
    const recovery = await loadActRecovery();
    same(
      recovery.checkpoints.map((entry) => entry.runId),
      ['mission-b', 'mission-a']
    );
    eq(recovery.checkpoint.runId, 'mission-b');
    // The active run is represented by its journal notice, so its own
    // checkpoint is excluded while older missions remain eligible.
    globalThis.chrome = {
      storage: {
        session: {
          get: vi.fn(async () => ({
            promptPaulActiveRunV1: { runId: 'mission-b', sourceTabId: 12 },
          })),
        },
      },
      runtime: {
        sendMessage: vi.fn(async () => ({
          success: true,
          active: true,
          journal: { runId: 'mission-b' },
          ownerToken: 'owner-1',
        })),
      },
    };
    const withActive = await loadActRecovery();
    same(
      withActive.checkpoints.map((entry) => entry.runId),
      ['mission-a']
    );
  });
  it('renders both missions and keeps the older one visible after discarding the newer one', async () => {
    await seedOlderAndNewerMissions();
    const chatArea = installFakeDocument();
    await restoreRunJournal(
      chatArea,
      vi.fn(async () => {}),
      vi.fn(),
      vi.fn()
    );
    same(
      missionCards(chatArea).map((card) => card.dataset.actMission),
      ['mission-b', 'mission-a']
    );
    const discardB = findButton(missionCards(chatArea)[0], 'Discard');
    await discardB.listeners.click[0]();
    same(
      (await listPageActionCheckpoints()).map((entry) => entry.runId),
      ['mission-a']
    );
    // No reload: the remaining mission is re-rendered immediately.
    same(
      missionCards(chatArea).map((card) => card.dataset.actMission),
      ['mission-a']
    );
  });
  it('binds Resume to the clicked mission and refreshes the remaining missions', async () => {
    await seedOlderAndNewerMissions();
    const chatArea = installFakeDocument();
    const onResume = vi.fn(async (mission) => {
      // The background clears the resumed checkpoint before acknowledging.
      await clearPageActionCheckpoint(mission.runId);
    });
    await restoreRunJournal(chatArea, onResume, vi.fn(), vi.fn());
    const resumeB = findButton(missionCards(chatArea)[0], 'Resume task');
    await resumeB.listeners.click[0]();
    expect(onResume).toHaveBeenCalledWith(expect.objectContaining({ runId: 'mission-b' }));
    same(
      missionCards(chatArea).map((card) => card.dataset.actMission),
      ['mission-a']
    );
  });
  it('refuses to discard a mission whose run is still live', async () => {
    await seedOlderAndNewerMissions();
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: vi.fn(async () => ({ success: true, active: true })) },
    });
    await rejectsThrow(discardActMission('mission-b'), /still running/i);
    expect(await getPageActionCheckpoint('mission-b')).not.toBeNull();
  });
  it('discards a mission once its run is no longer live', async () => {
    await seedOlderAndNewerMissions();
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: vi.fn(async () => ({ success: true, active: false })) },
    });
    await discardActMission('mission-b');
    eq(await getPageActionCheckpoint('mission-b'), null);
    expect(await getPageActionCheckpoint('mission-a')).not.toBeNull();
  });
  it('surfaces a destination choice instead of resuming on a guessed page', async () => {
    stubChrome({
      response: {
        success: false,
        requiresDestinationChoice: true,
        missionRunId: 'mission-1',
        reason: 'missing',
        proposedTab: { id: 21, title: 'Open page', url: 'https://open.example/' },
      },
    });
    await rejects(resumeActRun({ runId: 'mission-1' }), {
      destinationChoice: expect.objectContaining({ reason: 'missing' }),
    });
  });
  it('resolves Re-inspect to the exact selected mission, never the latest checkpoint', async () => {
    await seedOlderAndNewerMissions();
    eq(resolveActMissionRunId({ runId: 'mission-a', unverified: true }), 'mission-a');
    eq(resolveActMissionRunId(' mission-a '), 'mission-a');
    eq(resolveActMissionRunId({ checkpointRunId: 'mission-a' }), 'mission-a');
    eq(resolveActMissionRunId(null), '');
    eq(resolveActMissionRunId({ unverified: true }), '');
    // The older mission is selected even though mission-b is the latest record.
    await resolvesMatch(loadSelectedActCheckpoint({ runId: 'mission-a', unverified: true }), {
      runId: 'mission-a',
      instruction: 'Older mission A',
    });
    // Without an established identity, or with a gone mission, selection fails
    // explicitly instead of silently substituting the newest checkpoint.
    await rejectsThrow(
      loadSelectedActCheckpoint({ unverified: true }),
      /can't tell which Act task/i
    );
    await rejectsThrow(loadSelectedActCheckpoint(''), /can't tell which Act task/i);
    await rejectsThrow(
      loadSelectedActCheckpoint({ runId: 'mission-missing' }),
      /mission-missing.*no longer available/i
    );
  });
});
describe('run owner token and channel errors', () => {
  beforeEach(() => {
    clearRunOwnerToken('run-1');
    globalThis.chrome = {
      runtime: { sendMessage: vi.fn() },
      storage: {
        session: { set: vi.fn(() => Promise.resolve()), remove: vi.fn(() => Promise.resolve()) },
      },
    };
  });
  it('keeps the owner token after the background accepts execution', async () => {
    chrome.runtime.sendMessage
      .mockResolvedValueOnce({ runId: 'run-1', ownerToken: 'owner-1', sourceTabId: 7 })
      .mockResolvedValueOnce({ success: true, accepted: true });
    await startRun({ sourceTabId: 7 });
    await executeRun('run-1', [{ role: 'user', content: 'long task' }]);
    same(getRunAuth('run-1', 7), { ownerToken: 'owner-1', sourceTabId: 7 });
  });
  it('adopts an owner token for a run recovered by a fresh panel', () => {
    eq(setRunOwnerToken('run-1', 'owner-reconnected'), true);
    same(getRunAuth('run-1', 7), { ownerToken: 'owner-reconnected', sourceTabId: 7 });
    eq(setRunOwnerToken('', 'owner-reconnected'), false);
    eq(setRunOwnerToken('run-2', ''), false);
  });
  it('keeps owner tokens out of chrome storage', async () => {
    clearRunOwnerToken('run-secret');
    chrome.runtime.sendMessage.mockResolvedValueOnce({
      runId: 'run-secret',
      ownerToken: 'owner-secret-value',
      sourceTabId: 7,
    });
    await startRun({ sourceTabId: 7 });
    expect(JSON.stringify(chrome.storage.session.set.mock.calls)).not.toContain(
      'owner-secret-value'
    );
    same(getRunAuth('run-secret', 7), { ownerToken: 'owner-secret-value', sourceTabId: 7 });
    clearRunOwnerToken('run-secret');
  });
  it('bounds retained owner tokens and keeps the least recently used run reachable', async () => {
    let counter = 0;
    chrome.runtime.sendMessage.mockImplementation(async (message) => {
      if (message?.action !== 'startRun') return { success: true };
      counter += 1;
      return { runId: `cap-${counter}`, ownerToken: `owner-${counter}`, sourceTabId: 7 };
    });
    const total = 200;
    for (let index = 0; index < total; index += 1) await startRun({ sourceTabId: 7 });

    const retained = [];
    for (let index = 1; index <= total; index += 1)
      if (getRunAuth(`cap-${index}`).ownerToken) retained.push(index);
    expect(retained.length).toBeGreaterThan(0);
    expect(retained.length).toBeLessThan(total);
    expect(retained[retained.length - 1]).toBe(total);

    const oldestRetained = retained[0];
    const nextOldest = retained[1];
    expect(getRunAuth(`cap-${oldestRetained}`).ownerToken).toBe(`owner-${oldestRetained}`);

    chrome.runtime.sendMessage.mockImplementation(async (message) => {
      if (message?.action !== 'startRun') return { success: true };
      return { runId: 'cap-extra', ownerToken: 'owner-extra', sourceTabId: 7 };
    });
    await startRun({ sourceTabId: 7 });

    expect(getRunAuth(`cap-${oldestRetained}`).ownerToken).toBe(`owner-${oldestRetained}`);
    expect(getRunAuth(`cap-${nextOldest}`).ownerToken).toBe('');
    expect(getRunAuth('cap-extra').ownerToken).toBe('owner-extra');
  });
  it('clears the owner token when the run ends by abort or pause', async () => {
    setRunOwnerToken('run-abort', 'owner-abort');
    chrome.runtime.sendMessage.mockResolvedValueOnce({ success: true });
    expect(await abortRun('run-abort')).toBe(true);
    expect(getRunAuth('run-abort').ownerToken).toBe('');

    setRunOwnerToken('run-pause', 'owner-pause');
    chrome.runtime.sendMessage.mockResolvedValueOnce({
      success: true,
      checkpointRunId: 'run-pause',
    });
    expect(await pauseActRunForChange('run-pause')).toMatchObject({ success: true });
    expect(getRunAuth('run-pause').ownerToken).toBe('');
  });
  it('refreshes a missing owner token before abort and pause', async () => {
    clearRunOwnerToken('run-abort-missing');
    chrome.runtime.sendMessage
      .mockResolvedValueOnce({ active: true, ownerToken: 'owner-recovered-abort' })
      .mockResolvedValueOnce({ success: true });
    expect(await abortRun('run-abort-missing')).toBe(true);
    expect(chrome.runtime.sendMessage.mock.calls[0][0]).toEqual({
      action: 'getRunJournal',
      runId: 'run-abort-missing',
    });
    expect(chrome.runtime.sendMessage.mock.calls[1][0]).toMatchObject({
      action: 'abortRun',
      ownerToken: 'owner-recovered-abort',
    });

    clearRunOwnerToken('run-pause-missing');
    chrome.runtime.sendMessage
      .mockResolvedValueOnce({ active: true, ownerToken: 'owner-recovered-pause' })
      .mockResolvedValueOnce({ success: true, checkpointRunId: 'run-pause-missing' });
    expect(await pauseActRunForChange('run-pause-missing')).toMatchObject({ success: true });
    expect(chrome.runtime.sendMessage.mock.calls[2][0]).toEqual({
      action: 'getRunJournal',
      runId: 'run-pause-missing',
    });
    expect(chrome.runtime.sendMessage.mock.calls[3][0]).toMatchObject({
      action: 'pauseActRunForChange',
      ownerToken: 'owner-recovered-pause',
    });
  });
  it('clears numeric run ids under their string key', () => {
    setRunOwnerToken(7, 'owner-numeric');
    expect(getRunAuth(7).ownerToken).toBe('owner-numeric');
    expect(getRunAuth('7').ownerToken).toBe('owner-numeric');
    clearRunOwnerToken(7);
    expect(getRunAuth('7').ownerToken).toBe('');
  });
  it('refreshes a missing owner token before a live approval decision', async () => {
    clearRunOwnerToken('run-1');
    chrome.runtime.sendMessage.mockResolvedValueOnce({
      success: true,
      active: true,
      ownerToken: 'owner-recovered',
    });
    eq(await refreshRunOwnerToken('run-1'), true);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      action: 'getRunJournal',
      runId: 'run-1',
    });
    same(getRunAuth('run-1', 7), { ownerToken: 'owner-recovered', sourceTabId: 7 });
  });
  it('translates Chrome transient channel closures into a recoverable message', () => {
    eq(
      friendlyRuntimeErrorMessage(
        new Error(
          'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received'
        )
      ),
      'The page connection was interrupted. Reload the tab and try again.'
    );
  });
});
describe('side-panel run lifecycle reconciliation', () => {
  const ACTIVE_RUN_KEY = 'promptPaulActiveRunV1';
  beforeEach(() => {
    loadingManager.showToast.mockClear();
  });
  afterEach(() => {
    globalThis.document = realDocument;
    delete globalThis.chrome;
  });
  function stubRunChrome({ pointer = null, journalResponse = null, abortResponse = null } = {}) {
    const sessionGet = vi.fn(async () => (pointer ? { [ACTIVE_RUN_KEY]: pointer } : {}));
    const sessionRemove = vi.fn(async () => {});
    const sendMessage = vi.fn(async (message) => {
      if (message?.action === 'abortRun') return abortResponse ?? { success: true };
      if (message?.action === 'getRunJournal') return journalResponse ?? { success: false };
      return { success: false };
    });
    vi.stubGlobal('chrome', {
      storage: { session: { get: sessionGet, remove: sessionRemove } },
      runtime: { sendMessage },
    });
    return { sessionGet, sessionRemove, sendMessage };
  }
  function makeRunControllerChat(overrides = {}) {
    const chatArea = installFakeDocument();
    const refs = {
      chatArea,
      userInput: new RecoveryElement('textarea'),
      sendButton: new RecoveryElement('button'),
      clearButton: new RecoveryElement('button'),
      inputArea: new RecoveryElement('div'),
    };
    let runId = null;
    let contentElement = null;
    let sourceTabId = null;
    const history = [];
    let requireUserFirstHistory = false;
    const streamState = {
      getRunId: () => runId,
      setRunId: (value) => {
        runId = value;
      },
      getCurrentStreamingContentElement: () => contentElement,
      getSourceTabId: () => sourceTabId,
      setSourceTabId: (value) => {
        sourceTabId = value;
      },
      resetRun: vi.fn(() => {
        runId = null;
        contentElement = null;
      }),
      setNextOrchestratorEventSequence: vi.fn(),
      initStreamingElements: vi.fn(),
      getConversationHistory: () => history,
      setRequireUserFirstHistory: vi.fn((required = true) => {
        requireUserFirstHistory = Boolean(required);
      }),
      addMessageToHistory: vi.fn((message) => {
        if (requireUserFirstHistory && message?.role === 'assistant' && history.length === 0)
          return;
        history.push(message);
      }),
    };
    const chatUI = {
      addMessage: vi.fn((sender, message) => {
        const messageDiv = new RecoveryElement('div');
        messageDiv.className = `message ${sender === 'LLM' ? 'llm-message' : 'system-message'}`;
        messageDiv.textContent = `${sender}: ${message}`;
        chatArea.appendChild(messageDiv);
        return { messageDiv, contentElement: messageDiv, uniqueIdString: 'fake' };
      }),
      appendRunTiming: vi.fn(),
    };
    const chat = {
      refs,
      state: { tabId: 7, panelTabId: null },
      streamState,
      chatUI,
      composer: {
        finishDocumentSend: vi.fn(),
        cancelDocumentSend: vi.fn(),
        getActCorrection: vi.fn(() => null),
        clearActCorrection: vi.fn(),
      },
      conversationControls: { refresh: vi.fn() },
      toolsUsedByRun: new Map(),
      actOutcomesByRunId: new Map(),
      lastActOutcome: null,
      settleStreamingBubble: vi.fn(),
      finalizeStreamingBubbleForTerminal: vi.fn(),
      ...overrides,
    };
    return {
      refs,
      streamState,
      history,
      chatUI,
      controller: createRunController(chat),
      setStreamingRun: (id, element = null) => {
        runId = id;
        contentElement = element;
      },
    };
  }
  const expectClearedKey = (calls) => {
    const key = calls[0]?.[0];
    eq(Array.isArray(key) ? key.join() : key, ACTIVE_RUN_KEY);
  };
  it('clears the session active-run pointer only when it matches the expected run', async () => {
    for (const { pointer, expected, clears } of [
      { pointer: { runId: 'run-1' }, expected: 'run-1', clears: true },
      { pointer: { runId: '42' }, expected: 42, clears: true },
      { pointer: { runId: 'run-2' }, expected: 'run-1', clears: false },
      { pointer: null, expected: 'run-1', clears: false },
      { pointer: { runId: 'run-2' }, expected: undefined, clears: true },
      { pointer: { runId: 'run-2' }, expected: null, clears: true },
    ]) {
      const { sessionRemove } = stubRunChrome({ pointer });
      await clearActiveRun(expected);
      eq(sessionRemove.mock.calls.length, clears ? 1 : 0);
      if (clears) expectClearedKey(sessionRemove.mock.calls);
    }
  });
  it('refuses a new run while the journal is active and renders the recovery notice', async () => {
    stubRunChrome({
      pointer: { runId: 'run-held', sourceTabId: 7 },
      journalResponse: {
        success: true,
        active: true,
        ownerToken: 'owner-1',
        journal: { runId: 'run-held', status: 'running', objective: 'Held task', events: [] },
      },
    });
    const { refs, controller } = makeRunControllerChat();
    const run = vi.fn(async () => 'never started');
    same(await controller.runWithResponseGuard(run), { started: false });
    eq(run.mock.calls.length, 0);
    expect(refs.chatArea.querySelector('[data-run-recovery]')).toBeTruthy();
    expect(loadingManager.showToast).toHaveBeenCalledWith(expect.any(String), 'warning');
    eq(controller.isResponseBusy(), false);
  });
  it('starts a run when no active recovery blocks it', async () => {
    for (const stub of [
      () => stubRunChrome(),
      () => {
        const chromeStub = stubRunChrome();
        chromeStub.sessionGet.mockRejectedValueOnce(new Error('storage unavailable'));
        return chromeStub;
      },
    ]) {
      stub();
      const { controller } = makeRunControllerChat();
      same(await controller.runWithResponseGuard(async () => 42), { started: true, value: 42 });
    }
  });
  it('restores a terminal journal from fresh state and clears its pointer', async () => {
    const { sessionRemove } = stubRunChrome({
      pointer: { runId: 'run-terminal', sourceTabId: 9 },
      journalResponse: {
        success: true,
        active: false,
        journal: {
          runId: 'run-terminal',
          status: 'complete',
          terminal: true,
          objective: 'Recovered task prompt',
          events: [{ type: 'complete', content: 'Recovered final answer', timing: null }],
        },
      },
    });
    const { refs, controller, chatUI, streamState, history } = makeRunControllerChat();
    const staleRecovery = {
      pointer: { runId: 'run-stale', sourceTabId: 7 },
      journal: { runId: 'run-stale', status: 'running', objective: 'Stale task', events: [] },
      active: true,
      ownerToken: 'owner-stale',
    };
    same(await controller.watchActiveRun(staleRecovery), { status: 'restored_terminal' });
    expect(chatUI.addMessage).toHaveBeenCalledWith(
      'LLM',
      expect.stringContaining('Recovered final answer')
    );
    expect(textOf(refs.chatArea)).toContain('Recovered final answer');
    expect(streamState.addMessageToHistory).toHaveBeenNthCalledWith(1, {
      role: 'user',
      content: 'Recovered task prompt',
    });
    expect(streamState.addMessageToHistory).toHaveBeenNthCalledWith(2, {
      role: 'assistant',
      content: 'Recovered final answer',
    });
    same(history, [
      { role: 'user', content: 'Recovered task prompt' },
      { role: 'assistant', content: 'Recovered final answer' },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    eq(sessionRemove.mock.calls.length, 1);
    expectClearedKey(sessionRemove.mock.calls);
  });
  it('never restores an assistant-first history when the terminal journal has no objective', async () => {
    stubRunChrome({
      pointer: { runId: 'run-terminal', sourceTabId: 9 },
      journalResponse: {
        success: true,
        active: false,
        journal: {
          runId: 'run-terminal',
          status: 'complete',
          terminal: true,
          objective: '',
          events: [{ type: 'complete', content: 'Recovered final answer' }],
        },
      },
    });
    const { controller, chatUI, streamState, history } = makeRunControllerChat();
    same(
      await controller.watchActiveRun({
        pointer: { runId: 'run-stale' },
        journal: { runId: 'run-stale', status: 'running', events: [] },
        active: true,
        ownerToken: 'owner-stale',
      }),
      { status: 'restored_terminal' }
    );
    expect(chatUI.addMessage).toHaveBeenCalledWith(
      'LLM',
      expect.stringContaining('Recovered final answer')
    );
    eq(streamState.addMessageToHistory.mock.calls.length, 0);
    same(history, []);
  });
  it('does not duplicate the user prompt when reconnecting inside an existing conversation', async () => {
    stubRunChrome({
      pointer: { runId: 'run-terminal' },
      journalResponse: {
        success: true,
        active: false,
        journal: {
          runId: 'run-terminal',
          status: 'complete',
          terminal: true,
          objective: 'Recovered task prompt',
          events: [{ type: 'complete', content: 'Recovered final answer' }],
        },
      },
    });
    const { controller, streamState, history } = makeRunControllerChat();
    history.push(
      { role: 'user', content: 'Earlier prompt' },
      { role: 'assistant', content: 'Earlier answer' }
    );
    await controller.watchActiveRun({
      pointer: { runId: 'run-stale' },
      journal: { runId: 'run-stale', status: 'running', events: [] },
      active: true,
      ownerToken: 'owner-stale',
    });
    expect(streamState.addMessageToHistory).toHaveBeenCalledTimes(1);
    expect(streamState.addMessageToHistory).toHaveBeenCalledWith({
      role: 'assistant',
      content: 'Recovered final answer',
    });
    same(history, [
      { role: 'user', content: 'Earlier prompt' },
      { role: 'assistant', content: 'Earlier answer' },
      { role: 'assistant', content: 'Recovered final answer' },
    ]);
  });
  it('seeds the live run objective into empty history before its eventual assistant reply', async () => {
    stubRunChrome({
      pointer: { runId: 'run-live', sourceTabId: 9 },
      journalResponse: {
        success: true,
        active: true,
        ownerToken: 'owner-1',
        journal: {
          runId: 'run-live',
          status: 'running',
          objective: 'Live task prompt',
          events: [],
        },
      },
    });
    const { controller, streamState, history } = makeRunControllerChat();
    same(
      await controller.watchActiveRun({
        pointer: { runId: 'run-live' },
        journal: { runId: 'run-live', status: 'running', events: [] },
        active: true,
        ownerToken: 'owner-1',
      }),
      { status: 'watching' }
    );
    expect(streamState.addMessageToHistory).toHaveBeenCalledTimes(1);
    expect(streamState.addMessageToHistory).toHaveBeenCalledWith({
      role: 'user',
      content: 'Live task prompt',
    });
    streamState.addMessageToHistory({ role: 'assistant', content: 'Live answer' });
    same(history, [
      { role: 'user', content: 'Live task prompt' },
      { role: 'assistant', content: 'Live answer' },
    ]);
  });
  it('never lets an adopted live run with no objective create assistant-first history', async () => {
    stubRunChrome({
      pointer: { runId: 'run-live' },
      journalResponse: {
        success: true,
        active: true,
        ownerToken: 'owner-1',
        journal: { runId: 'run-live', status: 'running', objective: '', events: [] },
      },
    });
    const { controller, streamState, history } = makeRunControllerChat();
    same(
      await controller.watchActiveRun({
        pointer: { runId: 'run-live' },
        journal: { runId: 'run-live', status: 'running', events: [] },
        active: true,
        ownerToken: 'owner-1',
      }),
      { status: 'watching' }
    );
    eq(streamState.addMessageToHistory.mock.calls.length, 0);
    expect(streamState.setRequireUserFirstHistory).toHaveBeenCalledWith(true);
    streamState.addMessageToHistory({ role: 'assistant', content: 'Orphan reply' });
    same(history, []);
    streamState.addMessageToHistory({ role: 'user', content: 'Next question' });
    streamState.addMessageToHistory({ role: 'assistant', content: 'Next answer' });
    same(history, [
      { role: 'user', content: 'Next question' },
      { role: 'assistant', content: 'Next answer' },
    ]);
  });
  it('does not reseed user history when a live run reconnects inside the same panel session', async () => {
    stubRunChrome({
      pointer: { runId: 'run-live' },
      journalResponse: {
        success: true,
        active: true,
        ownerToken: 'owner-1',
        journal: { runId: 'run-live', status: 'running', objective: 'Live task', events: [] },
      },
    });
    const { controller, streamState, history } = makeRunControllerChat();
    history.push({ role: 'user', content: 'Same session prompt' });
    await controller.watchActiveRun({
      pointer: { runId: 'run-live' },
      journal: { runId: 'run-live', status: 'running', events: [] },
      active: true,
      ownerToken: 'owner-1',
    });
    eq(streamState.addMessageToHistory.mock.calls.length, 0);
    same(history, [{ role: 'user', content: 'Same session prompt' }]);
  });
  it('skips journal-replayed request cards whose IDs were already resolved', async () => {
    const events = [
      {
        type: 'page_action_confirmation',
        confirmationId: 'confirm-1',
        action: 'page_click',
        risk: 'high',
      },
      { type: 'page_action_confirmation_resolved', confirmationId: 'confirm-1', state: 'resolved' },
      { type: 'page_action_confirmation', confirmationId: 'confirm-2', action: 'page_click' },
      { type: 'page_action_decision', confirmationId: 'confirm-2', approved: true },
      { type: 'page_user_input_request', requestId: 'input-1', question: 'Which one?' },
      { type: 'page_user_input_resolved', requestId: 'input-1', state: 'resolved' },
      { type: 'page_manual_intervention_request', requestId: 'manual-1', question: 'Finish it' },
      { type: 'page_manual_intervention_resumed', requestId: 'manual-1', state: 'resumed' },
      { type: 'hermes_approval_required', approvalId: 'approval-1', summary: 'Run tool' },
      { type: 'hermes_approval_updated', approvalId: 'approval-1', choice: 'once' },
    ];
    stubRunChrome({
      pointer: { runId: 'run-live' },
      journalResponse: {
        success: true,
        active: true,
        ownerToken: 'owner-1',
        journal: { runId: 'run-live', status: 'running', objective: 'Check cards', events },
      },
    });
    const { refs, controller } = makeRunControllerChat();
    same(
      await controller.watchActiveRun({
        pointer: { runId: 'run-live' },
        journal: { runId: 'run-live', status: 'running', objective: 'Check cards', events },
        active: true,
        ownerToken: 'owner-1',
      }),
      { status: 'watching' }
    );
    const requestCards = refs.chatArea.children.filter(
      (child) =>
        child.dataset?.pageActionConfirmation ||
        child.dataset?.pageUserInput ||
        child.dataset?.pageManualIntervention ||
        child.dataset?.hermesApproval
    );
    eq(requestCards.length, 0);
  });
  it('still renders unresolved request cards during journal replay', async () => {
    const events = [
      {
        type: 'page_action_confirmation',
        confirmationId: 'confirm-1',
        action: 'page_click',
        risk: 'high',
      },
      { type: 'page_manual_intervention_request', requestId: 'manual-1', question: 'Finish it' },
      { type: 'hermes_approval_required', approvalId: 'approval-1', summary: 'Run tool' },
    ];
    stubRunChrome({
      pointer: { runId: 'run-live' },
      journalResponse: {
        success: true,
        active: true,
        ownerToken: 'owner-1',
        journal: { runId: 'run-live', status: 'running', objective: 'Check cards', events },
      },
    });
    const { refs, controller } = makeRunControllerChat();
    await controller.watchActiveRun({
      pointer: { runId: 'run-live' },
      journal: { runId: 'run-live', status: 'running', objective: 'Check cards', events },
      active: true,
      ownerToken: 'owner-1',
    });
    const requestCards = refs.chatArea.children.filter(
      (child) =>
        child.dataset?.pageActionConfirmation ||
        child.dataset?.pageManualIntervention ||
        child.dataset?.hermesApproval
    );
    eq(requestCards.length, 3);
    same(
      requestCards.map(
        (card) =>
          card.dataset.pageActionConfirmation ||
          card.dataset.pageManualIntervention ||
          card.dataset.hermesApproval
      ),
      ['confirm-1', 'manual-1', 'approval-1']
    );
  });
  it('treats an inactive or missing fresh journal as stale without attaching a bubble', async () => {
    for (const { pointer, journalResponse } of [
      {
        pointer: { runId: 'run-stale' },
        journalResponse: {
          success: true,
          active: false,
          journal: { runId: 'run-stale', status: 'complete', events: [] },
        },
      },
      {
        pointer: { runId: 'run-gone' },
        journalResponse: { success: false, error: 'Worker restarted' },
      },
    ]) {
      const { sessionRemove } = stubRunChrome({ pointer, journalResponse });
      const { controller, chatUI, streamState } = makeRunControllerChat();
      const staleRecovery = {
        pointer: { runId: pointer.runId },
        journal: { runId: pointer.runId, status: 'running', objective: 'Stale task', events: [] },
        active: true,
        ownerToken: 'owner-stale',
      };
      same(await controller.watchActiveRun(staleRecovery), { status: 'stale' });
      eq(chatUI.addMessage.mock.calls.length, 0);
      eq(streamState.getRunId(), null);
      expect(loadingManager.showToast).toHaveBeenCalledWith(expect.any(String), 'warning');
      await new Promise((resolve) => setTimeout(resolve, 0));
      eq(sessionRemove.mock.calls.length, 1);
      expectClearedKey(sessionRemove.mock.calls);
    }
  });
  it('removes the recovery card when Watch run settles a terminal or stale run', async () => {
    for (const { pointer, journalResponse, restores } of [
      {
        pointer: { runId: 'run-terminal' },
        journalResponse: {
          success: true,
          active: false,
          journal: {
            runId: 'run-terminal',
            status: 'complete',
            terminal: true,
            events: [{ type: 'complete', content: 'Recovered final answer' }],
          },
        },
        restores: true,
      },
      {
        pointer: { runId: 'run-stale' },
        journalResponse: { success: false, error: 'Worker restarted' },
        restores: false,
      },
    ]) {
      stubRunChrome({ pointer, journalResponse });
      const { refs, controller, chatUI } = makeRunControllerChat();
      const staleRecovery = {
        pointer: { runId: pointer.runId },
        journal: { runId: pointer.runId, status: 'running', objective: 'Stale task', events: [] },
        active: true,
        ownerToken: 'owner-stale',
      };
      const card = renderRunRecoveryNotice(
        refs.chatArea,
        staleRecovery,
        vi.fn(),
        controller.watchActiveRun,
        vi.fn()
      );
      const watch = findButton(card, 'Watch run');
      expect(watch).toBeTruthy();
      eq(chatUI.addMessage.mock.calls.length, 0);
      await watch.listeners.click[0]();
      eq(refs.chatArea.querySelector('[data-run-recovery]'), null);
      eq(chatUI.addMessage.mock.calls.length, restores ? 1 : 0);
      if (restores)
        expect(chatUI.addMessage).toHaveBeenCalledWith(
          'LLM',
          expect.stringContaining('Recovered final answer')
        );
    }
  });
  it('reconciles controls when the background rejects an abort', async () => {
    for (const contentElement of [new RecoveryElement('div'), null]) {
      const { sessionRemove } = stubRunChrome({
        pointer: { runId: 'run-stranded' },
        abortResponse: { success: false, error: 'Run abort is not authorized.' },
        journalResponse: {
          success: true,
          active: false,
          journal: { runId: 'run-stranded', events: [] },
        },
      });
      const { refs, streamState, controller, setStreamingRun } = makeRunControllerChat();
      refs.userInput.disabled = true;
      refs.sendButton.disabled = true;
      refs.inputArea.setAttribute('data-run-state', 'streaming');
      setStreamingRun('run-stranded', contentElement);
      await controller.stopApiRequest();
      eq(refs.userInput.disabled, false);
      eq(refs.sendButton.disabled, false);
      expect(refs.inputArea.dataset.runState).not.toBe('stopping');
      eq(streamState.getRunId(), null);
      await new Promise((resolve) => setTimeout(resolve, 0));
      eq(sessionRemove.mock.calls.length, 1);
      expectClearedKey(sessionRemove.mock.calls);
    }
  });
  it('does not wipe another active run pointer on pre-start handleRunFailure', async () => {
    const { sessionRemove } = stubRunChrome({ pointer: { runId: 'run-other-active' } });
    const { controller } = makeRunControllerChat();
    controller.handleRunFailure(new Error('Configuration is incomplete.'), 'makeApiCall');
    await new Promise((resolve) => setTimeout(resolve, 0));
    eq(sessionRemove.mock.calls.length, 0);
  });
  it('keeps controls attached when abort fails on a still-active run', async () => {
    const { sessionRemove } = stubRunChrome({
      pointer: { runId: 'run-still-active' },
      abortResponse: { success: false, error: 'Transient failure' },
      journalResponse: {
        success: true,
        active: true,
        ownerToken: 'owner-refreshed',
        journal: { runId: 'run-still-active', status: 'running', events: [] },
      },
    });
    const { refs, streamState, controller, setStreamingRun } = makeRunControllerChat();
    refs.userInput.disabled = true;
    refs.sendButton.disabled = true;
    refs.inputArea.setAttribute('data-run-state', 'streaming');
    setStreamingRun('run-still-active', new RecoveryElement('div'));
    await controller.stopApiRequest();
    eq(refs.userInput.disabled, true);
    eq(refs.inputArea.dataset.runState, 'streaming');
    eq(streamState.getRunId(), 'run-still-active');
    await new Promise((resolve) => setTimeout(resolve, 0));
    eq(sessionRemove.mock.calls.length, 0);
    expect(loadingManager.showToast).toHaveBeenCalledWith(expect.any(String), 'warning');
  });
});
