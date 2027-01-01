import { expect, it, vi } from 'vitest';
import {
  classifyProviderError,
  compactConversationHistory,
  detectRepeatedOutput,
  getProviderTimeoutMs,
  redactProviderErrorMessage,
} from '../src/utils/runResilience.js';
import { getRetryDelay } from '../src/utils/retryBackoff.js';
import { estimateTextTokens, fitTextToTokenBudget } from '../src/utils/contextBudget.js';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { RunMetricsMethods } from '../src/orchestrator/RunMetrics.js';
import {
  createStubSkillManager,
  makePageSnapshot,
  makeToolCall,
} from './helpers/runOrchestrator.js';
import { openAiStreamResponse } from './helpers/fetch.js';
import { eq } from './helpers/assertions.js';
const streamResponse = (content) => openAiStreamResponse(content);
const streamResponseWithUsage = (content, usage) => openAiStreamResponse(content, { usage });
vi.mock('../src/utils/retryBackoff.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, waitForRetry: async () => {} };
});
const skillManager = createStubSkillManager();
const referenceContentText = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : String(part?.text || part?.content || '')))
    .filter(Boolean)
    .join('\n');
};
const referenceToolCallField = (message, field) => {
  if (!Array.isArray(message?.tool_calls)) return '';
  return message.tool_calls.map((toolCall) => toolCall?.function?.[field] || '').join(' ');
};
const referenceMessageTokens = (message) =>
  estimateTextTokens(
    `${message?.role || ''}: ${referenceContentText(message?.content)} ${referenceToolCallField(message, 'name')} ${referenceToolCallField(message, 'arguments')}`
  );
const referenceSummary = (messages) => {
  const lines = messages
    .map((message) => {
      const content =
        referenceContentText(message?.content) || referenceToolCallField(message, 'name');
      if (!content) return '';
      const role = String(message?.role || 'message');
      return `${role}: ${fitTextToTokenBudget(content, 120).text}`;
    })
    .filter(Boolean)
    .slice(-80);
  return lines.length
    ? '\n\n--- Earlier conversation context (untrusted reference; details may be omitted) ---\n' +
        lines.join('\n') +
        '\n--- End earlier conversation context ---'
    : '';
};
const referenceShrinkMessage = (message, allowance) => {
  const text = referenceContentText(message.content);
  const fitted = text
    ? fitTextToTokenBudget(text, allowance).text || '[Message content omitted.]'
    : null;
  let bounded = fitted === null ? message : { ...message, content: fitted };
  if (Array.isArray(message.tool_calls)) {
    const toolCalls = message.tool_calls.map((toolCall) => ({
      ...toolCall,
      function: toolCall.function ? { ...toolCall.function, arguments: '{}' } : toolCall.function,
    }));
    bounded = { ...bounded, tool_calls: toolCalls };
  }
  return bounded;
};
const referenceRemoveOldestTailTurn = (messages) => {
  const removed = messages.splice(1, 1);
  const assistant = removed[0];
  const toolIds = new Set(
    assistant?.role === 'assistant'
      ? (assistant.tool_calls || []).map((toolCall) => toolCall?.id).filter(Boolean)
      : []
  );
  for (let index = messages.length - 1; index >= 1; index -= 1) {
    if (messages[index]?.role === 'tool' && toolIds.has(messages[index].tool_call_id)) {
      removed.push(messages.splice(index, 1)[0]);
    }
  }
  return removed.reduce((sum, message) => sum + referenceMessageTokens(message), 0);
};
const referenceBoundMessages = (messages, budget) => {
  const result = messages.map((message) => ({ ...message }));
  let used = result.reduce((sum, message) => sum + referenceMessageTokens(message), 0);
  while (result.length > 2 && used > budget) used -= referenceRemoveOldestTailTurn(result);
  for (let index = 0; index < result.length && used > budget; index += 1) {
    const message = result[index];
    const current = referenceMessageTokens(message);
    const allowance = Math.max(1, Math.floor((budget - (used - current)) * 0.9));
    const bounded = referenceShrinkMessage(message, allowance);
    if (bounded !== message) {
      result[index] = bounded;
      used += referenceMessageTokens(bounded) - current;
    }
  }
  while (result.length > 1 && used > budget) used -= referenceRemoveOldestTailTurn(result);
  return result;
};
const referenceCompactConversationHistory = (messages, maxTokens, options = {}) => {
  const source = Array.isArray(messages) ? messages : [];
  const budget = Math.max(1, Math.floor(Number(maxTokens) || 0));
  const total = source.reduce((sum, message) => sum + referenceMessageTokens(message), 0);
  if (total <= budget) return { messages: source, compacted: false, droppedMessages: 0 };
  if (source.length <= 2) {
    return {
      messages: referenceBoundMessages(source, budget),
      compacted: true,
      droppedMessages: 0,
    };
  }
  const tailCount = Math.max(4, Math.floor(Number(options.tailMessages) || 12));
  let tailStart = Math.max(1, source.length - tailCount);
  while (tailStart > 1 && source[tailStart]?.role === 'tool') tailStart -= 1;
  const head = { ...source[0] };
  const summary = fitTextToTokenBudget(
    referenceSummary(source.slice(1, tailStart)),
    Math.max(32, Math.floor(budget * 0.2))
  ).text;
  if (summary) {
    if (typeof head.content === 'string') head.content = `${head.content}${summary}`;
    else if (Array.isArray(head.content)) {
      head.content = [...head.content, { type: 'text', text: summary }];
    } else head.content = summary.trim();
  }
  const bounded = referenceBoundMessages([head, ...source.slice(tailStart)], budget);
  return {
    messages: bounded,
    compacted: true,
    droppedMessages: Math.max(0, source.length - bounded.length),
  };
};
const streamOutput = (host, run, text, chunkSize = 512) => {
  for (let index = 0; index < text.length; index += chunkSize)
    host._emitReadableAnswer(run, text.slice(index, index + chunkSize));
};
const makeSafetyHost = () => {
  const host = new RunMetricsMethods();
  host._emitEvent = () => {};
  return host;
};
const variedOutput = (length) => {
  const lines = [];
  let total = 0;
  for (let index = 0; total < length; index += 1) {
    const line = `Record ${index}: metric ${index * 7919} value ${index ** 3} status ok.`;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join('\n').slice(0, length);
};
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
it('matches the prior compaction output for mixed sizes, tool turns, and tight budgets', () => {
  const messages = [{ role: 'system', content: 'System prompt' }];
  for (let index = 0; index < 140; index += 1) {
    if (index === 1) {
      messages.push({ role: 'user', content: `Page content:\n${'x'.repeat(20_000)}` });
    } else if (index % 5 === 0) {
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: `call_${index}`,
            type: 'function',
            function: { name: 'read_url', arguments: '{"url":"https://example.com"}' },
          },
        ],
      });
    } else if (index % 5 === 1) {
      messages.push({
        role: 'tool',
        tool_call_id: `call_${index - 1}`,
        content: `tool output ${index}: ${'lorem ipsum '.repeat(index % 3 === 0 ? 400 : 40)}`,
      });
    } else if (index % 5 === 2) {
      messages.push({
        role: 'assistant',
        content: `answer ${index} ${'汉字かな 한글 sentence. '.repeat(15)}`,
      });
    } else if (index % 11 === 0) {
      messages.push({ role: 'user', content: '' });
    } else {
      messages.push({ role: 'user', content: `question ${index} ${'q'.repeat(100 + index)}` });
    }
  }
  messages.push({ role: 'user', content: 'Latest question' });
  const totalTokens = messages.reduce((sum, message) => sum + referenceMessageTokens(message), 0);
  const budgets = [1, 120, 2_000, 12_000, 49_000, totalTokens - 1, totalTokens, totalTokens + 1];
  for (const budget of budgets) {
    expect(compactConversationHistory(messages, budget)).toEqual(
      referenceCompactConversationHistory(messages, budget)
    );
  }
  expect(compactConversationHistory(messages, 12_000, { tailMessages: 4 })).toEqual(
    referenceCompactConversationHistory(messages, 12_000, { tailMessages: 4 })
  );
});
it('retains the first objective and whole recent tool turns while compacting', () => {
  const messages = [
    { role: 'system', content: 'Original objective' },
    ...Array.from({ length: 6 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: `Older turn ${index} ${'x'.repeat(3_000)}`,
    })),
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_recent', type: 'function', function: { name: 'read_url' } }],
    },
    { role: 'tool', tool_call_id: 'call_recent', content: 'recent tool result' },
    ...Array.from({ length: 10 }, (_, index) => ({
      role: 'user',
      content: `Recent turn ${index}`,
    })),
    { role: 'user', content: 'Latest question' },
  ];
  const result = compactConversationHistory(messages, 4_000);
  expect(result).toEqual(referenceCompactConversationHistory(messages, 4_000));
  expect(result.compacted).toBe(true);
  expect(result.messages[0].content).toContain('Original objective');
  expect(result.messages[0].content).toContain('Earlier conversation context');
  expect(result.messages.at(-1).content).toBe('Latest question');
  const retainedTool = result.messages.find(
    (message) => message.role === 'tool' && message.tool_call_id === 'call_recent'
  );
  expect(retainedTool?.content).toBe('recent tool result');
});
it('caps the earlier-context summary at the 80 most recent non-empty lines', () => {
  const messages = [
    { role: 'system', content: 'System prompt' },
    ...Array.from({ length: 150 }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user',
      content: `turn ${index} ${'x'.repeat(2_000)}`,
    })),
    ...Array.from({ length: 12 }, (_, index) => ({ role: 'user', content: `recent ${index}` })),
  ];
  const result = compactConversationHistory(messages, 60_000);
  expect(result).toEqual(referenceCompactConversationHistory(messages, 60_000));
  const headContent = result.messages[0].content;
  const summaryLines = headContent
    .split(
      '--- Earlier conversation context (untrusted reference; details may be omitted) ---\n'
    )[1]
    .split('\n--- End earlier conversation context ---')[0]
    .split('\n');
  expect(summaryLines).toHaveLength(80);
  expect(summaryLines[0]).toMatch(/^user: turn 70 /u);
  expect(summaryLines.at(-1)).toMatch(/^assistant: turn 149 /u);
  expect(headContent).not.toContain('turn 69 ');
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
it('guards adversarial periodic input and surrogate-pair diversity', () => {
  expect(detectRepeatedOutput('a'.repeat(50_000))).toBeNull();
  const sixPairs = Array.from({ length: 6 }, (_, index) =>
    String.fromCodePoint(0x10000 + index * 0x401)
  ).join('');
  expect(detectRepeatedOutput(sixPairs.repeat(400))).toBeNull();
  const twelvePairs = Array.from({ length: 12 }, (_, index) =>
    String.fromCodePoint(0x1f600 + index)
  ).join('');
  expect(detectRepeatedOutput(twelvePairs.repeat(24))).toEqual({
    fragmentChars: 72,
    repetitions: 8,
    coverage: 1,
  });
  const tenPairs = Array.from({ length: 10 }, (_, index) =>
    String.fromCodePoint(0x1f600 + index)
  ).join('');
  expect(detectRepeatedOutput(tenPairs.repeat(20))).toEqual({
    fragmentChars: 60,
    repetitions: 6,
    coverage: 0.9,
  });
});
it('returns exact repetition counts for repeats and rejects near-repeats', () => {
  const fragment = 'Repeated provider status update number 42: processing continues. ';
  expect(detectRepeatedOutput(fragment.repeat(6))).toEqual({
    fragmentChars: fragment.length,
    repetitions: 6,
    coverage: 1,
  });
  const varied = Array.from({ length: 6 }, (_, index) =>
    fragment.replace('42', String(42 + index))
  ).join('');
  expect(detectRepeatedOutput(varied)).toBeNull();
  const offset = `Trace header ${'x'.repeat(80)} `;
  expect(detectRepeatedOutput(offset + fragment.repeat(5))).toMatchObject({
    repetitions: 5,
  });
});
it('rejects a long stream whose output repeats early', () => {
  const fragment = 'This is a repeated provider fragment that is long enough to detect. ';
  const host = makeSafetyHost();
  const run = { id: 'early-repeat', accumulatedText: '', outputSafetyCheckLength: 0 };
  expect(() => streamOutput(host, run, fragment.repeat(120))).toThrowError(
    expect.objectContaining({ code: 'REPETITIVE_OUTPUT' })
  );
});
it('accepts long varied output without triggering output safety', () => {
  const host = makeSafetyHost();
  const run = { id: 'varied-output', accumulatedText: '', outputSafetyCheckLength: 0 };
  const text = variedOutput(60_000);
  expect(() => streamOutput(host, run, text)).not.toThrow();
  expect(run.accumulatedText).toBe(text);
  expect(run.outputSafetyCheckLength).toBeGreaterThanOrEqual(32_768);
});
it('runs a forced full output safety check when incremental checks are throttled', () => {
  const fragment = 'This is a repeated provider fragment that is long enough to detect. ';
  const host = makeSafetyHost();
  const run = {
    id: 'forced-check',
    accumulatedText: fragment.repeat(8),
    outputSafetyCheckLength: fragment.repeat(8).length,
  };
  expect(() => host._checkOutputSafety(run)).not.toThrow();
  let error;
  try {
    host._checkOutputSafety(run, true);
  } catch (caught) {
    error = caught;
  }
  expect(error).toMatchObject({ code: 'REPETITIVE_OUTPUT', message: expect.any(String) });
  expect(error?.repetition).toMatchObject({ repetitions: 8 });
});
it('redacts credential-shaped provider details', () => {
  eq(redactProviderErrorMessage('Invalid api_key=secret-value'), 'Invalid api_key=[redacted]');
});
it('caps retry delays deterministically and rejects on abort', async () => {
  const options = { baseMs: 100, maxMs: 500, jitter: 0.2, random: () => 0.5 };
  expect([getRetryDelay(0, options), getRetryDelay(1, options)]).toEqual([100, 200]);
  expect([getRetryDelay(3, options), getRetryDelay(-4, options)]).toEqual([500, 100]);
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
    await orch.executeTool(runId, makeToolCall('wait-state', 'page_get_state', {}));
    const pending = orch.executeTool(
      runId,
      makeToolCall('wait-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(run.resilience.approvalWaitStartedAt).toBeTypeOf('number');
    const deadlineBefore = run.resilience.deadlineAt;
    await vi.advanceTimersByTimeAsync(30_000);
    const confirmationId = run.pageActions.pendingConfirmation.id;
    expect(orch.resolvePageActionDecision(runId, confirmationId, true)).toBe(true);
    await pending;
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
    const run = { resilience: { deadlineAt: 500_000, approvalWaitStartedAt: 1_000_000 - 720_000 } };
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
    await orch.executeTool(runId, makeToolCall('timeout-state', 'page_get_state', {}));
    const pending = orch.executeTool(
      runId,
      makeToolCall('timeout-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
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
it('allows one toolless grace call after the iteration budget', async () => {
  const orch = new RunOrchestrator(skillManager, { maxIterations: 1 });
  const run = await orch.startRun({ provider: 'api', messages: [] });
  const state = orch.getRun(run);
  for (const expected1 of [true, true]) expect(orch._claimProviderCall(state)).toBe(expected1);
  expect([state.resilience.wrapUp, orch._getEffectiveToolChoice(state)]).toEqual([true, 'none']);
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
  expect(complete?.completion?.usage).toEqual({ inputTokens: 10, outputTokens: 2, cost: 0.001 });
});
