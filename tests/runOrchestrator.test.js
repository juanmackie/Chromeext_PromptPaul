import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { createThinkParser } from '../src/utils/inlineReasoning.js';
import { buildCodexInput } from '../src/orchestrator/CodexTransport.js';
import {
  createStubSkillManager,
  createTestOrchestrator as testOrch,
  pageActionReceipt,
  makeToolCall as callOf,
} from './helpers/runOrchestrator.js';
import {
  fetchStreamResponse,
  sseFetchResponse as sse,
  sseEventsFetchResponse,
} from './helpers/fetch.js';
import { classifyProviderError, isRetryableProviderError } from '../src/utils/runResilience.js';
import { streamSseData } from '../src/orchestrator/ProviderSupport.js';
import { match } from './helpers/assertions.js';
const fnTool = (name, description, parameters = { type: 'object', properties: {} }) => ({
  type: 'function',
  function: { name, description, parameters },
});
const lookupTool = fnTool('lookup', 'Lookup');
const webSearchTool = fnTool('web_search', 'Search', {
  type: 'object',
  properties: {},
  required: [],
});
const echoTool = (orch, run) => orch._executeOpenAI(run, [lookupTool]);
function runParser(deltas) {
  const parser = createThinkParser();
  let content = '';
  let reasoning = '';
  for (const delta of deltas) {
    const out = parser.push(delta);
    content += out.content;
    reasoning += out.reasoning;
  }
  const tail = parser.flush();
  return { content: content + tail.content, reasoning: reasoning + tail.reasoning, parser };
}
const humanizerSkill = {
  name: 'humanizer',
  description: 'Makes text sound natural',
  instructions: 'Rewrite AI text to sound human.',
};
const providerConfig = (overrides = {}) => ({
  llmEndpoint: 'https://api.openai.com/v1/chat/completions',
  apiKey: 'sk-test',
  modelName: 'gpt-4o',
  ...overrides,
});
function makeProviderRun({ config = {}, ...overrides } = {}) {
  return {
    id: 'provider-run',
    config: {
      llmEndpoint: 'https://provider.example/v1/chat/completions',
      apiKey: 'llm-key',
      modelName: 'model',
      tool_choice: 'auto',
      ...config,
    },
    conversationHistory: [{ role: 'user', content: 'question' }],
    accumulatedText: '',
    webSearch: { enabled: false, attempts: 0, sources: [], outcome: 'idle' },
    toolChoiceState: { original: 'auto', forcedUserTool: null, forcedUserToolSatisfied: true },
    abortController: new AbortController(),
    loadedSkills: new Set(),
    ...overrides,
  };
}
const streamingRun = (overrides = {}) =>
  makeProviderRun({
    webSearch: { enabled: true, attempts: 0, sources: [], outcome: 'idle' },
    ...overrides,
  });
describe('system prompt assembly', () => {
  const skillOrch = () =>
    new RunOrchestrator(
      createStubSkillManager({
        eligibleSkills: [humanizerSkill, { name: 'other-skill', description: 'Other' }],
        resolveSkill: (name) => (name === 'humanizer' ? humanizerSkill : null),
      })
    );
  it('injects a requested skill and drops the discovery catalog', async () => {
    const prompt = skillOrch()._buildSystemPrompt({ config: { requestedSkill: 'humanizer' } }, [
      { name: 'other-skill', description: 'Other' },
    ]);
    expect(prompt).toContain('SKILL: humanizer');
    expect(prompt).toContain('Rewrite AI text to sound human.');
    expect(prompt).toContain('OUTPUT FORMATTING');
    expect(prompt).not.toContain('Available skills');
  });
  it('advertises the catalog until a skill is loaded, then warns against reloading', () => {
    const orch = skillOrch();
    const eligible = [{ name: 'humanizer', description: 'Makes text sound natural' }];
    const fresh = orch._buildSystemPrompt({ config: {} }, eligible);
    expect(fresh).toContain('Available skills');
    expect(fresh).not.toContain('SKILL:');
    expect(orch._buildSystemPrompt({ config: {}, loadedSkills: new Set() }, eligible)).toContain(
      'Available skills'
    );
    const loaded = orch._buildSystemPrompt(
      { config: {}, loadedSkills: new Set(['humanizer']) },
      []
    );
    expect(loaded).toContain('SKILL: humanizer');
    expect(loaded).toContain('already loaded');
    expect(
      orch._buildSystemPrompt({ config: { requestedSkill: 'nonexistent' } }, [])
    ).not.toContain('SKILL:');
  });
  it('directs Act runs to perform page tasks and omits the block when Act is off', () => {
    const orch = testOrch();
    const prompt = orch._buildSystemPrompt({ config: {}, pageActions: { enabled: true } }, []);
    for (const text of [
      'ACT MODE: Page tools are enabled and callable for this run.',
      'PERFORM it with the tools',
      'page_request_user_input',
      'A not_delivered receipt means no change occurred',
      'answer normally; never fake an action',
    ])
      expect(prompt).toContain(text);
    expect(prompt).not.toContain('terminal or OS');
    expect(orch._buildSystemPrompt({ config: {} }, [])).not.toContain('PAGE ACTIONS:');
  });
});
describe('provider payloads', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('offers web_search with auto selection and attributes OpenRouter requests', async () => {
    let request;
    global.fetch = async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return sse({ choices: [{ delta: { content: 'answer' } }] });
    };
    const run = streamingRun({
      id: 'openai-sequence',
      config: { llmEndpoint: 'https://openrouter.ai/api/v1/chat/completions' },
    });
    await testOrch()._executeOpenAI(run, [webSearchTool]);
    expect(request.body.tool_choice).toBe('auto');
    expect(request.body.tools[0].function.name).toBe('web_search');
    expect(request.options.headers['HTTP-Referer']).toBe('https://promptpaul.juanmackie.com');
    expect(request.options.headers['X-OpenRouter-Title']).toBe('Prompt Paul');
  });
  it('keeps Anthropic thinking on auto selection and suppresses it for a forced user tool', async () => {
    const bodies = [];
    global.fetch = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return sse({ type: 'message_stop' });
    };
    const orch = testOrch();
    const baseRun = (toolChoiceState, tool_choice) =>
      streamingRun({
        id: `anthropic-${tool_choice}`,
        config: {
          llmEndpoint: 'https://api.anthropic.com/v1/messages',
          modelName: 'anthropic:claude-sonnet-4-5',
          tool_choice,
        },
        toolChoiceState,
      });
    await orch._executeAnthropic(
      baseRun({ original: 'auto', forcedUserTool: null, forcedUserToolSatisfied: true }, 'auto'),
      [lookupTool]
    );
    await orch._executeAnthropic(
      baseRun(
        { original: 'lookup', forcedUserTool: 'lookup', forcedUserToolSatisfied: false },
        'lookup'
      ),
      [lookupTool]
    );
    expect(bodies[0].tool_choice).toEqual({ type: 'auto' });
    expect(bodies[0].thinking).toEqual({ type: 'enabled', budget_tokens: 2048 });
    expect(bodies[1].tool_choice).toEqual({ type: 'tool', name: 'lookup' });
    expect(bodies[1].thinking).toBeUndefined();
  });
  it('retries once with auto selection when a thinking provider rejects a forced tool_choice', async () => {
    const bodies = [];
    global.fetch = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      if (bodies.length === 1)
        return fetchStreamResponse(
          [
            JSON.stringify({
              error: { message: 'Thinking mode does not support this tool_choice' },
            }),
          ],
          { ok: false, status: 400 }
        );
      return sse({ choices: [{ delta: { content: 'answer' } }] });
    };
    const orch = testOrch();
    const run = makeProviderRun({
      id: 'forced-choice-downgrade',
      config: { modelName: 'deepseek/deepseek-v4.1-flash-fast' },
      toolChoiceState: {
        original: 'auto',
        forcedUserTool: 'lookup',
        forcedUserToolSatisfied: false,
      },
    });
    await echoTool(orch, run);
    expect(bodies).toHaveLength(2);
    expect(bodies[0].tool_choice).toEqual({ type: 'function', function: { name: 'lookup' } });
    expect(bodies[1].tool_choice).toBe('auto');
    expect(bodies[1].tools).toEqual(bodies[0].tools);
    expect(run.providerToolChoiceUnsupported).toBe(true);
    expect(orch._getEffectiveToolChoice(run)).toBe('auto');
  });
  it('does not retry an unrelated provider rejection', async () => {
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return fetchStreamResponse([JSON.stringify({ error: { message: 'Model overloaded' } })], {
        ok: false,
        status: 400,
      });
    };
    const orch = testOrch();
    const run = makeProviderRun({
      id: 'unrelated-rejection',
      toolChoiceState: {
        original: 'auto',
        forcedUserTool: 'lookup',
        forcedUserToolSatisfied: false,
      },
    });
    await expect(echoTool(orch, run)).rejects.toThrow(/API error 400/);
    expect(calls).toBe(1);
    expect(run.providerToolChoiceUnsupported).toBeUndefined();
  });
});
describe('completion metadata', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it.each([
    [
      'openai',
      (orch, run) =>
        orch
          ._processOpenAIChunk(run, {
            choices: [{ delta: { reasoning_content: 'thinking' }, finish_reason: null }],
            usage: { prompt_tokens: 12, completion_tokens: 34 },
          })
          .then(() => orch._processOpenAIChunk(run, { choices: [{ finish_reason: 'length' }] })),
      'length',
    ],
    [
      'anthropic',
      async (orch, run) => {
        await orch._processAnthropicEvent(run, {
          type: 'content_block_delta',
          delta: { type: 'thinking_delta', thinking: 'thinking' },
        });
        await orch._processAnthropicEvent(run, {
          type: 'message_delta',
          delta: { stop_reason: 'max_tokens' },
          usage: { input_tokens: 9, output_tokens: 22 },
        });
      },
      'max_tokens',
    ],
  ])('captures %s finish and stop reasons with reasoning usage', async (provider, feed, reason) => {
    const orch = testOrch();
    const run = {
      id: `completion-${provider}`,
      accumulatedText: '',
      thinkParser: createThinkParser(),
    };
    await feed(orch, run);
    expect(orch._getCompletionMetadata(run)).toMatchObject({
      hasReasoning: true,
      exhausted: true,
      reason,
    });
    expect(orch._getCompletionMetadata(run).usage).toBeDefined();
  });
  it('merges partial Anthropic usage snapshots without summing them', async () => {
    const orch = testOrch();
    const run = {
      id: 'usage-merge',
      config: {},
      accumulatedText: '',
      thinkParser: createThinkParser(),
    };
    await orch._processAnthropicEvent(run, {
      type: 'message_start',
      message: { usage: { input_tokens: 1234, output_tokens: 1, cost: 0.25, currency: 'USD' } },
    });
    await orch._processAnthropicEvent(run, {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 42 },
    });
    expect(orch._getCompletionMetadata(run).usage).toEqual({
      inputTokens: 1234,
      outputTokens: 42,
      cost: 0.25,
      currency: 'USD',
    });
  });
  it('rejects malformed usage amounts but keeps explicit zero', () => {
    const orch = testOrch();
    const run = { id: 'usage-validation', config: {} };
    orch._recordCompletionUsage(run, { input_tokens: '10', output_tokens: 2, cost: '0.5' });
    expect(run.completionUsage).toEqual({ inputTokens: 10, outputTokens: 2, cost: 0.5 });
    orch._recordCompletionUsage(run, {
      input_tokens: '   ',
      output_tokens: true,
      cost: false,
      currency: true,
    });
    expect(run.completionUsage).toEqual({ inputTokens: 10, outputTokens: 2, cost: 0.5 });
    orch._recordCompletionUsage(run, { input_tokens: 0, output_tokens: 0, cost: 0 });
    expect(run.completionUsage).toEqual({ inputTokens: 0, outputTokens: 0, cost: 0 });
  });
  it('reserves explicit output capacity only for reasoning models', () => {
    const orch = testOrch();
    const openAiBody = {};
    const legacyBody = {};
    const standardBody = {};
    orch._applyOpenAIOutputBudget(openAiBody, 'o1-mini');
    orch._applyOpenAIOutputBudget(legacyBody, 'deepseek-reasoner');
    orch._applyOpenAIOutputBudget(standardBody, 'gpt-4o');
    expect(openAiBody.max_completion_tokens).toBe(8192);
    expect(legacyBody.max_tokens).toBe(8192);
    expect(standardBody).toEqual({});
  });
  it('retries one reasoning-only OpenAI response without tools', async () => {
    const requests = [];
    const events = [];
    const orch = testOrch();
    orch._emitEvent = (_runId, event) => events.push(event);
    global.fetch = async (_url, options) => {
      requests.push(JSON.parse(options.body));
      const lines =
        requests.length === 1
          ? [
              JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking' } }] }),
              JSON.stringify({ choices: [{ finish_reason: 'length' }] }),
            ]
          : [
              JSON.stringify({
                choices: [{ delta: { content: 'Recovered answer.' }, finish_reason: 'stop' }],
              }),
            ];
      return fetchStreamResponse([
        [...lines.map((line) => `data: ${line}\n`), 'data: [DONE]\n'].join(''),
      ]);
    };
    await orch._executeOpenAI(
      {
        id: 'recovery-r1',
        config: {
          llmEndpoint: 'https://provider.example/v1/chat/completions',
          apiKey: 'test-key',
          modelName: 'deepseek-reasoner',
        },
        conversationHistory: [{ role: 'user', content: 'Answer the question.' }],
        accumulatedText: '',
        webSearch: { enabled: false, attempts: 0, sources: [] },
        abortController: new AbortController(),
      },
      []
    );
    const complete = events.find((event) => event.type === 'complete');
    expect(requests).toHaveLength(2);
    expect(requests[1].tools).toBeUndefined();
    expect(requests[1].messages.at(-1).content).toContain('previous response');
    expect(complete?.content).toBe('Recovered answer.');
    match(complete?.completion, { hasReasoning: true, recovered: true, exhausted: false });
  });
});
describe('inline reasoning parser', () => {
  it.each([
    [
      'splits tag boundaries across deltas and flushes an unclosed block',
      ['<thi', 'nk>plan</thi', 'nk>answer', '<think>left'],
      'answer',
      'planleft',
      true,
    ],
    [
      'passes HTML and a held trailing < through as content',
      ['<!DOCTYPE html>\n<div>hi</div>', 'value <', ' 3 is true'],
      '<!DOCTYPE html>\n<div>hi</div>value < 3 is true',
      '',
      false,
    ],
    [
      'splits a leading inline reasoning block from the answer',
      ['<thi', 'nk>plan</thi', 'nk>answer'],
      'answer',
      'plan',
      false,
    ],
    [
      'keeps prose that mentions a thinking tag as content',
      ['Use <thinking> to hide notes.', ' Then continue.'],
      'Use <thinking> to hide notes. Then continue.',
      '',
      false,
    ],
    [
      'keeps a think tag mentioned after normal text as content',
      ['Answer first. <think> not a delimiter'],
      'Answer first. <think> not a delimiter',
      '',
      false,
    ],
    [
      'splits a mixed-case tag across single-character deltas',
      '<ThInKiNg>Plan</tHiNkInG>Answer'.split(''),
      'Answer',
      'Plan',
      false,
    ],
    [
      'flushes a trailing partial close tag as reasoning inside a block',
      ['<thinking>plan', '</thi'],
      '',
      'plan</thi',
      true,
    ],
    [
      'keeps lookalike open and close tags as content',
      ['<thinkx>answer</thinkx>'],
      '<thinkx>answer</thinkx>',
      '',
      false,
    ],
    [
      'keeps a lookalike tag after a closed reasoning block as content',
      ['<thinking>plan</thinking><thin>answer'],
      '<thin>answer',
      'plan',
      false,
    ],
  ])('%s', (_name, deltas, content, reasoning, inThink) => {
    const result = runParser(deltas);
    expect(result.content).toBe(content);
    expect(result.reasoning).toBe(reasoning);
    expect(result.parser.inThink).toBe(inThink);
  });
  it('passes a large dense markup chunk through as answer content', () => {
    const html = '<b>a</b>'.repeat(15000);
    const result = runParser(['<thinking>plan</thinking>', html]);
    expect(result.content).toBe(html);
    expect(result.reasoning).toBe('plan');
    expect(result.parser.inThink).toBe(false);
  });
  it('streams split tags and dense markup through provider chunks', async () => {
    const orch = testOrch();
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    const run = {
      id: 'inline-reasoning-stream',
      config: {},
      accumulatedText: '',
      thinkParser: createThinkParser(),
    };
    const html = Array.from(
      { length: 400 },
      (_, index) => `<div data-i="${index}">item ${index}</div>`
    ).join('');
    for (const content of ['<thi', 'nk>plan</thi', 'nk>', html]) {
      await orch._processOpenAIChunk(run, {
        choices: [{ delta: { content }, finish_reason: null }],
      });
    }
    const streamed = (type) =>
      events
        .filter((event) => event.type === type)
        .map((event) => event.data)
        .join('');
    expect(streamed('reasoning')).toBe('plan');
    expect(streamed('content')).toBe(html);
    expect(run.accumulatedText).toBe(html);
  });
});
describe('conversation history persistence', () => {
  beforeEach(() => {
    global.chrome = { runtime: { sendMessage: async () => {} } };
  });
  afterEach(() => {
    delete global.chrome;
  });
  it('absorbs requestConfig.messages into run history and clears the request copy', async () => {
    const orch = testOrch();
    let capturedHistory = null;
    orch._executeOpenAI = async (run) => {
      capturedHistory = run.conversationHistory.map((message) => ({ ...message }));
    };
    const runId = await orch.startRun(providerConfig());
    const run = orch.getRun(runId);
    const requestConfig = {
      messages: [
        { role: 'system', content: 'do not persist' },
        { role: 'user', content: 'Turn this page into a research brief' },
      ],
    };
    await orch.execute(runId, requestConfig);
    expect(
      capturedHistory.some(
        (message) => message.role === 'user' && message.content.includes('research brief')
      )
    ).toBe(true);
    expect(capturedHistory.some((message) => message.role === 'system')).toBe(false);
    expect(run.conversationHistory.some((message) => message.role === 'system')).toBe(false);
    expect(requestConfig.messages).toHaveLength(0);
  });
  it('preserves loaded page content and its internal marker across tool continuations', async () => {
    const orch = testOrch();
    const captured = [];
    orch._executeOpenAI = async (run) => {
      captured.push(run.conversationHistory.map((message) => ({ ...message })));
    };
    const runId = await orch.startRun(providerConfig());
    const pageBody = 'p'.repeat(40_000);
    await orch.execute(runId, {
      messages: [
        {
          role: 'user',
          content: `--- Page content ---\n${pageBody}\n--- End Page content ---`,
          _promptPaulContext: { type: 'page_content' },
        },
        { role: 'user', content: 'Summarise it' },
      ],
    });
    const run = orch.getRun(runId);
    run.conversationHistory.push(
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 't1', type: 'function', function: { name: 'web_search', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 't1', name: 'web_search', content: '{"query":"q"}' }
    );
    await orch.execute(runId, { continueConversation: true }, true);
    expect(captured).toHaveLength(2);
    for (const history of captured) {
      const persisted = history.find((message) =>
        message.content?.includes('--- Page content ---')
      );
      expect(persisted.content).toContain(pageBody);
    }
    const live = run.conversationHistory.find((message) =>
      message.content?.includes('--- Page content ---')
    );
    expect(live._promptPaulContext).toEqual({ type: 'page_content' });
    const payload = orch._stripInternalContextMarkers([live]);
    expect(payload[0].content).toContain(pageBody);
    expect(payload[0]._promptPaulContext).toBeUndefined();
  });
  it('resets provider usage at each turn instead of merging across turns', async () => {
    const orch = testOrch();
    const seen = [];
    let turn = 0;
    orch._executeOpenAI = async (run) => {
      seen.push(run.completionUsage);
      turn += 1;
      orch._recordCompletionUsage(
        run,
        turn === 1
          ? { prompt_tokens: 100, completion_tokens: 10, cost: 0.01 }
          : { prompt_tokens: 200, completion_tokens: 20 }
      );
    };
    const runId = await orch.startRun(providerConfig());
    await orch.execute(runId, { messages: [{ role: 'user', content: 'First turn' }] });
    await orch.execute(runId, { messages: [{ role: 'user', content: 'Second turn' }] }, true);
    expect(seen).toEqual([null, null]);
    expect(orch.getRun(runId).completionUsage).toEqual({ inputTokens: 200, outputTokens: 20 });
  });
  it('carries the original user message into the tool-call continuation request', async () => {
    const seenBodies = [];
    global.fetch = async (_url, options) => {
      seenBodies.push(JSON.parse(options.body));
      const delta =
        seenBodies.length === 1
          ? {
              tool_calls: [
                { index: 0, id: 'call_1', function: { name: 'humanizer', arguments: '{}' } },
              ],
            }
          : { content: 'Final answer.' };
      const data = JSON.stringify({
        choices: [{ delta, finish_reason: seenBodies.length === 1 ? null : 'stop' }],
      });
      return fetchStreamResponse([`data: ${data}\n\n`]);
    };
    const orch = new RunOrchestrator(createStubSkillManager({ eligibleSkills: [humanizerSkill] }));
    const runId = await orch.startRun(providerConfig());
    await orch.execute(runId, {
      messages: [{ role: 'user', content: 'Rewrite this using humanizer' }],
    });
    expect(seenBodies.length).toBeGreaterThanOrEqual(2);
    for (const body of seenBodies)
      expect(body.messages.find((message) => message.role === 'user').content).toBe(
        'Rewrite this using humanizer'
      );
  });
});
describe('tool execution and journal boundaries', () => {
  it('auto-loads a known skill by tool name and records it once', async () => {
    const orch = new RunOrchestrator(createStubSkillManager({ eligibleSkills: [humanizerSkill] }));
    const run = { loadedSkills: new Set() };
    const toolCall = callOf('tc_1', 'humanizer', '{}');
    const result = await orch.executeTool('run-1', toolCall);
    expect(result.skill).toMatchObject({ name: 'humanizer' });
    orch._recordLoadedSkill(run, toolCall, result);
    orch._recordLoadedSkill(run, { function: { name: 'some_tool', arguments: '{}' } }, result);
    expect([...run.loadedSkills]).toEqual(['humanizer']);
  });
  it('rejects malformed tool arguments instead of salvaging an inner object', () => {
    const orch = testOrch();
    let malformed;
    try {
      orch._parseToolArguments(
        '{"snapshotId":"snap-1","index":14,"expect":{"type":"url_changes","text":"/archive/econ"}'
      );
    } catch (error) {
      malformed = error;
    }
    match(malformed, { message: expect.stringMatching(/Invalid tool arguments format/u) });
    match(malformed, { code: 'MALFORMED_TOOL_ARGUMENTS' });
    expect(orch._parseToolArguments('arguments: {"query":"Economics"}')).toEqual({
      query: 'Economics',
    });
  });
  describe('streamed tool argument fragments', () => {
    const mergeAll = (orch, fragments) =>
      fragments.reduce((args, fragment) => orch._mergeToolArguments(args, fragment), '');
    it.each([
      [
        'appends a repeated character inside a string value',
        ['{"q":"a', 'a', '"}'],
        '{"q":"aa"}',
        { q: 'aa' },
      ],
      [
        'appends a fragment that repeats the buffer prefix inside a value',
        ['{"code":"ab', 'ab"}'],
        '{"code":"abab"}',
      ],
      ['keeps a complete object when the next fragment is not JSON', ['{"a":1}', '2'], '{"a":1}2'],
      [
        'keeps nested closing braces repeated in one fragment',
        ['{"expect":{"type":"url","value":1', '}}'],
        undefined,
        { expect: { type: 'url', value: 1 } },
      ],
      [
        'keeps nested closing braces split across fragments',
        ['{"expect":{"type":"url",', '"value":1}', '}'],
        undefined,
        { expect: { type: 'url', value: 1 } },
      ],
      [
        'assembles a normal multi-fragment tool argument',
        ['{"path":"src/a.js",', '"line":3,', '"text":"x"}'],
        undefined,
        { path: 'src/a.js', line: 3, text: 'x' },
      ],
      [
        'appends a delta that starts with the accumulated buffer',
        ['{"a":', '{"a":1}}'],
        undefined,
        { a: { a: 1 } },
      ],
      ['collapses an exact replay', ['{"a":1}', '{"a":1}'], '{"a":1}'],
      ['collapses a cumulative snapshot', ['{"a":', '{"a":1}'], '{"a":1}'],
    ])('%s', (_name, fragments, expected, parsed) => {
      const merged = mergeAll(testOrch(), fragments);
      if (expected !== undefined) expect(merged).toBe(expected);
      if (parsed !== undefined) expect(JSON.parse(merged)).toEqual(parsed);
    });
  });
  it.each([
    [
      'page_user_input_request',
      { requestId: 'input-abc-1', question: 'Pick an option', options: ['One', 'Two'] },
      { requestId: 'input-abc-1', question: 'Pick an option', options: ['One', 'Two'] },
    ],
    [
      'page_manual_intervention_request',
      {
        requestId: 'manual-xyz-9',
        question: 'Click Save draft in the visible tab',
        activeTab: { tabId: 7, title: 'Example form', origin: 'https://example.test:8443' },
        state: 'paused',
      },
      {
        requestId: 'manual-xyz-9',
        activeTab: { tabId: 7, title: 'Example form', origin: 'https://example.test:8443' },
      },
    ],
    [
      'hermes_approval_required',
      { approvalId: 'approval-42', title: 'Action approval', reason: 'Run client tool' },
      { approvalId: 'approval-42' },
    ],
  ])('replays pending-interaction fields for %s', (type, event, expected) => {
    const safe = new RunOrchestrator(createStubSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionAvailabilityProvider: async () => true,
    }).runJournal.sanitizeEvent({ type, sequence: 3, timestamp: 1_000, ...event });
    expect(safe).toMatchObject(expected);
  });
  it('does not leak pending-interaction fields into ordinary events', () => {
    const safe = testOrch().runJournal.sanitizeEvent({
      type: 'tool_start',
      toolCall: { function: { name: 'page_get_state', arguments: '{}' } },
      sequence: 2,
      timestamp: 500,
    });
    expect(safe.requestId).toBeUndefined();
    expect(safe.approvalId).toBeUndefined();
    expect(safe.question).toBeUndefined();
  });
});
describe('deterministic initial Act observation', () => {
  it.each(['openai', 'anthropic', 'codex'])(
    'includes a valid tool pair before the first %s request without named tool choice',
    async (provider) => {
      const executor = vi.fn(async () => ({
        success: true,
        snapshot: {
          snapshotId: 'initial-state',
          url: 'https://example.test/',
          title: 'Form',
          elements: [{ index: 0, tag: 'button', label: 'Inspect' }],
        },
      }));
      const orch = testOrch({ pageActionExecutor: executor });
      let observed = false;
      const inspect = async (run) => {
        expect(executor).toHaveBeenCalledOnce();
        expect(orch._getEffectiveToolChoice(run)).toBe('auto');
        const [call, result] = run.conversationHistory.slice(-2);
        expect(call.tool_calls[0].function.name).toBe('page_get_state');
        expect(result.tool_call_id).toBe(call.tool_calls[0].id);
        if (provider === 'anthropic')
          match(orch._buildAnthropicMessages(run).at(-1).content[0], { type: 'tool_result' });
        else if (provider === 'codex')
          match(buildCodexInput(run.conversationHistory).at(-1), { type: 'function_call_output' });
        match(buildCodexInput(run.conversationHistory).at(-1), { call_id: result.tool_call_id });
        observed = true;
        run.accumulatedText = 'Inspection completed.';
      };
      orch._executeOpenAI = inspect;
      orch._executeAnthropic = inspect;
      orch._executeCodex = inspect;
      const id = await orch.startRun({
        pageActions: true,
        sourceTabId: 7,
        provider: provider === 'codex' ? 'codex' : 'api',
        llmEndpoint:
          provider === 'anthropic'
            ? 'https://api.anthropic.com/v1/messages'
            : 'https://provider.test/v1/chat/completions',
        tool_choice: 'auto',
      });
      await orch.execute(id, { messages: [{ role: 'user', content: 'Read this page.' }] });
      expect(observed).toBe(true);
    }
  );
});
describe('evaluation dry-run recovery', () => {
  it('allows one final inspection after an intercepted mutation, then removes every tool', async () => {
    const executor = vi.fn(async () => ({ success: true }));
    const orch = testOrch({ pageActionExecutor: executor });
    const runId = await orch.startRun({
      pageActions: true,
      evalDryRun: true,
      sourceTabId: 7,
      tool_choice: 'auto',
    });
    const run = orch.activeRuns.get(runId);
    run.pageActions.evalDryRunMutationIntercepted = true;
    run.pageActions.evalDryRunFinalInspectionComplete = true;
    run.accumulatedText = '<tool_call><function=page_click></function></tool_call>';
    expect(orch._shouldRecoverEvalDryRunToolMarkup(run)).toBe(true);
    run.recoveryAttempted = true;
    expect(orch._shouldRecoverEvalDryRunToolMarkup(run)).toBe(false);
    run.recoveryAttempted = false;
    run.accumulatedText = '';
    run.pageActions.evalDryRunFinalInspectionComplete = false;
    expect((await orch._buildTools(run)).map((tool) => tool.function.name)).toEqual([
      'page_get_state',
    ]);
    const blocked = await orch.executeTool(
      runId,
      callOf('repeat-dry-run-mutation', 'page_click', '{}')
    );
    expect(blocked.result).toMatchObject({
      error: 'EVAL_DRY_RUN_ACTION_BLOCKED',
      actionReceipt: pageActionReceipt('not_delivered', { kind: 'dry_run_intercepted' }),
    });
    expect(executor).not.toHaveBeenCalled();
    run.pageActions.evalDryRunFinalInspectionComplete = true;
    expect(await orch._buildTools(run)).toEqual([]);
    expect(orch._getEffectiveToolChoice(run)).toBe('none');
    await orch.abort(runId);
  });
  it('adds a factual dry-run status when the model omits the intercepted outcome', async () => {
    const orch = testOrch();
    orch.activeRuns = new Map();
    orch._emitEvent = (_runId, event) => (orch.lastEvent = event);
    const run = {
      id: 'dry-run-final-answer',
      config: { evalDryRun: true },
      pageActions: {
        lastActionReceipt: pageActionReceipt('not_delivered', { kind: 'dry_run_intercepted' }),
      },
      accumulatedText: 'Shopping list for Pasta Primavera: pasta and garlic.',
      conversationHistory: [],
      abortController: new AbortController(),
    };
    orch.activeRuns.set(run.id, run);
    await orch._finalizeTextResponse(run);
    expect(orch.lastEvent.content).toContain(
      'Dry-run: the requested page change was not delivered or performed.'
    );
    expect(orch.lastEvent.content).toContain('Pasta Primavera');
  });
  it('recovers once when a live turn emits tool-call markup instead of a tool call', () => {
    const orch = testOrch();
    const run = {
      accumulatedText: '<tool_call><function=page_record_note></function></tool_call>',
      recoveryAttempted: false,
      activeToolCall: null,
      activeToolCalls: new Map(),
    };
    expect(orch._shouldRecoverToolMarkup(run)).toBe(true);
    run.recoveryAttempted = true;
    expect(orch._shouldRecoverToolMarkup(run)).toBe(false);
    run.recoveryAttempted = false;
    run.accumulatedText = 'A plain final answer without markup.';
    expect(orch._shouldRecoverToolMarkup(run)).toBe(false);
  });
  it.each([
    [
      'recovers trailing tool markup',
      'Done with the page. <tool_call>{"name":"page_click"}</tool_call>  ',
      true,
    ],
    [
      'keeps prose that mentions tool markup as an example',
      'Here is the markup format: <tool_call>{"name":"page_click"}</tool_call> Use it when needed.',
      false,
    ],
    [
      'does not recover fenced examples',
      'Example:\n```html\n<tool_call>{"name":"page_click"}</tool_call>\n```\nThat is all.',
      false,
    ],
    [
      'recovers a real call in the middle of the answer',
      'Trying this now <tool_call>{"name":"page_click","arguments":{}}</tool_call> and then I will summarize.',
      true,
    ],
  ])('%s', (_name, text, expected) => {
    const orch = testOrch();
    expect(
      orch._shouldRecoverToolMarkup({
        accumulatedText: text,
        recoveryAttempted: false,
        activeToolCall: null,
        activeToolCalls: new Map(),
      })
    ).toBe(expected);
  });
});
describe('Anthropic content parts', () => {
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+g6wAAAAASUVORK5CYII=';
  it('converts supported image parts and drops what Anthropic cannot accept', () => {
    const messages = testOrch()._buildAnthropicMessages({
      conversationHistory: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what do you see on this page' },
            { type: 'image_url', image_url: { url: png } },
            { type: 'audio_url', audio_url: { url: 'data:audio/mpeg;base64,AAA' } },
            { type: 'image_url', image_url: { url: 'https://example.test/page.png' } },
            null,
          ],
        },
      ],
    });
    expect(messages[0].content).toEqual([
      { type: 'text', text: 'what do you see on this page' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: png.split(',')[1] },
      },
    ]);
  });
  it('keeps multi-megabyte image mappings exact across repeated builds and in-place mutation', () => {
    const bigPng = 'A'.repeat(1024 * 1024);
    const bigJpeg = 'B'.repeat(1024 * 1024);
    const imagePart = { type: 'image_url', image_url: { url: `data:image/png;base64,${bigPng}` } };
    const textPart = { type: 'text', text: 'before' };
    const malformedPart = {
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,not-valid!' },
    };
    const history = [{ role: 'user', content: [textPart, imagePart, malformedPart] }];
    const orch = testOrch();
    const build = () => orch._buildAnthropicMessages({ conversationHistory: history });
    const first = build();
    expect(first[0].content).toEqual([
      { type: 'text', text: 'before' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigPng } },
    ]);
    const snapshot = JSON.stringify(first);
    expect(JSON.stringify(build())).toBe(snapshot);
    first[0].content[1].source.data = 'mutated';
    expect(JSON.stringify(build())).toBe(snapshot);

    textPart.text = 'after';
    imagePart.image_url.url = `data:image/jpeg;base64,${bigJpeg}`;
    malformedPart.image_url.url = 'data:image/gif;base64,AA==';
    expect(build()[0].content).toEqual([
      { type: 'text', text: 'after' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: bigJpeg } },
      { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: 'AA==' } },
    ]);

    imagePart.image_url.url = 'https://example.test/page.png';
    malformedPart.image_url.url = 'data:image/gif;base64,AA==!';
    expect(build()[0].content).toEqual([{ type: 'text', text: 'after' }]);

    imagePart.type = 'text';
    imagePart.text = 'now text';
    expect(build()[0].content).toEqual([
      { type: 'text', text: 'after' },
      { type: 'text', text: 'now text' },
    ]);
  });
  it('keeps mixed block order, thinking, tool use, and tool results equal across builds', () => {
    const history = [
      { role: 'system', content: 'ignored' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look' },
          { type: 'image_url', image_url: { url: png } },
          { type: 'image_url', image_url: { url: 'data:image/SVG+XML;base64,AA==' } },
          { type: 'audio_url', audio_url: { url: 'data:audio/mpeg;base64,AAA' } },
          42,
        ],
      },
      {
        role: 'assistant',
        content: 'Checking',
        _anthropicThinking: { thinking: 'Need state', signature: 'sig-1' },
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'page_get_state', arguments: '{"include":["title"]}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', name: 'page_get_state', content: '{"success":true}' },
    ];
    const orch = testOrch();
    const first = orch._buildAnthropicMessages({ conversationHistory: history });
    const second = orch._buildAnthropicMessages({ conversationHistory: history });
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: png.split(',')[1] },
          },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/SVG+XML', data: 'AA==' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Need state', signature: 'sig-1' },
          { type: 'text', text: 'Checking' },
          {
            type: 'tool_use',
            id: 'call_1',
            name: 'page_get_state',
            input: { include: ['title'] },
          },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '{"success":true}' }],
      },
    ]);
  });
});
describe('local run timing', () => {
  it('summarizes bounded durations and counts without content', () => {
    const orch = testOrch();
    const run = {
      timing: {
        startedAt: Date.now() - 1500,
        providerMs: 900.4,
        toolMs: 100.6,
        providerCalls: 2,
        toolCalls: 1,
        firstTokenMs: 250.2,
        retries: 2,
        failures: 1,
      },
      resilience: { apiCallCount: 3, providerRetries: 0 },
    };
    const timing = orch._getRunTiming(run);
    match(timing, { providerMs: 900, toolMs: 101, firstTokenMs: 250, providerCalls: 3 });
    match(timing, { toolCalls: 1, retries: 2, failures: 1 });
    expect(timing.totalMs).toBeGreaterThanOrEqual(1500);
    expect(JSON.stringify(timing)).not.toMatch(/[a-z]{3,}\s[a-z]{3,}/i);
  });
  it('counts a provider dispatch the budget never claimed', () => {
    const timing = testOrch()._getRunTiming({
      timing: { startedAt: Date.now(), providerCalls: 1 },
      resilience: { apiCallCount: 0, providerRetries: 0 },
    });
    expect(timing.providerCalls).toBe(1);
  });
  it('keeps an unknown first token honest and counts a failed dispatch', async () => {
    const orch = testOrch();
    const run = {
      timing: { startedAt: Date.now(), providerMs: 0, providerCalls: 0, firstTokenMs: null },
    };
    expect(orch._getRunTiming(run).firstTokenMs).toBeNull();
    await expect(
      orch._withProviderTiming(run, async () => {
        throw new Error('provider exploded');
      })
    ).rejects.toThrow('provider exploded');
    expect(run.timing.providerCalls).toBe(1);
    expect(run.timing.providerMs).toBeGreaterThanOrEqual(0);
  });
  it('records the first visible answer token once', () => {
    const orch = testOrch();
    const run = {
      accumulatedText: '',
      timing: { startedAt: Date.now() - 100, firstTokenMs: null },
    };
    orch._emitReadableAnswer(run, 'hello');
    const first = run.timing.firstTokenMs;
    expect(first).toBeGreaterThanOrEqual(100);
    orch._emitReadableAnswer(run, ' again');
    expect(run.timing.firstTokenMs).toBe(first);
    expect(run.accumulatedText).toBe('hello again');
  });
});
describe('Anthropic provider resilience', () => {
  const anthropicConfig = {
    llmEndpoint: 'https://api.anthropic.com/v1/messages',
    apiKey: 'fixture-key',
    modelName: 'anthropic:claude-haiku-4-5',
  };
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete globalThis.fetch;
  });
  it('marks an Anthropic request timeout as a retryable provider timeout', async () => {
    vi.useFakeTimers();
    global.fetch = (_url, options) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        );
      });
    const orch = testOrch({ requestTimeoutMs: 1_000 });
    const run = makeProviderRun({ id: 'anthropic-timeout', config: anthropicConfig });
    const settled = orch._executeAnthropic(run, []).then(
      () => null,
      (error) => error
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await settled;
    expect(error).toMatchObject({ code: 'provider_timeout', provider: true });
    expect(classifyProviderError(error)).toBe('timeout');
    expect(isRetryableProviderError('timeout')).toBe(true);
  });
  it.each([429, 529, 500])(
    'marks and redacts an Anthropic HTTP %i rejection as a retryable provider error',
    async (status) => {
      global.fetch = async () =>
        fetchStreamResponse(['upstream api_key=sk-ant-secret rejected'], {
          ok: false,
          status,
        });
      const orch = testOrch();
      const run = makeProviderRun({ id: `anthropic-http-${status}`, config: anthropicConfig });
      const error = await orch._executeAnthropic(run, []).catch((caught) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ provider: true, status });
      expect(error.message).toContain(`Anthropic API error ${status}:`);
      expect(error.message).toContain('api_key=[redacted]');
      expect(error.message).not.toContain('sk-ant-secret');
      expect(isRetryableProviderError(classifyProviderError(error))).toBe(true);
    }
  );
  it('recovers an Anthropic transient rejection through the bounded provider retry', async () => {
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      if (calls === 1) return fetchStreamResponse(['overloaded'], { ok: false, status: 529 });
      return sseEventsFetchResponse([
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Recovered answer.' },
        },
        { type: 'message_stop' },
      ]);
    };
    const events = [];
    const orch = testOrch({ maxProviderRetries: 1 });
    orch._emitEvent = (_runId, event) => events.push(event);
    const runId = await orch.startRun({
      provider: 'api',
      ...anthropicConfig,
      messages: [{ role: 'user', content: 'Answer' }],
    });
    await orch.execute(runId, {});
    expect(calls).toBe(2);
    const complete = events.find((event) => event.type === 'complete');
    expect(complete?.content).toBe('Recovered answer.');
    expect(complete?.timing).toMatchObject({ retries: 1, providerCalls: 2 });
    expect(orch.activeRuns.size).toBe(0);
  });
  it('propagates REPETITIVE_OUTPUT from Anthropic streaming instead of swallowing it', async () => {
    const repeated = 'This is a repeated provider fragment that is long enough to detect. '.repeat(
      8
    );
    global.fetch = async () =>
      sseEventsFetchResponse([
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: repeated },
        },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const orch = testOrch();
    orch._emitEvent = () => {};
    const run = makeProviderRun({ id: 'anthropic-repetition', config: anthropicConfig });
    await expect(orch._executeAnthropic(run, [])).rejects.toMatchObject({
      code: 'REPETITIVE_OUTPUT',
    });
    expect(warn).not.toHaveBeenCalled();
    expect(run.completionReason).toBeUndefined();
  });
  it('logs malformed Anthropic JSON events and keeps streaming', async () => {
    global.fetch = async () =>
      fetchStreamResponse([
        'data: {not valid json}\n\n',
        `data: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Kept going.' },
        })}\n\n`,
        `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const orch = testOrch();
    orch._emitEvent = () => {};
    const run = makeProviderRun({ id: 'anthropic-bad-json', config: anthropicConfig });
    await orch._executeAnthropic(run, []);
    expect(warn).toHaveBeenCalledWith(
      '[Orchestrator] Failed to parse Anthropic event:',
      expect.any(String)
    );
    expect(run.accumulatedText).toBe('Kept going.');
  });
  it('executes both parallel Anthropic tool_use blocks and keeps them in history', async () => {
    global.fetch = async () =>
      sseEventsFetchResponse([
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_one', name: 'lookup', input: {} },
        },
        {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 'toolu_two', name: 'fetch', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '{"url":' },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"query":"alpha"}' },
        },
        {
          type: 'content_block_delta',
          index: 2,
          delta: { type: 'input_json_delta', partial_json: '"https://example.test"}' },
        },
        { type: 'content_block_stop', index: 1 },
        { type: 'content_block_stop', index: 2 },
        { type: 'message_stop' },
      ]);
    const dispatched = [];
    const events = [];
    const orch = testOrch();
    orch._emitEvent = (_runId, event) => events.push(event);
    orch.execute = async () => {};
    orch.executeTool = async (_runId, toolCall) => {
      dispatched.push(toolCall);
      return { success: true, result: { tool: toolCall.function.name } };
    };
    const run = makeProviderRun({
      id: 'anthropic-parallel-tools',
      toolCallIterations: 0,
      config: anthropicConfig,
    });
    orch.activeRuns.set(run.id, run);
    await orch._executeAnthropic(run, [lookupTool, fnTool('fetch', 'Fetch')]);
    expect(dispatched.map((toolCall) => toolCall.function.name)).toEqual(['lookup', 'fetch']);
    expect(dispatched.map((toolCall) => JSON.parse(toolCall.function.arguments))).toEqual([
      { query: 'alpha' },
      { url: 'https://example.test' },
    ]);
    expect(events.filter((event) => event.type === 'tool_start')).toHaveLength(2);
    const assistant = run.conversationHistory.find((message) => message.role === 'assistant');
    expect(assistant?.tool_calls).toMatchObject([
      { id: 'toolu_one', function: { name: 'lookup', arguments: '{"query":"alpha"}' } },
      { id: 'toolu_two', function: { name: 'fetch', arguments: '{"url":"https://example.test"}' } },
    ]);
    const toolResults = run.conversationHistory.filter((message) => message.role === 'tool');
    expect(toolResults.map((message) => message.tool_call_id)).toEqual(['toolu_one', 'toolu_two']);
    const anthropicMessages = orch._buildAnthropicMessages(run);
    const assistantWire = anthropicMessages.find((message) => message.role === 'assistant');
    expect(assistantWire.content).toMatchObject([
      { type: 'tool_use', id: 'toolu_one', name: 'lookup', input: { query: 'alpha' } },
      { type: 'tool_use', id: 'toolu_two', name: 'fetch', input: { url: 'https://example.test' } },
    ]);
    const toolResultWire = anthropicMessages.at(-1);
    expect(toolResultWire.role).toBe('user');
    expect(toolResultWire.content).toMatchObject([
      { type: 'tool_result', tool_use_id: 'toolu_one' },
      { type: 'tool_result', tool_use_id: 'toolu_two' },
    ]);
  });
  it('yields an unterminated final SSE data line after decoding split UTF-8 at EOF', async () => {
    const bytes = new TextEncoder().encode('data: {"text":"héllo"}');
    const splitAt = bytes.indexOf(0xc3) + 1;
    const chunks = [bytes.slice(0, splitAt), bytes.slice(splitAt)];
    let index = 0;
    const response = {
      body: {
        getReader: () => ({
          read: async () =>
            index < chunks.length ? { done: false, value: chunks[index++] } : { done: true },
        }),
      },
    };
    const lines = [];
    for await (const data of streamSseData(response)) lines.push(data);
    expect(lines).toEqual(['{"text":"héllo"}']);
  });
  it('flushes an incomplete UTF-8 tail at EOF into the final SSE data line', async () => {
    const chunks = [new TextEncoder().encode('data: {"text":"x'), new Uint8Array([0xc3])];
    let index = 0;
    const response = {
      body: {
        getReader: () => ({
          read: async () =>
            index < chunks.length ? { done: false, value: chunks[index++] } : { done: true },
        }),
      },
    };
    const lines = [];
    for await (const data of streamSseData(response)) lines.push(data);
    expect(lines).toEqual(['{"text":"x\ufffd']);
  });
  it('streams a large single-line SSE event across chunk boundaries unchanged', async () => {
    const payload = JSON.stringify({ text: 'x'.repeat(100 * 1024) });
    const bytes = new TextEncoder().encode(`data: ${payload}\ndata: [DONE]\n`);
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 1024)
      chunks.push(bytes.slice(offset, offset + 1024));
    let index = 0;
    const response = {
      body: {
        getReader: () => ({
          read: async () =>
            index < chunks.length ? { done: false, value: chunks[index++] } : { done: true },
        }),
      },
    };
    const lines = [];
    for await (const data of streamSseData(response)) lines.push(data);
    expect(lines).toEqual([payload, '[DONE]']);
  });
  it('enforces the SSE byte cap across split UTF-8 chunks at the exact boundary', async () => {
    const bytes = new TextEncoder().encode('data: éé'); // 10 UTF-8 bytes
    const secondEAcute = bytes.lastIndexOf(0xc3);
    const chunks = [bytes.slice(0, secondEAcute + 1), bytes.slice(secondEAcute + 1)];
    const collect = async (maxBufferBytes) => {
      let index = 0;
      const response = {
        body: {
          getReader: () => ({
            read: async () =>
              index < chunks.length ? { done: false, value: chunks[index++] } : { done: true },
          }),
        },
      };
      const lines = [];
      for await (const data of streamSseData(response, { maxBufferBytes })) lines.push(data);
      return lines;
    };
    await expect(collect(11)).resolves.toEqual(['éé']); // pending bytes = cap - 1
    await expect(collect(10)).resolves.toEqual(['éé']); // pending bytes = cap
    await expect(collect(9)).rejects.toMatchObject({
      message: 'Provider response event is too large.',
      code: 'PROVIDER_RESPONSE_TOO_LARGE',
    });
  });
});
describe('tool_complete event payloads', () => {
  it('keeps full results for skill loader and user tools', async () => {
    const instructions = 'Skill instruction line. '.repeat(300);
    const skill = { name: 'humanizer', description: 'Makes text natural', instructions };
    const orch = new RunOrchestrator(createStubSkillManager({ eligibleSkills: [skill] }), {
      userToolExecutor: async () => ({ success: true, payload: 'U'.repeat(4_000) }),
    });
    const events = [];
    orch._emitEvent = (_runId, event) => events.push(event);
    orch.execute = async () => {};
    const runId = await orch.startRun({
      tool_choice: 'auto',
      messages: [],
      tools: [
        {
          name: 'lookup',
          description: 'Lookup data',
          endpointUrl: 'https://tools.example/lookup',
          httpMethod: 'GET',
          parameters: '',
        },
      ],
    });
    const run = orch.activeRuns.get(runId);
    const originalExecuteTool = orch.executeTool.bind(orch);
    const dispatched = [];
    orch.executeTool = async (id, toolCall) => {
      const result = await originalExecuteTool(id, toolCall);
      dispatched.push({ name: toolCall.function.name, result });
      return result;
    };
    run.activeToolCalls = new Map([
      [0, callOf('skill-1', 'skill_view', { name: 'humanizer' })],
      [1, callOf('tool-1', 'lookup', {})],
    ]);
    await orch._finalizeToolCall(run);
    const completions = events.filter((event) => event.type === 'tool_complete');
    expect(completions.map((event) => event.toolCall.function.name)).toEqual([
      'skill_view',
      'lookup',
    ]);
    expect(completions[0].result).toBe(dispatched[0].result);
    expect(completions[1].result).toBe(dispatched[1].result);
    expect(completions[0].result.result.skill.instructions).toBe(instructions);
    expect(completions[1].result.result.payload).toBe('U'.repeat(4_000));
    const toolMessages = run.conversationHistory.filter((message) => message.role === 'tool');
    expect(toolMessages).toHaveLength(2);
    expect(toolMessages[0].content).toContain(instructions);
    expect(toolMessages[1].content).toContain('U'.repeat(4_000));
  });
});
