/**
 * @fileoverview Act progress card contract: bounded derivation from real run
 * state, planner status mapping, and journal persistence that drops page data.
 * @module pageTaskProgressTest
 */
import { describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { capturePageTaskTarget } from '../src/orchestrator/PageTaskProgress.js';
import { ACT_PROGRESS_CAPS } from '../src/act/ActLimits.js';
import { composeUserPrompt } from '../src/prompts.js';
import { createStubSkillManager } from './helpers/runOrchestrator.js';

function makeProgressRun(overrides = {}) {
  return {
    id: 'run-progress-1',
    status: 'running',
    objective: 'Fill out the form and submit it.',
    eventSequence: 0,
    eventJournal: [],
    journalUpdatedAt: 0,
    pageActions: {
      enabled: true,
      currentActivityAction: 'page_click',
      currentTabTitle: 'Checkout',
      currentTabOrigin: 'https://shop.example.com:8443',
      lastActionReceipt: { disposition: 'delivered_verified' },
      planner: null,
      pendingConfirmation: null,
      pendingUserInput: null,
      pendingManualIntervention: null,
      ...overrides,
    },
  };
}

function boot(overrides = {}) {
  const run = makeProgressRun(overrides);
  const orch = new RunOrchestrator(createStubSkillManager());
  const events = [];
  orch._emitEvent = (_runId, event) => events.push(event);
  orch.activeRuns.set(run.id, run);
  return { orch, run, events };
}

function progressOf(events) {
  return events.find((event) => event.type === 'page_task_progress');
}

describe('page_task_progress derivation', () => {
  it('emits bounded current action, target, and waiting state', () => {
    const { orch, run, events } = boot({ pendingConfirmation: { id: 'conf-9' } });
    orch._emitPageTaskProgress(run);
    const event = progressOf(events);
    expect(event).toBeTruthy();
    expect(event.status).toBe('running');
    expect(event.hasPlanner).toBe(false);
    expect(event.currentAction).toBe('page_click');
    expect(event.waiting).toBe('approval');
    expect(event.waitingRequestId).toBe('conf-9');
    expect(event.target.label).toBe('Checkout');
    // The card carries a label, never the page URL.
    expect(event.target).not.toHaveProperty('url');
    expect(event.receipt.disposition).toBe('delivered_verified');

    // The other two pending interactions map to their own waiting states.
    for (const [overrides, waiting] of [
      [{ pendingUserInput: { id: 'input-1' } }, 'answer'],
      [{ pendingManualIntervention: { id: 'manual-1' } }, 'manual'],
    ]) {
      const { orch: o, run: r, events: e } = boot(overrides);
      o._emitPageTaskProgress(r);
      expect(progressOf(e).waiting).toBe(waiting);
    }
  });

  it('maps planner sub-goal statuses to card steps and outcome counts', () => {
    const planner = {
      active: true,
      completedAt: null,
      currentSubGoalIndex: 2,
      subGoals: [
        { description: 'Open the form', status: 'completed' },
        { description: 'Fill required fields', status: 'completed' },
        { description: 'Review summary', status: 'in_progress' },
        { description: 'Submit', status: 'pending' },
        { description: 'Confirm receipt', status: 'skipped' },
      ],
    };
    const { orch, run, events } = boot({ planner, currentActivityAction: null });
    orch._emitPageTaskProgress(run);
    const event = progressOf(events);
    expect(event.hasPlanner).toBe(true);
    expect(event.currentStep).toBe('Review summary');
    expect(event.steps.map((s) => s.status)).toEqual([
      'completed',
      'completed',
      'current',
      'pending',
      'blocked',
    ]);
    expect(event.outcome).toMatchObject({
      completedSteps: 2,
      blockedSteps: 1,
      remainingSteps: 2,
      taskComplete: false,
    });
    // An unfinished planner is never reported as a finished task.
    expect(event.taskComplete).toBe(false);
    // A resolved planner stays distinct from any single verified receipt.
    expect(event.receipt).toBeNull();
  });

  it('distinguishes verified, unverified, and not-delivered receipts', () => {
    for (const [disposition, expected] of [
      ['delivered_unverified', { unverified: true, verified: false, notDelivered: false }],
      ['not_delivered', { unverified: false, verified: false, notDelivered: true }],
      ['delivered_verified', { unverified: false, verified: true, notDelivered: false }],
    ]) {
      const { orch, run, events } = boot({ lastActionReceipt: { disposition } });
      orch._emitPageTaskProgress(run);
      expect(progressOf(events).outcome).toMatchObject(expected);
    }
  });
});

describe('page_task_progress journal safety', () => {
  it('persists only bounded safe fields and never raw URL, DOM, screenshots, or arguments', () => {
    const safe = new RunOrchestrator(createStubSkillManager())._journalEvent({
      type: 'page_task_progress',
      status: 'running',
      hasPlanner: true,
      taskComplete: false,
      currentStep: 'Review summary',
      currentAction: 'page_click',
      target: { label: 'Checkout', origin: false },
      waiting: 'approval',
      waitingRequestId: 'conf-9',
      receipt: { disposition: 'delivered_verified', actionName: 'page_click' },
      steps: [
        { index: 0, label: 'Open the form', status: 'completed' },
        // Unknown statuses and over-long labels are coerced, never persisted raw.
        { index: 1, label: 'x'.repeat(500), status: 'weird-status' },
      ],
      outcome: {
        status: 'running',
        taskComplete: false,
        completedSteps: 1,
        blockedSteps: 0,
        remainingSteps: 1,
        argument: { value: 'secret' },
        screenshot: 'data:image/png;base64,secret',
      },
      // These would violate the journal contract if persisted unconditionally:
      dom: '<input name=password>',
      screenshot: 'data:image/png;base64,c2VjcmV0',
      argument: { value: 'secret' },
      sequence: 6,
      timestamp: 2000,
    });
    expect(safe).toMatchObject({
      type: 'page_task_progress',
      status: 'running',
      hasPlanner: true,
      taskComplete: false,
      currentStep: 'Review summary',
      target: { label: 'Checkout', origin: false },
      waiting: 'approval',
      waitingRequestId: 'conf-9',
      receipt: { disposition: 'delivered_verified', actionName: 'page_click' },
    });
    expect(safe.steps[0]).toEqual({ index: 0, label: 'Open the form', status: 'completed' });
    expect(safe.steps[1].label.length).toBe(180);
    expect(safe.steps[1].status).toBe('pending');
    expect(safe.outcome).toMatchObject({ completedSteps: 1, remainingSteps: 1 });
    expect(safe.outcome.argument).toBeUndefined();
    expect(safe.outcome.screenshot).toBeUndefined();
    expect(safe.dom).toBeUndefined();
    expect(safe.screenshot).toBeUndefined();
    expect(safe.argument).toBeUndefined();
    expect(JSON.stringify(safe)).not.toContain('password');
    expect(JSON.stringify(safe)).not.toContain('secret');
  });

  it('caps step count and drops an unrelated outcome block from another event type', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const safe = orch._journalEvent({
      type: 'page_task_progress',
      status: 'running',
      hasPlanner: true,
      steps: Array.from({ length: 20 }, (_, i) => ({
        index: i,
        label: `Step ${i}`,
        status: 'completed',
      })),
    });
    expect(safe.steps.length).toBe(12);

    // Another event type never inherits an opportunistic outcome block.
    expect(
      orch._journalEvent({ type: 'tool_execution', outcome: { bad: true, data: 'secret' } }).outcome
    ).toBeUndefined();
  });

  it('stores a bounded tab title and origin without retaining the page URL', () => {
    const run = { pageActions: {} };
    capturePageTaskTarget(run, {
      title: ` ${'x'.repeat(ACT_PROGRESS_CAPS.maxTargetLabelChars + 20)} `,
      url: 'https://shop.example.com/checkout?token=private#payment',
    });
    expect(run.pageActions.currentTabTitle).toHaveLength(ACT_PROGRESS_CAPS.maxTargetLabelChars);
    expect(run.pageActions.currentTabOrigin).toBe('https://shop.example.com');
    expect(JSON.stringify(run)).not.toContain('private');
    expect(JSON.stringify(run)).not.toContain('/checkout');

    // An unparseable URL clears the origin instead of keeping a stale one.
    const stale = { pageActions: { currentTabOrigin: 'https://old.example.com' } };
    capturePageTaskTarget(stale, { title: '', url: 'not-a-url' });
    expect(stale.pageActions.currentTabOrigin).toBe('');
  });
});

describe('Act planning and consent are independent', () => {
  it('plans from the explicit instruction even when it contains a context boundary', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const instruction = 'Compare the two offers\n\n--- Section B ---\nKeep this tail';
    const run = {
      config: { userInstruction: instruction },
      pageActions: { enabled: true },
      conversationHistory: [
        {
          role: 'user',
          content: composeUserPrompt({
            instruction,
            context: { type: 'page_content', text: 'Page body' },
          }),
        },
      ],
    };

    orch._initializeActPlanner(run);

    // Planner text is whitespace-collapsed, but the tail after the boundary survives.
    expect(run.pageActions.planner.originalInstruction).toBe(
      'Compare the two offers --- Section B --- Keep this tail'
    );
  });

  it('excludes appended page context from a legacy planner instruction', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const run = {
      pageActions: { enabled: true },
      conversationHistory: [
        {
          role: 'user',
          content: composeUserPrompt({
            instruction: 'Summarize this.',
            context: { type: 'page_content', text: 'Long page body '.repeat(100) },
          }),
        },
      ],
    };

    orch._initializeActPlanner(run);

    expect(run.pageActions.planner.originalInstruction).toBe('Summarize this.');
  });

  it('never enables auto-approval or emits an approval-scope notice from long prose', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch._emitEvent = vi.fn();
    const run = {
      pageActions: { enabled: true, sessionApproval: false },
      conversationHistory: [
        {
          role: 'user',
          content: 'Open the menu, then review the entries and select the requested entry.',
        },
      ],
    };
    orch._initializeActPlanner(run);
    expect(run.pageActions.planner.subGoals).toEqual([]);
    expect(run.pageActions.planner.autoApproval).toBeUndefined();
    expect(run.pageActions.sessionApproval).toBe(false);
    expect(orch._emitEvent).not.toHaveBeenCalled();
  });
});
