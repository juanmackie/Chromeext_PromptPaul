import { performance } from 'node:perf_hooks';
import { expect, it, vi } from 'vitest';
import {
  extractCodexAccountId,
  parseJwtClaims,
  sanitizeCodexAuth,
} from '../src/utils/codexAuth.js';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  CodexExecutionMethods,
  buildCodexRequest,
  buildCodexTools,
  streamCodexResponse,
} from '../src/orchestrator/CodexTransport.js';
import { createStubSkillManager, makeToolCall as makeCall } from './helpers/runOrchestrator.js';
function jwtWithClaims(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(claims)}.signature`;
}
it('parses the account id from the Codex JWT claim', () => {
  const token = jwtWithClaims({ chatgpt_account_id: 'account-123', email: 'user@example.com' });
  expect(parseJwtClaims(token)).toMatchObject({ chatgpt_account_id: 'account-123' });
  expect(extractCodexAccountId({ id_token: token })).toBe('account-123');
});
it('returns a secret-free connection status', () => {
  const status = sanitizeCodexAuth({
    accessToken: 'access-secret',
    refreshToken: 'refresh-secret',
    accountId: 'account-123',
    email: 'user@example.com',
    planType: 'plus',
    expiresAt: 123,
  });
  expect(status).toMatchObject({ connected: true, email: 'user@example.com', planType: 'plus' });
  expect([status.accessToken, status.refreshToken]).toEqual([undefined, undefined]);
});
it('converts chat history and tools to the Responses wire shape', () => {
  const tools = [
    {
      type: 'function',
      function: { name: 'lookup', description: 'Look up data', parameters: { type: 'object' } },
    },
  ];
  const body = buildCodexRequest({
    modelName: 'gpt-5.4',
    systemPrompt: 'Be concise.',
    messages: [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: null, tool_calls: [makeCall('call-1', 'lookup', '{"q":"x"}')] },
      { role: 'tool', tool_call_id: 'call-1', content: '{"ok":true}' },
    ],
    tools,
    toolChoice: 'auto',
    reasoningLevel: 'high',
  });
  expect(body.input).toEqual([
    { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
    { type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '{"q":"x"}' },
    { type: 'function_call_output', call_id: 'call-1', output: '{"ok":true}' },
  ]);
  expect(buildCodexTools(tools)).toEqual([
    {
      type: 'function',
      name: 'lookup',
      description: 'Look up data',
      parameters: { type: 'object' },
    },
  ]);
  expect([body.tool_choice, body.reasoning]).toEqual(['auto', { effort: 'high' }]);
});
it('warns on a malformed complete SSE frame and still yields valid frames', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const chunks = [
    new TextEncoder().encode('data: {bad json}\n'),
    new TextEncoder().encode('data: {"ok":true}\n'),
  ];
  let index = 0;
  const fetchImpl = async () => ({
    ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            const value = chunks[index++];
            return { done: false, value };
          },
        };
      },
    },
  });
  try {
    const events = [];
    for await (const event of streamCodexResponse({
      accessToken: 'test-token',
      sessionId: 'test-session',
      body: {},
      fetchImpl,
    })) {
      events.push(event);
    }
    expect(events).toEqual([{ ok: true }]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[Orchestrator] Failed to parse Codex event:',
      expect.any(String)
    );
  } finally {
    warn.mockRestore();
  }
});
it('uses clientVersion for User-Agent header instead of stale hardcoded version', async () => {
  let capturedHeaders;
  const fetchImpl = async (_url, options) => {
    capturedHeaders = options.headers;
    return {
      ok: true,
      body: {
        getReader: () => ({ read: async () => ({ done: true, value: undefined }) }),
      },
    };
  };
  for await (const chunk of streamCodexResponse({
    accessToken: 'test-token',
    sessionId: 'test-session',
    body: {},
    fetchImpl,
  })) {
    void chunk;
  }
  expect(capturedHeaders['User-Agent']).toBe(`PromptPaul/${capturedHeaders.version}`);
  expect(capturedHeaders['User-Agent']).not.toBe('PromptPaul/6.1');
});
it('routes eval dry-run tool-markup recovery through _executeCodex', async () => {
  const host = new CodexExecutionMethods();
  const codexCalls = [];
  const openaiCalls = [];
  host.codexAuthProvider = async () => ({ accessToken: 'tok', accountId: 'acc' });
  host.skillManager = { getEligibleSnapshot: () => [] };
  host.runResilience = { requestTimeoutMs: 5000 };
  host._buildSystemPrompt = () => 'sys';
  host._compactProviderHistory = () => false;
  host._getEffectiveToolChoice = () => 'auto';
  host._markProviderError = (e) => e;
  host._shouldRecoverEvalDryRunToolMarkup = () => true;
  host._executeEmptyResponseRecovery = async (_run, recover) => recover();
  host._executeOpenAI = async () => {
    openaiCalls.push(1);
  };
  const origExecute = host._executeCodex.bind(host);
  let calls = 0;
  host._executeCodex = async (...args) => {
    calls += 1;
    if (calls === 1) return origExecute(...args);
    codexCalls.push(args);
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    body: {
      getReader: () => ({ read: async () => ({ done: true, value: undefined }) }),
    },
  });
  try {
    await host._executeCodex(
      {
        id: 'run-codex-dryrun',
        config: { profileId: 'p1', modelName: 'gpt-5.4' },
        conversationHistory: [],
        accumulatedText: '<tool_call>{"name":"page_click","arguments":{}}</tool_call>',
        abortController: new AbortController(),
      },
      [{ type: 'function', function: { name: 'page_click' } }]
    );
  } finally {
    globalThis.fetch = origFetch;
  }
  expect(codexCalls).toHaveLength(1);
  expect(codexCalls[0][1]).toEqual([]);
  expect(codexCalls[0][2]).toEqual({ allowRecovery: false, recovery: true });
  expect(openaiCalls).toHaveLength(0);
});

// Keep the pre-refactor handler-map dispatch as a parity and performance oracle.
function legacyProcessCodexEvent(run, event) {
  const type = event?.type;
  if (!type) return;
  const handlers = {
    'response.output_text.delta': () => {
      const delta = String(event.delta || '');
      if (delta) this._emitReadableAnswer(run, delta);
    },
    'response.reasoning_summary_text.delta': () => this._emitCodexReasoning(run, event),
    'response.reasoning_text.delta': () => this._emitCodexReasoning(run, event),
    'response.output_item.added': () => {
      if (event.item?.type === 'function_call') this._recordCodexToolCall(run, event.item);
    },
    'response.output_item.done': () => {
      if (event.item?.type === 'function_call') this._recordCodexToolCall(run, event.item);
    },
    'response.function_call_arguments.delta': () => {
      const toolCall = this._findCodexToolCall(run, event.item_id);
      if (toolCall) toolCall.function.arguments += String(event.delta || '');
    },
    'response.function_call_arguments.done': () => {
      const toolCall = this._findCodexToolCall(run, event.item_id);
      if (toolCall) toolCall.function.arguments = String(event.arguments || '{}');
    },
    'response.completed': () => {
      const response = event.response || {};
      this._recordCompletionUsage(run, response.usage);
      this._recordCompletionReason(run, response.status);
      for (const item of response.output || [])
        if (item?.type === 'function_call') this._recordCodexToolCall(run, item);
    },
    error: () => this._throwCodexFailure(event),
    'response.failed': () => this._throwCodexFailure(event),
  };
  handlers[type]?.();
}

function createCodexEventHost() {
  const events = [];
  const orch = new RunOrchestrator(createStubSkillManager());
  orch._emitEvent = (runId, event) => events.push({ runId, ...event });
  return { orch, events };
}

function createCodexEventRun() {
  return { id: 'codex-event-run', accumulatedText: '', config: {} };
}

function captureCodexDispatch(dispatch) {
  try {
    dispatch();
    return null;
  } catch (error) {
    return `${error?.name}: ${error?.message}`;
  }
}

function codexRunSnapshot(run) {
  return {
    accumulatedText: run.accumulatedText,
    hasReasoning: Boolean(run.hasReasoning),
    completionUsage: run.completionUsage || null,
    completionReason: run.completionReason || null,
    tokenLimitReached: Boolean(run.tokenLimitReached),
    activeToolCalls: run.activeToolCalls ? Array.from(run.activeToolCalls.entries()) : [],
  };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

it('dispatches every Codex event type with legacy-identical events and run state', () => {
  const steps = [
    { event: { type: 'response.output_text.delta', delta: 'Hello ' } },
    { event: { type: 'response.output_text.delta', delta: '' } },
    { event: { type: 'response.output_text.delta', delta: 42 } },
    { event: { type: 'response.reasoning_summary_text.delta', delta: 'think ' } },
    { event: { type: 'response.reasoning_text.delta', delta: 'more' } },
    { event: { type: 'response.reasoning_text.delta', delta: '' } },
    { event: { type: 'response.reasoning_summary_text.delta' } },
    {
      event: {
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          id: 'fc-1',
          call_id: 'call-1',
          name: 'lookup',
          arguments: '',
        },
      },
    },
    {
      event: { type: 'response.function_call_arguments.delta', item_id: 'call-1', delta: '{"a":' },
    },
    { event: { type: 'response.function_call_arguments.delta', item_id: 'call-1', delta: '1}' } },
    { event: { type: 'response.function_call_arguments.delta', item_id: 'missing', delta: 'x' } },
    { event: { type: 'response.function_call_arguments.delta', item_id: null, delta: 'x' } },
    {
      event: {
        type: 'response.function_call_arguments.done',
        item_id: 'call-1',
        arguments: '{"a":2}',
      },
    },
    { event: { type: 'response.function_call_arguments.done', item_id: 'missing' } },
    {
      event: {
        type: 'response.output_item.done',
        item: { type: 'function_call', id: 'fc-1', call_id: 'call-1', name: 'lookupDone' },
      },
    },
    { event: { type: 'response.output_item.added', item: { type: 'message', id: 'msg-1' } } },
    {
      event: {
        type: 'response.output_item.done',
        item: { type: 'function_call', id: 'fc-2', name: 'second', arguments: '{"b":true}' },
      },
    },
    { event: { type: 'response.function_call_arguments.done', item_id: 'fc-2' } },
    {
      event: {
        type: 'response.output_item.added',
        item: { type: 'function_call', name: 'fallback' },
      },
    },
    { event: { type: 'response.output_item.added', item: null } },
    {
      event: {
        type: 'response.completed',
        response: {
          status: 'completed',
          usage: {
            prompt_tokens: 10,
            completion_tokens: 4,
            total_cost: 0.02,
            currency: 'USD',
          },
          output: [
            null,
            { type: 'message' },
            {
              type: 'function_call',
              call_id: 'call-1',
              name: 'completedLookup',
              arguments: '{"done":true}',
            },
            {
              type: 'function_call',
              id: 'fc-9',
              name: 'fromCompleted',
              arguments: '{"ok":1}',
            },
          ],
        },
      },
    },
    {
      event: {
        type: 'response.completed',
        response: { status: 'max_tokens', usage: { output_tokens: 9 }, output: [] },
      },
    },
    { event: { type: 'response.completed' } },
    { event: { type: 'response.completed', response: null } },
    { event: { type: 'response.unknown_event', foo: 'bar' } },
    { event: { type: 'toString' } },
    { event: { type: '' } },
    { event: null },
    { event: undefined },
    { event: {} },
    { event: { type: 'response.output_text.delta' } },
    { event: { type: 'error' }, throws: 'Error: Codex response failed.' },
    {
      event: { type: 'error', error: { message: 'provider exploded' } },
      throws: 'Error: provider exploded',
    },
    {
      event: { type: 'response.failed', message: 'stream failed' },
      throws: 'Error: stream failed',
    },
    {
      event: { type: 'response.failed', error: { message: 'failed detail' } },
      throws: 'Error: failed detail',
    },
    { event: { type: 'response.output_text.delta', delta: 'tail' } },
  ];
  const current = createCodexEventHost();
  const legacy = createCodexEventHost();
  const currentRun = createCodexEventRun();
  const legacyRun = createCodexEventRun();
  for (const { event, throws = null } of steps) {
    const currentOutcome = captureCodexDispatch(() =>
      current.orch._processCodexEvent(currentRun, event)
    );
    const legacyOutcome = captureCodexDispatch(() =>
      legacyProcessCodexEvent.call(legacy.orch, legacyRun, event)
    );
    expect(currentOutcome).toBe(throws);
    expect(legacyOutcome).toBe(throws);
    expect(codexRunSnapshot(currentRun)).toEqual(codexRunSnapshot(legacyRun));
    expect(current.events).toEqual(legacy.events);
  }
  expect(current.events).toEqual([
    { runId: 'codex-event-run', type: 'content', data: 'Hello ' },
    { runId: 'codex-event-run', type: 'content', data: '42' },
    { runId: 'codex-event-run', type: 'reasoning', data: 'think ' },
    { runId: 'codex-event-run', type: 'reasoning', data: 'more' },
    { runId: 'codex-event-run', type: 'content', data: 'tail' },
  ]);
  expect(codexRunSnapshot(currentRun)).toEqual({
    accumulatedText: 'Hello 42tail',
    hasReasoning: true,
    completionUsage: { inputTokens: 10, outputTokens: 9, cost: 0.02, currency: 'USD' },
    completionReason: 'max_tokens',
    tokenLimitReached: true,
    activeToolCalls: [
      [
        'call-1',
        {
          id: 'call-1',
          type: 'function',
          function: { name: 'completedLookup', arguments: '{"done":true}' },
        },
      ],
      ['fc-2', { id: 'fc-2', type: 'function', function: { name: 'second', arguments: '{}' } }],
      [
        'codex-tool-2',
        { id: 'codex-tool-2', type: 'function', function: { name: 'fallback', arguments: '' } },
      ],
      [
        'fc-9',
        {
          id: 'fc-9',
          type: 'function',
          function: { name: 'fromCompleted', arguments: '{"ok":1}' },
        },
      ],
    ],
  });
});

it('ignores unknown and malformed Codex events without side effects', () => {
  const { orch, events } = createCodexEventHost();
  const run = createCodexEventRun();
  for (const event of [
    null,
    undefined,
    {},
    { type: '' },
    { type: 'response.unknown_event' },
    { type: 'toString' },
    { type: 'hasOwnProperty' },
    { type: 'response.output_item.added', item: null },
    { type: 'response.output_item.done', item: { type: 'message' } },
    { type: 'response.function_call_arguments.delta', item_id: 'missing', delta: 'x' },
    { type: 'response.function_call_arguments.done', item_id: 'missing' },
    { type: 'response.output_text.delta' },
    { type: 'response.reasoning_text.delta', delta: '' },
    { type: 'response.reasoning_summary_text.delta' },
    { type: 'response.completed', response: null },
  ])
    orch._processCodexEvent(run, event);
  expect(events).toEqual([]);
  expect(run.hasReasoning).toBeUndefined();
  expect(codexRunSnapshot(run)).toEqual({
    accumulatedText: '',
    hasReasoning: false,
    completionUsage: null,
    completionReason: null,
    tokenLimitReached: false,
    activeToolCalls: [],
  });
});

it('keeps Codex 100k delta dispatch faster than the legacy handler-map path', () => {
  const iterations = 100000;
  const event = { type: 'response.output_text.delta', delta: 'tok' };
  const makePerfHost = () => {
    const host = new CodexExecutionMethods();
    host._emitReadableAnswer = (run, delta) => {
      run.accumulatedText += delta;
    };
    return host;
  };
  const currentHost = makePerfHost();
  const legacyHost = makePerfHost();
  const runDispatch = (dispatch) => {
    const run = { accumulatedText: '' };
    const start = performance.now();
    for (let i = 0; i < iterations; i++) dispatch(run);
    return { ms: performance.now() - start, length: run.accumulatedText.length };
  };
  const dispatchCurrent = (run) => currentHost._processCodexEvent.call(currentHost, run, event);
  const dispatchLegacy = (run) => legacyProcessCodexEvent.call(legacyHost, run, event);
  runDispatch(dispatchCurrent);
  runDispatch(dispatchLegacy);
  const currentSamples = [];
  const legacySamples = [];
  let currentLength = 0;
  let legacyLength = 0;
  for (let round = 0; round < 7; round++) {
    const order =
      round % 2 === 0
        ? [
            ['current', dispatchCurrent],
            ['legacy', dispatchLegacy],
          ]
        : [
            ['legacy', dispatchLegacy],
            ['current', dispatchCurrent],
          ];
    for (const [name, dispatch] of order) {
      const result = runDispatch(dispatch);
      if (name === 'current') {
        currentSamples.push(result.ms);
        currentLength = result.length;
      } else {
        legacySamples.push(result.ms);
        legacyLength = result.length;
      }
    }
  }
  expect(currentLength).toBe(legacyLength);
  expect(currentLength).toBe(iterations * event.delta.length);
  expect(median(currentSamples) * 2).toBeLessThan(median(legacySamples));
});
