/**
 * @fileoverview Run recovery for stranded or unverified chat work.
 * @module chatRecovery.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  shouldGateActRetry,
  selectActRecoveryOutcome,
  inspectRunLiveness,
} from '../src/chat/ChatRunRecovery.js';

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
      { hasCheckpoint: true, verified: true },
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

    expect(selectActRecoveryOutcome({ hasCheckpoint: true }).recoveryAction).toBe(
      'fresh-inspection'
    );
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
