import { describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { compileActProcedure, serializeActProcedureBlock } from '../src/act/ActProcedure.js';
import {
  getPageActionCheckpoint,
  listPageActionCheckpoints,
  resetPageActionCheckpointsForTests,
  savePageActionCheckpoint,
} from '../src/utils/pageActionCheckpoint.js';

function createStubSkillManager(overrides = {}) {
  return {
    resolveSkill(name) {
      if (overrides.resolveSkill) return overrides.resolveSkill(name);
      return null;
    },
    getEligibleSnapshot() {
      return overrides.eligibleSkills || [];
    },
    getSkillsList() {
      return overrides.eligibleSkills || [];
    },
    getSlashCommands() {
      return [];
    },
    hasSkill(name) {
      const names = (overrides.eligibleSkills || []).map((skill) => skill.name);
      return names.includes(name);
    },
    getSkillNames() {
      return (overrides.eligibleSkills || []).map((skill) => skill.name);
    },
    getSkillContent(name) {
      const skill = (overrides.eligibleSkills || []).find((entry) => entry.name === name);
      if (!skill) return null;
      return {
        name: skill.name,
        description: skill.description,
        instructions: skill.instructions || `Instructions for ${skill.name}`,
        type: 'built-in',
        metadata: {},
      };
    },
  };
}

describe('RunOrchestrator page actions', () => {
  function makeSnapshot() {
    return {
      snapshotId: 'page-snap-1',
      url: 'https://example.test/form',
      title: 'Example form',
      header: 'Current page',
      content: '[0] <input label="Search">\\n[1] <button label="Open details">',
      footer: 'End of page',
      elements: [
        { index: 0, tag: 'input', label: 'Search', type: 'text', sensitive: false },
        { index: 1, tag: 'button', label: 'Open details', text: 'Open details', sensitive: false },
      ],
    };
  }

  function makeCall(id, name, args) {
    return { id, function: { name, arguments: JSON.stringify(args) } };
  }

  async function waitForEvent(events, type) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (events.some((event) => event.type === type)) return;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error(`Timed out waiting for ${type}`);
  }

  it('continues unresolved checklist work before locking tools for final verification', async () => {
    const run = {
      id: 'planner-resume-run',
      config: { tools: [] },
      status: 'running',
      accumulatedText: 'I found the first result.',
      conversationHistory: [],
      resilience: { wrapUp: false, actPlannerContinuations: 0 },
      pageActions: {
        enabled: true,
        snapshot: makeSnapshot(),
        pageMutationOccurred: true,
        finalVerificationCompleted: false,
        pendingConfirmation: null,
        pendingUserInput: null,
        pendingManualIntervention: null,
        planner: {
          active: true,
          completedAt: null,
          subGoals: [
            {
              description: 'Find the result',
              status: 'completed',
              completionEvidence: {
                disposition: 'delivered_verified',
                evidenceKind: 'snapshot_captured',
              },
            },
            { description: 'Open and inspect it', status: 'in_progress' },
          ],
        },
      },
    };
    const orch = new RunOrchestrator(createStubSkillManager());
    const events = [];
    orch.activeRuns.set(run.id, run);
    orch._emitEvent = (_runId, event) => events.push(event);
    orch.execute = vi.fn().mockResolvedValue(undefined);

    await expect(orch._continueUnresolvedActPlanner(run)).resolves.toBe(true);

    expect(events.find((event) => event.type === 'continuation_start').reason).toBe(
      'unresolved_act_planner'
    );
    expect(run.pageActions.finalVerificationRequested).not.toBe(true);
    const tools = await orch._buildTools(run);
    expect(tools.some((tool) => tool.function.name === 'page_click')).toBe(true);
    expect(tools.some((tool) => tool.function.name === 'page_update_plan')).toBe(true);
  });

  it('skips already-satisfied mutations without confirmation or dispatch', async () => {
    let executed = 0;
    let probed = 0;
    let confirmations = 0;
    const snapshot = {
      ...makeSnapshot(),
      elements: [
        {
          index: 0,
          tag: 'input',
          label: 'Name',
          type: 'text',
          value: 'Ada',
          sensitive: false,
          editable: true,
        },
        {
          index: 1,
          tag: 'input',
          label: 'Team',
          type: 'text',
          value: 'Birch',
          sensitive: false,
          editable: true,
        },
        {
          index: 2,
          tag: 'select',
          label: 'Country',
          value: 'Japan',
          sensitive: false,
          editable: true,
        },
        {
          index: 3,
          tag: 'input',
          label: 'Volume',
          type: 'range',
          value: '70',
          sensitive: false,
          editable: true,
        },
      ],
    };
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => false,
      pageActionExecutor: async (_tabId, _actionName, _args, options = {}) => {
        // The live-target probe is not a dispatch: the content script answers
        // from the current control and only dispatches on the normal path.
        if (options.skipIfSatisfied === true) {
          probed += 1;
          return { success: true, alreadySatisfied: true, pageChanged: false };
        }
        executed += 1;
        return { success: true, snapshot };
      },
    });
    orch._emitEvent = () => {};
    orch._requestPageActionConfirmation = async () => {
      confirmations += 1;
      return false;
    };
    const runId = await orch.startRun({
      pageActions: true,
      pageActionsStrictMode: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.snapshot = snapshot;

    for (const [id, name, args] of [
      ['same-input', 'page_input', { snapshotId: 'page-snap-1', index: 0, text: 'Ada' }],
      ['same-select', 'page_select', { snapshotId: 'page-snap-1', index: 2, option: 'japan' }],
      ['same-range', 'page_set_value', { snapshotId: 'page-snap-1', index: 3, value: '70' }],
    ]) {
      const result = await orch.executeTool(runId, makeCall(id, name, args));
      expect(result.result).toMatchObject({
        alreadySatisfied: true,
        pageChanged: false,
        actionReceipt: {
          disposition: 'not_delivered',
          evidence: { kind: 'already_satisfied' },
        },
      });
    }
    expect(probed).toBe(3);
    expect(executed).toBe(0);
    expect(confirmations).toBe(0);
    expect(run.pageActions.budgets.mutation).toBe(0);

    // A real change still asks for approval; submit typing is never a no-op.
    const changed = await orch.executeTool(
      runId,
      makeCall('changed-input', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 1,
        text: 'Cedar',
      })
    );
    expect(changed.result.error).toBe('PAGE_ACTION_DENIED');
    const submitSame = await orch.executeTool(
      runId,
      makeCall('same-with-submit', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'Ada',
        submit: true,
      })
    );
    expect(submitSame.result.error).toBe('PAGE_ACTION_DENIED');
    expect(confirmations).toBe(2);
    expect(executed).toBe(0);
  });

  it('returns a not-delivered receipt for loop guards and recovers after fresh inspection', async () => {
    const calls = [];
    const snapshot = makeSnapshot();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => false,
      pageActionExecutor: async (_tabId, actionName) => {
        calls.push(actionName);
        if (actionName === 'clearPageActionSession') return { success: true };
        return { success: true, snapshot };
      },
    });
    orch._emitEvent = () => {};
    orch._requestPageActionConfirmation = async () => false;
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.snapshot = snapshot;
    run.pageActions.noProgressMutationCount = 3;

    const guard = await orch.executeTool(
      runId,
      makeCall('blocked-progress', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'Cedar',
      })
    );
    expect(guard.result).toMatchObject({
      error: 'PAGE_ACTION_NO_PROGRESS',
      actionReceipt: {
        disposition: 'not_delivered',
        evidence: { kind: 'no_progress_blocked' },
      },
    });
    expect(run.pageActions.lastBlockReason).toBe('loop_detected');
    expect(calls.filter((name) => name !== 'clearPageActionSession')).toEqual([]);

    const fresh = await orch.executeTool(runId, makeCall('fresh-state', 'page_get_state', {}));
    expect(fresh.result.snapshot).toBeTruthy();
    expect(run.pageActions.lastBlockReason).toBeNull();
    expect(calls.filter((name) => name !== 'clearPageActionSession')).toEqual(['page_get_state']);
  });

  it('advertises page tools only for an explicitly opted-in run', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const disabledId = await orch.startRun({ tool_choice: 'auto', sourceTabId: 7 });
    const disabled = await orch._buildTools(orch.activeRuns.get(disabledId));
    expect(disabled.map((tool) => tool.function.name)).not.toContain('page_get_state');

    const enabledId = await orch.startRun({
      tool_choice: 'auto',
      pageActions: true,
      sourceTabId: 7,
    });
    const enabledRun = orch.activeRuns.get(enabledId);
    const initialTools = await orch._buildTools(enabledRun);
    expect(orch._getEffectiveToolChoice(enabledRun)).toBe('auto');
    expect(initialTools.map((tool) => tool.function.name)).toEqual(['page_get_state']);
    enabledRun.pageActions.snapshot = makeSnapshot();
    const enabled = await orch._buildTools(enabledRun);
    const batchTool = enabled.find((tool) => tool.function.name === 'page_batch');
    expect(batchTool.function.parameters.properties.actions.items.properties).toMatchObject({
      query: { type: 'string', maxLength: 120 },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
    });
    expect(batchTool.function.parameters.properties.actions.items.properties.args).toBeUndefined();
    expect(orch._getEffectiveToolChoice(enabledRun)).toBe('auto');
    expect(enabled.map((tool) => tool.function.name)).toEqual(
      expect.arrayContaining([
        'page_get_state',
        'page_click',
        'page_input',
        'page_select',
        'page_scroll',
        'page_find_text',
        'page_wait',
        'page_batch',
      ])
    );

    const restricted = new RunOrchestrator(createStubSkillManager(), {
      pageActionAvailabilityProvider: async () => false,
    });
    await expect(
      restricted.startRun({
        tool_choice: 'auto',
        pageActions: true,
        sourceTabId: 7,
      })
    ).rejects.toMatchObject({
      code: 'PAGE_ACTION_UNAVAILABLE',
    });
  });

  it('executes page_find_text as bounded read-only observation', async () => {
    const calls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName, args) => {
        calls.push({ actionName, args });
        return {
          success: true,
          found: true,
          snapshotId: 'content-script-session',
          matches: ['Used - Good Nintendo Switch Lite'],
          elementIndices: [1],
          actionReceipt: {
            disposition: 'delivered_verified',
            evidence: { kind: 'text_search', matched: true },
          },
        };
      },
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    const run = orch.activeRuns.get(runId);
    run.pageActions.snapshot = makeSnapshot();

    const result = await orch.executeTool(
      runId,
      makeCall('find-text', 'page_find_text', { query: 'Used - Good' })
    );

    expect(result.result).toMatchObject({
      found: true,
      snapshotId: 'page-snap-1',
      actionReceipt: { disposition: 'delivered_verified' },
    });
    expect(calls).toEqual([{ actionName: 'page_find_text', args: { query: 'Used - Good' } }]);
    expect(run.pageActions.budgets).toMatchObject({ observation: 1, navigation: 0, mutation: 0 });
    expect(run.pageActions.repeatedActionCount).toBe(0);
  });

  it('requires confirmation before a default-mode mutation and executes once after approval', async () => {
    const calls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName, args) => {
        calls.push({ actionName, args });
        if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
        return { success: true, message: 'updated', snapshot: makeSnapshot() };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      pageActionsStrictMode: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));

    const actionPromise = orch.executeTool(
      runId,
      makeCall('click-1', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmation = events.find((event) => event.type === 'page_action_confirmation');
    expect(confirmation).toMatchObject({ action: 'page_click', risk: 'medium' });
    // Bounded origin/title context is included for the approval card.
    expect(confirmation.origin).toBe('example.test');
    expect(confirmation.title).toBe('Example form');
    expect(calls).toHaveLength(1);

    expect(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true)).toBe(true);
    const result = await actionPromise;
    expect(result.result.message).toBe('updated');
    expect(calls).toHaveLength(2);
    expect(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true)).toBe(false);
  });

  it('includes a bounded typed-text preview in the live card but not in the journal', async () => {
    const events = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : { success: true, message: 'updated', snapshot: makeSnapshot() },
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      pageActionsStrictMode: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    await orch.executeTool(runId, makeCall('preview-state', 'page_get_state', {}));

    const pending = orch.executeTool(
      runId,
      // A submit-capable entry still raises a card, and the preview belongs on
      // that card; plain typing no longer needs approval.
      makeCall('preview-input', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: `Draft ${'x'.repeat(320)}`,
        submit: true,
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmation = events.find((event) => event.type === 'page_action_confirmation');
    expect(confirmation.inputPreview).toHaveLength(280);
    expect(confirmation.inputPreview).toMatch(/^Draft /);
    expect(confirmation.args.text).toBeUndefined();
    expect(orch._journalEvent(confirmation).inputPreview).toBeUndefined();
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, false);
    await pending;
  });

  it('returns a verified receipt from an executor postcondition', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : {
              success: true,
              message: 'updated',
              snapshot: makeSnapshot(),
              actionReceipt: {
                disposition: 'delivered_verified',
                evidence: { kind: 'input_value_match', matched: true },
              },
            },
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('receipt-state', 'page_get_state', {}));

    const result = await orch.executeTool(
      runId,
      makeCall('receipt-input', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'hello',
      })
    );

    expect(result.result.actionReceipt).toEqual({
      disposition: 'delivered_verified',
      evidence: { kind: 'input_value_match', matched: true, changed: undefined },
    });
    expect(result.result.scopeDiff).toMatchObject({
      requiresFreshSnapshot: expect.any(Boolean),
      changedCount: expect.any(Number),
      regions: expect.any(Array),
    });
  });

  it('pauses for a safe manual step and forces fresh inspection on resume', async () => {
    const calls = [];
    const events = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionExecutor: async (_tabId, actionName) => {
        calls.push(actionName);
        if (actionName === 'clearPageActionSession') return { success: true };
        return { success: true, snapshot: makeSnapshot() };
      },
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('manual-state', 'page_get_state', {}));

    const pause = orch.executeTool(
      runId,
      makeCall('manual-pause', 'page_pause_for_user', {
        question: 'Complete the CAPTCHA in the visible tab, then resume.',
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const request = events.find((event) => event.type === 'page_manual_intervention_request');
    expect(request).toMatchObject({
      state: 'paused',
      question: expect.stringContaining('CAPTCHA'),
      activeTab: { tabId: 7, title: 'Example form', origin: 'https://example.test' },
    });

    const blocked = await orch.executeTool(
      runId,
      makeCall('manual-blocked', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    expect(blocked.result.error).toBe('PAGE_MANUAL_INTERVENTION_PENDING');
    expect(orch.resolvePageManualIntervention(runId, request.requestId, true)).toBe(true);
    await expect(pause).resolves.toMatchObject({ result: { resumed: true } });
    expect(orch.activeRuns.get(runId).pageActions.snapshot).toBeNull();
    expect(calls).toContain('clearPageActionSession');
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'page_manual_intervention_resumed', state: 'resumed' }),
      ])
    );

    const refreshed = await orch.executeTool(
      runId,
      makeCall('manual-refresh', 'page_get_state', {})
    );
    expect(refreshed.result.snapshot.snapshotId).toBe('page-snap-1');
  });

  it('pauses on an unresponsive mutation, resumes with inspection, and never replays it', async () => {
    const events = [];
    let mutations = 0;
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'page_get_state' || actionName === 'clearPageActionSession')
          return { success: true, snapshot: makeSnapshot() };
        mutations += 1;
        const error = new Error('May be showing a dialog.');
        error.code = 'PAGE_ACTION_UNRESPONSIVE';
        throw error;
      },
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      pageActionsStrictMode: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    await orch.executeTool(runId, makeCall('unresponsive-state', 'page_get_state', {}));
    const pending = orch.executeTool(
      runId,
      makeCall('unresponsive-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === 'page_action_confirmation')).toBe(true)
    );
    const confirmation = events.find((event) => event.type === 'page_action_confirmation');
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === 'page_manual_intervention_request')).toBe(true)
    );
    const request = events.find((event) => event.type === 'page_manual_intervention_request');
    expect(request.question).toContain('browser dialog');
    expect(orch.resolvePageManualIntervention(runId, request.requestId, true)).toBe(true);
    const result = await pending;
    expect(result.result.actionReceipt).toEqual({
      disposition: 'delivered_unverified',
      evidence: { kind: 'page_unresponsive' },
    });
    expect(result.result.snapshot.snapshotId).toBe('page-snap-1');
    expect(mutations).toBe(1);
  });

  it('quarantines an unresponsive tab when its manual-intervention pause expires', async () => {
    vi.useFakeTimers();
    const events = [];
    const quarantine = vi.fn(() => ({ tabId: 7, nextTargetTabId: null, available: false }));
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionTabFailureHandler: quarantine,
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
        const error = new Error('The page stopped responding.');
        error.code = 'PAGE_ACTION_UNRESPONSIVE';
        throw error;
      },
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      pageActionsStrictMode: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    await orch.executeTool(runId, makeCall('timeout-state', 'page_get_state', {}));
    const pending = orch.executeTool(
      runId,
      makeCall('timeout-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === 'page_action_confirmation')).toBe(true)
    );
    const confirmation = events.find((event) => event.type === 'page_action_confirmation');
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    await vi.waitFor(() =>
      expect(events.some((event) => event.type === 'page_manual_intervention_request')).toBe(true)
    );
    const manual = events.find((event) => event.type === 'page_manual_intervention_request');
    expect(manual).toBeTruthy();
    await vi.advanceTimersByTimeAsync(300_000);
    const result = await pending;
    expect(result.result).toMatchObject({
      error: 'PAGE_ACTION_UNRESPONSIVE',
      actionReceipt: {
        disposition: 'delivered_unverified',
        evidence: { kind: 'page_unresponsive' },
      },
    });
    expect(quarantine).toHaveBeenCalledWith(
      runId,
      7,
      expect.objectContaining({ code: 'PAGE_ACTION_UNRESPONSIVE' })
    );
    expect(orch.activeRuns.get(runId).pageActions.unavailableTabs.has(7)).toBe(true);
    vi.useRealTimers();
  });

  it('navigates a cross-origin HTTP link under the bounded Act lease', async () => {
    const linkSnapshot = () => ({
      ...makeSnapshot(),
      elements: [
        ...makeSnapshot().elements,
        {
          index: 2,
          tag: 'a',
          role: 'link',
          label: 'External docs',
          text: 'External docs',
          href: 'https://external.example/docs?token=secret',
        },
      ],
    });
    let currentUrl = 'https://example.test/form';
    const events = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: currentUrl }),
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'page_get_state') return { success: true, snapshot: linkSnapshot() };
        currentUrl = 'https://external.example/docs';
        return { success: true, navigated: true, navigationUrl: currentUrl };
      },
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('link-state', 'page_get_state', {}));

    const result = await orch.executeTool(
      runId,
      makeCall('link-click', 'page_click', { snapshotId: 'page-snap-1', index: 2 })
    );
    expect(result.result.navigated).toBe(true);
    expect(orch.activeRuns.get(runId).pageActions.allowedOrigins).toContain(
      'https://external.example'
    );
  });

  it('confirms model-entered unrequested cross-origin tab URLs before opening them', async () => {
    const events = [];
    const tabCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : { success: true },
      pageTabExecutor: async (_runId, actionName, args) => {
        tabCalls.push({ actionName, args });
        return { ready: true, openedTabId: 9, targetTabId: 9, tab: { tabId: 9, url: args.url } };
      },
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      pageActionsStrictMode: true,
      sourceTabId: 7,
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Review the current page.' }],
    });
    await orch.executeTool(runId, makeCall('external-state', 'page_get_state', {}));

    const pending = orch.executeTool(
      runId,
      makeCall('external-open', 'page_open_tab', {
        url: 'https://attacker.example/private-note',
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmation = events.find((event) => event.type === 'page_action_confirmation');
    expect(confirmation).toMatchObject({
      action: 'page_open_tab',
      destination: 'https://attacker.example/private-note',
      destinationOrigin: 'attacker.example',
    });
    expect(tabCalls).toHaveLength(0);

    expect(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true)).toBe(true);
    const result = await pending;
    expect(result.result.ready).toBe(true);
    expect(tabCalls).toHaveLength(1);
  });

  it('refuses a private or local tab destination from a public page', async () => {
    const tabCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : { success: true },
      pageTabExecutor: async (...call) => {
        tabCalls.push(call);
        return { ready: true, openedTabId: 9, targetTabId: 9 };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('private-state', 'page_get_state', {}));

    const result = await orch.executeTool(
      runId,
      makeCall('private-open', 'page_open_tab', { url: 'http://127.0.0.1:8080/admin' })
    );

    expect(result.result.error).toBe('PAGE_TAB_PRIVATE_DESTINATION');
    expect(tabCalls).toHaveLength(0);
  });

  it('blocks a direct page_click on a private link before dispatch', async () => {
    const calls = [];
    const linkedSnapshot = () => ({
      ...makeSnapshot(),
      elements: [
        { index: 0, tag: 'input', label: 'Search', type: 'text', sensitive: false },
        {
          index: 1,
          tag: 'a',
          role: 'link',
          label: 'Admin',
          text: 'Admin',
          href: 'http://127.0.0.1:8080/admin',
        },
      ],
    });
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        calls.push(actionName);
        if (actionName === 'page_get_state') return { success: true, snapshot: linkedSnapshot() };
        return { success: true };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('state', 'page_get_state', {}));

    const result = await orch.executeTool(
      runId,
      makeCall('private-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    expect(result.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(calls).toEqual(['page_get_state']);

    const enter = await orch.executeTool(
      runId,
      makeCall('private-enter', 'page_keypress', {
        snapshotId: 'page-snap-1',
        index: 1,
        key: 'Enter',
      })
    );
    expect(enter.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(calls).toEqual(['page_get_state']);
  });

  it('blocks a private document after a public page changes and keeps the stop sticky', async () => {
    let currentUrl = 'https://example.test/form';
    const calls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: currentUrl }),
      pageActionExecutor: async (_tabId, actionName) => {
        calls.push(actionName);
        return { success: true, snapshot: { ...makeSnapshot(), url: currentUrl } };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('public-state', 'page_get_state', {}));

    currentUrl = 'http://127.0.0.1:8080/admin';
    const blocked = await orch.executeTool(runId, makeCall('private-state', 'page_get_state', {}));
    expect(blocked.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(blocked.result.snapshot).toBeUndefined();
    expect(calls).toEqual(['page_get_state']);

    const again = await orch.executeTool(runId, makeCall('after-block', 'page_get_state', {}));
    expect(again.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(calls).toEqual(['page_get_state']);
  });

  it.each([
    ['page_open_tab', { url: 'https://example.test/redirect' }, { openedTabId: 9, targetTabId: 9 }],
    ['page_switch_tab', { tabId: 9 }, { targetTabId: 9 }],
    ['page_go_back', { tabId: 7 }, { targetTabId: 7 }],
  ])('blocks a redirected private owned tab for %s', async (actionName, args, extra) => {
    const tabCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, action) =>
        action === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : { success: true },
      pageTabExecutor: async (...call) => {
        tabCalls.push(call);
        return {
          ready: true,
          ...extra,
          tab: { tabId: extra.targetTabId, url: 'http://127.0.0.1:8080/admin' },
        };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('tab-state', 'page_get_state', {}));

    const result = await orch.executeTool(runId, makeCall('private-tab', actionName, args));
    expect(result.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(tabCalls).toHaveLength(1);
    expect(orch.activeRuns.get(runId).pageActions.siteBlocked).toBe(true);
    expect(orch.activeRuns.get(runId).pageActions.snapshot).toBeNull();
  });

  it('blocks a page_open_link that redirects to a private destination', async () => {
    const linkedSnapshot = () => ({
      ...makeSnapshot(),
      elements: [
        ...makeSnapshot().elements,
        {
          index: 2,
          tag: 'a',
          role: 'link',
          label: 'External docs',
          text: 'External docs',
          href: 'https://external.example/docs',
        },
      ],
    });
    const actionCalls = [];
    const tabCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: 'https://example.test/form' }),
      pageActionExecutor: async (_tabId, actionName) => {
        actionCalls.push(actionName);
        if (actionName === 'page_get_state') return { success: true, snapshot: linkedSnapshot() };
        if (actionName === 'page_open_link') {
          return {
            success: true,
            linkUrl: 'https://external.example/docs',
            snapshot: linkedSnapshot(),
            actionReceipt: {
              disposition: 'delivered_verified',
              evidence: { kind: 'link_resolved' },
            },
          };
        }
        return { success: true };
      },
      pageTabExecutor: async (...call) => {
        tabCalls.push(call);
        return {
          ready: true,
          targetTabId: 7,
          tab: { tabId: 7, url: 'http://127.0.0.1:8080/admin' },
        };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('link-state', 'page_get_state', {}));

    const result = await orch.executeTool(
      runId,
      makeCall('private-link', 'page_open_link', { snapshotId: 'page-snap-1', index: 2 })
    );
    expect(result.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(tabCalls).toHaveLength(1);
    expect(actionCalls).toContain('page_open_link');
  });

  it('blocks a private form action before click or Enter dispatch', async () => {
    const calls = [];
    const formSnapshot = () => ({
      ...makeSnapshot(),
      elements: [
        {
          index: 0,
          tag: 'input',
          label: 'Message',
          type: 'text',
          formActionOrigin: 'http://127.0.0.1:8080/submit',
        },
        {
          index: 1,
          tag: 'button',
          label: 'Send',
          type: 'submit',
          text: 'Send',
          formActionOrigin: 'http://127.0.0.1:8080/submit',
        },
      ],
    });
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        calls.push(actionName);
        if (actionName === 'page_get_state') return { success: true, snapshot: formSnapshot() };
        return { success: true };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('form-state', 'page_get_state', {}));

    const click = await orch.executeTool(
      runId,
      makeCall('form-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    const enter = await orch.executeTool(
      runId,
      makeCall('form-enter', 'page_keypress', {
        snapshotId: 'page-snap-1',
        index: 0,
        key: 'Enter',
      })
    );
    expect(click.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(enter.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(calls).toEqual(['page_get_state']);
  });

  it('blocks a delayed private redirect after a public tab open', async () => {
    let currentUrl = 'https://example.test/form';
    const tabCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: currentUrl }),
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: { ...makeSnapshot(), url: currentUrl } }
          : { success: true },
      pageTabExecutor: async (...call) => {
        tabCalls.push(call);
        return {
          ready: true,
          openedTabId: 9,
          targetTabId: 9,
          tab: { tabId: 9, url: 'https://example.test/next' },
        };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('public-state', 'page_get_state', {}));
    const opened = await orch.executeTool(
      runId,
      makeCall('public-open', 'page_open_tab', { url: 'https://example.test/next' })
    );
    expect(opened.result.ready).toBe(true);
    expect(tabCalls).toHaveLength(1);

    currentUrl = 'http://127.0.0.1:8080/admin';
    const blocked = await orch.executeTool(runId, makeCall('delayed-state', 'page_get_state', {}));
    expect(blocked.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(blocked.result.snapshot).toBeUndefined();
    expect(orch.activeRuns.get(runId).pageActions.siteBlocked).toBe(true);
  });

  it('keeps the trusted public source when the live tab redirects before a tab open', async () => {
    let currentUrl = 'https://example.test/form';
    const tabCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: currentUrl }),
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
      pageTabExecutor: async (...call) => {
        tabCalls.push(call);
        return { ready: true, openedTabId: 9, targetTabId: 9 };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('trusted-state', 'page_get_state', {}));
    currentUrl = 'http://127.0.0.1:8080/admin';

    const result = await orch.executeTool(
      runId,
      makeCall('after-redirect-open', 'page_open_tab', { url: 'http://127.0.0.1:8080/other' })
    );
    expect(result.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(tabCalls).toHaveLength(0);
    expect(orch.activeRuns.get(runId).pageActions.siteBlocked).toBe(true);
  });

  it('blocks an initial private redirect before the first inspection', async () => {
    const calls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: 'http://127.0.0.1:8080/admin' }),
      pageActionExecutor: async (_tabId, actionName) => {
        calls.push(actionName);
        return {
          success: true,
          snapshot: { ...makeSnapshot(), url: 'http://127.0.0.1:8080/admin' },
        };
      },
    });
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      sourceTabOrigin: 'https://example.test',
      tool_choice: 'auto',
    });

    const result = await orch.executeTool(runId, makeCall('initial-state', 'page_get_state', {}));
    expect(result.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(result.result.snapshot).toBeUndefined();
    expect(calls).toEqual([]);
    expect(orch.activeRuns.get(runId).pageActions.siteBlocked).toBe(true);
  });

  it('fails closed when a ready tab transition returns a malformed URL', async () => {
    const tabCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : { success: true },
      pageTabExecutor: async (...call) => {
        tabCalls.push(call);
        return {
          ready: true,
          openedTabId: 9,
          targetTabId: 9,
          tab: { tabId: 9, url: 'not a valid url' },
        };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('malformed-state', 'page_get_state', {}));

    const result = await orch.executeTool(
      runId,
      makeCall('malformed-open', 'page_open_tab', { url: 'https://example.test/next' })
    );
    expect(result.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(tabCalls).toHaveLength(1);
    expect(orch.activeRuns.get(runId).pageActions.siteBlocked).toBe(true);
  });

  it('fails closed when a ready tab transition has no settled URL', async () => {
    const tabCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : { success: true },
      pageTabExecutor: async (...call) => {
        tabCalls.push(call);
        return { ready: true, openedTabId: 9, targetTabId: 9 };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('unverified-state', 'page_get_state', {}));

    const result = await orch.executeTool(
      runId,
      makeCall('unverified-open', 'page_open_tab', { url: 'https://example.test/next' })
    );
    expect(result.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(tabCalls).toHaveLength(1);
    expect(orch.activeRuns.get(runId).pageActions.siteBlocked).toBe(true);
  });

  it('filters private owned-tab metadata from page_list_tabs', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : { success: true },
      pageTabExecutor: async () => ({
        targetTabId: 7,
        tabs: [
          { tabId: 7, title: 'Source', url: 'https://example.test/form' },
          { tabId: 9, title: 'Secret intranet', url: 'http://127.0.0.1:8080/secret' },
          { tabId: 10, title: 'Malformed', url: 'not a valid url' },
          { tabId: 11, title: 'Unsupported scheme', url: 'javascript:alert(1)' },
        ],
      }),
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('list-state', 'page_get_state', {}));

    const result = await orch.executeTool(runId, makeCall('list-tabs', 'page_list_tabs', {}));
    expect(result.result.tabs).toEqual([
      { tabId: 7, title: 'Source', url: 'https://example.test/form' },
    ]);
    expect(JSON.stringify(result.result)).not.toContain('Secret intranet');
    expect(JSON.stringify(result.result)).not.toContain('127.0.0.1');
    expect(JSON.stringify(result.result)).not.toContain('Malformed');
    expect(JSON.stringify(result.result)).not.toContain('Unsupported scheme');
  });

  it('stops Act when a WebMCP listing reports a private destination', async () => {
    const calls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        calls.push(actionName);
        const error = new Error('private destination');
        error.code = 'PAGE_ACTION_PRIVATE_DESTINATION';
        throw error;
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });

    const blocked = await orch.executeTool(runId, makeCall('mcp-list', 'page_webmcp_tools', {}));
    expect(blocked.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(orch.activeRuns.get(runId).pageActions.siteBlocked).toBe(true);

    const again = await orch.executeTool(
      runId,
      makeCall('mcp-list-again', 'page_webmcp_tools', {})
    );
    expect(again.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(calls).toEqual(['page_webmcp_tools']);
  });

  it('blocks WebMCP tools after a public page redirects privately', async () => {
    let currentUrl = 'https://example.test/form';
    const calls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: currentUrl }),
      pageActionExecutor: async (_tabId, actionName) => {
        calls.push(actionName);
        if (actionName === 'page_get_state') {
          return { success: true, snapshot: { ...makeSnapshot(), url: currentUrl } };
        }
        return { success: true, available: true, tools: [] };
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('mcp-public-state', 'page_get_state', {}));
    currentUrl = 'http://127.0.0.1:8080/admin';

    const result = await orch.executeTool(
      runId,
      makeCall('mcp-private-list', 'page_webmcp_tools', {})
    );
    expect(result.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(calls).toEqual(['page_get_state']);
    expect(orch.activeRuns.get(runId).pageActions.siteBlocked).toBe(true);
  });

  it('preserves unverified delivery when a private destination stops a tab open', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : { success: true },
      pageTabExecutor: async () => ({
        ready: true,
        openedTabId: 9,
        targetTabId: 9,
        tab: { tabId: 9, url: 'http://127.0.0.1:8080/admin' },
      }),
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('receipt-state', 'page_get_state', {}));
    const blocked = await orch.executeTool(
      runId,
      makeCall('private-tab-open', 'page_open_tab', { url: 'https://example.test/next' })
    );
    expect(blocked.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');

    const run = orch.activeRuns.get(runId);
    expect(run.pageActions.lastActionReceipt).toMatchObject({
      disposition: 'delivered_unverified',
    });
    expect(run.pageActions.recoveryCheckpoint).toMatchObject({
      actionName: 'page_open_tab',
      toolCallId: 'private-tab-open',
    });
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      status: 'uncertain_delivery',
      actionName: 'page_open_tab',
      toolCallId: 'private-tab-open',
      receipt: { disposition: 'delivered_unverified' },
    });

    await orch._saveActMissionSnapshot(run);
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      status: 'paused',
      actionName: 'page_open_tab',
      toolCallId: 'private-tab-open',
      receipt: { disposition: 'delivered_unverified' },
    });
    resetPageActionCheckpointsForTests();
  });

  it('stops the run when a page action reports a private destination', async () => {
    const calls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        calls.push(actionName);
        const error = new Error('private destination');
        error.code = 'PAGE_ACTION_PRIVATE_DESTINATION';
        throw error;
      },
    });
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });

    const blocked = await orch.executeTool(runId, makeCall('private-error', 'page_get_state', {}));
    expect(blocked.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(blocked.result.snapshot).toBeUndefined();
    expect(orch.activeRuns.get(runId).pageActions.siteBlocked).toBe(true);

    const again = await orch.executeTool(runId, makeCall('after-error', 'page_get_state', {}));
    expect(again.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(calls).toEqual(['page_get_state']);
  });

  it('does not prompt for a cross-origin destination named in the user request', async () => {
    const events = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : { success: true },
      pageTabExecutor: async (_runId, _actionName, args) => ({
        ready: true,
        openedTabId: 9,
        targetTabId: 9,
        tab: { tabId: 9, url: args.url },
      }),
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Open reports.example for me.' }],
    });
    await orch.executeTool(runId, makeCall('named-state', 'page_get_state', {}));

    const result = await orch.executeTool(
      runId,
      makeCall('named-open', 'page_open_tab', { url: 'https://reports.example/daily' })
    );
    expect(result.result.ready).toBe(true);
    expect(events.some((event) => event.type === 'page_action_confirmation')).toBe(false);
  });

  it('approves similar low/medium actions for the run but always confirms high risk', async () => {
    const events = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      pageActionsStrictMode: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    await orch.executeTool(runId, makeCall('state-session', 'page_get_state', {}));

    const firstAction = orch.executeTool(
      runId,
      makeCall('click-session', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const firstConfirmation = events.find((event) => event.type === 'page_action_confirmation');
    expect(
      orch.resolvePageActionDecision(runId, firstConfirmation.confirmationId, true, true)
    ).toBe(true);
    await firstAction;

    await orch.executeTool(runId, makeCall('state-session-after-click', 'page_get_state', {}));
    const run = orch.activeRuns.get(runId);
    expect(run.pageActions.sessionApproval).toBe(true);
    const ordinaryResult = await orch.executeTool(
      runId,
      makeCall('input-session', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'hello',
      })
    );
    expect(ordinaryResult.result.success).toBe(true);
    expect(events.filter((event) => event.type === 'page_action_confirmation')).toHaveLength(1);

    await orch.executeTool(runId, makeCall('state-session-before-high-risk', 'page_get_state', {}));
    run.pageActions.snapshot.elements[1] = {
      ...run.pageActions.snapshot.elements[1],
      label: 'Submit order',
      text: 'Submit order',
    };
    orch._mergePageActionElements(run, run.pageActions.snapshot);
    const confirmation = vi.spyOn(orch, '_requestPageActionConfirmation').mockResolvedValue(true);
    const highRiskResult = await orch.executeTool(
      runId,
      makeCall('click-session-high', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    expect(highRiskResult.result.success).toBe(true);
    expect(confirmation).toHaveBeenCalledTimes(1);
    expect(confirmation.mock.calls[0][4].risk).toBe('high');
  });

  it('treats approval timeout as no answer rather than a user denial', async () => {
    vi.useFakeTimers();
    try {
      const events = [];
      const orch = new RunOrchestrator(createStubSkillManager(), {
        pageActionExecutor: async (...args) =>
          args[1] === 'page_get_state'
            ? { success: true, snapshot: makeSnapshot() }
            : { success: true, snapshot: makeSnapshot() },
      });
      orch._emitEvent = (_runId, event) => events.push(event);
      const runId = await orch.startRun({
        pageActions: true,
        pageActionsStrictMode: true,
        sourceTabId: 7,
        tool_choice: 'auto',
        pageActionConfirmationTimeoutMs: 1_000,
      });
      await orch.executeTool(runId, makeCall('timeout-state', 'page_get_state', {}));
      const pending = orch.executeTool(
        runId,
        makeCall('timeout-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
      );
      await vi.advanceTimersByTimeAsync(1_001);
      const result = await pending;
      expect(result.result.error).toBe('PAGE_ACTION_DENIED');
      expect(orch.activeRuns.get(runId).pageActions.lastDeniedAction).toBeNull();
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'page_action_decision', timedOut: true }),
        ])
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('records a bounded denial, flags the card outcome, and nudges the planner', async () => {
    const events = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({
        success: true,
        snapshot: makeSnapshot(),
      }),
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      pageActionsStrictMode: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    const run = orch.activeRuns.get(runId);
    await orch.executeTool(runId, makeCall('deny-state', 'page_get_state', {}));

    const pending = orch.executeTool(
      runId,
      makeCall('deny-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmation = events.find((event) => event.type === 'page_action_confirmation');
    expect(orch.resolvePageActionDecision(runId, confirmation.confirmationId, false)).toBe(true);
    const result = await pending;
    expect(result.result.error).toBe('PAGE_ACTION_DENIED');

    // The bounded denial marker drives both the card outcome and the nudge.
    expect(run.pageActions.lastDeniedAction).toMatchObject({ action: 'page_click' });
    const decision = events.find((event) => event.type === 'page_action_decision');
    expect(decision).toMatchObject({ approved: false, action: 'page_click' });
    expect(orch._buildPageTaskProgressEvent(run).outcome.declined).toBe(true);

    // The next planner prompt carries the "do not repeat it" directive.
    const nudgePrompt = orch._buildSystemPrompt(run, []);
    expect(nudgePrompt).toContain('DECLINED ACTION');
    expect(nudgePrompt).toContain('page_click');
    expect(nudgePrompt).toContain('Do NOT repeat it');
  });

  it('allows trusted mode for ordinary controls but still blocks sensitive fields', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('state-2', 'page_get_state', {}));
    const result = await orch.executeTool(
      runId,
      makeCall('input-1', 'page_input', { snapshotId: 'page-snap-1', index: 0, text: 'hello' })
    );
    expect(result.result.success).toBe(true);

    await orch.executeTool(runId, makeCall('state-2-after-input', 'page_get_state', {}));
    const run = orch.activeRuns.get(runId);
    run.pageActions.snapshot.elements[0].sensitive = true;
    const blocked = await orch.executeTool(
      runId,
      makeCall('input-2', 'page_input', { snapshotId: 'page-snap-1', index: 0, text: 'secret' })
    );
    expect(blocked.result.error).toBe('PAGE_ACTION_BLOCKED');
  });

  it('rejects stale snapshot targets and returns a fresh inspection in the same tool result', async () => {
    let actionCalls = 0;
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => {
        actionCalls += 1;
        return { success: true, snapshot: makeSnapshot() };
      },
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('state-3', 'page_get_state', {}));
    const run = orch.activeRuns.get(runId);
    run.pageActions.snapshot.snapshotId = 'different-snapshot';
    const result = await orch.executeTool(
      runId,
      makeCall('click-2', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    expect(result.result.error).toBe('PAGE_STATE_STALE');
    expect(result.result.snapshot.snapshotId).toBe('page-snap-1');
    expect(result.result.message).toContain('fresh page snapshot is included');
    expect(actionCalls).toBe(2);
  });

  it('always performs a live page inspection instead of reusing a cached snapshot', async () => {
    let inspections = 0;
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'page_get_state') {
          inspections += 1;
          return {
            success: true,
            snapshot: { ...makeSnapshot(), title: `Inspection ${inspections}` },
          };
        }
        return { success: true };
      },
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });

    const first = await orch.executeTool(runId, makeCall('live-state-1', 'page_get_state', {}));
    const second = await orch.executeTool(runId, makeCall('live-state-2', 'page_get_state', {}));

    expect(inspections).toBe(2);
    expect(first.result.snapshot.title).toBe('Inspection 1');
    expect(second.result.snapshot.title).toBe('Inspection 2');
    expect(second.result.cacheHit).toBeUndefined();
  });

  it('requires a fresh inspection before any mutation after an unverified delivery', async () => {
    let mutationCalls = 0;
    let tabActionCalls = 0;
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageTabExecutor: async () => {
        tabActionCalls += 1;
        return { success: true };
      },
      pageActionExecutor: async (_tabId, actionName) => {
        if (['page_get_state', 'page_find_text'].includes(actionName))
          return { success: true, snapshot: makeSnapshot() };
        mutationCalls += 1;
        return {
          success: true,
          pageChanged: false,
          actionReceipt: {
            disposition: 'delivered_unverified',
            evidence: { kind: 'click_dispatch_unconfirmed', pageEffectObserved: false },
          },
        };
      },
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('unverified-state-1', 'page_get_state', {}));

    const firstMutation = await orch.executeTool(
      runId,
      makeCall('unverified-input-a', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'alpha',
      })
    );
    expect(firstMutation.result.actionReceipt.disposition).toBe('delivered_unverified');
    expect(
      (await orch._buildTools(orch.activeRuns.get(runId))).map((tool) => tool.function.name)
    ).toEqual(['page_get_state']);

    const blockedSearch = await orch.executeTool(
      runId,
      makeCall('unverified-text-search', 'page_find_text', { query: 'Ada' })
    );
    expect(blockedSearch.result.error).toBe('PAGE_ACTION_INSPECTION_REQUIRED');

    const blindMutation = await orch.executeTool(
      runId,
      makeCall('unverified-input-b', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'beta',
      })
    );
    expect(blindMutation.result.error).toBe('PAGE_ACTION_INSPECTION_REQUIRED');
    expect(blindMutation.result.actionReceipt.disposition).toBe('not_delivered');
    expect(mutationCalls).toBe(1);

    const blindNavigation = await orch.executeTool(
      runId,
      makeCall('unverified-open-tab', 'page_open_tab', { url: 'https://example.test/next' })
    );
    expect(blindNavigation.result.error).toBe('PAGE_ACTION_INSPECTION_REQUIRED');
    expect(tabActionCalls).toBe(0);

    await orch.executeTool(runId, makeCall('unverified-state-2', 'page_get_state', {}));
    expect(orch.activeRuns.get(runId).pageActions.reverifiedAfterUnverified).toBe(true);
    const inspectedMutation = await orch.executeTool(
      runId,
      makeCall('unverified-input-c', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'alpha',
      })
    );
    expect(inspectedMutation.result.actionReceipt.disposition).toBe('delivered_unverified');
    expect(mutationCalls).toBe(2);
    expect(orch.activeRuns.get(runId).pageActions.repeatedActionCount).toBe(2);
  });

  it('isolates a missing content-script bridge to the affected tab', async () => {
    const quarantine = vi.fn(() => ({ tabId: 7, nextTargetTabId: 12, available: true }));
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => {
        const error = new Error('Receiving end does not exist.');
        error.code = 'PAGE_ACTION_MESSAGE_FAILED';
        throw error;
      },
      pageActionTabFailureHandler: quarantine,
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });

    const result = await orch.executeTool(runId, makeCall('state-dead', 'page_get_state', {}));
    expect(result.result).toMatchObject({
      error: 'PAGE_TAB_UNAVAILABLE',
      code: 'PAGE_ACTION_MESSAGE_FAILED',
      handled: true,
      scope: 'tab',
      nextTargetTabId: 12,
    });
    expect(quarantine).toHaveBeenCalledWith(
      runId,
      7,
      expect.objectContaining({ code: 'PAGE_ACTION_MESSAGE_FAILED' })
    );
    const errorEvent = events.find(
      (event) => event.type === 'page_action_state' && event.state === 'error'
    );
    expect(errorEvent).toBeTruthy();
    expect(errorEvent.error).toContain('Reload the tab and try again');
  });

  it('classifies handshake and bridge failures as recoverable tab errors', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    for (const code of [
      'PAGE_ACTION_NO_CONTENT_SCRIPT',
      'PAGE_ACTION_MESSAGE_FAILED',
      'PAGE_ACTION_TIMEOUT',
      'PAGE_ACTION_NAVIGATION_FAILED',
      'PAGE_ACTION_NAVIGATION_TIMEOUT',
    ]) {
      const error = new Error('bridge down');
      error.code = code;
      expect(orch._isPageActionTabFailure(error)).toBe(true);
    }
    const navigation = new Error('page changed');
    navigation.code = 'PAGE_ACTION_NAVIGATED';
    expect(orch._isPageActionTabFailure(navigation)).toBe(false);
  });

  it('propagates a run-start handshake failure as one actionable error', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionAvailabilityProvider: async () => {
        const error = new Error(
          'Page actions are on, but the Prompt Paul content script is not connected to this tab. Reload the tab and try again.'
        );
        error.code = 'PAGE_ACTION_NO_CONTENT_SCRIPT';
        throw error;
      },
    });
    await expect(
      orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' })
    ).rejects.toMatchObject({
      code: 'PAGE_ACTION_NO_CONTENT_SCRIPT',
    });
  });

  it('clears the content-script session on the terminal error path via _terminateRun', async () => {
    const clearCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'clearPageActionSession') clearCalls.push(true);
        return { success: true, snapshot: makeSnapshot() };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });

    orch._terminateRun(runId, { type: 'error', error: 'boom' });

    expect(clearCalls).toHaveLength(1);
    // A kept mission defers the terminal sequence until its record is
    // durable; flush it before asserting emit/unregister.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events.some((event) => event.type === 'error')).toBe(true);
    expect(orch.activeRuns.has(runId)).toBe(false);
  });

  it('rebinds the run and skips a stale mutation after mid-run navigation', async () => {
    let currentUrl = 'https://example.test/form';
    const executorCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionDocumentProvider: async () => ({ url: currentUrl }),
      pageActionExecutor: async (_tabId, actionName) => {
        executorCalls.push(actionName);
        return {
          success: true,
          snapshot: { ...makeSnapshot(), url: currentUrl },
        };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });

    await orch.executeTool(runId, makeCall('state-nav', 'page_get_state', {}));
    expect(orch.activeRuns.get(runId).pageActions.documentUrl).toBe('https://example.test/form');

    // The tab navigates mid-run; the stale mutation must not be sent to the
    // new page. The live run adopts the new document and forces inspection.
    currentUrl = 'https://other.test/elsewhere';
    const changed = await orch.executeTool(
      runId,
      makeCall('input-nav', 'page_input', { snapshotId: 'page-snap-1', index: 0, text: 'hi' })
    );
    expect(changed.result.pageChanged).toBe(true);
    expect(changed.result.actionReceipt).toMatchObject({ disposition: 'not_delivered' });
    expect(executorCalls).toEqual(['page_get_state']);
    expect(orch.activeRuns.get(runId).pageActions.documentUrl).toBe('https://other.test/elsewhere');
    expect(orch.activeRuns.get(runId).pageActions.snapshot).toBeNull();
    expect(orch._getEffectiveToolChoice(orch.activeRuns.get(runId))).toBe('auto');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'page_action_warning', code: 'PAGE_ACTION_PAGE_CHANGED' })
    );

    const refreshed = await orch.executeTool(
      runId,
      makeCall('state-after-nav', 'page_get_state', {})
    );
    expect(refreshed.result.snapshot.url).toBe('https://other.test/elsewhere');
    expect(executorCalls).toEqual(['page_get_state', 'page_get_state']);
  });

  it('does not count entering a new route as quota progress', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionDocumentProvider: async () => ({ url: 'https://example.test/form' }),
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'page_get_state') {
          return { success: true, snapshot: { ...makeSnapshot(), routeId: 'aaaaaaaa' } };
        }
        return {
          success: true,
          snapshot: {
            ...makeSnapshot(),
            url: 'https://example.test/details',
            routeId: 'bbbbbbbb',
          },
          actionReceipt: {
            disposition: 'delivered_verified',
            evidence: { kind: 'route_changed' },
          },
        };
      },
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    const run = orch.activeRuns.get(runId);
    run.pageActions.planner = {
      active: false,
      subGoals: [],
      quota: { target: 2, done: [] },
      evidenceVersion: 0,
      lastUpdateEvidenceVersion: 0,
    };
    await orch.executeTool(runId, makeCall('state-route', 'page_get_state', {}));
    const result = await orch.executeTool(
      runId,
      makeCall('input-route', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'hi',
      })
    );
    expect(result.success).toBe(true);
    expect(run.pageActions.planner.quota.done).toEqual([]);
    // Route memory is kept even though it no longer credits the quota.
    expect(run.pageActions.memory.visited).toContain('route:bbbbbbbb');
  });

  it('records quota items only with fresh evidence and honors itemId identity', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Review 3 articles' }],
    });
    const call = (id, name, args) => orch.executeTool(runId, makeCall(id, name, args));
    expect(orch.activeRuns.get(runId).pageActions.planner.quota.target).toBe(3);

    await call('state-1', 'page_get_state', {});
    expect(
      (
        await call('note-1', 'page_record_note', {
          text: 'First article',
          item: 'Article A',
          itemId: 'a1',
        })
      ).result.quotaProgress
    ).toBe('1/3');
    expect(
      (
        await call('note-2', 'page_record_note', {
          text: 'Second article',
          item: 'Article B',
          itemId: 'b1',
        })
      ).result.quotaError
    ).toBe('PAGE_QUOTA_EVIDENCE_REQUIRED');

    await call('state-2', 'page_get_state', {});
    const duplicate = await call('note-3', 'page_record_note', {
      text: 'Same item, reworded',
      item: 'Article A revised',
      itemId: 'a1',
    });
    expect(duplicate.result.quotaProgress).toBeUndefined();
    expect(duplicate.result.quotaError).toBe('PAGE_QUOTA_ITEM_DUPLICATE');
    expect(
      (
        await call('note-4', 'page_record_note', {
          text: 'Second article again',
          item: 'Article B',
          itemId: 'b1',
        })
      ).result.quotaProgress
    ).toBe('2/3');
  });

  it('keeps an unexpected navigation unverified and forces a fresh snapshot', async () => {
    let currentUrl = 'https://example.test/form';
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionDocumentProvider: async () => ({ url: currentUrl }),
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'page_get_state') {
          return { success: true, snapshot: { ...makeSnapshot(), url: currentUrl } };
        }
        currentUrl = 'https://other.test/elsewhere';
        return {
          success: true,
          navigated: true,
          navigationUrl: currentUrl,
          actionReceipt: {
            disposition: 'delivered_verified',
            evidence: { kind: 'navigation_observed' },
          },
        };
      },
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });

    await orch.executeTool(runId, makeCall('state-unexpected', 'page_get_state', {}));
    const result = await orch.executeTool(
      runId,
      makeCall('input-unexpected', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'hi',
      })
    );
    expect(result.result.pageChanged).toBe(true);
    expect(result.result.actionReceipt).toMatchObject({
      disposition: 'delivered_unverified',
      evidence: { kind: 'page_changed_during_action' },
    });
    expect(orch.activeRuns.get(runId).pageActions.snapshot).toBeNull();
    expect(orch._getEffectiveToolChoice(orch.activeRuns.get(runId))).toBe('auto');
  });

  it('treats navigation from an approved non-link click as unexpected', async () => {
    let currentUrl = 'https://example.test/form';
    const events = [];
    const snapshot = () => ({
      ...makeSnapshot(),
      content: '[0] <input label="Search">\n[1] <button label="Toggle details">',
      elements: [
        { index: 0, tag: 'input', label: 'Search', type: 'text', sensitive: false },
        {
          index: 1,
          tag: 'button',
          label: 'Toggle details',
          text: 'Toggle details',
          sensitive: false,
        },
      ],
    });
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: currentUrl }),
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'page_get_state') {
          return { success: true, snapshot: { ...snapshot(), url: currentUrl } };
        }
        currentUrl = 'https://other.test/elsewhere';
        return { success: true, navigated: true, navigationUrl: currentUrl };
      },
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      pageActionsStrictMode: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    await orch.executeTool(runId, makeCall('state-approved', 'page_get_state', {}));

    const pending = orch.executeTool(
      runId,
      makeCall('click-approved', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmation = events.find((event) => event.type === 'page_action_confirmation');
    expect(confirmation).toBeTruthy();
    expect(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true)).toBe(true);

    const result = await pending;
    expect(result.result.actionReceipt).toMatchObject({ disposition: 'delivered_unverified' });
    expect(result.result.snapshot).toBeUndefined();
    expect(result.result.notice).toContain('Call page_get_state');
    expect(orch.activeRuns.get(runId).pageActions.snapshot).toBeNull();
  });

  it('serializes state-changing page calls from one provider turn', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7 });
    const run = orch.activeRuns.get(runId);
    const calls = [
      makeCall('first-mutation', 'page_input', { snapshotId: 'initial', index: 0, text: 'query' }),
      makeCall('second-mutation', 'page_select', {
        snapshotId: 'initial',
        index: 1,
        option: '4 stars and up',
      }),
    ];
    run.activeToolCalls = new Map(calls.map((call) => [call.id, call]));
    orch.execute = async () => {};
    let dispatched = 0;
    orch.executeTool = async () => {
      dispatched += 1;
      return {
        success: true,
        result: {
          actionReceipt: { disposition: 'delivered_verified' },
          snapshot: { snapshotId: 'refreshed' },
        },
      };
    };

    await orch._finalizeToolCall(run);

    expect(dispatched).toBe(1);
    const toolResults = run.conversationHistory.filter((message) => message.role === 'tool');
    expect(toolResults).toHaveLength(2);
    expect(toolResults[1].content).toContain('PAGE_ACTION_REFRESH_REQUIRED');
    expect(toolResults[1].content).toContain('current snapshot');
  });

  it('keeps observation and mutation budgets independent for long tasks', async () => {
    let pageY = 0;
    const snapshotAtPosition = () => ({
      ...makeSnapshot(),
      fingerprint: `page-position-${pageY}`,
      scroll: { x: 0, y: pageY },
    });
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'page_get_state')
          return { success: true, snapshot: snapshotAtPosition() };
        pageY += 1;
        return { success: true, snapshot: snapshotAtPosition() };
      },
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    for (let index = 0; index < 256; index += 1) {
      const result = await orch.executeTool(
        runId,
        makeCall(`scroll-${index}`, 'page_scroll', { direction: 'down' })
      );
      expect(result.result.error).toBeUndefined();
    }
    const exhausted = await orch.executeTool(
      runId,
      makeCall('scroll-256', 'page_scroll', { direction: 'down' })
    );
    expect(exhausted.result).toMatchObject({ error: 'PAGE_ACTION_LIMIT', budget: 'observation' });
    expect(orch.activeRuns.get(runId).pageActions.budgets.mutation).toBe(0);
  });

  it('emits an anonymous ACT outcome when a run terminates and a tracker is injected', async () => {
    const captured = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
      actRunOutcomeTracker: (aggregate) => captured.push(aggregate),
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    const run = orch.activeRuns.get(runId);
    run.pageActions.actions = 14;
    run.pageActions.budgets = { observation: 3, navigation: 1, mutation: 2 };
    run.pageActions.loopWarnings = 2;
    run.pageActions.planner = { ...run.pageActions.planner, replanCount: 1 };
    orch._terminateRun(runId, { type: 'complete' });

    expect(captured).toHaveLength(1);
    const aggregate = captured[0];
    expect(aggregate).toMatchObject({
      steps: 14,
      observation: 3,
      navigation: 1,
      mutation: 2,
      loopWarnings: 2,
      replanCount: 1,
    });
    expect(['done', 'failed', 'blocked']).toContain(aggregate.outcome);
    expect(JSON.stringify(aggregate)).not.toMatch(/page-snap-1|example\.test|Search/);
  });

  it('keeps an unfinished Act task as a bounded mission the user can continue', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Fill the public form' }],
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.planner = {
      active: true,
      completedAt: null,
      currentSubGoalIndex: 0,
      replanCount: 0,
      evidenceVersion: 1,
      lastUpdateEvidenceVersion: 1,
      subGoals: [
        { description: 'Fill the form', status: 'in_progress' },
        { description: 'Review it', status: 'pending' },
      ],
    };

    orch._terminateRun(runId, { type: 'complete' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const records = await listPageActionCheckpoints();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      runId,
      status: 'paused',
      instruction: 'Fill the public form',
    });
    expect(records[0].planner.subGoals).toHaveLength(2);
    const progress = events.filter((event) => event.type === 'page_task_progress').at(-1);
    expect(progress.outcome.hasMission).toBe(true);
    resetPageActionCheckpointsForTests();
  });

  it('does not keep a mission when the task finished verified', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const finished = {
      sourceTabId: 7,
      pageActions: {
        enabled: true,
        planner: { active: true, completedAt: Date.now(), subGoals: [] },
        actOutcome: { status: 'done', reason: null },
        lastActionReceipt: { disposition: 'delivered_verified' },
      },
    };
    expect(orch._shouldKeepActMission(finished)).toBe(false);
    expect(
      orch._shouldKeepActMission({
        ...finished,
        pageActions: {
          ...finished.pageActions,
          actOutcome: { status: 'blocked', reason: 'ambiguous' },
        },
      })
    ).toBe(true);
    expect(
      orch._shouldKeepActMission({
        ...finished,
        pageActions: {
          ...finished.pageActions,
          lastActionReceipt: { disposition: 'delivered_unverified' },
        },
      })
    ).toBe(true);
  });

  it('keeps an unfinished mission after a settled fresh inspection on a resumed run', async () => {
    resetPageActionCheckpointsForTests();
    await savePageActionCheckpoint({
      runId: 'mission-inspect',
      status: 'uncertain_delivery',
      sourceTabId: 7,
      targetTabId: 7,
      profileId: 'default',
      provider: 'api',
      instruction: 'Fill the public form',
      actionName: 'page_click',
      toolCallId: 'click-1',
      receipt: { disposition: 'delivered_unverified', evidence: { kind: 'snapshot_changed' } },
      planner: {
        active: true,
        currentSubGoalIndex: 0,
        replanCount: 0,
        subGoals: [
          { description: 'Fill the form', status: 'in_progress', attemptCount: 1 },
          { description: 'Review it', status: 'pending' },
        ],
      },
    });
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    orch._emitEvent = () => {};
    const checkpoint = await getPageActionCheckpoint('mission-inspect');
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: checkpoint.instruction }],
      actCheckpoint: checkpoint,
    });

    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));

    const record = await getPageActionCheckpoint(runId);
    expect(record).toMatchObject({
      runId,
      status: 'paused',
      // The verified inspection settled the unknown delivery: the mission
      // must not keep advertising it as unverified across resumes, nor keep
      // the identity of the settled action.
      receipt: null,
    });
    expect(record.actionName).toBe('');
    expect(orch.activeRuns.get(runId).pageActions.recoveryCheckpoint).toBe(null);
    expect(record.planner.subGoals).toHaveLength(2);
    resetPageActionCheckpointsForTests();
  });

  it('keeps an unfinished mission after a verified mutation', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    orch._emitEvent = () => {};
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Fill the public form' }],
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.planner = {
      active: true,
      completedAt: null,
      currentSubGoalIndex: 0,
      subGoals: [{ description: 'Fill the form', status: 'in_progress' }],
    };
    run.pageActions.lastActionReceipt = { disposition: 'delivered_verified' };

    await orch._settlePageActionCheckpoint(run, 'page_input', { id: 'input-1' }, 'hash', {
      disposition: 'delivered_verified',
    });

    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      runId,
      status: 'paused',
      receipt: { disposition: 'delivered_verified' },
    });
    resetPageActionCheckpointsForTests();
  });

  it('terminates even when the mission save never settles', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    orch.missionSaveTimeoutMs = 5;
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Fill the public form' }],
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.planner = {
      active: true,
      completedAt: null,
      currentSubGoalIndex: 0,
      subGoals: [{ description: 'Fill the form', status: 'in_progress' }],
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    orch._saveActMissionSnapshot = () => new Promise(() => {});

    orch._terminateRun(runId, { type: 'complete' });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(events.filter((event) => event.type === 'complete')).toHaveLength(1);
    expect(orch.activeRuns.has(runId)).toBe(false);
    expect(run.pageActions.missionAvailable).not.toBe(true);
    warn.mockRestore();
    resetPageActionCheckpointsForTests();
  });

  it('honors a second termination abort while a kept mission save is pending', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Fill the public form' }],
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.planner = {
      active: true,
      completedAt: null,
      currentSubGoalIndex: 0,
      subGoals: [{ description: 'Fill the form', status: 'in_progress' }],
    };

    orch._terminateRun(runId, { type: 'complete' });
    orch._terminateRun(runId, { type: 'aborted' }, { abortSignal: true });

    expect(run.abortController.signal.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events.filter((event) => event.type === 'complete')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'aborted')).toHaveLength(0);
    resetPageActionCheckpointsForTests();
  });

  it('keeps a non-planner mission after a settled fresh inspection', async () => {
    resetPageActionCheckpointsForTests();
    await savePageActionCheckpoint({
      runId: 'mission-no-planner',
      status: 'uncertain_delivery',
      sourceTabId: 7,
      targetTabId: 7,
      profileId: 'default',
      provider: 'api',
      instruction: 'Fill the public form',
      actionName: 'page_click',
      toolCallId: 'click-1',
      receipt: { disposition: 'delivered_unverified', evidence: { kind: 'snapshot_changed' } },
    });
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    orch._emitEvent = () => {};
    const checkpoint = await getPageActionCheckpoint('mission-no-planner');
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: checkpoint.instruction }],
      actCheckpoint: checkpoint,
    });
    // Non-planner run: _shouldKeepActMission is false once the inspection
    // reverifies the prior action, but the mission record must survive.
    orch.activeRuns.get(runId).pageActions.planner = { active: false, subGoals: [] };

    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));

    expect(await getPageActionCheckpoint(runId)).toMatchObject({ runId, status: 'paused' });
    resetPageActionCheckpointsForTests();
  });

  it('propagates a failed successor checkpoint write so the predecessor mission survives', async () => {
    resetPageActionCheckpointsForTests();
    await savePageActionCheckpoint({
      runId: 'mission-keep',
      status: 'paused',
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      instruction: 'Fill the public form',
      planner: {
        active: true,
        currentSubGoalIndex: 0,
        replanCount: 0,
        subGoals: [{ description: 'Fill the form', status: 'in_progress' }],
      },
    });
    const predecessor = await getPageActionCheckpoint('mission-keep');
    globalThis.chrome = {
      runtime: {},
      storage: {
        local: {
          get: vi.fn((keys, callback) => {
            const key = Array.isArray(keys) ? keys[0] : keys;
            callback({ [key]: structuredClone([predecessor]) });
          }),
          set: vi.fn(() => {
            throw new Error('checkpoint storage quota exceeded');
          }),
        },
      },
    };
    try {
      const orch = new RunOrchestrator(createStubSkillManager());
      orch._emitEvent = () => {};
      await expect(
        orch.startRun({
          pageActions: true,
          sourceTabId: 7,
          profileId: 'default',
          provider: 'api',
          tool_choice: 'auto',
          messages: [{ role: 'user', content: predecessor.instruction }],
          actCheckpoint: predecessor,
        })
      ).rejects.toThrow('checkpoint storage quota exceeded');
      expect(orch.activeRuns.size).toBe(0);
      expect(await getPageActionCheckpoint('mission-keep')).toMatchObject({
        runId: 'mission-keep',
        status: 'paused',
      });
    } finally {
      delete globalThis.chrome;
      resetPageActionCheckpointsForTests();
    }
  });

  it('advertises a kept mission only after its terminal record is saved', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Fill the public form' }],
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.planner = {
      active: true,
      completedAt: null,
      currentSubGoalIndex: 0,
      replanCount: 0,
      evidenceVersion: 1,
      lastUpdateEvidenceVersion: 1,
      subGoals: [
        { description: 'Fill the form', status: 'in_progress' },
        { description: 'Review it', status: 'pending' },
      ],
    };

    const progressBefore = events.filter((event) => event.type === 'page_task_progress').length;
    orch._terminateRun(runId, { type: 'complete' });
    // Nothing terminal is emitted before the record is durable, and the run
    // stays registered so the sequence is journaled in order.
    expect(events.filter((event) => event.type === 'page_task_progress')).toHaveLength(
      progressBefore
    );
    expect(orch.activeRuns.has(runId)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const progressEvents = events.filter((event) => event.type === 'page_task_progress');
    expect(progressEvents.at(-1)?.outcome.hasMission).toBe(true);
    const terminalIndex = events.findIndex((event) => event.type === 'complete');
    expect(events.indexOf(progressEvents.at(-1))).toBeLessThan(terminalIndex);
    expect(orch.activeRuns.has(runId)).toBe(false);
    expect(await listPageActionCheckpoints()).toMatchObject([{ runId, status: 'paused' }]);
    resetPageActionCheckpointsForTests();
  });

  it('reports an expired pause for a missing or disabled Act run', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager());
    expect(await orch.pauseActRunForChange('missing-run')).toEqual({
      success: false,
      expired: true,
      error: 'This Act task is no longer running.',
    });
    const runId = await orch.startRun({
      pageActions: false,
      sourceTabId: 7,
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Summarize this page' }],
    });
    expect(await orch.pauseActRunForChange(runId)).toEqual({
      success: false,
      expired: true,
      error: 'This Act task is no longer running.',
    });
    expect(orch.activeRuns.has(runId)).toBe(true);
    resetPageActionCheckpointsForTests();
  });

  it('pauses an active run into a resumable checkpoint preserving work and instruction', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'clearPageActionSession') return { success: true };
        return { success: true, snapshot: makeSnapshot() };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Archive Cedar' }],
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.documentUrl = 'https://example.test/queue';
    run.pageActions.budgets = { observation: 7, navigation: 3, mutation: 1 };
    run.pageActions.planner = {
      active: true,
      originalInstruction: 'Archive Cedar',
      currentSubGoalIndex: 0,
      replanCount: 1,
      subGoals: [
        { description: 'Archive Cedar', status: 'in_progress' },
        { description: 'Verify archived state', status: 'pending' },
      ],
    };

    const result = await orch.pauseActRunForChange(runId);

    expect(result).toEqual({ success: true, checkpointRunId: runId, instruction: 'Archive Cedar' });
    await waitForEvent(events, 'aborted');
    expect(orch.activeRuns.has(runId)).toBe(false);
    expect(run.abortController.signal.aborted).toBe(true);
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      runId,
      sourceTabId: 7,
      targetTabId: 7,
      sourceTabOrigin: 'https://example.test',
      profileId: 'default',
      provider: 'api',
      instruction: 'Archive Cedar',
      status: 'paused',
      budgets: { observation: 7, navigation: 3, mutation: 1 },
      planner: {
        active: true,
        currentSubGoalIndex: 0,
        replanCount: 1,
        subGoals: [
          { description: 'Archive Cedar', status: 'in_progress' },
          { description: 'Verify archived state', status: 'pending' },
        ],
      },
      receipt: null,
    });
    resetPageActionCheckpointsForTests();
  });

  it('marks pause uncertainty for an in-flight action and preserves its action identity', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'clearPageActionSession') return { success: true };
        return { success: true, snapshot: makeSnapshot() };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Archive Cedar' }],
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.currentActivityAction = 'page_click';
    run.pageActions.inFlightAction = { actionName: 'page_click', toolCallId: 'call-old' };

    const result = await orch.pauseActRunForChange(runId);

    expect(result.success).toBe(true);
    await waitForEvent(events, 'aborted');
    expect(run.pageActions.recoveryCheckpoint).toMatchObject({
      actionName: 'page_click',
      toolCallId: 'call-old',
      evidence: 'paused_during_action',
      savedAt: expect.any(Number),
    });
    expect(run.pageActions.lastActionReceipt).toEqual({
      disposition: 'in_flight',
      evidence: { kind: 'paused_during_action' },
    });
    expect(run.pageActions.reverifiedAfterUnverified).toBe(false);
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      runId,
      status: 'paused',
      actionName: 'page_click',
      toolCallId: 'call-old',
      receipt: { disposition: 'in_flight' },
    });
    resetPageActionCheckpointsForTests();
  });

  it('pauses immediately while a mutation is still pending and keeps it uncertain', async () => {
    resetPageActionCheckpointsForTests();
    let releaseClick;
    let clickStarted;
    const started = new Promise((resolve) => {
      clickStarted = resolve;
    });
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'clearPageActionSession') return { success: true };
        if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
        if (actionName === 'page_click') {
          clickStarted();
          return new Promise((resolve) => {
            releaseClick = resolve;
          });
        }
        return { success: true };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    orch._requestPageActionConfirmation = async () => true;
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Archive Cedar' }],
    });
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));
    const pendingClick = orch
      .executeTool(
        runId,
        makeCall('click-in-flight', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
      )
      .then(
        () => null,
        (error) => error
      );
    await started;

    const paused = await Promise.race([
      orch.pauseActRunForChange(runId),
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 500)),
    ]);

    expect(paused).toEqual({ success: true, checkpointRunId: runId, instruction: 'Archive Cedar' });
    await waitForEvent(events, 'aborted');
    expect(orch.activeRuns.has(runId)).toBe(false);
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      runId,
      status: 'paused',
      actionName: 'page_click',
      toolCallId: 'click-in-flight',
      receipt: { disposition: 'in_flight' },
    });
    releaseClick({ success: true, snapshot: makeSnapshot() });
    await pendingClick;
    resetPageActionCheckpointsForTests();
  });

  it('does not dispatch a tab mutation when pause lands during pre-dispatch persistence', async () => {
    resetPageActionCheckpointsForTests();
    const tabCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionDocumentProvider: async () => ({ url: 'https://example.test/form' }),
      pageActionExecutor: async (_tabId, actionName) =>
        actionName === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : { success: true },
      pageTabExecutor: async (_runId, actionName, args) => {
        tabCalls.push({ actionName, args });
        return {
          ready: true,
          openedTabId: 9,
          targetTabId: 9,
          tab: { tabId: 9, url: args.url },
        };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Open reports.example for me.' }],
    });
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));
    const originalSave = orch._savePageActionCheckpoint.bind(orch);
    orch._savePageActionCheckpoint = async (run, actionName, toolCall, actionHash) => {
      await originalSave(run, actionName, toolCall, actionHash);
      if (actionName === 'page_open_tab') await orch.pauseActRunForChange(run.id);
    };

    await expect(
      orch.executeTool(
        runId,
        makeCall('open-after-pause', 'page_open_tab', {
          url: 'https://reports.example/daily',
        })
      )
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(tabCalls).toEqual([]);
    await waitForEvent(events, 'aborted');
    expect(orch.activeRuns.has(runId)).toBe(false);
    resetPageActionCheckpointsForTests();
  });

  it('clears in-flight tracking when a mutation fails before dispatch', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
        const error = new Error('The target is covered.');
        error.code = 'PAGE_ACTION_TARGET_OCCLUDED';
        error.preDispatch = true;
        error.occluder = { tag: 'div', text: 'Overlay' };
        throw error;
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    orch._requestPageActionConfirmation = async () => true;
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Archive Cedar' }],
    });
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));
    const result = await orch.executeTool(
      runId,
      makeCall('covered-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );

    expect(result.result.error).toBe('PAGE_ACTION_TARGET_OCCLUDED');
    const run = orch.activeRuns.get(runId);
    expect(run.pageActions.inFlightAction).toBeNull();
    await orch.pauseActRunForChange(runId);
    await waitForEvent(events, 'aborted');
    expect(run.pageActions.recoveryCheckpoint).toBe(null);
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      runId,
      status: 'paused',
      receipt: null,
    });
    resetPageActionCheckpointsForTests();
  });

  it('settles handled tab-action failures as not_delivered without stale in-flight tracking', async () => {
    const cases = [
      {
        executor: async () => ({
          ready: false,
          tabError: { code: 'PAGE_ACTION_TAB_UNAVAILABLE', message: 'not ready' },
        }),
        expectedError: 'PAGE_TAB_UNAVAILABLE',
      },
      {
        executor: async () => {
          const error = new Error('Tab is not owned by this run.');
          error.code = 'PAGE_TAB_NOT_OWNED';
          throw error;
        },
        expectedError: 'PAGE_TAB_NOT_OWNED',
      },
    ];
    for (const scenario of cases) {
      resetPageActionCheckpointsForTests();
      const events = [];
      const orch = new RunOrchestrator(createStubSkillManager(), {
        pageActionPolicyProvider: async () => true,
        pageActionExecutor: async (_tabId, actionName) =>
          actionName === 'page_get_state'
            ? { success: true, snapshot: makeSnapshot() }
            : { success: true },
        pageTabExecutor: scenario.executor,
      });
      orch._emitEvent = (_runId, event) => events.push(event);
      const runId = await orch.startRun({
        pageActions: true,
        sourceTabId: 7,
        profileId: 'default',
        provider: 'api',
        tool_choice: 'auto',
        messages: [{ role: 'user', content: 'Switch to that tab.' }],
      });
      await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));
      const result = await orch.executeTool(
        runId,
        makeCall('switch-1', 'page_switch_tab', { tabId: 9 })
      );

      expect(result.result.error).toBe(scenario.expectedError);
      const run = orch.activeRuns.get(runId);
      expect(run.pageActions.inFlightAction).toBeNull();
      expect(run.pageActions.lastActionReceipt?.disposition).toBe('not_delivered');
      // The pre-dispatch checkpoint write is settled (cleared) before pause,
      // never left in_flight.
      expect(await getPageActionCheckpoint(runId)).toBe(null);
      await orch.pauseActRunForChange(runId);
      await waitForEvent(events, 'aborted');
      expect(run.pageActions.recoveryCheckpoint).toBe(null);
      const pausedCheckpoint = await getPageActionCheckpoint(runId);
      expect(pausedCheckpoint).toMatchObject({ runId, status: 'paused' });
      expect(pausedCheckpoint.receipt?.disposition).not.toBe('in_flight');
      expect(pausedCheckpoint.receipt?.disposition).not.toBe('delivered_unverified');
    }
    resetPageActionCheckpointsForTests();
  });

  it('keeps the start-time origin when a pause happens before any snapshot', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager());
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      sourceTabOrigin: 'https://example.test:8443',
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Archive Cedar' }],
    });
    const run = orch.activeRuns.get(runId);
    expect(run.pageActions.snapshot).toBe(null);
    expect(run.pageActions.documentUrl).toBe(null);

    const result = await orch.pauseActRunForChange(runId);

    expect(result).toEqual({ success: true, checkpointRunId: runId, instruction: 'Archive Cedar' });
    await waitForEvent(events, 'aborted');
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      runId,
      status: 'paused',
      sourceTabOrigin: 'https://example.test:8443',
    });
    resetPageActionCheckpointsForTests();
  });

  it('marks pause uncertainty for an unverified live receipt', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'clearPageActionSession') return { success: true };
        return { success: true, snapshot: makeSnapshot() };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Fill the form' }],
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.lastActionReceipt = {
      disposition: 'delivered_unverified',
      evidence: { kind: 'snapshot_changed' },
    };
    run.pageActions.reverifiedAfterUnverified = false;
    run.pageActions.currentActivityAction = 'page_input';

    const result = await orch.pauseActRunForChange(runId);

    expect(result.success).toBe(true);
    await waitForEvent(events, 'aborted');
    expect(run.pageActions.recoveryCheckpoint).toMatchObject({
      actionName: 'page_input',
      toolCallId: '',
      evidence: 'paused_during_action',
    });
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      runId,
      status: 'paused',
      actionName: 'page_input',
      toolCallId: '',
      receipt: { disposition: 'in_flight' },
    });
    resetPageActionCheckpointsForTests();
  });

  it('does not mark pause uncertainty after a verified inspection', async () => {
    resetPageActionCheckpointsForTests();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'clearPageActionSession') return { success: true };
        return { success: true, snapshot: makeSnapshot() };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Archive Cedar' }],
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.lastActionReceipt = {
      disposition: 'delivered_unverified',
      evidence: { kind: 'snapshot_changed' },
    };
    run.pageActions.reverifiedAfterUnverified = false;

    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));
    expect(run.pageActions.reverifiedAfterUnverified).toBe(true);
    expect(run.pageActions.recoveryCheckpoint).toBe(null);

    const result = await orch.pauseActRunForChange(runId);

    expect(result.success).toBe(true);
    await waitForEvent(events, 'aborted');
    expect(run.pageActions.recoveryCheckpoint).toBe(null);
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      runId,
      status: 'paused',
      actionName: '',
      receipt: null,
    });
    resetPageActionCheckpointsForTests();
  });

  it('pause aborts a run waiting for approval and invalidates the old confirmation', async () => {
    resetPageActionCheckpointsForTests();
    const calls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        calls.push(actionName);
        if (actionName === 'clearPageActionSession') return { success: true };
        return { success: true, snapshot: makeSnapshot() };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      pageActionsStrictMode: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Archive Cedar' }],
    });
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));

    const actionOutcome = orch
      .executeTool(
        runId,
        makeCall('click-1', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
      )
      .then(
        () => null,
        (error) => error
      );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmation = events.find((event) => event.type === 'page_action_confirmation');
    expect(confirmation).toBeTruthy();
    expect(calls).not.toContain('page_click');

    const result = await orch.pauseActRunForChange(runId);

    expect(result).toEqual({ success: true, checkpointRunId: runId, instruction: 'Archive Cedar' });
    const actionError = await actionOutcome;
    expect(actionError?.name).toBe('AbortError');
    expect(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true)).toBe(false);
    await waitForEvent(events, 'aborted');
    expect(orch.activeRuns.has(runId)).toBe(false);
    expect(await getPageActionCheckpoint(runId)).toMatchObject({ runId, status: 'paused' });

    // A late tool call or approval decision after termination has no effect.
    const lateResult = await orch.executeTool(
      runId,
      makeCall('click-late', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    expect(lateResult.result.error).toBe('PAGE_ACTIONS_DISABLED');
    expect(calls).not.toContain('page_click');
    expect(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true)).toBe(false);
    resetPageActionCheckpointsForTests();
  });

  it('restores consumed budgets and uncertain recovery from a paused checkpoint with a fresh planner', async () => {
    resetPageActionCheckpointsForTests();
    await savePageActionCheckpoint({
      runId: 'prior-run',
      status: 'paused',
      sourceTabId: 7,
      targetTabId: 7,
      sourceTabOrigin: 'https://example.test/queue',
      profileId: 'default',
      provider: 'api',
      instruction: 'Archive Cedar',
      actionName: 'page_click',
      toolCallId: 'call-old',
      budgets: { observation: 4, navigation: 2, mutation: 1 },
      planner: {
        active: true,
        currentSubGoalIndex: 1,
        replanCount: 2,
        subGoals: [
          { description: 'Archive Cedar', status: 'completed' },
          { description: 'Verify Cedar archived', status: 'in_progress' },
          { description: 'Report result', status: 'pending' },
        ],
      },
      receipt: { disposition: 'in_flight', evidence: { kind: 'paused_during_action' } },
    });
    const pausedCheckpoint = await getPageActionCheckpoint('prior-run');
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'clearPageActionSession') return { success: true };
        return { success: true, snapshot: makeSnapshot() };
      },
    });
    orch._emitEvent = () => {};

    const successorId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Brisbane only, skip anything fixed since' }],
      actCheckpoint: { ...pausedCheckpoint, planner: null },
    });
    const successor = orch.activeRuns.get(successorId);

    expect(successor.pageActions.budgets).toEqual({ observation: 4, navigation: 2, mutation: 1 });
    expect(successor.pageActions.actions).toBe(7);
    expect(successor.pageActions.snapshot).toBe(null);
    expect(successor.pageActions.documentUrl).toBe(null);
    expect(successor.pageActions.lastActionReceipt).toBe(null);
    expect(successor.pageActions.reverifiedAfterUnverified).toBe(false);
    expect(successor.pageActions.recoveryCheckpoint).toEqual({
      actionName: 'page_click',
      toolCallId: 'call-old',
      evidence: 'unknown_delivery_after_restart_or_task_change',
      savedAt: expect.any(Number),
    });
    expect(successor.pageActions.planner).toMatchObject({
      active: false,
      originalInstruction: 'Brisbane only, skip anything fixed since',
      subGoals: [],
    });
    expect(await getPageActionCheckpoint(successorId)).toMatchObject({
      runId: successorId,
      status: 'in_flight',
      instruction: 'Brisbane only, skip anything fixed since',
      sourceTabId: 7,
      sourceTabOrigin: 'https://example.test',
      budgets: { observation: 4, navigation: 2, mutation: 1 },
      planner: null,
      receipt: { disposition: 'in_flight' },
      outcome: null,
    });
    expect(await getPageActionCheckpoint('prior-run')).toBe(null);
    resetPageActionCheckpointsForTests();
  });
});

describe('RunOrchestrator saved procedure replay', () => {
  function compileProcedure(
    receipts = [{ tool: 'page_click', label: 'Continue', role: 'button' }]
  ) {
    const result = compileActProcedure({
      actOutcome: { status: 'done', reason: null },
      origin: 'https://example.test/form',
      now: '2026-01-02T03:04:05.000Z',
      receipts: receipts.map((receipt) => ({
        disposition: 'delivered_verified',
        riskClass: 'low',
        ...receipt,
      })),
    });
    if (!result.ok) throw new Error(result.reason);
    return result.procedure;
  }

  function skillManagerFor(instructions) {
    return createStubSkillManager({
      resolveSkill: (name) =>
        name === 'fast-skill' ? { name, description: 'Fast', instructions, type: 'custom' } : null,
    });
  }

  it('replays the saved steps with zero provider calls and terminates done', async () => {
    const procedure = compileProcedure();
    const orch = new RunOrchestrator(
      skillManagerFor(`Do the thing.\n\n${serializeActProcedureBlock(procedure)}`)
    );
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    orch.executeTool = vi.fn(async (_runId, call) => {
      if (call.function.name === 'page_get_state') {
        return {
          result: {
            snapshot: {
              snapshotId: 'snap-1',
              url: 'https://example.test/form',
              elements: [{ index: 0, role: 'button', label: 'Continue', sensitive: false }],
            },
          },
        };
      }
      return { result: { actionReceipt: { disposition: 'delivered_verified' } } };
    });
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      requestedSkill: 'fast-skill',
      actProcedure: true,
      actProcedureValues: {},
      tool_choice: 'auto',
    });
    const run = orch.activeRuns.get(runId);

    expect(
      orch._shouldKeepActMission({
        sourceTabId: 7,
        pageActions: {
          enabled: true,
          procedureCompleted: true,
          planner: { active: true, completedAt: null },
        },
      })
    ).toBe(false);

    await expect(orch._replaySavedProcedure(run)).resolves.toBe(true);

    expect(run.pageActions.procedureCompleted).toBe(true);
    const terminal = events.find((event) => event.type === 'complete');
    expect(terminal).toMatchObject({
      actOutcome: { status: 'done', reason: null },
      content: expect.stringContaining('no model calls'),
    });
  });

  it('hands a bailout back to the model with the remaining steps', async () => {
    const procedure = compileProcedure([
      { tool: 'page_click', label: 'Continue', role: 'button' },
      { tool: 'page_click', label: 'Apply', role: 'button' },
    ]);
    const orch = new RunOrchestrator(
      skillManagerFor(`Do the thing.\n\n${serializeActProcedureBlock(procedure)}`)
    );
    orch.executeTool = vi.fn(async (_runId, call) => {
      if (call.function.name === 'page_get_state') {
        return {
          result: {
            snapshot: {
              snapshotId: 'snap-1',
              url: 'https://example.test/form',
              elements: [
                { index: 0, role: 'button', label: 'Continue', sensitive: false },
                { index: 1, role: 'button', label: 'Apply', sensitive: false },
              ],
            },
          },
        };
      }
      return {
        result: {
          actionReceipt: {
            disposition: 'delivered_unverified',
            evidence: { kind: 'executor_success_without_postcondition' },
          },
        },
      };
    });
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      requestedSkill: 'fast-skill',
      actProcedure: true,
      actProcedureValues: {},
      tool_choice: 'auto',
    });
    const run = orch.activeRuns.get(runId);

    await expect(orch._replaySavedProcedure(run)).resolves.toBe(false);

    expect(run.pageActions.procedureCompleted).not.toBe(true);
    const handoff = run.conversationHistory.at(-1);
    expect(handoff.role).toBe('user');
    expect(handoff.content).toContain('stopped at step 0 (delivered_unverified)');
    expect(handoff.content).toContain('Remaining steps:');
    expect(handoff.content).toContain('Apply');
    expect(handoff.content).toContain('may have landed');
  });

  it('maps a value slot to the tool argument', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const run = { id: 'procedure-args', pageActions: {}, abortController: new AbortController() };
    orch.executeTool = vi.fn(async () => ({
      actionReceipt: { disposition: 'delivered_verified' },
    }));

    await orch._executeProcedureAction(run, {
      tool: 'page_select',
      index: 2,
      snapshotId: 'snap-1',
      value: 'Japan',
      step: { index: 0, valueSlot: { key: 'select_1' } },
    });

    expect(orch.executeTool).toHaveBeenCalledWith(
      'procedure-args',
      expect.objectContaining({
        function: expect.objectContaining({
          name: 'page_select',
          arguments: JSON.stringify({ snapshotId: 'snap-1', index: 2, option: 'Japan' }),
        }),
      })
    );
  });

  it('attaches a compiled procedure to a done terminal event', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => false,
      pageActionExecutor: async () => ({ success: true }),
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      sourceTabOrigin: 'https://example.test',
      tool_choice: 'auto',
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.snapshot = { snapshotId: 'snap-1', url: 'https://example.test/form' };
    run.pageActions.procedureSteps = [
      {
        tool: 'page_click',
        disposition: 'delivered_verified',
        role: 'button',
        label: 'Continue',
        sensitive: false,
        riskClass: 'low',
        expect: { type: 'state_change' },
      },
    ];

    orch._terminateRun(runId, { type: 'complete', content: 'Finished.' });

    const terminal = events.find((event) => event.type === 'complete');
    expect(terminal.actProcedure).toMatchObject({
      version: 1,
      origin: 'https://example.test',
      steps: [{ index: 0, tool: 'page_click', label: 'Continue' }],
    });
  });
});

describe('RunOrchestrator Act autonomy and errands', () => {
  function makeSnapshot() {
    return {
      snapshotId: 'page-snap-1',
      url: 'https://example.test/form',
      title: 'Example form',
      header: 'Current page',
      content: '[0] <input label="Search">\n[1] <button label="Open details">',
      footer: 'End of page',
      elements: [
        { index: 0, tag: 'input', label: 'Search', type: 'text', sensitive: false },
        { index: 1, tag: 'button', label: 'Open details', text: 'Open details', sensitive: false },
      ],
    };
  }

  function makeCall(id, name, args) {
    return { id, function: { name, arguments: JSON.stringify(args) } };
  }

  async function waitForEvent(events, type) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (events.some((event) => event.type === type)) return;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error(`Timed out waiting for ${type}`);
  }

  it('auto-approves ordinary low and medium actions by default and still confirms high risk', async () => {
    const events = [];
    const executed = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionExecutor: async (_tabId, actionName) => {
        executed.push(actionName);
        return { success: true, snapshot: makeSnapshot() };
      },
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    await orch.executeTool(runId, makeCall('auto-state', 'page_get_state', {}));

    const click = await orch.executeTool(
      runId,
      makeCall('auto-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    expect(click.result.success).toBe(true);
    const input = await orch.executeTool(
      runId,
      makeCall('auto-input', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'hello',
      })
    );
    expect(input.result.success).toBe(true);
    expect(events.some((event) => event.type === 'page_action_confirmation')).toBe(false);

    await orch.executeTool(runId, makeCall('auto-state-2', 'page_get_state', {}));
    const run = orch.activeRuns.get(runId);
    run.pageActions.snapshot.elements[1] = {
      ...run.pageActions.snapshot.elements[1],
      label: 'Submit order',
      text: 'Submit order',
    };
    orch._mergePageActionElements(run, run.pageActions.snapshot);
    const pending = orch.executeTool(
      runId,
      makeCall('high-risk-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    await waitForEvent(events, 'page_action_confirmation');
    const confirmation = events.find((event) => event.type === 'page_action_confirmation');
    expect(confirmation).toMatchObject({ action: 'page_click', risk: 'high' });
    expect(executed.filter((name) => name === 'page_click')).toHaveLength(1);
    expect(orch.resolvePageActionDecision(runId, confirmation.confirmationId, false)).toBe(true);
    const denied = await pending;
    expect(denied.result.error).toBe('PAGE_ACTION_DENIED');
    expect(executed.filter((name) => name === 'page_click')).toHaveLength(1);
  });

  it('uses the strict-mode setting provider to require confirmation for ordinary actions', async () => {
    const events = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionStrictModeProvider: async () => true,
      pageActionExecutor: async () => ({ success: true, snapshot: makeSnapshot() }),
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    expect(orch.activeRuns.get(runId).pageActions.strictMode).toBe(true);
    await orch.executeTool(runId, makeCall('strict-state', 'page_get_state', {}));

    const pending = orch.executeTool(
      runId,
      makeCall('strict-input', 'page_input', {
        snapshotId: 'page-snap-1',
        index: 0,
        text: 'hello',
      })
    );
    await waitForEvent(events, 'page_action_confirmation');
    const confirmation = events.find((event) => event.type === 'page_action_confirmation');
    expect(confirmation).toMatchObject({ action: 'page_input', risk: 'low' });
    expect(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true)).toBe(true);
    await expect(pending).resolves.toMatchObject({ result: { success: true } });
  });

  it('runs an errand in a dedicated background owned tab and never targets the source tab', async () => {
    const events = [];
    const pageCalls = [];
    const tabCalls = [];
    const registrar = vi.fn();
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: 'https://source.example/page' }),
      pageActionExecutor: async (tabId, actionName) => {
        pageCalls.push({ tabId, actionName });
        return {
          success: true,
          snapshot: { ...makeSnapshot(), url: 'https://errand.example/queue' },
        };
      },
      pageTabExecutor: async (_runId, actionName, args) => {
        tabCalls.push({ actionName, args });
        return {
          errand: true,
          ready: true,
          openedTabId: 9,
          targetTabId: 9,
          tab: { tabId: 9, url: args.url },
        };
      },
      pageTabRunRegistrar: registrar,
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      pageActions: true,
      errand: true,
      errandUrl: 'https://errand.example/queue?token=supersecret#fragment',
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    const run = orch.activeRuns.get(runId);
    expect(tabCalls).toEqual([
      { actionName: 'page_errand_start', args: { url: 'https://errand.example/queue' } },
    ]);
    expect(registrar).toHaveBeenCalledWith(runId, 7, { errand: true });
    expect(run.sourceTabId).toBe(7);
    expect(run.pageActions).toMatchObject({
      errand: true,
      targetTabId: 9,
      trustedSourceUrl: 'https://errand.example/queue',
    });

    const observed = await orch.executeTool(runId, makeCall('errand-state', 'page_get_state', {}));
    expect(observed.result.snapshot.url).toBe('https://errand.example/queue');
    expect(pageCalls).toEqual([{ tabId: 9, actionName: 'page_get_state' }]);
    expect(orch._buildPageTaskProgressEvent(run)).toMatchObject({ errand: true });

    const record = orch._buildActMissionRecord(run, { status: 'paused' });
    expect(record).toMatchObject({
      sourceTabId: 9,
      targetTabId: 9,
      sourceTabOrigin: 'https://errand.example',
    });
    expect(JSON.stringify(record)).not.toContain('supersecret');
    expect(JSON.stringify(record)).not.toContain('token');

    // If the errand work tab is gone, its mission never falls back to the
    // user's source tab and is not retained for resume.
    run.pageActions.targetTabId = null;
    run.pageActions.actOutcome = { status: 'blocked', reason: 'page_closed' };
    const lost = orch._buildActMissionRecord(run, { status: 'paused' });
    expect(lost.sourceTabId).toBeNull();
    expect(lost.targetTabId).toBeNull();
    expect(orch._shouldKeepActMission(run)).toBe(false);
  });

  it('seeds an errand from the source tab URL when no errandUrl is given', async () => {
    const tabCalls = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: 'https://source.example/queue' }),
      pageTabExecutor: async (_runId, actionName, args) => {
        tabCalls.push({ actionName, args });
        return { errand: true, ready: true, openedTabId: 9, targetTabId: 9 };
      },
    });
    orch._emitEvent = () => {};
    await orch.startRun({
      pageActions: true,
      errand: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    expect(tabCalls).toEqual([
      { actionName: 'page_errand_start', args: { url: 'https://source.example/queue' } },
    ]);
  });

  it('rejects an invalid errand before creating a tab and reports bounded failures', async () => {
    const tabCalls = [];
    const disposer = vi.fn(async () => {});
    const make = (options = {}) =>
      new RunOrchestrator(createStubSkillManager(), {
        pageActionDocumentProvider: async () => ({ url: 'https://source.example/page' }),
        pageTabExecutor: async (_runId, actionName, args) => {
          tabCalls.push({ actionName, args });
          return { ready: true, openedTabId: 9, targetTabId: 9 };
        },
        pageTabRunDisposer: disposer,
        ...options,
      });

    await expect(
      make().startRun({ pageActions: true, errand: true, sourceTabId: null, tool_choice: 'auto' })
    ).rejects.toMatchObject({ code: 'PAGE_ERRAND_NO_SOURCE_TAB' });
    await expect(
      make().startRun({
        pageActions: true,
        errand: true,
        errandUrl: 'http://127.0.0.1:8080/admin',
        sourceTabId: 7,
        tool_choice: 'auto',
      })
    ).rejects.toMatchObject({ code: 'PAGE_ACTION_PRIVATE_DESTINATION' });
    await expect(
      make({
        pageActionSitePolicyProvider: async () => ({ 'https://blocked.example': 'block' }),
      }).startRun({
        pageActions: true,
        errand: true,
        errandUrl: 'https://blocked.example/task',
        sourceTabId: 7,
        tool_choice: 'auto',
      })
    ).rejects.toMatchObject({ code: 'PAGE_ACTION_SITE_BLOCKED' });
    await expect(
      make().startRun({
        pageActions: true,
        errand: true,
        errandUrl: 'javascript:alert(1)',
        sourceTabId: 7,
        tool_choice: 'auto',
      })
    ).rejects.toMatchObject({ code: 'PAGE_ERRAND_URL_INVALID' });
    expect(tabCalls).toHaveLength(0);
    expect(disposer).not.toHaveBeenCalled();
  });

  it('cleans up an errand run when its background tab cannot become ready', async () => {
    const disposer = vi.fn(async () => {});
    const events = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      pageActionDocumentProvider: async () => ({ url: 'https://source.example/page' }),
      pageTabExecutor: async () => {
        const error = new Error('The background errand tab did not become ready. Try again.');
        error.code = 'PAGE_ERRAND_TAB_NOT_READY';
        throw error;
      },
      pageTabRunDisposer: disposer,
    });
    orch._emitEvent = (_runId, event) => events.push(event);
    await expect(
      orch.startRun({
        pageActions: true,
        errand: true,
        errandUrl: 'https://errand.example/task',
        sourceTabId: 7,
        tool_choice: 'auto',
      })
    ).rejects.toMatchObject({
      code: 'PAGE_ERRAND_TAB_NOT_READY',
      message: 'The background errand tab did not become ready. Try again.',
    });
    expect(orch.activeRuns.size).toBe(0);
    expect(disposer).toHaveBeenCalledTimes(1);
    expect(events.some((event) => ['complete', 'error'].includes(event.type))).toBe(false);
  });
});
