/**
 * @fileoverview Long-run budgets, provider recovery, and output safety limits.
 * @module runResilience.test
 */

import { describe, expect, it, vi } from 'vitest';
import {
  classifyProviderError,
  compactConversationHistory,
  detectRepeatedOutput,
  getProviderTimeoutMs,
  redactProviderErrorMessage,
} from '../src/utils/runResilience.js';
import { getRetryDelay } from '../src/utils/retryBackoff.js';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';

// Retry waits only pace real provider calls; skip them so the recovery
// contracts below run without wall-clock delay.
vi.mock('../src/utils/retryBackoff.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, waitForRetry: async () => {} };
});

const skillManager = {
  resolveSkill: () => null,
  getEligibleSnapshot: () => [],
  getSkillsList: () => [],
  getSkillNames: () => [],
  hasSkill: () => false,
};

function streamResponse(content) {
  let delivered = false;
  return {
    ok: true,
    body: {
      getReader: () => ({
        read: async () => {
          if (delivered) return { done: true };
          delivered = true;
          return {
            done: false,
            value: new TextEncoder().encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content, finish_reason: 'stop' } }] })}\n\n`
            ),
          };
        },
      }),
    },
  };
}

function streamResponseWithUsage(content, usage) {
  let delivered = false;
  return {
    ok: true,
    body: {
      getReader: () => ({
        read: async () => {
          if (delivered) return { done: true };
          delivered = true;
          return {
            done: false,
            value: new TextEncoder().encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }], usage })}\n\n`
            ),
          };
        },
      }),
    },
  };
}

describe('run resilience helpers', () => {
  it('keeps reasoning models above the normal request timeout floor', () => {
    expect(getProviderTimeoutMs('o3-mini', 120_000)).toBe(300_000);
    expect(getProviderTimeoutMs('claude-sonnet-4-5', 120_000)).toBe(180_000);
    expect(getProviderTimeoutMs('gpt-4o', 120_000)).toBe(120_000);
    expect(getProviderTimeoutMs('deepseek-r1', 120_000)).toBe(600_000);
    expect(getProviderTimeoutMs('deepseek-v4-flash-0731', 120_000)).toBe(120_000);
    expect(getProviderTimeoutMs('deepseek-v4', 120_000)).toBe(600_000);
  });

  it('classifies provider failures before selecting recovery', () => {
    const cases = [
      [{ status: 429, message: 'upstream rate limit' }, 'upstream_rate_limit'],
      [{ status: 413, message: 'payload too large' }, 'context_overflow'],
      [{ status: 402, message: 'billing exhausted' }, 'billing'],
      [{ status: 503, message: 'server busy' }, 'overloaded'],
      [{ status: 401, message: 'nope' }, 'auth'],
      [{ message: 'certificate expired' }, 'ssl_cert_verification'],
      [{ message: 'Fetch failed' }, 'timeout'],
      [{ status: 500, message: 'boom' }, 'server_error'],
      [{ message: 'unexplained' }, 'unknown'],
    ];
    for (const [error, kind] of cases) expect(classifyProviderError(error)).toBe(kind);
  });

  it('compacts the middle while retaining the first and recent turns', () => {
    const result = compactConversationHistory(
      [
        { role: 'user', content: 'Original objective' },
        ...Array.from({ length: 20 }, (_, index) => ({
          role: index % 2 ? 'assistant' : 'user',
          content: `Older turn ${index} ${'x'.repeat(400)}`,
        })),
        { role: 'user', content: 'Latest question' },
      ],
      500
    );

    expect(result.compacted).toBe(true);
    expect(result.messages[0].content).toContain('Original objective');
    expect(result.messages[0].content).toContain('Earlier conversation context');
    expect(result.messages.at(-1).content).toBe('Latest question');
  });

  it('detects a long exact repetition but ignores varied, low-diversity, and partial repeats', () => {
    const fragment = 'This is a repeated provider fragment that is long enough to detect. ';
    expect(detectRepeatedOutput(fragment.repeat(8))).toMatchObject({ repetitions: 8 });
    expect(detectRepeatedOutput(`Prefix: ${fragment.repeat(5)} trailing note.`)).toMatchObject({
      repetitions: 5,
    });
    expect(detectRepeatedOutput('repeat '.repeat(40))).toBeNull();

    const varied = Array.from(
      { length: 12 },
      (_, index) => `Paragraph ${index + 1}: observation ${index * 7919} has value ${index ** 3}.`
    ).join('\n\n');
    expect(detectRepeatedOutput(varied)).toBeNull();
    expect(detectRepeatedOutput('ab'.repeat(600))).toBeNull();

    // A repeated prefix that does not cover enough of the response.
    const prefix = 'abcdefghijkl'.repeat(5).repeat(6);
    const tail = Array.from(
      { length: 10 },
      (_, index) => `Distinct closing note ${index}: value ${index * index * 7} and ${index ** 3}.`
    ).join(' ');
    expect(detectRepeatedOutput(prefix + tail)).toBeNull();
  });

  it('counts Unicode code points across cached repeated-prefix matches', () => {
    const fragment = Array.from({ length: 12 }, (_, index) => String.fromCodePoint(0x1f600 + index))
      .join('')
      .repeat(3);
    expect(detectRepeatedOutput(fragment.repeat(150))).toMatchObject({ repetitions: 150 });
  });

  it('redacts credential-shaped provider details', () => {
    expect(redactProviderErrorMessage('Invalid api_key=secret-value')).toBe(
      'Invalid api_key=[redacted]'
    );
  });

  it('caps retry delays deterministically and rejects on abort', async () => {
    const options = { baseMs: 100, maxMs: 500, jitter: 0.2, random: () => 0.5 };
    expect(getRetryDelay(0, options)).toBe(100);
    expect(getRetryDelay(1, options)).toBe(200);
    expect(getRetryDelay(3, options)).toBe(500);
    expect(getRetryDelay(-4, options)).toBe(100);

    const { waitForRetry } = await vi.importActual('../src/utils/retryBackoff.js');
    vi.useFakeTimers();
    try {
      const finished = waitForRetry(0, { baseMs: 20, maxMs: 20, jitter: 0 });
      await vi.advanceTimersByTimeAsync(20);
      await expect(finished).resolves.toBeUndefined();

      const controller = new AbortController();
      const aborted = waitForRetry(0, {
        baseMs: 20,
        maxMs: 20,
        jitter: 0,
        signal: controller.signal,
      });
      controller.abort();
      await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      vi.useRealTimers();
    }
  });
});

function makePageSnapshot() {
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

function makePageCall(id, name, args) {
  return { id, function: { name, arguments: JSON.stringify(args) } };
}

describe('RunOrchestrator approval-wait deadline pause', () => {
  it('extends the run deadline by the time an approval card waits', async () => {
    vi.useFakeTimers();
    try {
      const orch = new RunOrchestrator(skillManager, {
        runBudgetMs: 120_000,
        pageActionExecutor: async () => ({ success: true, snapshot: makePageSnapshot() }),
      });
      orch._emitEvent = () => {};
      const runId = await orch.startRun({
        pageActions: true,
        pageActionsStrictMode: true,
        sourceTabId: 7,
        tool_choice: 'auto',
      });
      const run = orch.activeRuns.get(runId);
      expect(run.resilience.approvalWaitStartedAt).toBeUndefined();

      await orch.executeTool(runId, makePageCall('wait-state', 'page_get_state', {}));
      const pending = orch.executeTool(
        runId,
        makePageCall('wait-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(run.resilience.approvalWaitStartedAt).toBeTypeOf('number');

      const deadlineBefore = run.resilience.deadlineAt;
      await vi.advanceTimersByTimeAsync(30_000);
      const confirmationId = run.pageActions.pendingConfirmation.id;
      expect(orch.resolvePageActionDecision(runId, confirmationId, true)).toBe(true);
      await pending;

      // The deadline absorbed the whole wait: a user staring at a
      // confirmation card does not burn the run budget.
      expect(run.resilience.deadlineAt - deadlineBefore).toBe(30_000);
      expect(run.resilience.approvalWaitStartedAt).toBeNull();
      expect(run.resilience.approvalWaitExtensions).toBe(1);
      expect(run.pageActions.lastDeniedAction).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps the approval-wait extension at ten minutes and ignores non-Act runs', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const orch = new RunOrchestrator(skillManager);
      const run = {
        resilience: { deadlineAt: 500_000, approvalWaitStartedAt: 1_000_000 - 720_000 },
      };
      orch._extendDeadlineForApprovalWait(run);
      expect(run.resilience.deadlineAt).toBe(500_000 + 10 * 60 * 1_000);
      expect(run.resilience.approvalWaitExtensions).toBe(1);

      const plain = { resilience: { deadlineAt: 500_000 } };
      orch._extendDeadlineForApprovalWait(plain);
      expect(plain.resilience.deadlineAt).toBe(500_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('extends the deadline without treating an approval timeout as a user denial', async () => {
    vi.useFakeTimers();
    try {
      const orch = new RunOrchestrator(skillManager, {
        runBudgetMs: 300_000,
        pageActionExecutor: async () => ({ success: true, snapshot: makePageSnapshot() }),
      });
      orch._emitEvent = () => {};
      const runId = await orch.startRun({
        pageActions: true,
        pageActionsStrictMode: true,
        sourceTabId: 7,
        tool_choice: 'auto',
        pageActionConfirmationTimeoutMs: 60_000,
      });
      const run = orch.activeRuns.get(runId);
      await orch.executeTool(runId, makePageCall('timeout-state', 'page_get_state', {}));
      const pending = orch.executeTool(
        runId,
        makePageCall('timeout-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
      );
      await vi.advanceTimersByTimeAsync(0);
      const deadlineBefore = run.resilience.deadlineAt;

      await vi.advanceTimersByTimeAsync(60_001);
      const result = await pending;
      expect(result.result.error).toBe('PAGE_ACTION_DENIED');
      expect(run.pageActions.lastDeniedAction).toBeNull();
      expect(run.resilience.deadlineAt - deadlineBefore).toBeGreaterThanOrEqual(60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves non-Act run deadlines untouched', async () => {
    vi.useFakeTimers();
    try {
      const orch = new RunOrchestrator(skillManager, { runBudgetMs: 120_000 });
      const runId = await orch.startRun({ provider: 'api', messages: [] });
      const run = orch.activeRuns.get(runId);
      const deadlineBefore = run.resilience.deadlineAt;
      await vi.advanceTimersByTimeAsync(300_000);
      orch._extendDeadlineForApprovalWait(run);
      expect(run.resilience.deadlineAt).toBe(deadlineBefore);
      expect(run.resilience.approvalWaitStartedAt).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RunOrchestrator long-run controls', () => {
  it('allows one toolless grace call after the iteration budget', async () => {
    const orch = new RunOrchestrator(skillManager, { maxIterations: 1 });
    const run = await orch.startRun({ provider: 'api', messages: [] });
    const state = orch.getRun(run);

    expect(orch._claimProviderCall(state)).toBe(true);
    expect(orch._claimProviderCall(state)).toBe(true);
    expect(state.resilience.wrapUp).toBe(true);
    expect(orch._getEffectiveToolChoice(state)).toBe('none');
    expect(orch._claimProviderCall(state)).toBe(false);
  });

  it('ignores duplicate public execution while a run is active', async () => {
    const orch = new RunOrchestrator(skillManager);
    let calls = 0;
    orch._executeOpenAI = async () => {
      calls += 1;
    };
    const runId = await orch.startRun({ provider: 'api', messages: [] });
    const first = orch.execute(runId, { messages: [{ role: 'user', content: 'Do this' }] });
    const second = orch.execute(runId, { messages: [{ role: 'user', content: 'Do this twice' }] });

    await Promise.all([first, second]);
    expect(calls).toBe(1);
  });

  it('retries one transient provider failure with bounded recovery', async () => {
    const originalFetch = global.fetch;
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('network connection reset');
      return streamResponse('Recovered answer.');
    };
    const events = [];
    const orch = new RunOrchestrator(skillManager, { maxProviderRetries: 1 });
    orch._emitEvent = (_runId, event) => events.push(event);

    try {
      const runId = await orch.startRun({
        provider: 'api',
        llmEndpoint: 'https://provider.example/v1/chat/completions',
        apiKey: 'test-key',
        modelName: 'gpt-4o',
        messages: [{ role: 'user', content: 'Answer' }],
      });
      await orch.execute(runId, {});
    } finally {
      global.fetch = originalFetch;
    }

    expect(calls).toBe(2);
    const complete = events.find((event) => event.type === 'complete');
    expect(complete?.content).toBe('Recovered answer.');
    // The successful retry reset the per-turn retry budget, but the summary
    // still reports both the retry and both dispatches.
    expect(complete?.timing).toMatchObject({ retries: 1, providerCalls: 2 });
    expect(orch.activeRuns.size).toBe(0);
  });

  it('forwards provider-reported usage on an ordinary completion', async () => {
    const originalFetch = global.fetch;
    global.fetch = async () =>
      streamResponseWithUsage('Plain answer.', {
        prompt_tokens: 10,
        completion_tokens: 2,
        cost: 0.001,
      });
    const events = [];
    const orch = new RunOrchestrator(skillManager);
    orch._emitEvent = (_runId, event) => events.push(event);

    try {
      const runId = await orch.startRun({
        provider: 'api',
        llmEndpoint: 'https://provider.example/v1/chat/completions',
        apiKey: 'test-key',
        modelName: 'gpt-4o',
        messages: [{ role: 'user', content: 'Answer' }],
      });
      await orch.execute(runId, {});
    } finally {
      global.fetch = originalFetch;
    }

    const complete = events.find((event) => event.type === 'complete');
    expect(complete?.completion?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      cost: 0.001,
    });
  });
});
