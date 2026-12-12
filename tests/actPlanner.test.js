/**
 * @fileoverview Act planner contract: consent is never planner-derived, plans
 * are bounded, and completion needs observed evidence.
 * @module actPlannerTest
 */
import { describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { buildPlannerPromptBlock } from '../src/act/ActPlanner.js';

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
