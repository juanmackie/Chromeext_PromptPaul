import { afterEach, describe, expect, it } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { settleHermesApproval, settleHermesApprovals } from '../src/chat/ChatHermes.js';
import { HermesTransport } from '../src/orchestrator/HermesTransport.js';
import { buildHermesTurn } from '../src/utils/hermesContext.js';
import { createStubSkillManager } from './helpers/runOrchestrator.js';
import { eq } from './helpers/assertions.js';
const makeOrch = (options = {}) => new RunOrchestrator(createStubSkillManager(), options);
const noop = () => {};
const noFinalize = async () => {};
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
function baseTransport(overrides = {}) {
  return {
    getSessionKey: async () => 'memory-key',
    getStoredSession: async () => 'session-1',
    clearStoredSession: async () => {},
    ensureSession: async () => 'replacement-session',
    storeSession: async () => {},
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
  ...overrides,
});
const clientToolsHermes = () => ({
  remoteRunId: null,
  sessionId: null,
  sessionKey: '',
  pendingApproval: null,
  clientToolsEnabled: true,
  clientToolResults: new Map(),
});
it('sends loaded page context and the question while excluding older transcript turns', () => {
  const input = buildHermesTurn([
    { role: 'user', content: 'Old conversation question' },
    { role: 'assistant', content: 'Old conversation answer' },
    { role: 'user', content: '--- Page content ---\nFresh page evidence' },
    { role: 'user', content: 'Was this hardware replaced?' },
  ]).input;
  expect(input).toEqual([
    { role: 'user', content: '--- Page content ---\nFresh page evidence' },
    { role: 'user', content: 'Was this hardware replaced?' },
  ]);
  expect(JSON.stringify(input)).not.toContain('Old conversation');
  const multimodal = buildHermesTurn([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Describe this image.' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
      ],
    },
  ]).input;
  expect(multimodal[0].content[1].type).toBe('image_url');
});
it('propagates HTTP errors from HermesTransport.submitToolResult', async () => {
  const transport = new HermesTransport({
    credentialProvider: async () => 'test-key',
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ error: { message: 'boom' } }),
    }),
  });
  await expect(
    transport.submitToolResult(
      { id: 'p1', hermesEndpoint: 'http://127.0.0.1:8642' },
      'run-1',
      'tool-1',
      { success: true }
    )
  ).rejects.toThrow(/Hermes client-tool result failed \(HTTP 500\)/);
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
  const transport = baseTransport({
    getStoredSession: async () => 'stale-session',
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
    streamRun: async (_profile, _runId, options) => options.onEvent({ type: 'run.completed' }),
    getRunStatus: async () => ({ status: 'completed', output: 'Recovered answer' }),
  });
  const orch = makeOrch({ hermesTransport: transport });
  orch._emitEvent = noop;
  orch._finalizeTextResponse = noFinalize;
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
  const transport = baseTransport({
    getStoredSession: async () => 'active-session',
    clearStoredSession: async () => {
      cleared = true;
    },
    startRun: async () => {
      const error = new Error('run route missing');
      error.status = 404;
      error.code = 'route_not_found';
      throw error;
    },
  });
  const orch = makeOrch({ hermesTransport: transport });
  const run = makeHermesRun({ conversationHistory: [{ role: 'user', content: 'Hello' }] });
  orch.activeRuns.set(run.id, run);
  await expect(orch._executeHermes(run)).rejects.toMatchObject({ code: 'route_not_found' });
  expect(cleared).toBe(false);
});
it('applies structured output from run-status polling and from completed events', async () => {
  const orch = makeOrch();
  const events = [];
  orch._emitEvent = (_runId, event) => events.push(event);
  orch._applyHermesRecoveredOutput(makeHermesRun(), {
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'Recovered answer.' }] }],
  });
  expect(events).toEqual([{ type: 'content', data: 'Recovered answer.' }]);
  const finalText = [];
  const makeTransport = (output) =>
    baseTransport({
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
    const pollingOrch = makeOrch({ hermesTransport: transport });
    pollingOrch._emitEvent = noop;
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
  const makeTransport = (name, toolCallId) =>
    baseTransport({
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
  const clientRun = (overrides = {}) =>
    makeHermesRun({ pageActions: pageActionState(), hermes: clientToolsHermes(), ...overrides });
  const successOrch = makeOrch({
    hermesTransport: makeTransport('page_get_state', 'call-1'),
    pageActionExecutor: async () => ({
      snapshot: { url: 'https://mail.google.com', header: 'Gmail', elements: [] },
    }),
  });
  successOrch._emitEvent = (_runId, event) => events.push(event);
  successOrch._finalizeTextResponse = noFinalize;
  const successRun = clientRun({
    sourceTabId: 7,
    conversationHistory: [{ role: 'user', content: 'Inspect Gmail.' }],
  });
  successOrch.activeRuns.set(successRun.id, successRun);
  await successOrch._executeHermes(successRun);
  expect(submitted[0].result.result.snapshot.url).toBe('https://mail.google.com/');
  expect(events.map((event) => event.type)).toContain('tool_complete');
  const completion = events.find((event) => event.type === 'tool_complete');
  expect(
    new TextEncoder().encode(JSON.stringify(completion.result)).byteLength
  ).toBeLessThanOrEqual(512);
  expect(completion.result).toMatchObject({
    success: true,
    actionReceipt: { disposition: 'delivered_verified' },
  });
  expect(completion.result.snapshot).toBeUndefined();
  submitted.length = 0;
  const failureOrch = makeOrch({
    hermesTransport: makeTransport('page_scroll', 'call-err'),
    pageActionExecutor: async () => {
      throw new Error('Synthetic page action failure.');
    },
  });
  failureOrch._emitEvent = noop;
  failureOrch._finalizeTextResponse = noFinalize;
  const failureRun = clientRun({
    conversationHistory: [{ role: 'user', content: 'Act on the page.' }],
  });
  failureOrch.activeRuns.set(failureRun.id, failureRun);
  await failureOrch._executeHermes(failureRun);
  expect(submitted[0].result).toEqual({
    success: false,
    result: { error: 'CLIENT_TOOL_FAILED', message: 'Synthetic page action failure.' },
  });
  expect(failureRun.accumulatedText).toBe('Recovered answer.');
});
it('keeps the run active while the remote stop is processed', async () => {
  let stopCalls = 0;
  const orch = makeOrch({
    hermesTransport: {
      stopRun: async () => {
        stopCalls += 1;
      },
    },
  });
  orch._emitEvent = noop;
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
  expect([stopCalls, run.status, orch.activeRuns.has(run.id)]).toEqual([1, 'stopping', true]);
  orch._terminateRun(run.id, { type: 'aborted' }, { run });
  expect(orch.activeRuns.has(run.id)).toBe(false);
});
it('rejects stale approval decisions and accepts the matching approval', async () => {
  const decisions = [];
  const orch = makeOrch({
    hermesTransport: {
      respondToApproval: async (_profile, _runId, choice) => decisions.push(choice),
    },
  });
  orch._emitEvent = noop;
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
  expect([decisions, run.hermes.pendingApproval.approvalId]).toEqual([[], 'approval-1']);
  await expect(orch.resolveHermesApproval(run.id, 'approval-1', 'once')).resolves.toBe(true);
  expect([decisions, run.hermes.pendingApproval]).toEqual([['once'], null]);
});
it('rejects Hermes Act before creating a run without client-tool support', async () => {
  const orch = makeOrch({ hermesClientToolsProvider: async () => false });
  await expect(
    orch.startRun({ provider: 'hermes', pageActions: true, sourceTabId: 7 })
  ).rejects.toThrow(/client-tool protocol/i);
  expect(orch.activeRuns.size).toBe(0);
});
it('enables Hermes Act only after the capability contract passes and never registers custom tools', async () => {
  const orch = makeOrch({
    hermesClientToolsProvider: async () => ({
      features: { run_client_tools: true },
      endpoints: { run_tool_result: { method: 'POST', path: '/v1/runs/{run_id}/tool-result' } },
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
    eq(settleHermesApproval(chatArea, { approvalId: 'approval-2', choice: 'once' }), second);
    expect([first.dataset.state, second.dataset.state]).toEqual([undefined, 'settled']);
    expect(second.buttons.every((button) => button.disabled)).toBe(true);
    expect(second.children[0].textContent).toBe('Allowed once');
    expect(settleHermesApprovals(chatArea, 'error')).toBe(1);
    expect(first.dataset.decision).toBe('error');
    const outstanding = chatAreaWith([makeCard('approval-3'), makeCard('approval-4')]);
    expect(settleHermesApprovals(outstanding, 'error')).toBe(2);
    expect(settleHermesApprovals(outstanding, 'complete')).toBe(0);
  });
});
it('counts the dispatch even though Hermes bypasses the provider budget claim', async () => {
  const orch = makeOrch();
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
