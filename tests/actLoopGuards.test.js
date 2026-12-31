import { expect, it } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { clearScrollStall, evaluateScrollGuards } from '../src/act/ActLoopGuards.js';
import { pageChangeSignals } from '../src/act/ActPageSignals.js';
import { pageScrollLocationKey } from '../src/act/ActScrollState.js';
import {
  createStubSkillManager,
  makePageSnapshot,
  makeToolCall as makeCall,
  pageActionReceipt,
  pageElement,
} from './helpers/runOrchestrator.js';
import { eq } from './helpers/assertions.js';
const skills = createStubSkillManager();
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
it('resets the no-progress streak on non-target focus, page scroll, and indexed scope changes', async () => {
  const base = makeSnapshot({ scroll: { x: 0, y: 0 } });
  const focusedOther = makeSnapshot({
    focusedElement: {
      index: 1,
      elementKey: 'other-button',
      tag: 'button',
      role: 'button',
      label: 'Open details',
    },
    scroll: { x: 0, y: 0 },
  });
  const scrolled = makeSnapshot({
    focusedElement: focusedOther.focusedElement,
    scroll: { x: 0, y: 240 },
  });
  const scoped = makeSnapshot({
    focusedElement: focusedOther.focusedElement,
    scroll: { x: 0, y: 240 },
    elements: [
      { index: 0, tag: 'input', label: 'Search', type: 'text', sensitive: false },
      pageElement(1, 'button', 'Close details', { text: 'Close details' }),
    ],
  });
  const snapshots = {
    'noop-1': base,
    'noop-2': base,
    'focus-other': focusedOther,
    'noop-3': focusedOther,
    'noop-4': focusedOther,
    'noop-5': scrolled,
    'noop-6': scrolled,
    scope: scoped,
    after: scoped,
  };
  const { orch, runId, run } = await startWithState(({ actionName, args }) => {
    if (actionName === 'page_get_state') return { success: true, snapshot: base };
    if (actionName === 'page_scroll') return { success: true, snapshot: scrolled };
    return { success: true, snapshot: snapshots[args.text] || base };
  });
  const count = () => run.pageActions.noProgressMutationCount;
  await mutate(orch, runId, 'noop-1', 'noop-1');
  eq(count(), 1);
  await mutate(orch, runId, 'noop-2', 'noop-2');
  eq(count(), 2);
  const focused = await mutate(orch, runId, 'focus-other', 'focus-other');
  expect([focused.result.error, count()]).toEqual([undefined, 0]);
  await mutate(orch, runId, 'noop-3', 'noop-3');
  eq(count(), 1);
  await mutate(orch, runId, 'noop-4', 'noop-4');
  eq(count(), 2);
  const scrolledResult = await orch.executeTool(
    runId,
    makeCall('scroll-progress', 'page_scroll', { direction: 'down' })
  );
  expect([scrolledResult.result.error, count()]).toEqual([undefined, 0]);
  await mutate(orch, runId, 'noop-5', 'noop-5');
  eq(count(), 1);
  await mutate(orch, runId, 'noop-6', 'noop-6');
  eq(count(), 2);
  const scopedResult = await mutate(orch, runId, 'scope', 'scope');
  expect([scopedResult.result.error, count()]).toEqual([undefined, 0]);
  const after = await mutate(orch, runId, 'after', 'after');
  expect([after.result.error, count()]).toEqual([undefined, 1]);
});
it('does not count dispatcher self-focus or self-scroll as mutation progress', async () => {
  const base = makeSnapshot({ scroll: { x: 0, y: 0, width: 800, height: 2000 } });
  const selfInput = makeSnapshot({
    focusedElement: {
      index: 0,
      elementKey: 'search-input',
      tag: 'input',
      role: 'textbox',
      label: 'Search',
    },
    scroll: { x: 0, y: 120, width: 800, height: 2000 },
  });
  const selfClick = makeSnapshot({
    focusedElement: {
      index: 1,
      elementKey: 'open-button',
      tag: 'button',
      role: 'button',
      label: 'Open details',
    },
    scroll: { x: 0, y: 240, width: 800, height: 2000 },
  });
  const { orch, runId, run } = await startWithState(({ actionName }) => {
    if (actionName === 'page_get_state') return { success: true, snapshot: base };
    if (actionName === 'page_click') return { success: true, snapshot: selfClick };
    return { success: true, snapshot: selfInput };
  });
  const count = () => run.pageActions.noProgressMutationCount;
  const first = await mutate(orch, runId, 'self-1', 'self-1');
  expect([first.result.error, count()]).toEqual([undefined, 1]);
  await mutate(orch, runId, 'self-2', 'self-2');
  eq(count(), 2);
  const clicked = await orch.executeTool(
    runId,
    makeCall('self-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
  );
  expect([clicked.result.error, count()]).toEqual([undefined, 3]);
});
it('does not stall iframe page_scroll receipts with unchanged top-frame scroll coordinates', async () => {
  const topFrame = makeSnapshot({ scroll: { x: 0, y: 0, width: 800, height: 2000 } });
  const scrollCalls = [];
  const { orch, runId, run } = await startWithState(({ actionName }) => {
    if (actionName === 'page_get_state') return { success: true, snapshot: topFrame };
    scrollCalls.push(actionName);
    return {
      success: true,
      snapshot: topFrame,
      actionReceipt: pageActionReceipt('delivered_verified', {
        kind: 'scroll_position',
        changed: true,
        scope: 'frame',
      }),
    };
  });
  for (const id of ['scroll-1', 'scroll-2', 'scroll-3', 'scroll-4']) {
    const result = await orch.executeTool(
      runId,
      makeCall(id, 'page_scroll', { direction: 'down' })
    );
    expect(result.result.error).toBeUndefined();
  }
  eq(run.pageActions.scrollStalled, false);
  eq(scrollCalls.filter((name) => name === 'page_scroll').length, 4);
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
it('requires fresh inspection after a hidden-fast mutation returns an unverified snapshot', async () => {
  const { orch, runId, run, calls } = await startWithState(({ actionName }) => {
    if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
    return {
      success: true,
      snapshot: makeSnapshot(),
      settle: { waitedMs: 0, reason: 'hidden_fast', skipped: true },
      actionReceipt: pageActionReceipt('delivered_unverified', { kind: 'action_dispatched' }),
    };
  });
  const first = await mutate(orch, runId, 'hidden-fast-1', 'stale');
  eq(first.result.error, undefined);
  eq(first.result.actionReceipt.disposition, 'delivered_unverified');
  eq(first.result.actionReceipt.evidence.settleSkipped, true);
  expect(first.result.settle).toEqual({ waitedMs: 0, reason: 'hidden_fast', skipped: true });
  eq(run.pageActions.freshActionSnapshotAfterUnverified, false);
  eq(orch._needsFreshPageInspection(run), true);
  const blocked = await mutate(orch, runId, 'hidden-fast-2', 'stale-mutation');
  expect(blocked.result).toMatchObject({
    error: 'PAGE_ACTION_INSPECTION_REQUIRED',
    actionReceipt: pageActionReceipt('not_delivered', { kind: 'inspection_required' }),
  });
  eq(actionsNamed(calls, 'page_input').length, 1);
  const fresh = await orch.executeTool(runId, makeCall('hidden-fast-state', 'page_get_state', {}));
  expect([fresh.result.error, run.pageActions.reverifiedAfterUnverified]).toEqual([
    undefined,
    true,
  ]);
  const next = await mutate(orch, runId, 'hidden-fast-3', 'fresh');
  eq(next.result.error, undefined);
  eq(actionsNamed(calls, 'page_input').length, 2);
});
it('requires fresh inspection after a verified hidden-fast mutation as well', async () => {
  const { orch, runId, run, calls } = await startWithState(({ actionName }) => {
    if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
    return {
      success: true,
      snapshot: makeSnapshot(),
      settle: { waitedMs: 0, reason: 'hidden_fast', skipped: true },
      actionReceipt: pageActionReceipt('delivered_verified', {
        kind: 'input_value_match',
        matched: true,
        settleSkipped: true,
      }),
    };
  });
  const first = await mutate(orch, runId, 'hidden-verified-1', 'alpha');
  eq(first.result.error, undefined);
  eq(first.result.actionReceipt.disposition, 'delivered_verified');
  eq(first.result.actionReceipt.evidence.settleSkipped, true);
  eq(orch._needsFreshPageInspection(run), true);
  const blocked = await mutate(orch, runId, 'hidden-verified-2', 'stale-mutation');
  expect(blocked.result).toMatchObject({ error: 'PAGE_ACTION_INSPECTION_REQUIRED' });
  eq(actionsNamed(calls, 'page_input').length, 1);
  const fresh = await orch.executeTool(
    runId,
    makeCall('hidden-verified-state', 'page_get_state', {})
  );
  expect([fresh.result.error, run.pageActions.reverifiedAfterUnverified]).toEqual([
    undefined,
    true,
  ]);
  const next = await mutate(orch, runId, 'hidden-verified-3', 'fresh');
  eq(next.result.error, undefined);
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
it('handles :focus sentinel keys, cross-frame origins, and non-targeted actions in pageChangeSignals', () => {
  const targetFocused = {
    index: 0,
    elementKey: 'page-snap-1:focus',
    tag: 'input',
    label: 'Search',
    frameOrigin: 'https://example.test',
  };
  const nextDifferent = {
    index: 1,
    elementKey: 'page-snap-2:focus',
    tag: 'button',
    label: 'Open details',
    frameOrigin: 'https://example.test',
  };
  const prev = makeSnapshot({ focusedElement: targetFocused });
  const movedTab = makeSnapshot({ snapshotId: 'page-snap-2', focusedElement: nextDifferent });
  expect(
    pageChangeSignals(prev, movedTab, null, {
      actionName: 'page_keypress',
      target: targetFocused,
    }).focusChanged
  ).toBe(true);
  const crossFrame = makeSnapshot({
    snapshotId: 'page-snap-2',
    focusedElement: {
      ...targetFocused,
      elementKey: 'page-snap-2:focus',
      frameOrigin: 'https://sub.example',
    },
  });
  expect(
    pageChangeSignals(prev, crossFrame, null, {
      actionName: 'page_click',
      target: targetFocused,
    }).focusChanged
  ).toBe(true);
  const scrolled = makeSnapshot({ scroll: { x: 0, y: 200 } });
  expect(
    pageChangeSignals(prev, scrolled, null, { actionName: 'page_batch', target: null })
      .scrollChanged
  ).toBe(true);
});
