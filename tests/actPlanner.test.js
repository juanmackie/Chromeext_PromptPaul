/**
 * @fileoverview Act planner contract: consent is never planner-derived, plans
 * are bounded, and completion needs observed evidence.
 * @module actPlannerTest
 */
import { describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  buildPlannerPromptBlock,
  createPlannerState,
  extractQuotaTarget,
  recordPlannerEvidence,
  updatePlanner,
} from '../src/act/ActPlanner.js';
import {
  addActQuotaItem,
  countActQuotaDone,
  isActQuotaComplete,
} from '../src/act/ActWorkingMemory.js';

const skills = {
  getSkillNames: () => [],
  hasSkill: () => false,
  resolveSkill: () => null,
  getEligibleSnapshot: () => [],
  getSkillsList: () => [],
  getSlashCommands: () => [],
};
const step = (description, status = 'pending') => ({ description, status });
async function setup(instruction = 'Read this page', observation = {}) {
  let version = 0;
  const orchestrator = new RunOrchestrator(skills, {
    pageActionExecutor: async () => ({
      snapshot: {
        snapshotId: `snapshot-${++version}`,
        url: 'https://example.test/form',
        elements: [],
        ...observation,
      },
      actionReceipt: { disposition: 'delivered_verified', evidence: { kind: 'snapshot_captured' } },
    }),
  });
  orchestrator._emitEvent = vi.fn();
  const runId = await orchestrator.startRun({
    pageActions: true,
    sourceTabId: 7,
    messages: [{ role: 'user', content: instruction }],
  });
  let callId = 0;
  const call = (name, args = {}) =>
    orchestrator.executeTool(runId, {
      id: `tool-${++callId}`,
      function: { name, arguments: JSON.stringify(args) },
    });
  return { orchestrator, run: orchestrator.getRun(runId), call };
}

describe('Act checklist identity and evidence', () => {
  it('reports resolved-step preservation before the evidence gate', () => {
    const plan = createPlannerState('');
    plan.evidenceVersion = 1;
    plan.lastEvidence = { actionName: 'page_click', evidenceKind: 'snapshot_captured' };
    expect(updatePlanner(plan, { steps: [step('A', 'in_progress'), step('B')] }).updated).toBe(
      true
    );
    plan.evidenceVersion = 2;
    expect(
      updatePlanner(plan, { steps: [step('A', 'completed'), step('B', 'in_progress')] }).updated
    ).toBe(true);
    expect(
      updatePlanner(plan, { steps: [step('Renamed A', 'completed'), step('B', 'in_progress')] })
    ).toMatchObject({
      updated: false,
      error: 'PAGE_PLAN_INVALID',
      message: expect.stringContaining('Keep resolved steps'),
    });
  });

  it('rebinds preserved completion evidence after a reorder', () => {
    const plan = createPlannerState('');
    plan.evidenceVersion = 1;
    plan.lastEvidence = { actionName: 'page_click', evidenceKind: 'snapshot_captured' };
    updatePlanner(plan, { steps: [step('A', 'in_progress'), step('B')] });
    plan.evidenceVersion = 2;
    updatePlanner(plan, { steps: [step('A', 'completed'), step('B', 'in_progress')] });
    expect(plan.subGoals[0].completionEvidence.subGoalIndex).toBe(0);
    expect(
      updatePlanner(plan, { steps: [step('B', 'in_progress'), step('A', 'completed')] }).updated
    ).toBe(true);
    expect(plan.subGoals[1]).toMatchObject({
      description: 'A',
      status: 'completed',
      completionEvidence: { subGoalIndex: 1, disposition: 'delivered_verified' },
    });
  });

  it('allows one newly completed step per evidence event and never invents restored evidence', () => {
    const plan = createPlannerState('');
    plan.evidenceVersion = 1;
    updatePlanner(plan, { steps: [step('A', 'in_progress'), step('B')] });
    plan.evidenceVersion = 2;
    expect(
      updatePlanner(plan, { steps: [step('A', 'completed'), step('B', 'completed')] })
    ).toMatchObject({ error: 'PAGE_PLAN_EVIDENCE_REQUIRED' });

    const restored = {
      ...createPlannerState(''),
      subGoals: [step('A', 'completed'), step('B', 'in_progress')],
      evidenceVersion: 1,
      lastUpdateEvidenceVersion: 0,
    };
    expect(
      updatePlanner(restored, { steps: [step('A', 'completed'), step('B', 'in_progress')] }).updated
    ).toBe(true);
    expect(restored.subGoals[0].completionEvidence).toBeUndefined();

    restored.lastEvidence = { actionName: 'page_get_state', evidenceKind: 'snapshot_captured' };
    restored.evidenceVersion = 2;
    expect(
      updatePlanner(restored, { steps: [step('A', 'completed'), step('B', 'in_progress')] }).updated
    ).toBe(true);
    expect(restored.subGoals[0].completionEvidence).toMatchObject({
      subGoalIndex: 0,
      actionName: 'page_get_state',
    });
  });
});

describe('Act counted quota', () => {
  it('extracts the first real item count, not a duration or a statement', () => {
    expect(extractQuotaTarget('Review 30 articles')).toBe(30);
    expect(extractQuotaTarget('Wait 5 seconds then open 2 tabs')).toBe(2);
    expect(extractQuotaTarget('open two tabs')).toBe(2);
    expect(extractQuotaTarget('There are 2 items')).toBeNull();
    expect(extractQuotaTarget('The page lists 3 products')).toBeNull();
    expect(extractQuotaTarget('List 5 articles')).toBe(5);
    expect(extractQuotaTarget('Show 3 products')).toBe(3);
    expect(extractQuotaTarget('compare 4 prices')).toBeNull();
    expect(extractQuotaTarget('summarize this page')).toBeNull();
  });

  it('caps a quota at maxQuotaItems without using the checklist limit', () => {
    expect(createPlannerState('Review 30 articles').quota).toMatchObject({ target: 30 });
    expect(createPlannerState('Review 60 articles').quota).toMatchObject({
      target: 50,
      requestedTarget: 60,
      capped: true,
    });
  });

  it('counts only done items and requires new evidence for each item', () => {
    const planner = { quota: { target: 2, done: [] }, subGoals: [], evidenceVersion: 1 };
    expect(addActQuotaItem(planner, 'A')).toMatchObject({ added: true, count: 1 });
    expect(addActQuotaItem(planner, 'B')).toMatchObject({
      added: false,
      count: 1,
      error: 'PAGE_QUOTA_EVIDENCE_REQUIRED',
    });
    planner.evidenceVersion = 2;
    expect(addActQuotaItem(planner, 'B')).toMatchObject({ added: true, count: 2 });
    expect(isActQuotaComplete(planner)).toBe(true);
  });

  it('never completes a quota with skipped items', () => {
    const planner = { quota: { target: 2, done: [] }, subGoals: [], evidenceVersion: 1 };
    addActQuotaItem(planner, 'A', 'skipped');
    expect(countActQuotaDone(planner.quota)).toBe(0);
    expect(isActQuotaComplete(planner)).toBe(false);
    planner.evidenceVersion = 2;
    addActQuotaItem(planner, 'B', 'done');
    expect(isActQuotaComplete(planner)).toBe(false);
    planner.evidenceVersion = 3;
    addActQuotaItem(planner, 'C', 'done');
    expect(countActQuotaDone(planner.quota)).toBe(2);
    expect(isActQuotaComplete(planner)).toBe(true);
  });

  it('identifies quota items by an optional stable ID before the label', () => {
    const planner = { quota: { target: 10, done: [] }, subGoals: [], evidenceVersion: 1 };
    expect(addActQuotaItem(planner, 'Same label', 'done', 'id-1').added).toBe(true);
    planner.evidenceVersion = 2;
    expect(addActQuotaItem(planner, 'Same label', 'done', 'id-2').added).toBe(true);
    planner.evidenceVersion = 3;
    expect(addActQuotaItem(planner, 'Reworded label', 'done', 'id-2').added).toBe(false);
    planner.evidenceVersion = 4;
    expect(addActQuotaItem(planner, 'Label only').added).toBe(true);
    planner.evidenceVersion = 5;
    expect(addActQuotaItem(planner, 'Label only').added).toBe(false);
  });
});

describe('Model-maintained Act checklist', () => {
  it('never invents a checklist or changes consent from the instruction wording', async () => {
    for (const text of [
      'Read this page',
      'Find Guardians of the Galaxy Vol. 3',
      'Open the menu. Select Analytics.',
      'a'.repeat(300),
    ]) {
      const { run, orchestrator } = await setup(text);
      expect(run.pageActions.planner?.subGoals || []).toEqual([]);
      expect(run.pageActions.sessionApproval).toBe(false);
      expect(orchestrator._buildPageTaskProgressEvent(run).hasPlanner).toBe(false);
    }
  });

  it('records a model checklist, bounds it, and leaves note taking separate from progress', async () => {
    const { run, call, orchestrator } = await setup();
    await call('page_get_state');
    expect(
      (
        await call('page_update_plan', {
          steps: [step('Inspect', 'in_progress'), step('Read results')],
        })
      ).result.updated
    ).toBe(true);
    expect(run.pageActions.planner.subGoals).toHaveLength(2);
    expect(run.pageActions.planner.autoApproval).toBeUndefined();
    await call('page_record_note', { text: 'The inspection is now complete.' });
    expect(run.pageActions.planner.subGoals[0].status).toBe('in_progress');
    expect(orchestrator._buildPageTaskProgressEvent(run).steps[0]).toMatchObject({
      label: 'Inspect',
      status: 'current',
    });
    expect(buildPlannerPromptBlock(run.pageActions.planner)).toContain('page_update_plan');
  });

  it('requires new observed evidence for completion and never consumes it twice', async () => {
    const { run, call } = await setup();
    await call('page_get_state');
    await call('page_update_plan', {
      steps: [step('Inspect', 'in_progress'), step('Read results')],
    });
    const next = { steps: [step('Inspect', 'completed'), step('Read results', 'in_progress')] };
    expect((await call('page_update_plan', next)).result.error).toBe('PAGE_PLAN_EVIDENCE_REQUIRED');
    await call('page_get_state');
    expect((await call('page_update_plan', next)).result.updated).toBe(true);
    expect(run.pageActions.planner.currentSubGoalIndex).toBe(1);
    expect(
      (
        await call('page_update_plan', {
          steps: [step('Inspect', 'completed'), step('Read results', 'completed')],
        })
      ).result.error
    ).toBe('PAGE_PLAN_EVIDENCE_REQUIRED');
    await call('page_get_state');
    expect(
      (
        await call('page_update_plan', {
          steps: [step('Inspect', 'completed'), step('Read results', 'completed')],
        })
      ).result.updated
    ).toBe(true);
    expect(run.pageActions.planner.completedAt).toBeTruthy();
    expect(run.pageActions.finalVerificationCompleted).toBe(false);
    await call('page_get_state');
    expect(run.pageActions.finalVerificationCompleted).toBe(true);
  });

  it('rejects invalid checklist shapes, lengths, statuses, and ambiguous active steps atomically', async () => {
    const { run, call } = await setup();
    const invalid = [
      [],
      [step('Inspect')],
      [step('Inspect', 'in_progress'), step('Read', 'in_progress')],
      [step('Inspect', 'done')],
      [step('x'.repeat(201), 'in_progress')],
      [step('API key contents', 'in_progress')],
      Array.from({ length: 13 }, (_, index) =>
        step(`Step ${index}`, index === 0 ? 'in_progress' : 'pending')
      ),
    ];
    for (const steps of invalid) {
      expect((await call('page_update_plan', { steps })).result.error).toBe('PAGE_PLAN_INVALID');
      expect(run.pageActions.planner?.subGoals || []).toEqual([]);
    }
  });

  it('allows five bounded revisions before refusing another replacement', async () => {
    const { run, call } = await setup();
    await call('page_update_plan', { steps: [step('Inspect', 'in_progress')] });
    for (let index = 0; index < 5; index++) {
      expect(
        (await call('page_update_plan', { steps: [step(`Inspect ${index}`, 'in_progress')] }))
          .result.updated
      ).toBe(true);
    }
    expect(run.pageActions.planner.replanCount).toBe(5);
    expect(
      (await call('page_update_plan', { steps: [step('Another revision', 'in_progress')] })).result
        .error
    ).toBe('PAGE_PLAN_LIMIT');
  });

  it('derives bounded terminal reasons from actual run state, never answer claims', async () => {
    for (const [state, expected] of [
      [
        { lastDeniedAction: { action: 'page_click', at: 1 } },
        { status: 'blocked', reason: 'declined' },
      ],
      [
        { lastDeniedAction: { action: 'page_click', at: 1 }, confirmationTimedOut: true },
        { status: 'blocked', reason: 'needs_confirmation' },
      ],
      [{ lastBlockReason: 'site_blocked' }, { status: 'blocked', reason: 'site_blocked' }],
      [{ lastBlockReason: 'loop_detected' }, { status: 'failed', reason: 'loop_detected' }],
      [
        {
          lastActionReceipt: { disposition: 'delivered_unverified' },
          reverifiedAfterUnverified: false,
        },
        { status: 'failed', reason: 'ambiguous' },
      ],
    ]) {
      const { orchestrator, run, call } = await setup();
      await call('page_get_state');
      Object.assign(run.pageActions, state);
      run.accumulatedText = 'Everything is done.';
      await orchestrator._finalizeTextResponse(run);
      // A kept mission's terminal sequence emits only after its record is
      // durable, so flush the deferred termination before reading events.
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(
        orchestrator._emitEvent.mock.calls
          .map(([, event]) => event)
          .find((event) => event.type === 'complete').actOutcome
      ).toEqual(expected);
    }
  });
});

describe('Act planner evidence', () => {
  it('accepts a read-only receipt only with a fresh snapshot', () => {
    const plan = createPlannerState('');
    recordPlannerEvidence(plan, 'page_wait', {
      actionReceipt: {
        disposition: 'delivered_verified',
        evidence: { kind: 'wait_condition', matched: true },
      },
    });
    expect(plan.evidenceVersion || 0).toBe(0);

    recordPlannerEvidence(plan, 'page_click', {
      actionReceipt: { disposition: 'delivered_verified', evidence: { kind: 'checked_state' } },
    });
    expect(plan.evidenceVersion).toBe(1);

    recordPlannerEvidence(plan, 'page_wait', {
      snapshot: { snapshotId: 'snapshot-after-wait' },
      actionReceipt: {
        disposition: 'delivered_unverified',
        evidence: { kind: 'wait_condition', matched: false },
      },
    });
    expect(plan.evidenceVersion).toBe(2);
  });
});
