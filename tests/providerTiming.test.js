import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const trace = vi.hoisted(() => []);
vi.mock('../src/utils/evalTrace.js', () => ({
  EVAL_TRACE_STORAGE_KEY: 'test',
  recordEvalTrace: (runId, step) => trace.push({ runId, ...step }),
  beginEvalTrace: () => {},
  finishEvalTrace: () => {},
  getEvalTrace: () => null,
  clearEvalTrace: () => {},
}));
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { createStubSkillManager } from './helpers/runOrchestrator.js';
import {
  failingFetchStream as failingStreamResponse,
  sseEventsFetchResponse as sseEventsResponse,
  sseFetchResponse as sseResponse,
} from './helpers/fetch.js';
import { same } from './helpers/assertions.js';
let RunOrchestratorClass = RunOrchestrator;
beforeEach(async () => {
  vi.resetModules();
  trace.length = 0;
  RunOrchestratorClass = (await import('../src/orchestrator/RunOrchestrator.js')).default;
});
function timingEvents(runId) {
  return trace
    .filter((entry) => entry.runId === runId && entry.kind === 'provider_timing')
    .map((entry) => entry.eventType);
}
function baseRun(runId, config = {}) {
  return {
    id: runId,
    config: { modelName: 'model', tool_choice: 'auto', ...config },
    conversationHistory: [{ role: 'user', content: 'question' }],
    accumulatedText: '',
    webSearch: { enabled: false, attempts: 0, sources: [], outcome: 'idle' },
    toolChoiceState: { original: 'auto', forcedUserTool: null, forcedUserToolSatisfied: true },
    abortController: new AbortController(),
    loadedSkills: new Set(),
    pageActions: { enabled: false },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  delete globalThis.fetch;
});
it('records Anthropic request, headers, first chunk, and completion', async () => {
  global.fetch = async () => sseResponse({ type: 'message_stop' });
  const orch = new RunOrchestratorClass(createStubSkillManager());
  orch._emitEvent = () => {};
  const run = baseRun('anthropic-timing', {
    llmEndpoint: 'https://api.anthropic.com/v1/messages',
    apiKey: 'fixture-key',
    modelName: 'anthropic:claude-sonnet-4-5',
  });
  await orch._executeAnthropic(run, []);
  expect(timingEvents(run.id)).toEqual([
    'request_started',
    'response_headers_received',
    'first_stream_chunk',
    'stream_completed',
  ]);
});
it('counts a completed Anthropic call before finalize and never double-counts', async () => {
  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  global.fetch = async () => {
    now += 250;
    return sseResponse({ type: 'message_stop' });
  };
  const orch = new RunOrchestratorClass(createStubSkillManager());
  orch._emitEvent = () => {};
  let finalizedTiming = null;
  orch._finalizeTextResponse = async (run) => {
    finalizedTiming = orch._getRunTiming(run);
  };
  const run = baseRun('anthropic-settled-timing', {
    llmEndpoint: 'https://api.anthropic.com/v1/messages',
    apiKey: 'fixture-key',
  });
  run.timing = {
    startedAt: now,
    providerMs: 0,
    toolMs: 0,
    firstTokenMs: null,
    providerCalls: 0,
    toolCalls: 0,
    retries: 0,
    failures: 0,
  };
  await orch._withProviderTiming(run, () => orch._executeAnthropic(run, []));
  expect(finalizedTiming.providerCalls).toBe(1);
  expect(finalizedTiming.providerMs).toBe(250);
  expect(run.timing.providerCalls).toBe(1);
  expect(run.timing.providerMs).toBe(250);
});
it('records one merged usage step for partial Anthropic snapshots', async () => {
  global.fetch = async () =>
    sseEventsResponse([
      { type: 'message_start', message: { usage: { input_tokens: 1234, output_tokens: 1 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } },
      { type: 'message_stop' },
    ]);
  const orch = new RunOrchestratorClass(createStubSkillManager());
  const terminal = [];
  orch._emitEvent = (_runId, event) => terminal.push(event);
  const run = baseRun('anthropic-usage', {
    llmEndpoint: 'https://api.anthropic.com/v1/messages',
    apiKey: 'fixture-key',
    evalTaskId: 'task-usage',
  });
  await orch._executeAnthropic(run, []);
  const usageSteps = trace.filter((entry) => entry.runId === run.id && entry.kind === 'usage');
  expect(usageSteps).toHaveLength(1);
  expect(usageSteps[0].tokenUsage).toEqual({ inputTokens: 1234, outputTokens: 42 });
  const complete = terminal.find((event) => event.type === 'complete');
  expect(complete?.completion?.usage).toEqual({ inputTokens: 1234, outputTokens: 42 });
});
it('traces both the empty Anthropic response and its recovery exactly once', async () => {
  const response = (input, output) =>
    sseEventsResponse([
      { type: 'message_start', message: { usage: { input_tokens: input } } },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: output },
      },
      { type: 'message_stop' },
    ]);
  global.fetch = vi
    .fn()
    .mockResolvedValueOnce(response(100, 5))
    .mockResolvedValueOnce(response(130, 8));
  const orch = new RunOrchestratorClass(createStubSkillManager());
  orch._emitEvent = () => {};
  const run = baseRun('anthropic-recovery', {
    llmEndpoint: 'https://api.anthropic.com/v1/messages',
    apiKey: 'fixture-key',
    evalTaskId: 'task-recovery',
  });
  run.hasReasoning = true;
  await orch._executeAnthropic(run, []);
  expect(global.fetch).toHaveBeenCalledTimes(2);
  expect(trace.filter((step) => step.kind === 'usage').map((step) => step.tokenUsage)).toEqual([
    { inputTokens: 100, outputTokens: 5 },
    { inputTokens: 130, outputTokens: 8 },
  ]);
});
it('records an Anthropic stream failure so the benchmark can exclude it', async () => {
  global.fetch = async () => failingStreamResponse();
  const orch = new RunOrchestratorClass(createStubSkillManager());
  orch._emitEvent = () => {};
  const run = baseRun('anthropic-failure', {
    llmEndpoint: 'https://api.anthropic.com/v1/messages',
    apiKey: 'fixture-key',
  });
  await expect(orch._executeAnthropic(run, [])).rejects.toThrow('socket closed');
  const events = timingEvents(run.id);
  expect([events[0], events.at(-1)]).toEqual(['request_started', 'stream_failed']);
});
it('records Codex request, first event, and completion', async () => {
  global.fetch = async () =>
    sseResponse({ type: 'response.completed', response: { status: 'completed' } });
  const orch = new RunOrchestratorClass(createStubSkillManager());
  orch._emitEvent = () => {};
  orch.codexAuthProvider = async () => ({ accessToken: 'fixture', accountId: 'account' });
  orch._finalizeTextResponse = async () => {};
  const run = baseRun('codex-timing', { provider: 'codex' });
  await orch._executeCodex(run, []);
  same(timingEvents(run.id), ['request_started', 'first_stream_event', 'stream_completed']);
});
it('records Hermes request and completion through the transport', async () => {
  const transport = {
    getSessionKey: async () => 'memory-key',
    getStoredSession: async () => 'session-1',
    startRun: async () => ({ runId: 'remote-1', sessionId: 'session-1' }),
    streamRun: async (_profile, _runId, options) => {
      await options.onEvent({ type: 'run.completed' });
    },
    getRunStatus: async () => ({ status: 'completed', output: 'ok' }),
  };
  const orch = new RunOrchestratorClass(createStubSkillManager(), { hermesTransport: transport });
  orch._emitEvent = () => {};
  orch._finalizeTextResponse = async () => {};
  const run = baseRun('hermes-timing', {
    provider: 'hermes',
    profileId: 'hermes-profile',
    hermesEndpoint: 'http://127.0.0.1:8642',
  });
  run.timing = {
    startedAt: Date.now(),
    providerMs: 0,
    toolMs: 0,
    firstTokenMs: null,
    providerCalls: 0,
    toolCalls: 0,
    retries: 0,
    failures: 0,
  };
  run.hermes = { remoteRunId: null, sessionId: null, sessionKey: '', pendingApproval: null };
  orch.activeRuns.set(run.id, run);
  await orch._executeHermes(run);
  expect(timingEvents(run.id)).toEqual(['request_started', 'stream_completed']);
  expect(run.completionProvider).toBe('hermes');
  expect(run.timing.providerCalls).toBe(1);
});
it('records a Hermes stream failure before status recovery decides the outcome', async () => {
  const transport = {
    getSessionKey: async () => 'memory-key',
    getStoredSession: async () => 'session-1',
    startRun: async () => ({ runId: 'remote-1', sessionId: 'session-1' }),
    streamRun: async () => {
      throw new Error('gateway connection lost');
    },
    getRunStatus: async () => ({ status: 'failed', error: 'gateway connection lost' }),
  };
  const orch = new RunOrchestratorClass(createStubSkillManager(), { hermesTransport: transport });
  orch._emitEvent = () => {};
  const run = baseRun('hermes-failure', {
    provider: 'hermes',
    profileId: 'hermes-profile',
    hermesEndpoint: 'http://127.0.0.1:8642',
  });
  run.hermes = { remoteRunId: null, sessionId: null, sessionKey: '', pendingApproval: null };
  orch.activeRuns.set(run.id, run);
  await expect(orch._executeHermes(run)).rejects.toThrow();
  const events = timingEvents(run.id);
  expect(events[0]).toBe('request_started');
  expect(events).toContain('stream_failed');
});
it('settles an in-flight provider call before terminal timing and does not double count', async () => {
  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { startProviderTiming } = await import('../src/orchestrator/ProviderSupport.js');
  const orch = new RunOrchestratorClass(createStubSkillManager());
  orch._emitEvent = () => {};
  const run = baseRun('abort-in-flight-timing', { evalTaskId: 'task-abort' });
  run.startedAt = now;
  run.timing = {
    startedAt: now,
    providerMs: 0,
    toolMs: 0,
    firstTokenMs: null,
    providerCalls: 0,
    toolCalls: 0,
    retries: 0,
    failures: 0,
  };
  orch.activeRuns.set(run.id, run);
  const handle = startProviderTiming(run, 'openai-compatible');
  now += 175;
  orch._terminateRun(run.id, { type: 'aborted' }, { run, abortSignal: true });
  const terminal = trace.find((entry) => entry.runId === run.id && entry.kind === 'terminal');
  expect(terminal?.timing).toMatchObject({ providerMs: 175, providerCalls: 1 });
  handle.trace('stream_failed', { error: 'late provider failure' });
  expect(run.timing.providerMs).toBe(175);
  expect(run.timing.providerCalls).toBe(1);
});
it('sums nested provider calls once without counting wrapper time twice', async () => {
  let now = 20_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { startProviderTiming } = await import('../src/orchestrator/ProviderSupport.js');
  const orch = new RunOrchestratorClass(createStubSkillManager());
  const run = baseRun('nested-provider-timing');
  run.timing = {
    startedAt: now,
    providerMs: 0,
    toolMs: 0,
    firstTokenMs: null,
    providerCalls: 0,
    toolCalls: 0,
    retries: 0,
    failures: 0,
  };
  await orch._withProviderTiming(run, async () => {
    const first = startProviderTiming(run, 'openai-compatible');
    now += 120;
    first.trace('stream_completed');
    await orch._withProviderTiming(run, async () => {
      const second = startProviderTiming(run, 'openai-compatible');
      now += 80;
      second.trace('stream_completed');
    });
  });
  expect(run.timing.providerCalls).toBe(2);
  expect(run.timing.providerMs).toBe(200);
});
it('settles an active provider handle when dispatch throws before a terminal event', async () => {
  let now = 30_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { startProviderTiming } = await import('../src/orchestrator/ProviderSupport.js');
  const orch = new RunOrchestratorClass(createStubSkillManager());
  const run = baseRun('dangling-provider-timing');
  run.timing = {
    startedAt: now,
    providerMs: 0,
    toolMs: 0,
    firstTokenMs: null,
    providerCalls: 0,
    toolCalls: 0,
    retries: 0,
    failures: 0,
  };
  await expect(
    orch._withProviderTiming(run, async () => {
      startProviderTiming(run, 'openai-compatible');
      now += 60;
      throw new Error('boom');
    })
  ).rejects.toThrow('boom');
  expect(run.timing.providerCalls).toBe(1);
  expect(run.timing.providerMs).toBe(60);
  expect(run.activeProviderTiming).toBeNull();
});
it('includes terminal timing in the evaluation trace terminal record', () => {
  const orch = new RunOrchestratorClass(createStubSkillManager());
  const startedAt = Date.now() - 500;
  const run = {
    id: 'terminal-timing',
    config: { evalTaskId: 'task-terminal' },
    timing: {
      startedAt,
      providerMs: 300,
      toolMs: 0,
      firstTokenMs: 120,
      providerCalls: 2,
      toolCalls: 0,
      retries: 0,
      failures: 0,
    },
    startedAt,
    abortController: new AbortController(),
    conversationHistory: [],
  };
  orch.activeRuns.set(run.id, run);
  orch._terminateRun(run.id, { type: 'complete', content: 'Done.' }, { run });
  const terminal = trace.find((entry) => entry.runId === run.id && entry.kind === 'terminal');
  expect(terminal?.timing).toMatchObject({ providerMs: 300, providerCalls: 2, firstTokenMs: 120 });
  expect(terminal?.timing?.totalMs).toBeGreaterThanOrEqual(500);
});
it('stores bounded terminal timing in the evaluation trace', async () => {
  const { beginEvalTrace, recordEvalTrace, getEvalTrace } =
    await import('../src/utils/evalTrace.eval.js');
  beginEvalTrace({ runId: 'eval-terminal-timing', taskId: 'task', task: 'task' });
  recordEvalTrace('eval-terminal-timing', {
    kind: 'terminal',
    terminalType: 'complete',
    timing: {
      totalMs: 1200.4,
      providerMs: 800.6,
      toolMs: 10,
      firstTokenMs: 250.2,
      providerCalls: 2,
      toolCalls: 1,
      retries: 0,
      failures: 0,
    },
  });
  expect(getEvalTrace('eval-terminal-timing')?.terminal?.timing).toEqual({
    totalMs: 1200,
    providerMs: 801,
    toolMs: 10,
    firstTokenMs: 250,
    providerCalls: 2,
    toolCalls: 1,
    retries: 0,
    failures: 0,
  });
});
