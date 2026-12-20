/**
 * @fileoverview Hermes run orchestration and approval-card lifecycle.
 * @module hermesOrchestrator.test
 */

import { afterEach, describe, expect, it } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { settleHermesApproval, settleHermesApprovals } from '../src/chat/ChatHermes.js';
import { createStubSkillManager } from './helpers/runOrchestrator.js';

function makeHermesRun(overrides = {}) {
  return {
    id: 'hermes-context-run',
    config: {
      provider: 'hermes',
      profileId: 'hermes-profile',
      conversationId: 'conversation-1',
      hermesEndpoint: 'http://127.0.0.1:8642',
      modelName: 'hermes-agent',
    },
    conversationHistory: [],
    accumulatedText: '',
    hasReasoning: false,
    pageActions: { enabled: false },
    hermes: { remoteRunId: null, sessionId: null, sessionKey: '', pendingApproval: null },
    abortController: new AbortController(),
    ...overrides,
  };
}

const pageActionState = (overrides = {}) => ({
  enabled: true,
  multiTabEnabled: false,
  trustedMode: false,
  budgets: { observation: 0, navigation: 0, mutation: 0 },
  budgetWarnings: new Set(),
  notes: [],
  unavailableTabs: new Set(),
  targetTabId: 7,
  allowedOrigins: new Set(),
  ...overrides,
});

describe('Hermes current-turn context', () => {
  it('sends loaded page context and the question while excluding older transcript turns', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const input = orch._getHermesCurrentTurnInput([
      { role: 'user', content: 'Old conversation question' },
      { role: 'assistant', content: 'Old conversation answer' },
      { role: 'user', content: '--- Page content ---\nFresh page evidence' },
      { role: 'user', content: 'Was this hardware replaced?' },
    ]);

    expect(input).toEqual([
      { role: 'user', content: '--- Page content ---\nFresh page evidence' },
      { role: 'user', content: 'Was this hardware replaced?' },
    ]);
    expect(JSON.stringify(input)).not.toContain('Old conversation');

    const multimodal = orch._getHermesCurrentTurnInput([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this image.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
        ],
      },
    ]);
    expect(multimodal[0].content[1].type).toBe('image_url');
  });

  it('forwards saved and explicitly requested skill instructions to Hermes', () => {
    const orch = new RunOrchestrator(
      createStubSkillManager({
        resolveSkill: () => ({
          name: 'humanizer',
          description: 'Natural writing',
          instructions: 'Use a natural voice.',
        }),
      })
    );
    const prompt = orch._buildHermesInstructions({
      config: { systemPrompt: 'Saved profile instruction.', requestedSkill: 'humanizer' },
    });

    expect(prompt).toContain('Saved profile instruction.');
    expect(prompt).toContain('Use a natural voice.');
    expect(prompt).toContain('SKILL: humanizer');
  });

  it('uses the same context-bearing input when recovering a stale session', async () => {
    const submitted = [];
    let firstAttempt = true;
    const transport = {
      getSessionKey: async () => 'memory-key',
      getStoredSession: async () => 'stale-session',
      clearStoredSession: async () => {},
      ensureSession: async () => 'replacement-session',
      storeSession: async () => {},
      startRun: async (_profile, options) => {
        submitted.push({ input: options.input, history: options.conversationHistory });
        if (firstAttempt) {
          firstAttempt = false;
          const error = new Error('session missing');
          error.status = 404;
          error.code = 'session_not_found';
          throw error;
        }
        return { runId: 'hermes-run-1', sessionId: 'replacement-session' };
      },
      streamRun: async (_profile, _runId, options) => {
        await options.onEvent({ type: 'run.completed' });
      },
      getRunStatus: async () => ({ status: 'completed', output: 'Recovered answer' }),
    };
    const orch = new RunOrchestrator(createStubSkillManager(), { hermesTransport: transport });
    orch._emitEvent = () => {};
    orch._finalizeTextResponse = async () => {};
    const run = makeHermesRun({
      conversationHistory: [
        { role: 'assistant', content: 'Old answer' },
        { role: 'user', content: '--- Page content ---\nFresh page evidence' },
        { role: 'user', content: 'Was this hardware replaced?' },
      ],
    });
    orch.activeRuns.set(run.id, run);

    await orch._executeHermes(run);

    expect(submitted).toHaveLength(2);
    expect(submitted[1]).toEqual(submitted[0]);
    expect(submitted[1].input).toEqual([
      { role: 'user', content: '--- Page content ---\nFresh page evidence' },
      { role: 'user', content: 'Was this hardware replaced?' },
    ]);
  });

  it('refuses to replace a session for an unrelated 404 response', async () => {
    let cleared = false;
    const transport = {
      getSessionKey: async () => 'memory-key',
      getStoredSession: async () => 'active-session',
      clearStoredSession: async () => {
        cleared = true;
      },
      ensureSession: async () => 'replacement-session',
      storeSession: async () => {},
      startRun: async () => {
        const error = new Error('run route missing');
        error.status = 404;
        error.code = 'route_not_found';
        throw error;
      },
    };
    const orch = new RunOrchestrator(createStubSkillManager(), { hermesTransport: transport });
    const run = makeHermesRun({ conversationHistory: [{ role: 'user', content: 'Hello' }] });
    orch.activeRuns.set(run.id, run);

    await expect(orch._executeHermes(run)).rejects.toMatchObject({ code: 'route_not_found' });
    expect(cleared).toBe(false);
  });
});

describe('Hermes output recovery and client tools', () => {
  it('applies structured output from run-status polling and from completed events', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    orch._applyHermesRecoveredOutput(makeHermesRun(), {
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Recovered answer.' }] }],
    });
    expect(events).toEqual([{ type: 'content', data: 'Recovered answer.' }]);

    const finalText = [];
    const makeTransport = (output) => ({
      getSessionKey: async () => 'memory-key',
      getStoredSession: async () => 'session-1',
      startRun: async () => ({ runId: 'run-1', sessionId: 'session-1' }),
      streamRun: async (_profile, _runId, options) => {
        await options.onEvent(
          output ? { type: 'run.completed', output } : { type: 'run.completed' }
        );
      },
      getRunStatus: async () => ({ status: 'completed', output: 'Recovered after empty stream.' }),
    });

    for (const [output, expected, expectedStatusCalls] of [
      [null, 'Recovered after empty stream.', 1],
      ['Direct answer.', 'Direct answer.', 0],
    ]) {
      const transport = makeTransport(output);
      let statusCalls = 0;
      const getRunStatus = transport.getRunStatus;
      transport.getRunStatus = async (...args) => {
        statusCalls += 1;
        return getRunStatus(...args);
      };
      const pollingOrch = new RunOrchestrator(createStubSkillManager(), {
        hermesTransport: transport,
      });
      pollingOrch._emitEvent = () => {};
      pollingOrch._finalizeTextResponse = async (run) => finalText.push(run.accumulatedText);
      const run = makeHermesRun({ conversationHistory: [{ role: 'user', content: 'Hello' }] });
      pollingOrch.activeRuns.set(run.id, run);

      await pollingOrch._executeHermes(run);

      expect(finalText.at(-1)).toBe(expected);
      expect(statusCalls).toBe(expectedStatusCalls);
    }
  });

  it('executes a client tool through the page-action boundary and reports failures back', async () => {
    const events = [];
    const submitted = [];
    const makeTransport = (name, toolCallId) => ({
      getSessionKey: async () => 'memory-key',
      getStoredSession: async () => 'session-1',
      startRun: async () => ({ runId: 'remote-run', sessionId: 'session-1' }),
      streamRun: async (_profile, _runId, options) => {
        await options.onEvent({
          type: 'client_tool.request',
          tool_call_id: toolCallId,
          name,
          arguments: {},
        });
        await options.onEvent({ type: 'run.completed', output: 'Recovered answer.' });
      },
      submitToolResult: async (_profile, _runId, toolCallId, result) => {
        submitted.push({ toolCallId, result });
      },
    });

    const successOrch = new RunOrchestrator(createStubSkillManager(), {
      hermesTransport: makeTransport('page_get_state', 'call-1'),
      pageActionExecutor: async () => ({
        snapshot: { url: 'https://mail.google.com', header: 'Gmail', elements: [] },
      }),
    });
    successOrch._emitEvent = (_runId, event) => events.push(event);
    successOrch._finalizeTextResponse = async () => {};
    const successRun = makeHermesRun({
      sourceTabId: 7,
      conversationHistory: [{ role: 'user', content: 'Inspect Gmail.' }],
      pageActions: pageActionState(),
      hermes: {
        remoteRunId: null,
        sessionId: null,
        sessionKey: '',
        pendingApproval: null,
        clientToolsEnabled: true,
        clientToolResults: new Map(),
      },
    });
    successOrch.activeRuns.set(successRun.id, successRun);

    await successOrch._executeHermes(successRun);

    expect(submitted[0].result.result.snapshot.url).toBe('https://mail.google.com/');
    expect(events.map((event) => event.type)).toContain('tool_complete');

    submitted.length = 0;
    const failureOrch = new RunOrchestrator(createStubSkillManager(), {
      hermesTransport: makeTransport('page_scroll', 'call-err'),
      pageActionExecutor: async () => {
        throw new Error('Synthetic page action failure.');
      },
    });
    failureOrch._emitEvent = () => {};
    failureOrch._finalizeTextResponse = async () => {};
    const failureRun = makeHermesRun({
      conversationHistory: [{ role: 'user', content: 'Act on the page.' }],
      pageActions: pageActionState(),
      hermes: {
        remoteRunId: null,
        sessionId: null,
        sessionKey: '',
        pendingApproval: null,
        clientToolsEnabled: true,
        clientToolResults: new Map(),
      },
    });
    failureOrch.activeRuns.set(failureRun.id, failureRun);

    await failureOrch._executeHermes(failureRun);

    expect(submitted[0].result).toEqual({
      success: false,
      result: { error: 'CLIENT_TOOL_FAILED', message: 'Synthetic page action failure.' },
    });
    expect(failureRun.accumulatedText).toBe('Recovered answer.');
  });
});

describe('Hermes stop and approval controls', () => {
  it('keeps the run active while the remote stop is processed', async () => {
    let stopCalls = 0;
    const orch = new RunOrchestrator(createStubSkillManager(), {
      hermesTransport: {
        stopRun: async () => {
          stopCalls += 1;
        },
      },
    });
    orch._emitEvent = () => {};
    const run = makeHermesRun({
      hermes: {
        remoteRunId: 'remote-run',
        sessionId: 'session-1',
        sessionKey: 'memory-key',
        pendingApproval: null,
      },
    });
    orch.activeRuns.set(run.id, run);

    await expect(orch.abort(run.id)).resolves.toBe(true);
    expect(stopCalls).toBe(1);
    expect(run.status).toBe('stopping');
    expect(orch.activeRuns.has(run.id)).toBe(true);

    orch._terminateRun(run.id, { type: 'aborted' }, { run });
    expect(orch.activeRuns.has(run.id)).toBe(false);
  });

  it('rejects stale approval decisions and accepts the matching approval', async () => {
    const decisions = [];
    const orch = new RunOrchestrator(createStubSkillManager(), {
      hermesTransport: {
        respondToApproval: async (_profile, _runId, choice) => decisions.push(choice),
      },
    });
    orch._emitEvent = () => {};
    const run = makeHermesRun({
      hermes: {
        remoteRunId: 'remote-run',
        sessionId: 'session-1',
        sessionKey: 'memory-key',
        pendingApproval: { approvalId: 'approval-1' },
      },
    });
    orch.activeRuns.set(run.id, run);

    await expect(orch.resolveHermesApproval(run.id, 'stale-approval', 'once')).resolves.toBe(false);
    expect(decisions).toEqual([]);
    expect(run.hermes.pendingApproval.approvalId).toBe('approval-1');

    await expect(orch.resolveHermesApproval(run.id, 'approval-1', 'once')).resolves.toBe(true);
    expect(decisions).toEqual(['once']);
    expect(run.hermes.pendingApproval).toBeNull();
  });
});

describe('Hermes tool boundaries', () => {
  it('rejects Hermes Act before creating a run without client-tool support', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      hermesClientToolsProvider: async () => false,
    });

    await expect(
      orch.startRun({ provider: 'hermes', pageActions: true, sourceTabId: 7 })
    ).rejects.toThrow(/client-tool protocol/i);
    expect(orch.activeRuns.size).toBe(0);
  });

  it('enables Hermes Act only after the capability contract passes and never registers custom tools', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      hermesClientToolsProvider: async () => ({
        features: { run_client_tools: true },
        endpoints: {
          run_tool_result: { method: 'POST', path: '/v1/runs/{run_id}/tool-result' },
        },
      }),
      pageActionAvailabilityProvider: async () => true,
      userToolExecutor: async () => ({ ok: true }),
    });

    const runId = await orch.startRun({
      provider: 'hermes',
      pageActions: true,
      sourceTabId: 7,
      tools: [
        {
          name: 'lookup',
          endpointUrl: 'https://example.com/lookup',
          description: 'Lookup data',
          parameters: { type: 'object', properties: {} },
        },
      ],
    });
    expect(orch.getRun(runId).pageActions.enabled).toBe(true);
    expect(orch.getRun(runId).hermes.clientToolsEnabled).toBe(true);
    expect(orch.getToolImplementations()).not.toContain('lookup');
    orch.activeRuns.delete(runId);
  });
});

describe('Hermes approval card lifecycle', () => {
  const originalDocument = globalThis.document;

  afterEach(() => {
    globalThis.document = originalDocument;
  });

  function makeCard(approvalId) {
    const buttons = [{ disabled: false }, { disabled: false }];
    return {
      dataset: { hermesApproval: approvalId },
      buttons,
      children: [],
      querySelectorAll: (selector) => (selector === 'button' ? buttons : []),
      querySelector(selector) {
        if (selector !== '[data-hermes-approval-status]') return null;
        return this.children.find((child) => child.dataset.hermesApprovalStatus) || null;
      },
      setAttribute() {},
      appendChild(child) {
        this.children.push(child);
      },
    };
  }

  const chatAreaWith = (cards) => ({
    querySelectorAll: (selector) => (selector === '[data-hermes-approval]' ? cards : []),
  });

  it('settles only the matching card, then every outstanding card when the run ends', () => {
    globalThis.document = { createElement: () => ({ dataset: {}, className: '' }) };
    const first = makeCard('approval-1');
    const second = makeCard('approval-2');
    const chatArea = chatAreaWith([first, second]);

    expect(settleHermesApproval(chatArea, { approvalId: 'approval-2', choice: 'once' })).toBe(
      second
    );
    expect(first.dataset.state).toBeUndefined();
    expect(second.dataset.state).toBe('settled');
    expect(second.buttons.every((button) => button.disabled)).toBe(true);
    expect(second.children[0].textContent).toBe('Allowed once');

    expect(settleHermesApprovals(chatArea, 'error')).toBe(1);
    expect(first.dataset.decision).toBe('error');

    const outstanding = chatAreaWith([makeCard('approval-3'), makeCard('approval-4')]);
    expect(settleHermesApprovals(outstanding, 'error')).toBe(2);
    expect(settleHermesApprovals(outstanding, 'complete')).toBe(0);
  });
});

describe('Hermes provider timing accounting', () => {
  it('counts the dispatch even though Hermes bypasses the provider budget claim', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch._executeHermes = async () => {};
    const runId = await orch.startRun({
      provider: 'hermes',
      profileId: 'hermes-profile',
      hermesEndpoint: 'http://127.0.0.1:8642',
      modelName: 'hermes-agent',
      messages: [{ role: 'user', content: 'Check the page' }],
    });
    const run = orch.activeRuns.get(runId);

    await orch.execute(runId, {});

    expect(run.resilience.apiCallCount).toBe(0);
    expect(orch._getRunTiming(run)).toMatchObject({ providerCalls: 1, retries: 0 });
    orch.activeRuns.delete(runId);
  });
});
