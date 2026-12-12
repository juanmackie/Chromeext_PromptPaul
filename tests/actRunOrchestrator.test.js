import { describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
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
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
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
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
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
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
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
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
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
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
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
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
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
        return { success: true, navigated: true, navigationUrl: currentUrl };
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
    expect(result.result.actionReceipt).toMatchObject({ disposition: 'delivered_unverified' });
    expect(orch.activeRuns.get(runId).pageActions.snapshot).toBeNull();
    expect(orch._getEffectiveToolChoice(orch.activeRuns.get(runId))).toBe('auto');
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
});
