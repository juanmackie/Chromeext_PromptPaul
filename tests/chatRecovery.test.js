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
const {
  startRun,
  executeRun,
  getRunAuth,
  refreshRunOwnerToken,
  setRunOwnerToken,
  clearRunOwnerToken,
  resumeActRun,
} = await import('../src/chat/ChatAPI.js');
const { friendlyRuntimeErrorMessage } = await import('../src/utils/runtimeErrors.js');
const eq = (actual, expected) => expect(actual).toBe(expected);
const same = (actual, expected) => expect(actual).toEqual(expected);
const matches = (actual, expected) => expect(actual).toMatchObject(expected);
const rejects = (promise, expected) => expect(promise).rejects.toMatchObject(expected);
const rejectsThrow = (promise, pattern) => expect(promise).rejects.toThrow(pattern);
const resolvesSame = (promise, expected) => expect(promise).resolves.toEqual(expected);
const resolvesMatch = (promise, expected) => expect(promise).resolves.toMatchObject(expected);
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
  class RecoveryElement extends DomElement {
    constructor(tag) {
      super(tag);
      this.className = '';
      this.dataset = {};
      this.parent = null;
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
  const installFakeDocument = () => {
    globalThis.document = { createElement: (tag) => new RecoveryElement(tag) };
    return new RecoveryElement('div');
  };
  const missionCards = (chatArea) => chatArea.querySelectorAll('[data-act-mission]');
  const textOf = (node) => node.text();
  function findButton(card, label) {
    if (card.textContent === label && card.listeners?.click?.[0]) return card;
    for (const child of card.children || []) {
      const found = findButton(child, label);
      if (found) return found;
    }
    return null;
  }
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
