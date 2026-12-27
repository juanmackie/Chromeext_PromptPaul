import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  actRunConfig,
  createTestOrchestrator,
  hasEvent,
  makePageSnapshot,
  startActRun,
  waitForEvent,
} from './helpers/runOrchestrator.js';
import {
  getPageActionCheckpoint,
  resetPageActionCheckpointsForTests,
} from '../src/utils/pageActionCheckpoint.js';
import { deriveActOutcome, recordActOutcomeResult } from '../src/act/ActOutcome.js';
import { eq } from './helpers/assertions.js';
const MANUAL = 'page_manual_intervention_request';
afterEach(() => {
  vi.useRealTimers();
  resetPageActionCheckpointsForTests();
  delete globalThis.chrome;
});
const makeExecutor = () => async (_tabId, actionName) => {
  if (actionName === 'clearPageActionSession') return { success: true };
  return { success: true, snapshot: makePageSnapshot() };
};
async function finishRun(orch, events, runId) {
  vi.useRealTimers();
  orch._terminateRun(runId, { type: 'complete' });
  await waitForEvent(events, 'complete');
  return getPageActionCheckpoint(runId);
}
describe('walk-away Act mission parking', () => {
  it('keeps a parked mission even when the derived outcome would otherwise finish done', () => {
    const orch = createTestOrchestrator();
    const finished = {
      sourceTabId: 7,
      pageActions: {
        enabled: true,
        parkedForUser: true,
        planner: { active: true, completedAt: Date.now(), subGoals: [] },
        actOutcome: { status: 'done', reason: null },
        lastActionReceipt: { disposition: 'delivered_verified' },
      },
    };
    eq(orch._shouldKeepActMission(finished), true);
    eq(
      orch._shouldKeepActMission({
        ...finished,
        pageActions: { ...finished.pageActions, parkedForUser: false },
      }),
      false
    );
    eq(
      orch._shouldKeepActMission({
        ...finished,
        pageActions: { ...finished.pageActions, errand: true, targetTabId: null },
      }),
      false
    );
  });
  it('parks a timed-out manual-intervention pause into a resumable checkpoint', async () => {
    vi.useFakeTimers();
    const { orch, events, runId, run, call } = await startActRun(
      { pageActionExecutor: makeExecutor(), pageActionPolicyProvider: async () => true },
      actRunConfig('Complete the form')
    );
    await call('state', 'page_get_state', {});
    const pending = call('pause', 'page_pause_for_user', {
      question: 'Complete the verification step in the visible tab, then resume.',
    });
    await vi.advanceTimersByTimeAsync(0);
    eq(hasEvent(events, MANUAL), true);
    eq(Boolean(run.pageActions.pendingManualIntervention), true);
    await vi.advanceTimersByTimeAsync(300_000);
    const result = await pending;
    eq(result.result.error, 'PAGE_MANUAL_INTERVENTION_TIMEOUT');
    eq(run.pageActions.parkedForUser, true);
    eq(run.pageActions.lastBlockReason, 'needs_confirmation');
    eq(orch._shouldKeepActMission(run), true);
    const saved = await finishRun(orch, events, runId);
    expect(saved).toMatchObject({
      runId,
      status: 'paused',
      outcome: { status: 'blocked', reason: 'needs_confirmation' },
    });
  });
  it('parks a timed-out user-input request as an ambiguous mission', async () => {
    vi.useFakeTimers();
    const { orch, events, runId, run, call } = await startActRun(
      { pageActionExecutor: makeExecutor(), pageActionPolicyProvider: async () => true },
      actRunConfig('Choose an option')
    );
    const pending = call('ask', 'page_request_user_input', {
      question: 'Which option should I choose?',
      options: ['First', 'Second'],
    });
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await pending;
    eq(result.result.error, 'PAGE_USER_INPUT_TIMEOUT');
    eq(run.pageActions.parkedForUser, true);
    eq(run.pageActions.lastBlockReason, 'ambiguous');
    eq(orch._shouldKeepActMission(run), true);
    const saved = await finishRun(orch, events, runId);
    expect(saved).toMatchObject({
      runId,
      status: 'paused',
      outcome: { status: 'failed', reason: 'ambiguous' },
    });
  });
  it('parks a timed-out confirmation wait as a mission that needs confirmation', async () => {
    vi.useFakeTimers();
    const { orch, events, runId, run, call } = await startActRun(
      { pageActionExecutor: makeExecutor(), pageActionPolicyProvider: async () => true },
      actRunConfig('Click the button', {
        pageActionsStrictMode: true,
        pageActionConfirmationTimeoutMs: 1_000,
      })
    );
    await call('state', 'page_get_state', {});
    const pending = call('click', 'page_click', { snapshotId: 'page-snap-1', index: 1 });
    await vi.advanceTimersByTimeAsync(1_001);
    const result = await pending;
    eq(result.result.error, 'PAGE_ACTION_DENIED');
    eq(run.pageActions.parkedForUser, true);
    eq(run.pageActions.confirmationTimedOut, true);
    eq(run.pageActions.lastDecisionOutcome, 'needs_confirmation');
    eq(orch._shouldKeepActMission(run), true);
    const saved = await finishRun(orch, events, runId);
    expect(saved).toMatchObject({
      runId,
      status: 'paused',
      outcome: { status: 'blocked', reason: 'needs_confirmation' },
    });
  });
  it('keeps a parked reason and outcome after later observations', () => {
    const pageActions = { enabled: true, parkedForUser: true, lastBlockReason: 'sign_in_required' };
    recordActOutcomeResult(pageActions, { snapshot: { snapshotId: 'fresh' } });
    eq(pageActions.lastBlockReason, 'sign_in_required');
    expect(deriveActOutcome({ pageActions }, 'complete')).toEqual({
      status: 'blocked',
      reason: 'sign_in_required',
    });
  });
  it('clears the parked flag when the user answers the wait', async () => {
    vi.useFakeTimers();
    const { orch, events, runId, run, call } = await startActRun(
      { pageActionExecutor: makeExecutor(), pageActionPolicyProvider: async () => true },
      actRunConfig('Choose an option')
    );
    const pending = call('ask', 'page_request_user_input', {
      question: 'Which option should I choose?',
    });
    await vi.advanceTimersByTimeAsync(0);
    const request = events.find((event) => event.type === 'page_user_input_request');
    expect(request).toBeTruthy();
    eq(run.pageActions.parkedForUser === true, false);
    eq(orch.resolvePageUserInput(runId, request.requestId, 'First'), true);
    const result = await pending;
    eq(run.pageActions.parkedForUser, false);
    eq(result.result.answer, 'First');
    const resolved = events.find((event) => event.type === 'page_user_input_resolved');
    expect(resolved).toMatchObject({ requestId: request.requestId, state: 'resolved' });
    expect(resolved).not.toHaveProperty('answer');
    expect(JSON.stringify(resolved)).not.toContain('First');
  });
});
