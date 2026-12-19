/**
 * @fileoverview Run recovery for stranded or unverified chat work.
 * @module chatRecovery.test
 */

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

vi.mock('../loadingManager.js', () => ({
  loadingManager: {
    showToast: vi.fn(),
  },
}));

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

afterEach(() => {
  vi.unstubAllGlobals();
  delete globalThis.chrome;
});

function stubChrome({ response, sendError } = {}) {
  const sendMessage = vi.fn(async () => {
    if (sendError) throw sendError;
    return response;
  });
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
      expect(shouldGateActRetry(outcome)).toBe(true);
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
      expect(shouldGateActRetry(outcome)).toBe(false);
    }
  });
});

describe('Act recovery outcome selection', () => {
  it('maps active and waiting runs onto existing controls', () => {
    expect(selectActRecoveryOutcome({ status: 'running', active: true }).recoveryAction).toBe(
      'watch'
    );
    expect(selectActRecoveryOutcome({ waiting: 'manual' }).recoveryAction).toBe('resume');
    expect(selectActRecoveryOutcome({ status: 'running', waiting: 'approval' })).toMatchObject({
      recoveryAction: 'approve',
      gated: false,
    });
    expect(selectActRecoveryOutcome({ waiting: 'answer' }).recoveryAction).toBe('answer');
  });

  it('allows a plain retry only when nothing was changed on the page', () => {
    expect(selectActRecoveryOutcome({ status: 'error' })).toMatchObject({
      recoveryAction: 'retry',
      gated: false,
      hasVerifiedWork: false,
    });
    expect(selectActRecoveryOutcome({ status: 'stopped', remainingSteps: 3 })).toMatchObject({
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
    expect(unverified).toMatchObject({ recoveryAction: 'fresh-inspection', gated: true });
    expect(unverified.unresolved).toContain('unverified-mutation');

    expect(selectActRecoveryOutcome({ status: 'paused' }).recoveryAction).not.toBe(
      'fresh-inspection'
    );
    expect(selectActRecoveryOutcome({ status: 'paused', unverified: true })).toMatchObject({
      recoveryAction: 'fresh-inspection',
      gated: true,
    });
    expect(selectActRecoveryOutcome({ status: 'error', blockedSteps: 2 }).recoveryAction).toBe(
      'fresh-inspection'
    );

    const mutation = selectActRecoveryOutcome({
      status: 'complete',
      unverified: true,
      completedSteps: 2,
    });
    expect(mutation.hasVerifiedWork).toBe(true);
    expect(mutation.recoveryAction).not.toBe('retry');
    expect(mutation.recoveryAction).not.toBe('retry-or-continue');
  });

  it('reports finished only when no unresolved work remains', () => {
    expect(selectActRecoveryOutcome({ status: 'complete', taskComplete: true })).toMatchObject({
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
      expect(selectActRecoveryOutcome({ status, remainingSteps: 2 }).recoveryAction).toBe('watch');
    }
    expect(selectActRecoveryOutcome({ status: 'executing_tool' }).recoveryAction).toBe('watch');
    for (const status of ['complete', 'error', 'aborted', 'stopped']) {
      expect(selectActRecoveryOutcome({ status, remainingSteps: 2 }).recoveryAction).toBe(
        'retry-or-continue'
      );
    }
  });
});

describe('run liveness inspection', () => {
  it('reports active and inactive ownership with the persisted journal', async () => {
    const journal = { runId: 'run-1', events: [] };
    stubChrome({ response: { success: true, active: true, journal } });
    await expect(inspectRunLiveness('run-1')).resolves.toEqual({ state: 'active', journal });

    const { sendMessage } = stubChrome({
      response: { success: true, active: false, journal: null },
    });
    await expect(inspectRunLiveness('older-run')).resolves.toEqual({
      state: 'inactive',
      journal: null,
    });
    // The exact run id is asked for, never just the session pointer.
    expect(sendMessage).toHaveBeenCalledWith({ action: 'getRunJournal', runId: 'older-run' });
  });

  it('never clears state when messaging cannot answer', async () => {
    expect(await inspectRunLiveness('')).toEqual({ state: 'unknown', journal: null });

    stubChrome({ sendError: new Error('worker unavailable') });
    await expect(inspectRunLiveness('run-1')).resolves.toEqual({ state: 'unknown', journal: null });

    stubChrome({ response: { success: false, error: 'not an extension page' } });
    await expect(inspectRunLiveness('run-1')).resolves.toEqual({ state: 'unknown', journal: null });
  });
});

describe('Act mission inbox and exact recovery identity', () => {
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
      planner: {
        active: true,
        subGoals: [{ description: 'Finish step', status: 'pending' }],
      },
    });
  }

  async function seedOlderAndNewerMissions() {
    delete globalThis.chrome;
    resetPageActionCheckpointsForTests();
    const now = Date.now();
    await seedMission('mission-a', now - 60_000, 'Older mission A');
    await seedMission('mission-b', now - 1_000, 'Newer mission B');
  }

  function makeFakeElement(tagName = 'div') {
    const element = {
      tagName: tagName.toUpperCase(),
      className: '',
      dataset: {},
      children: [],
      listeners: {},
      attributes: {},
      parent: null,
      textContent: '',
      disabled: false,
      setAttribute(name, value) {
        this.attributes[name] = value;
      },
      appendChild(child) {
        child.parent = this;
        this.children.push(child);
        return child;
      },
      append(...children) {
        children.forEach((child) => this.appendChild(child));
      },
      addEventListener(type, listener) {
        (this.listeners[type] ||= []).push(listener);
      },
      remove() {
        if (!this.parent) return;
        const index = this.parent.children.indexOf(this);
        if (index >= 0) this.parent.children.splice(index, 1);
        this.parent = null;
      },
      querySelectorAll(selector) {
        const matches = (node) => {
          if (selector === '[data-act-mission]') return node.dataset?.actMission !== undefined;
          if (selector === '[data-run-recovery]') return node.dataset?.runRecovery !== undefined;
          return false;
        };
        const found = [];
        const visit = (node) => {
          for (const child of node.children || []) {
            if (matches(child)) found.push(child);
            visit(child);
          }
        };
        visit(this);
        return found;
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      },
    };
    return element;
  }

  function installFakeDocument() {
    globalThis.document = { createElement: (tag) => makeFakeElement(tag) };
    return makeFakeElement('div');
  }

  function missionCards(chatArea) {
    return chatArea.querySelectorAll('[data-act-mission]');
  }

  function findButton(card, label) {
    const visit = (node) => {
      if (node.textContent === label && node.listeners?.click?.[0]) return node;
      for (const child of node.children || []) {
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    return visit(card);
  }

  function textOf(node) {
    return [node.textContent || '', ...(node.children || []).map(textOf)].join(' ');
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
    expect(recovery.checkpoints.map((entry) => entry.runId)).toEqual(['mission-b', 'mission-a']);
    expect(recovery.checkpoint.runId).toBe('mission-b');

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
    expect(withActive.checkpoints.map((entry) => entry.runId)).toEqual(['mission-a']);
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
    expect(missionCards(chatArea).map((card) => card.dataset.actMission)).toEqual([
      'mission-b',
      'mission-a',
    ]);

    const discardB = findButton(missionCards(chatArea)[0], 'Discard');
    await discardB.listeners.click[0]();

    expect((await listPageActionCheckpoints()).map((entry) => entry.runId)).toEqual(['mission-a']);
    // No reload: the remaining mission is re-rendered immediately.
    expect(missionCards(chatArea).map((card) => card.dataset.actMission)).toEqual(['mission-a']);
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
    expect(missionCards(chatArea).map((card) => card.dataset.actMission)).toEqual(['mission-a']);
  });

  it('refuses to discard a mission whose run is still live', async () => {
    await seedOlderAndNewerMissions();
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: vi.fn(async () => ({ success: true, active: true })) },
    });

    await expect(discardActMission('mission-b')).rejects.toThrow(/still running/i);
    expect(await getPageActionCheckpoint('mission-b')).not.toBeNull();
  });

  it('discards a mission once its run is no longer live', async () => {
    await seedOlderAndNewerMissions();
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: vi.fn(async () => ({ success: true, active: false })) },
    });

    await discardActMission('mission-b');
    expect(await getPageActionCheckpoint('mission-b')).toBeNull();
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

    await expect(resumeActRun({ runId: 'mission-1' })).rejects.toMatchObject({
      destinationChoice: expect.objectContaining({ reason: 'missing' }),
    });
  });

  it('resolves Re-inspect to the exact selected mission, never the latest checkpoint', async () => {
    await seedOlderAndNewerMissions();

    expect(resolveActMissionRunId({ runId: 'mission-a', unverified: true })).toBe('mission-a');
    expect(resolveActMissionRunId(' mission-a ')).toBe('mission-a');
    expect(resolveActMissionRunId({ checkpointRunId: 'mission-a' })).toBe('mission-a');
    expect(resolveActMissionRunId(null)).toBe('');
    expect(resolveActMissionRunId({ unverified: true })).toBe('');

    // The older mission is selected even though mission-b is the latest record.
    await expect(
      loadSelectedActCheckpoint({ runId: 'mission-a', unverified: true })
    ).resolves.toMatchObject({ runId: 'mission-a', instruction: 'Older mission A' });

    // Without an established identity, or with a gone mission, selection fails
    // explicitly instead of silently substituting the newest checkpoint.
    await expect(loadSelectedActCheckpoint({ unverified: true })).rejects.toThrow(
      /can't tell which Act task/i
    );
    await expect(loadSelectedActCheckpoint('')).rejects.toThrow(/can't tell which Act task/i);
    await expect(loadSelectedActCheckpoint({ runId: 'mission-missing' })).rejects.toThrow(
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
        session: {
          set: vi.fn(() => Promise.resolve()),
          remove: vi.fn(() => Promise.resolve()),
        },
      },
    };
  });

  it('keeps the owner token after the background accepts execution', async () => {
    chrome.runtime.sendMessage
      .mockResolvedValueOnce({ runId: 'run-1', ownerToken: 'owner-1', sourceTabId: 7 })
      .mockResolvedValueOnce({ success: true, accepted: true });

    await startRun({ sourceTabId: 7 });
    await executeRun('run-1', [{ role: 'user', content: 'long task' }]);

    expect(getRunAuth('run-1', 7)).toEqual({ ownerToken: 'owner-1', sourceTabId: 7 });
  });

  it('adopts an owner token for a run recovered by a fresh panel', () => {
    expect(setRunOwnerToken('run-1', 'owner-reconnected')).toBe(true);
    expect(getRunAuth('run-1', 7)).toEqual({ ownerToken: 'owner-reconnected', sourceTabId: 7 });
    expect(setRunOwnerToken('', 'owner-reconnected')).toBe(false);
    expect(setRunOwnerToken('run-2', '')).toBe(false);
  });

  it('refreshes a missing owner token before a live approval decision', async () => {
    clearRunOwnerToken('run-1');
    chrome.runtime.sendMessage.mockResolvedValueOnce({
      success: true,
      active: true,
      ownerToken: 'owner-recovered',
    });
    await expect(refreshRunOwnerToken('run-1')).resolves.toBe(true);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      action: 'getRunJournal',
      runId: 'run-1',
    });
    expect(getRunAuth('run-1', 7)).toEqual({ ownerToken: 'owner-recovered', sourceTabId: 7 });
  });

  it('translates Chrome transient channel closures into a recoverable message', () => {
    expect(
      friendlyRuntimeErrorMessage(
        new Error(
          'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received'
        )
      )
    ).toBe('The page connection was interrupted. Reload the tab and try again.');
  });
});
