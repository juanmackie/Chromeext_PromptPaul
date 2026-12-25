import { expect, it } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { clearScrollStall, evaluateScrollGuards } from '../src/act/ActLoopGuards.js';
import { pageScrollLocationKey } from '../src/act/ActScrollState.js';
import {
  createStubSkillManager,
  makePageSnapshot,
  makeToolCall as makeCall,
  pageActionReceipt,
  pageElement,
} from './helpers/runOrchestrator.js';
const skills = createStubSkillManager();
const eq = (actual, expected) => expect(actual).toBe(expected);
const makeSnapshot = (overrides = {}) =>
  makePageSnapshot({
    title: 'Example',
    url: 'https://example.test/page',
    content: '[0] <input label="Search">\n[1] <button label="Open details">',
    fingerprint: 'fp-1',
    ...overrides,
  });
function createOrchestrator(respond) {
  const calls = [];
  const orch = new RunOrchestrator(skills, {
    pageActionPolicyProvider: async () => true,
    pageActionExecutor: async (_tabId, actionName, args) => {
      calls.push({ actionName, args });
      return respond({ actionName, args, calls });
    },
  });
  orch._emitEvent = () => {};
  orch._requestPageActionConfirmation = async () => true;
  return { orch, calls };
}
async function startWithState(respond) {
  const { orch, calls } = createOrchestrator(respond);
  const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
  const run = orch.activeRuns.get(runId);
  await orch.executeTool(runId, makeCall('state', 'page_get_state', {}));
  return { orch, runId, run, calls };
}
const staticState = () => startWithState(() => ({ success: true, snapshot: makeSnapshot() }));
const mutate = (orch, runId, id, text) =>
  orch.executeTool(
    runId,
    makeCall(id, 'page_input', { snapshotId: 'page-snap-1', index: 0, text })
  );
const actionsNamed = (calls, actionName) => calls.filter((call) => call.actionName === actionName);
it('resets the no-progress streak on focus, scroll, and indexed scope changes', async () => {
  const base = makeSnapshot();
  const focusedElement = {
    index: 0,
    elementKey: 'focus-search',
    tag: 'input',
    role: 'textbox',
    label: 'Search',
  };
  const focusSnapshot = makeSnapshot({ focusedElement });
  const scrollSnapshot = makeSnapshot({ focusedElement, scroll: { x: 0, y: 240 } });
  const scopeSnapshot = makeSnapshot({
    focusedElement,
    scroll: { x: 0, y: 240 },
    elements: [
      { index: 0, tag: 'input', label: 'Search', type: 'text', sensitive: false },
      pageElement(1, 'button', 'Close details', { text: 'Close details' }),
    ],
  });
  const snapshots = {
    'noop-1': base,
    'noop-2': base,
    focus: focusSnapshot,
    scroll: scrollSnapshot,
    scope: scopeSnapshot,
    after: scopeSnapshot,
  };
  const { orch, runId, run } = await startWithState(({ actionName, args }) =>
    actionName === 'page_get_state'
      ? { success: true, snapshot: base }
      : { success: true, snapshot: snapshots[args.text] || base }
  );
  const count = () => run.pageActions.noProgressMutationCount;
  await mutate(orch, runId, 'noop-1', 'noop-1');
  eq(count(), 1);
  await mutate(orch, runId, 'noop-2', 'noop-2');
  eq(count(), 2);
  const focused = await mutate(orch, runId, 'focus', 'focus');
  expect([focused.result.error, count()]).toEqual([undefined, 0]);
  const scrolled = await mutate(orch, runId, 'scroll', 'scroll');
  expect([scrolled.result.error, count()]).toEqual([undefined, 0]);
  const scoped = await mutate(orch, runId, 'scope', 'scope');
  expect([scoped.result.error, count()]).toEqual([undefined, 0]);
  const after = await mutate(orch, runId, 'after', 'after');
  expect([after.result.error, count()]).toEqual([undefined, 1]);
});
it('includes the current snapshot in a no-progress guard and clears the streak on inspection', async () => {
  const { orch, runId, run, calls } = await staticState();
  run.pageActions.noProgressMutationCount = 3;
  const guard = await mutate(orch, runId, 'blocked', 'alpha');
  expect(guard.result).toMatchObject({
    error: 'PAGE_ACTION_NO_PROGRESS',
    snapshot: { snapshotId: 'page-snap-1', url: 'https://example.test/page' },
    actionReceipt: pageActionReceipt('not_delivered', { kind: 'no_progress_blocked' }),
  });
  eq(actionsNamed(calls, 'page_input').length, 0);
  const fresh = await orch.executeTool(runId, makeCall('fresh', 'page_get_state', {}));
  expect([fresh.result.error, run.pageActions.noProgressMutationCount]).toEqual([undefined, 0]);
  const next = await mutate(orch, runId, 'next', 'beta');
  expect([next.result.error, actionsNamed(calls, 'page_input').length]).toEqual([undefined, 1]);
});
it('keeps repeated no-op mutations guarded with a snapshot and recovers after inspection', async () => {
  const { orch, runId, run, calls } = await staticState();
  const click = (id) =>
    orch.executeTool(runId, makeCall(id, 'page_click', { snapshotId: 'page-snap-1', index: 1 }));
  await click('repeat-1');
  await click('repeat-2');
  eq(run.pageActions.repeatedActionCount, 2);
  const loop = await click('repeat-3');
  expect(loop.result).toMatchObject({
    error: 'PAGE_ACTION_LOOP_DETECTED',
    snapshot: { snapshotId: 'page-snap-1', url: 'https://example.test/page' },
    actionReceipt: pageActionReceipt('not_delivered', { kind: 'loop_blocked' }),
  });
  eq(actionsNamed(calls, 'page_click').length, 2);
  const fresh = await orch.executeTool(runId, makeCall('fresh', 'page_get_state', {}));
  expect([fresh.result.error, run.pageActions.noProgressMutationCount]).toEqual([undefined, 0]);
  eq(run.pageActions.repeatedActionCount, 0);
  const retry = await click('retry');
  expect([retry.result.error, actionsNamed(calls, 'page_click').length]).toEqual([undefined, 3]);
});
it('does not force a redundant inspection after an unverified mutation returns an inline snapshot', async () => {
  const { orch, runId, run, calls } = await staticState();
  const first = await mutate(orch, runId, 'inline-1', 'alpha');
  eq(first.result.error, undefined);
  eq(first.result.actionReceipt.disposition, 'delivered_unverified');
  expect(first.result.snapshot).toMatchObject({ snapshotId: 'page-snap-1' });
  eq(run.pageActions.freshActionSnapshotAfterUnverified, true);
  eq(orch._needsFreshPageInspection(run), false);
  const second = await mutate(orch, runId, 'inline-2', 'beta');
  eq(second.result.error, undefined);
  eq(second.result.actionReceipt.disposition, 'delivered_unverified');
  eq(actionsNamed(calls, 'page_get_state').length, 1);
  eq(actionsNamed(calls, 'page_input').length, 2);
});
it('treats merged-frame control, value, and scroll deltas as progress with a constant fingerprint', async () => {
  let clicks = 0;
  let state = makeSnapshot({
    snapshotId: 'page-snap-1',
    fingerprint: 'constant-top-frame',
    scroll: { x: 0, y: 0, width: 800, height: 2000 },
    elements: [
      pageElement(0, 'button', 'Run step', { role: 'button', text: 'Run step' }),
      { index: 1, tag: 'input', label: 'Notes', type: 'text', value: '', sensitive: false },
    ],
  });
  const { orch, runId, run } = await startWithState(({ actionName, args }) => {
    if (actionName === 'page_get_state') return { success: true, snapshot: state };
    if (actionName === 'page_scroll') {
      state = { ...state, scroll: { ...state.scroll, y: 400 } };
      return {
        success: true,
        snapshot: state,
        actionReceipt: pageActionReceipt('delivered_verified', {
          kind: 'scroll_position',
          changed: true,
        }),
      };
    }
    if (actionName === 'page_click') {
      clicks += 1;
      state = {
        ...state,
        elements: [...state.elements, pageElement(clicks + 1, 'button', `Step ${clicks}`)],
      };
      return {
        success: true,
        snapshot: state,
        actionReceipt: pageActionReceipt('delivered_unverified', { kind: 'action_dispatched' }),
      };
    }
    if (actionName === 'page_input') {
      state = {
        ...state,
        focusedElement: { index: 1, tag: 'input', role: 'textbox', label: 'Notes' },
        elements: state.elements.map((item) =>
          item.index === 1 ? { ...item, value: args.text } : item
        ),
      };
      return {
        success: true,
        snapshot: state,
        actionReceipt: pageActionReceipt('delivered_unverified', { kind: 'action_dispatched' }),
      };
    }
    return { success: true, snapshot: state };
  });
  for (const id of ['step-1', 'step-2', 'step-3', 'step-4']) {
    const result = await orch.executeTool(
      runId,
      makeCall(id, 'page_click', { snapshotId: 'page-snap-1', index: 0 })
    );
    expect(result.result.error).toBeUndefined();
  }
  eq(clicks, 4);
  eq(run.pageActions.noProgressMutationCount, 0);
  eq(run.pageActions.repeatedActionCount, 0);
  run.pageActions.noProgressMutationCount = 2;
  const typed = await orch.executeTool(
    runId,
    makeCall('typed', 'page_input', { snapshotId: 'page-snap-1', index: 1, text: 'Cedar' })
  );
  expect(typed.result.error).toBeUndefined();
  eq(run.pageActions.noProgressMutationCount, 0);
  run.pageActions.noProgressMutationCount = 2;
  const scrolled = await orch.executeTool(
    runId,
    makeCall('scroll-progress', 'page_scroll', { direction: 'down' })
  );
  expect(scrolled.result.error).toBeUndefined();
  eq(run.pageActions.noProgressMutationCount, 0);
});
it('gives a structured recovery hint and accepts a strategy switch after no-progress', async () => {
  const { orch, runId, run, calls } = await staticState();
  for (const text of ['a', 'b', 'c']) await mutate(orch, runId, `noop-${text}`, text);
  eq(run.pageActions.noProgressMutationCount, 3);
  const guard = await mutate(orch, runId, 'guard-1', 'd');
  expect(guard.result).toMatchObject({
    error: 'PAGE_ACTION_NO_PROGRESS',
    recoveryHint: {
      kind: 'mutation_no_progress',
      recoveryResetsUsed: 0,
      recoveryResetsRemaining: 2,
      strategies: expect.arrayContaining([
        'Call page_get_state for a fresh snapshot.',
        'Choose a different observed control or target index.',
      ]),
    },
  });
  eq(run.resilience.wrapUp, false);
  eq(actionsNamed(calls, 'page_input').length, 3);
  const switched = await orch.executeTool(
    runId,
    makeCall('switch-1', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
  );
  expect(switched.result.error).toBeUndefined();
  eq(run.pageActions.guardRecoveryResets, 1);
  eq(run.pageActions.guardTriggered, false);
  eq(actionsNamed(calls, 'page_click').length, 1);
});
it('consumes recovery resets on fresh inspection and removes the block only while budget remains', async () => {
  const { orch, runId, run } = await staticState();
  run.pageActions.guardTriggered = true;
  run.pageActions.noProgressMutationCount = 3;
  run.pageActions.guardRecoveryResets = 1;
  const fresh = await orch.executeTool(runId, makeCall('fresh-1', 'page_get_state', {}));
  expect(fresh.result.error).toBeUndefined();
  eq(run.pageActions.noProgressMutationCount, 0);
  eq(run.pageActions.guardTriggered, false);
  eq(run.pageActions.guardRecoveryResets, 2);
  run.pageActions.guardTriggered = true;
  run.pageActions.noProgressMutationCount = 3;
  const exhausted = await orch.executeTool(runId, makeCall('fresh-2', 'page_get_state', {}));
  expect(exhausted.result.error).toBeUndefined();
  eq(run.pageActions.noProgressMutationCount, 3);
  eq(run.pageActions.guardTriggered, true);
  eq(run.resilience.wrapUp, true);
});
it('does not let fresh inspection bypass the recovery ceiling', async () => {
  const { orch, runId, run } = await staticState();
  run.pageActions.noProgressMutationCount = 3;
  run.pageActions.guardRecoveryResets = 2;
  const inspected = await orch.executeTool(
    runId,
    makeCall('proactive-inspect', 'page_get_state', {})
  );
  expect(inspected.result.error).toBeUndefined();
  eq(run.pageActions.noProgressMutationCount, 3);
  eq(run.resilience.wrapUp, true);
});
it('hard-wraps at the recovery ceiling without executing another mutation', async () => {
  const { orch, runId, run, calls } = await staticState();
  run.pageActions.guardRecoveryResets = 2;
  run.pageActions.noProgressMutationCount = 3;
  const guard = await mutate(orch, runId, 'ceiling', 'alpha');
  expect(guard.result).toMatchObject({
    error: 'PAGE_ACTION_NO_PROGRESS',
    recoveryHint: { exhausted: true, recoveryResetsUsed: 2, recoveryResetsRemaining: 0 },
  });
  eq(run.resilience.wrapUp, true);
  eq(actionsNamed(calls, 'page_input').length, 0);
});
it('guides scroll stalls and wraps up only after three stubborn repeats', () => {
  const snapshot = makeSnapshot({ scroll: { x: 0, y: 0, width: 800, height: 2000 } });
  const run = {
    resilience: { wrapUp: false },
    pageActions: {
      snapshot,
      documentUrl: snapshot.url,
      loopWarnings: 0,
      scrollStalled: true,
      scrollStallLocationKey: '',
      scrollStallRejectedCalls: 0,
    },
  };
  run.pageActions.scrollStallLocationKey = pageScrollLocationKey(run);
  const first = evaluateScrollGuards(run, 'page_scroll', '', '');
  expect(first.result).toMatchObject({
    error: 'PAGE_SCROLL_STALLED',
    recoveryHint: {
      kind: 'scroll_stalled',
      strategies: expect.arrayContaining([
        'Call page_find_text to locate the needed content without scrolling.',
        'Scroll a specific scroll containerIndex instead of the window.',
        'Call page_update_plan to re-route the remaining steps.',
      ]),
    },
  });
  eq(run.resilience.wrapUp, false);
  eq(evaluateScrollGuards(run, 'page_scroll', '', '').result.error, 'PAGE_SCROLL_STALLED');
  eq(run.resilience.wrapUp, false);
  const third = evaluateScrollGuards(run, 'page_scroll', '', '');
  eq(third.result.error, 'PAGE_SCROLL_STALLED');
  eq(third.result.recoveryHint.exhausted, true);
  eq(run.resilience.wrapUp, true);
  clearScrollStall(run);
  run.resilience.wrapUp = false;
  eq(run.pageActions.scrollStalled, false);
  eq(run.pageActions.scrollStallRejectedCalls, 0);
  eq(evaluateScrollGuards(run, 'page_scroll', '', ''), null);
});
it('adds a structured scroll recovery hint to repeated no-progress scrolls', () => {
  const snapshot = makeSnapshot({ scroll: { x: 0, y: 0, width: 800, height: 2000 } });
  const run = {
    resilience: { wrapUp: false },
    pageActions: {
      snapshot,
      documentUrl: snapshot.url,
      scrollStalled: false,
      noProgressScrollKeys: new Map([['scroll-key', 1]]),
      noProgressScrollCount: 0,
      noProgressScrollStateKey: '',
    },
  };
  const repeated = evaluateScrollGuards(run, 'page_scroll', 'scroll-key', 'state-key');
  expect(repeated.result).toMatchObject({
    error: 'PAGE_SCROLL_NO_PROGRESS',
    recoveryHint: { kind: 'scroll_no_progress' },
  });
});
it('returns a fresh snapshot inline when the target index is missing from the snapshot', async () => {
  const calls = [];
  const orch = new RunOrchestrator(skills, {
    pageActionPolicyProvider: async () => true,
    pageActionExecutor: async (_tabId, actionName) => {
      calls.push(actionName);
      return { success: true, snapshot: makeSnapshot() };
    },
  });
  orch._emitEvent = () => {};
  const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
  await orch.executeTool(runId, makeCall('missing-state', 'page_get_state', {}));
  const result = await orch.executeTool(
    runId,
    makeCall('missing-index', 'page_click', { snapshotId: 'page-snap-1', index: 99 })
  );
  expect(result.result.error).toBe('PAGE_STATE_STALE');
  expect(result.result.snapshot).toMatchObject({ snapshotId: 'page-snap-1' });
  expect(calls).toEqual(['page_get_state', 'page_get_state']);
});
it('returns a fresh snapshot inline when an open-link snapshot is stale', async () => {
  const calls = [];
  const orch = new RunOrchestrator(skills, {
    pageActionPolicyProvider: async () => true,
    pageActionExecutor: async (_tabId, actionName) => {
      calls.push(actionName);
      return { success: true, snapshot: makeSnapshot() };
    },
    pageTabExecutor: async () => ({ ready: true }),
  });
  orch._emitEvent = () => {};
  const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
  await orch.executeTool(runId, makeCall('state-before-link', 'page_get_state', {}));
  const result = await orch.executeTool(
    runId,
    makeCall('stale-link', 'page_open_link', { snapshotId: 'stale', index: 0 })
  );
  expect(result.result.error).toBe('PAGE_STATE_STALE');
  expect(result.result.snapshot).toMatchObject({ snapshotId: 'page-snap-1' });
  expect(calls).toEqual(['page_get_state', 'page_get_state']);
});
