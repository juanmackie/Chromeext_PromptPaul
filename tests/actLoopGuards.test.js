/**
 * @fileoverview Act loop guards: observable progress resets the no-progress
 * streak, guards return the current snapshot for recovery, and fresh
 * inspection clears stale guard counters.
 * @module actLoopGuards.test
 */
import { describe, expect, it } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';

const skills = {
  resolveSkill: () => null,
  getEligibleSnapshot: () => [],
  getSkillsList: () => [],
  getSlashCommands: () => [],
  hasSkill: () => false,
  getSkillNames: () => [],
  getSkillContent: () => null,
};

function makeCall(id, name, args) {
  return { id, function: { name, arguments: JSON.stringify(args) } };
}

function makeSnapshot(overrides = {}) {
  return {
    snapshotId: 'page-snap-1',
    url: 'https://example.test/page',
    title: 'Example',
    header: 'Current page',
    content: '[0] <input label="Search">\n[1] <button label="Open details">',
    footer: 'End of page',
    fingerprint: 'fp-1',
    elements: [
      { index: 0, tag: 'input', label: 'Search', type: 'text', sensitive: false },
      { index: 1, tag: 'button', label: 'Open details', text: 'Open details', sensitive: false },
    ],
    ...overrides,
  };
}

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

const mutate = (orch, runId, id, text) =>
  orch.executeTool(
    runId,
    makeCall(id, 'page_input', { snapshotId: 'page-snap-1', index: 0, text })
  );

describe('Act loop guard progress detection', () => {
  it('resets the no-progress streak on focus, scroll, and indexed scope changes', async () => {
    const base = makeSnapshot();
    const focusSnapshot = makeSnapshot({
      focusedElement: {
        index: 0,
        elementKey: 'focus-search',
        tag: 'input',
        role: 'textbox',
        label: 'Search',
      },
    });
    const scrollSnapshot = makeSnapshot({
      focusedElement: focusSnapshot.focusedElement,
      scroll: { x: 0, y: 240 },
    });
    const scopeSnapshot = makeSnapshot({
      focusedElement: focusSnapshot.focusedElement,
      scroll: { x: 0, y: 240 },
      elements: [
        { index: 0, tag: 'input', label: 'Search', type: 'text', sensitive: false },
        {
          index: 1,
          tag: 'button',
          label: 'Close details',
          text: 'Close details',
          sensitive: false,
        },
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

    await mutate(orch, runId, 'noop-1', 'noop-1');
    expect(run.pageActions.noProgressMutationCount).toBe(1);
    await mutate(orch, runId, 'noop-2', 'noop-2');
    expect(run.pageActions.noProgressMutationCount).toBe(2);

    // Each observable change alone must reset the streak; otherwise the next
    // mutation would be blocked by PAGE_ACTION_NO_PROGRESS.
    const focused = await mutate(orch, runId, 'focus', 'focus');
    expect(focused.result.error).toBeUndefined();
    expect(run.pageActions.noProgressMutationCount).toBe(0);

    const scrolled = await mutate(orch, runId, 'scroll', 'scroll');
    expect(scrolled.result.error).toBeUndefined();
    expect(run.pageActions.noProgressMutationCount).toBe(0);

    const scoped = await mutate(orch, runId, 'scope', 'scope');
    expect(scoped.result.error).toBeUndefined();
    expect(run.pageActions.noProgressMutationCount).toBe(0);

    const after = await mutate(orch, runId, 'after', 'after');
    expect(after.result.error).toBeUndefined();
    expect(run.pageActions.noProgressMutationCount).toBe(1);
  });

  it('includes the current snapshot in a no-progress guard and clears the streak on inspection', async () => {
    const base = makeSnapshot();
    const { orch, runId, run, calls } = await startWithState(() => ({
      success: true,
      snapshot: base,
    }));
    run.pageActions.noProgressMutationCount = 3;

    const guard = await mutate(orch, runId, 'blocked', 'alpha');
    expect(guard.result).toMatchObject({
      error: 'PAGE_ACTION_NO_PROGRESS',
      snapshot: { snapshotId: 'page-snap-1', url: 'https://example.test/page' },
      actionReceipt: {
        disposition: 'not_delivered',
        evidence: { kind: 'no_progress_blocked' },
      },
    });
    expect(calls.filter((call) => call.actionName === 'page_input')).toHaveLength(0);

    // The fresh inspection has the same fingerprint, yet it must clear the
    // stale streak so the next mutation is not blocked again.
    const fresh = await orch.executeTool(runId, makeCall('fresh', 'page_get_state', {}));
    expect(fresh.result.error).toBeUndefined();
    expect(run.pageActions.noProgressMutationCount).toBe(0);

    const next = await mutate(orch, runId, 'next', 'beta');
    expect(next.result.error).toBeUndefined();
    expect(calls.filter((call) => call.actionName === 'page_input')).toHaveLength(1);
  });

  it('keeps repeated no-op mutations guarded with a snapshot and recovers after inspection', async () => {
    const base = makeSnapshot();
    const { orch, runId, run, calls } = await startWithState(() => ({
      success: true,
      snapshot: base,
    }));
    const click = (id) =>
      orch.executeTool(runId, makeCall(id, 'page_click', { snapshotId: 'page-snap-1', index: 1 }));

    await click('repeat-1');
    await click('repeat-2');
    expect(run.pageActions.repeatedActionCount).toBe(2);

    const loop = await click('repeat-3');
    expect(loop.result).toMatchObject({
      error: 'PAGE_ACTION_LOOP_DETECTED',
      snapshot: { snapshotId: 'page-snap-1', url: 'https://example.test/page' },
      actionReceipt: {
        disposition: 'not_delivered',
        evidence: { kind: 'loop_blocked' },
      },
    });
    expect(calls.filter((call) => call.actionName === 'page_click')).toHaveLength(2);

    const fresh = await orch.executeTool(runId, makeCall('fresh', 'page_get_state', {}));
    expect(fresh.result.error).toBeUndefined();
    expect(run.pageActions.noProgressMutationCount).toBe(0);
    expect(run.pageActions.repeatedActionCount).toBe(0);

    const retry = await click('retry');
    expect(retry.result.error).toBeUndefined();
    expect(calls.filter((call) => call.actionName === 'page_click')).toHaveLength(3);
  });

  it('does not force a redundant inspection after an unverified mutation returns an inline snapshot', async () => {
    const base = makeSnapshot();
    const { orch, runId, run, calls } = await startWithState(() => ({
      success: true,
      snapshot: base,
    }));

    const first = await mutate(orch, runId, 'inline-1', 'alpha');
    expect(first.result.error).toBeUndefined();
    expect(first.result.actionReceipt.disposition).toBe('delivered_unverified');
    expect(first.result.snapshot).toMatchObject({ snapshotId: 'page-snap-1' });
    expect(run.pageActions.freshActionSnapshotAfterUnverified).toBe(true);
    expect(orch._needsFreshPageInspection(run)).toBe(false);

    const second = await mutate(orch, runId, 'inline-2', 'beta');
    expect(second.result.error).toBeUndefined();
    expect(second.result.actionReceipt.disposition).toBe('delivered_unverified');
    expect(calls.filter((call) => call.actionName === 'page_get_state')).toHaveLength(1);
    expect(calls.filter((call) => call.actionName === 'page_input')).toHaveLength(2);
  });
});
