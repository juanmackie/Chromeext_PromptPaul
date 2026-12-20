/**
 * @fileoverview Every provider route emits the same `provider_timing` trace
 * vocabulary, so the benchmark can tell a transport drop from a capability
 * failure on OpenAI, Codex, Anthropic, and Hermes alike.
 * @module providerTiming.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

let RunOrchestratorClass = RunOrchestrator;

beforeEach(async () => {
  // The suite shares one module registry between files (isolate:false), so a
  // previously imported RunOrchestrator would carry the real no-op tracer.
  // Reset and re-import so this file's mocked tracer is the one in use.
  vi.resetModules();
  trace.length = 0;
  RunOrchestratorClass = (await import('../src/orchestrator/RunOrchestrator.js')).default;
});

function sseResponse(data) {
  let delivered = false;
  const value = new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => {
          if (delivered) return { done: true };
          delivered = true;
          return { done: false, value };
        },
      }),
    },
  };
}

function sseEventsResponse(events) {
  let delivered = false;
  const value = new TextEncoder().encode(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
  );
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => {
          if (delivered) return { done: true };
          delivered = true;
          return { done: false, value };
        },
      }),
    },
  };
}

function failingStreamResponse() {
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => {
          throw new Error('socket closed');
        },
      }),
    },
  };
}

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

describe('provider timing across routes', () => {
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
    expect(events[0]).toBe('request_started');
    expect(events.at(-1)).toBe('stream_failed');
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

    expect(timingEvents(run.id)).toEqual([
      'request_started',
      'first_stream_event',
      'stream_completed',
    ]);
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
    run.hermes = { remoteRunId: null, sessionId: null, sessionKey: '', pendingApproval: null };
    orch.activeRuns.set(run.id, run);

    await orch._executeHermes(run);

    expect(timingEvents(run.id)).toEqual(['request_started', 'stream_completed']);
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
});
