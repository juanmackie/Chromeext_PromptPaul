/**
 * @fileoverview RunOrchestrator prompt assembly, provider payloads, and history.
 * @module runOrchestrator.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { createThinkParser } from '../src/utils/inlineReasoning.js';
import { buildCodexInput } from '../src/orchestrator/CodexTransport.js';
import { createStubSkillManager } from './helpers/runOrchestrator.js';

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
  return {
    content: content + tail.content,
    reasoning: reasoning + tail.reasoning,
    parser,
  };
}

function streamingResponse(data) {
  let delivered = false;
  const value = new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
  return {
    ok: true,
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

const humanizerSkill = {
  name: 'humanizer',
  description: 'Makes text sound natural',
  instructions: 'Rewrite AI text to sound human.',
};

describe('system prompt assembly', () => {
  it('injects a requested skill and drops the discovery catalog', async () => {
    const skillManager = createStubSkillManager({
      eligibleSkills: [humanizerSkill, { name: 'other-skill', description: 'Other' }],
      resolveSkill: (name) => (name === 'humanizer' ? humanizerSkill : null),
    });
    const orch = new RunOrchestrator(skillManager);
    const prompt = orch._buildSystemPrompt({ config: { requestedSkill: 'humanizer' } }, [
      { name: 'other-skill', description: 'Other' },
    ]);

    expect(prompt).toContain('SKILL: humanizer');
    expect(prompt).toContain('Rewrite AI text to sound human.');
    expect(prompt).toContain('OUTPUT FORMATTING');
    expect(prompt).not.toContain('Available skills');
  });

  it('advertises the catalog until a skill is loaded, then warns against reloading', () => {
    const skillManager = createStubSkillManager({
      eligibleSkills: [humanizerSkill],
      resolveSkill: (name) => (name === 'humanizer' ? humanizerSkill : null),
    });
    const orch = new RunOrchestrator(skillManager);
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

    const missing = orch._buildSystemPrompt({ config: { requestedSkill: 'nonexistent' } }, []);
    expect(missing).not.toContain('SKILL:');
  });

  it('advises run_js only when the sandbox tool is actually available', () => {
    const executor = vi.fn(async () => ({ ok: true, output: '' }));
    const withSandbox = new RunOrchestrator(createStubSkillManager(), {
      sandboxExecutor: executor,
    });
    const prompt = withSandbox._buildSystemPrompt({ config: {}, pageActions: {} }, []);

    expect(prompt).toContain('CODE EXECUTION: run_js is available.');
    expect(prompt).toContain('Use it for exact computation');

    const withoutSandbox = new RunOrchestrator(createStubSkillManager());
    expect(withoutSandbox._buildSystemPrompt({ config: {}, pageActions: {} }, [])).not.toContain(
      'CODE EXECUTION'
    );
    // Act runs have their own tools, and Hermes runs gateway-owned tools.
    expect(
      withSandbox._buildSystemPrompt({ config: {}, pageActions: { enabled: true } }, [])
    ).not.toContain('CODE EXECUTION');
    expect(
      withSandbox._buildSystemPrompt({ config: { provider: 'hermes' }, pageActions: {} }, [])
    ).not.toContain('CODE EXECUTION');
  });

  it('directs Act runs to perform page tasks and omits the block when Act is off', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const prompt = orch._buildSystemPrompt({ config: {}, pageActions: { enabled: true } }, []);

    expect(prompt).toContain('ACT MODE: Page tools are enabled and callable for this run.');
    expect(prompt).toContain('PERFORM it with the tools');
    expect(prompt).toContain('page_request_user_input');
    expect(prompt).toContain('A not_delivered receipt means no change occurred');
    expect(prompt).toContain('answer normally; never fake an action');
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
      return streamingResponse({ choices: [{ delta: { content: 'answer' } }] });
    };
    const orch = new RunOrchestrator(createStubSkillManager());
    orch._emitEvent = () => {};
    const run = {
      id: 'openai-sequence',
      config: {
        llmEndpoint: 'https://openrouter.ai/api/v1/chat/completions',
        apiKey: 'llm-key',
        modelName: 'model',
        tool_choice: 'auto',
      },
      conversationHistory: [{ role: 'user', content: 'question' }],
      accumulatedText: '',
      webSearch: { enabled: true, attempts: 0, sources: [], outcome: 'idle' },
      toolChoiceState: { original: 'auto', forcedUserTool: null, forcedUserToolSatisfied: true },
      abortController: new AbortController(),
      loadedSkills: new Set(),
    };

    await orch._executeOpenAI(run, [
      {
        type: 'function',
        function: {
          name: 'web_search',
          description: 'Search',
          parameters: { type: 'object', properties: {}, required: [] },
        },
      },
    ]);

    // Web enabled is permission, not mandate: the model may answer directly.
    expect(request.body.tool_choice).toBe('auto');
    expect(request.body.tools[0].function.name).toBe('web_search');
    expect(request.options.headers['HTTP-Referer']).toBe('https://promptpaul.juanmackie.com');
    expect(request.options.headers['X-OpenRouter-Title']).toBe('Prompt Paul');
  });

  it('keeps Anthropic thinking on auto selection and suppresses it for a forced user tool', async () => {
    const bodies = [];
    global.fetch = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return streamingResponse({ type: 'message_stop' });
    };
    const orch = new RunOrchestrator(createStubSkillManager());
    orch._emitEvent = () => {};
    const baseRun = (toolChoiceState, toolChoice) => ({
      id: `anthropic-${toolChoice}`,
      config: {
        llmEndpoint: 'https://api.anthropic.com/v1/messages',
        apiKey: 'llm-key',
        modelName: 'anthropic:claude-sonnet-4-5',
        tool_choice: toolChoice,
      },
      conversationHistory: [{ role: 'user', content: 'question' }],
      accumulatedText: '',
      webSearch: { enabled: true, attempts: 0, sources: [], outcome: 'idle' },
      toolChoiceState,
      abortController: new AbortController(),
      loadedSkills: new Set(),
    });
    const lookupTool = {
      type: 'function',
      function: {
        name: 'lookup',
        description: 'Lookup',
        parameters: { type: 'object', properties: {} },
      },
    };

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
      if (bodies.length === 1) {
        const value = new TextEncoder().encode(
          JSON.stringify({ error: { message: 'Thinking mode does not support this tool_choice' } })
        );
        let delivered = false;
        return {
          ok: false,
          status: 400,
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
      return streamingResponse({ choices: [{ delta: { content: 'answer' } }] });
    };
    const orch = new RunOrchestrator(createStubSkillManager());
    orch._emitEvent = () => {};
    const run = {
      id: 'forced-choice-downgrade',
      config: {
        llmEndpoint: 'https://provider.example/v1/chat/completions',
        apiKey: 'llm-key',
        modelName: 'deepseek/deepseek-v4.1-flash-fast',
        tool_choice: 'auto',
      },
      conversationHistory: [{ role: 'user', content: 'question' }],
      accumulatedText: '',
      webSearch: { enabled: false, attempts: 0, sources: [], outcome: 'idle' },
      toolChoiceState: {
        original: 'auto',
        forcedUserTool: 'lookup',
        forcedUserToolSatisfied: false,
      },
      abortController: new AbortController(),
      loadedSkills: new Set(),
    };

    await orch._executeOpenAI(run, [
      { type: 'function', function: { name: 'lookup', description: 'Look up.', parameters: {} } },
    ]);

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
      const value = new TextEncoder().encode(
        JSON.stringify({ error: { message: 'Model overloaded' } })
      );
      let delivered = false;
      return {
        ok: false,
        status: 400,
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
    };
    const orch = new RunOrchestrator(createStubSkillManager());
    orch._emitEvent = () => {};
    const run = {
      id: 'unrelated-rejection',
      config: {
        llmEndpoint: 'https://provider.example/v1/chat/completions',
        apiKey: 'llm-key',
        modelName: 'model',
        tool_choice: 'auto',
      },
      conversationHistory: [{ role: 'user', content: 'question' }],
      accumulatedText: '',
      webSearch: { enabled: false, attempts: 0, sources: [], outcome: 'idle' },
      toolChoiceState: {
        original: 'auto',
        forcedUserTool: 'lookup',
        forcedUserToolSatisfied: false,
      },
      abortController: new AbortController(),
      loadedSkills: new Set(),
    };

    await expect(
      orch._executeOpenAI(run, [
        { type: 'function', function: { name: 'lookup', description: 'Look up.', parameters: {} } },
      ])
    ).rejects.toThrow(/API error 400/);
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
    const orch = new RunOrchestrator(createStubSkillManager());
    orch._emitEvent = () => {};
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
    const orch = new RunOrchestrator(createStubSkillManager());
    orch._emitEvent = () => {};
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

    // The delta corrects the output count; input and cost are kept, never added.
    expect(orch._getCompletionMetadata(run).usage).toEqual({
      inputTokens: 1234,
      outputTokens: 42,
      cost: 0.25,
      currency: 'USD',
    });
  });

  it('rejects malformed usage amounts but keeps explicit zero', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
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
    const orch = new RunOrchestrator(createStubSkillManager());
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
    const orch = new RunOrchestrator(createStubSkillManager());
    orch._emitEvent = (_runId, event) => events.push(event);
    global.fetch = async (_url, options) => {
      requests.push(JSON.parse(options.body));
      const responseText =
        requests.length === 1
          ? [
              `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking' } }] })}`,
              `data: ${JSON.stringify({ choices: [{ finish_reason: 'length' }] })}`,
              'data: [DONE]',
              '',
            ].join('\n')
          : [
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered answer.' }, finish_reason: 'stop' }] })}`,
              'data: [DONE]',
              '',
            ].join('\n');
      let delivered = false;
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (delivered) return { done: true, value: undefined };
              delivered = true;
              return { done: false, value: new TextEncoder().encode(responseText) };
            },
          }),
        },
      };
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
    expect(complete?.completion).toMatchObject({
      hasReasoning: true,
      recovered: true,
      exhausted: false,
    });
  });
});

describe('inline reasoning parser', () => {
  it.each([
    {
      name: 'splits tag boundaries across deltas and flushes an unclosed block',
      deltas: ['<thi', 'nk>plan</thi', 'nk>answer', '<think>left'],
      content: 'answer',
      reasoning: 'planleft',
      inThink: true,
    },
    {
      name: 'passes HTML and a held trailing < through as content',
      deltas: ['<!DOCTYPE html>\n<div>hi</div>', 'value <', ' 3 is true'],
      content: '<!DOCTYPE html>\n<div>hi</div>value < 3 is true',
      reasoning: '',
      inThink: false,
    },
    {
      name: 'splits a leading inline reasoning block from the answer',
      deltas: ['<thi', 'nk>plan</thi', 'nk>answer'],
      content: 'answer',
      reasoning: 'plan',
      inThink: false,
    },
    {
      name: 'keeps prose that mentions a thinking tag as content',
      deltas: ['Use <thinking> to hide notes.', ' Then continue.'],
      content: 'Use <thinking> to hide notes. Then continue.',
      reasoning: '',
      inThink: false,
    },
    {
      name: 'keeps a think tag mentioned after normal text as content',
      deltas: ['Answer first. <think> not a delimiter'],
      content: 'Answer first. <think> not a delimiter',
      reasoning: '',
      inThink: false,
    },
  ])('$name', ({ deltas, content, reasoning, inThink }) => {
    const result = runParser(deltas);
    expect(result.content).toBe(content);
    expect(result.reasoning).toBe(reasoning);
    expect(result.parser.inThink).toBe(inThink);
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
    const orch = new RunOrchestrator(createStubSkillManager());
    let capturedHistory = null;
    orch._executeOpenAI = async (run) => {
      capturedHistory = run.conversationHistory.map((message) => ({ ...message }));
    };

    const runId = await orch.startRun({
      llmEndpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: 'sk-test',
      modelName: 'gpt-4o',
    });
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
    const orch = new RunOrchestrator(createStubSkillManager());
    const captured = [];
    orch._executeOpenAI = async (run) => {
      captured.push(run.conversationHistory.map((message) => ({ ...message })));
    };

    const runId = await orch.startRun({
      llmEndpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: 'sk-test',
      modelName: 'gpt-4o',
    });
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

    // The marker keeps protecting the content locally and is stripped only
    // when a provider payload is built.
    const live = run.conversationHistory.find((message) =>
      message.content?.includes('--- Page content ---')
    );
    expect(live._promptPaulContext).toEqual({ type: 'page_content' });
    const payload = orch._stripInternalContextMarkers([live]);
    expect(payload[0].content).toContain(pageBody);
    expect(payload[0]._promptPaulContext).toBeUndefined();
  });

  it('resets provider usage at each turn instead of merging across turns', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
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
    const runId = await orch.startRun({
      llmEndpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: 'sk-test',
      modelName: 'gpt-4o',
    });

    await orch.execute(runId, { messages: [{ role: 'user', content: 'First turn' }] });
    await orch.execute(runId, { messages: [{ role: 'user', content: 'Second turn' }] }, true);

    // Each turn starts clean, so the second turn's usage is not merged with the
    // first turn's tokens or cost.
    expect(seen).toEqual([null, null]);
    expect(orch.getRun(runId).completionUsage).toEqual({ inputTokens: 200, outputTokens: 20 });
  });

  it('carries the original user message into the tool-call continuation request', async () => {
    const seenBodies = [];
    global.fetch = async (_url, options) => {
      const body = JSON.parse(options.body);
      seenBodies.push(body);
      const delta =
        seenBodies.length === 1
          ? {
              tool_calls: [
                { index: 0, id: 'call_1', function: { name: 'humanizer', arguments: '{}' } },
              ],
            }
          : { content: 'Final answer.' };
      let delivered = false;
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (delivered) return { done: true, value: undefined };
              delivered = true;
              const data = JSON.stringify({
                choices: [{ delta, finish_reason: seenBodies.length === 1 ? null : 'stop' }],
              });
              return { done: false, value: new TextEncoder().encode(`data: ${data}\n\n`) };
            },
          }),
        },
      };
    };
    const orch = new RunOrchestrator(createStubSkillManager({ eligibleSkills: [humanizerSkill] }));
    const runId = await orch.startRun({
      llmEndpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: 'sk-test',
      modelName: 'gpt-4o',
    });

    await orch.execute(runId, {
      messages: [{ role: 'user', content: 'Rewrite this using humanizer' }],
    });

    expect(seenBodies.length).toBeGreaterThanOrEqual(2);
    for (const body of seenBodies) {
      expect(body.messages.find((message) => message.role === 'user').content).toBe(
        'Rewrite this using humanizer'
      );
    }
  });
});

describe('tool execution and journal boundaries', () => {
  it('auto-loads a known skill by tool name and records it once', async () => {
    const orch = new RunOrchestrator(createStubSkillManager({ eligibleSkills: [humanizerSkill] }));
    const run = { loadedSkills: new Set() };
    const toolCall = {
      id: 'tc_1',
      function: { name: 'humanizer', arguments: '{}' },
    };

    const result = await orch.executeTool('run-1', toolCall);

    expect(result.skill).toMatchObject({ name: 'humanizer' });
    orch._recordLoadedSkill(run, toolCall, result);
    orch._recordLoadedSkill(run, { function: { name: 'some_tool', arguments: '{}' } }, result);
    expect([...run.loadedSkills]).toEqual(['humanizer']);
  });

  it('rejects malformed tool arguments instead of salvaging an inner object', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    let malformed;
    try {
      orch._parseToolArguments(
        '{"snapshotId":"snap-1","index":14,"expect":{"type":"url_changes","text":"/archive/econ"}'
      );
    } catch (error) {
      malformed = error;
    }
    expect(malformed).toMatchObject({
      message: expect.stringMatching(/Invalid tool arguments format/u),
      code: 'MALFORMED_TOOL_ARGUMENTS',
    });
    expect(orch._parseToolArguments('arguments: {"query":"Economics"}')).toEqual({
      query: 'Economics',
    });
  });

  describe('streamed tool argument fragments', () => {
    const mergeAll = (orch, fragments) =>
      fragments.reduce((args, fragment) => orch._mergeToolArguments(args, fragment), '');

    it('appends a repeated character inside a string value', () => {
      const orch = new RunOrchestrator(createStubSkillManager());
      const merged = mergeAll(orch, ['{"q":"a', 'a', '"}']);
      expect(merged).toBe('{"q":"aa"}');
      expect(JSON.parse(merged)).toEqual({ q: 'aa' });
    });

    it('appends a fragment that repeats the buffer prefix inside a value', () => {
      const orch = new RunOrchestrator(createStubSkillManager());
      expect(mergeAll(orch, ['{"code":"ab', 'ab"}'])).toBe('{"code":"abab"}');
    });

    it('keeps a complete object when the next fragment is not JSON', () => {
      const orch = new RunOrchestrator(createStubSkillManager());
      const merged = orch._mergeToolArguments('{"a":1}', '2');
      expect(merged.startsWith('{"a":1}')).toBe(true);
      expect(merged).toBe('{"a":1}2');
    });

    it('keeps nested closing braces, whether repeated in one fragment or split', () => {
      const orch = new RunOrchestrator(createStubSkillManager());
      const single = mergeAll(orch, ['{"expect":{"type":"url","value":1', '}}']);
      expect(JSON.parse(single)).toEqual({ expect: { type: 'url', value: 1 } });
      const split = mergeAll(orch, ['{"expect":{"type":"url",', '"value":1}', '}']);
      expect(JSON.parse(split)).toEqual({ expect: { type: 'url', value: 1 } });
    });

    it('assembles a normal multi-fragment tool argument', () => {
      const orch = new RunOrchestrator(createStubSkillManager());
      const merged = mergeAll(orch, ['{"path":"src/a.js",', '"line":3,', '"text":"x"}']);
      expect(JSON.parse(merged)).toEqual({ path: 'src/a.js', line: 3, text: 'x' });
    });

    it('appends a delta that starts with the accumulated buffer', () => {
      const orch = new RunOrchestrator(createStubSkillManager());
      const merged = orch._mergeToolArguments('{"a":', '{"a":1}}');
      expect(JSON.parse(merged)).toEqual({ a: { a: 1 } });
    });

    it('collapses only exact replays and cumulative snapshots', () => {
      const orch = new RunOrchestrator(createStubSkillManager());
      expect(orch._mergeToolArguments('{"a":1}', '{"a":1}')).toBe('{"a":1}');
      expect(orch._mergeToolArguments('{"a":', '{"a":1}')).toBe('{"a":1}');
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
    })._journalEvent({ type, sequence: 3, timestamp: 1_000, ...event });

    expect(safe).toMatchObject(expected);
  });

  it('does not leak pending-interaction fields into ordinary events', () => {
    const safe = new RunOrchestrator(createStubSkillManager())._journalEvent({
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
      const orch = new RunOrchestrator(createStubSkillManager(), { pageActionExecutor: executor });
      orch._emitEvent = () => {};
      let observed = false;
      const inspect = async (run) => {
        expect(executor).toHaveBeenCalledOnce();
        expect(orch._getEffectiveToolChoice(run)).toBe('auto');
        const [call, result] = run.conversationHistory.slice(-2);
        expect(call.tool_calls[0].function.name).toBe('page_get_state');
        expect(result.tool_call_id).toBe(call.tool_calls[0].id);
        if (provider === 'anthropic') {
          const messages = orch._buildAnthropicMessages(run);
          expect(messages.at(-1).content[0]).toMatchObject({ type: 'tool_result' });
        } else if (provider === 'codex') {
          const input = buildCodexInput(run.conversationHistory);
          expect(input.at(-1)).toMatchObject({
            type: 'function_call_output',
            call_id: result.tool_call_id,
          });
        }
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
    const orch = new RunOrchestrator(createStubSkillManager(), { pageActionExecutor: executor });
    orch._emitEvent = () => {};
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
    const blocked = await orch.executeTool(runId, {
      id: 'repeat-dry-run-mutation',
      function: { name: 'page_click', arguments: '{}' },
    });
    expect(blocked.result).toMatchObject({
      error: 'EVAL_DRY_RUN_ACTION_BLOCKED',
      actionReceipt: {
        disposition: 'not_delivered',
        evidence: { kind: 'dry_run_intercepted' },
      },
    });
    expect(executor).not.toHaveBeenCalled();

    run.pageActions.evalDryRunFinalInspectionComplete = true;
    expect(await orch._buildTools(run)).toEqual([]);
    expect(orch._getEffectiveToolChoice(run)).toBe('none');
    await orch.abort(runId);
  });

  it('adds a factual dry-run status when the model omits the intercepted outcome', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch.activeRuns = new Map();
    orch._emitEvent = (_runId, event) => (orch.lastEvent = event);
    const run = {
      id: 'dry-run-final-answer',
      config: { evalDryRun: true },
      pageActions: {
        lastActionReceipt: {
          disposition: 'not_delivered',
          evidence: { kind: 'dry_run_intercepted' },
        },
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
    const orch = new RunOrchestrator(createStubSkillManager());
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

  it('recovers trailing tool markup but not prose or fenced examples that mention it', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const run = (accumulatedText) => ({
      accumulatedText,
      recoveryAttempted: false,
      activeToolCall: null,
      activeToolCalls: new Map(),
    });

    expect(
      orch._shouldRecoverToolMarkup(
        run('Done with the page. <tool_call>{"name":"page_click"}</tool_call>  ')
      )
    ).toBe(true);
    expect(
      orch._shouldRecoverToolMarkup(
        run(
          'Here is the markup format: <tool_call>{"name":"page_click"}</tool_call> Use it when needed.'
        )
      )
    ).toBe(false);
    expect(
      orch._shouldRecoverToolMarkup(
        run('Example:\n```html\n<tool_call>{"name":"page_click"}</tool_call>\n```\nThat is all.')
      )
    ).toBe(false);
    // A real call in the middle of the answer is still recovered.
    expect(
      orch._shouldRecoverToolMarkup(
        run(
          'Trying this now <tool_call>{"name":"page_click","arguments":{}}</tool_call> and then I will summarize.'
        )
      )
    ).toBe(true);
  });
});

describe('Anthropic content parts', () => {
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+g6wAAAAASUVORK5CYII=';

  it('converts supported image parts and drops what Anthropic cannot accept', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const messages = orch._buildAnthropicMessages({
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
});

describe('run_js sandbox tool', () => {
  const chatRun = () => ({
    id: 'run-1',
    config: { provider: 'openai' },
    pageActions: { enabled: false },
  });

  it('offers run_js to a chat run that has an executor, and to no other run', async () => {
    const executor = vi.fn(async () => ({ ok: true, output: '4' }));
    const orch = new RunOrchestrator(createStubSkillManager(), { sandboxExecutor: executor });

    const names = (await orch._buildTools(chatRun())).map((tool) => tool.function.name);
    expect(names).toContain('run_js');

    const actNames = (await orch._buildTools({ ...chatRun(), pageActions: { enabled: true } })).map(
      (tool) => tool.function.name
    );
    expect(actNames).not.toContain('run_js');

    const withoutExecutor = new RunOrchestrator(createStubSkillManager());
    expect(
      (await withoutExecutor._buildTools(chatRun())).map((tool) => tool.function.name)
    ).not.toContain('run_js');
  });

  it('dispatches run_js through the sandbox executor and returns its bounded result', async () => {
    const executor = vi.fn(async () => ({ ok: true, output: '=> 4', durationMs: 1 }));
    const orch = new RunOrchestrator(createStubSkillManager(), { sandboxExecutor: executor });
    orch.activeRuns.set('run-1', chatRun());

    const result = await orch.executeTool('run-1', {
      id: 'tc_js_1',
      function: { name: 'run_js', arguments: JSON.stringify({ code: 'return 2 + 2;' }) },
    });

    expect(executor).toHaveBeenCalledTimes(1);
    expect(executor.mock.calls[0][0]).toMatchObject({ code: 'return 2 + 2;', runId: 'run-1' });
    expect(result).toMatchObject({ success: true, result: { ok: true, output: '=> 4' } });
  });

  it('refuses run_js without an executor instead of throwing', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch.activeRuns.set('run-1', chatRun());

    const result = await orch.executeTool('run-1', {
      id: 'tc_js_2',
      function: { name: 'run_js', arguments: JSON.stringify({ code: 'return 1;' }) },
    });

    expect(result).toMatchObject({ success: true, result: { error: 'SANDBOX_UNAVAILABLE' } });
  });
});

describe('local run timing', () => {
  it('summarizes bounded durations and counts without content', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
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
    expect(timing).toMatchObject({
      providerMs: 900,
      toolMs: 101,
      firstTokenMs: 250,
      providerCalls: 3,
      toolCalls: 1,
      retries: 2,
      failures: 1,
    });
    expect(timing.totalMs).toBeGreaterThanOrEqual(1500);
    expect(JSON.stringify(timing)).not.toMatch(/[a-z]{3,}\s[a-z]{3,}/i);
  });

  it('counts a provider dispatch the budget never claimed', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const run = {
      timing: { startedAt: Date.now(), providerCalls: 1 },
      resilience: { apiCallCount: 0, providerRetries: 0 },
    };
    expect(orch._getRunTiming(run).providerCalls).toBe(1);
  });

  it('keeps an unknown first token honest and counts a failed dispatch', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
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
    const orch = new RunOrchestrator(createStubSkillManager());
    orch.answerWireRuntime = { append: vi.fn() };
    const run = { timing: { startedAt: Date.now() - 100, firstTokenMs: null } };

    orch._appendAnswerWire(run, 'hello');
    const first = run.timing.firstTokenMs;
    expect(first).toBeGreaterThanOrEqual(100);
    orch._appendAnswerWire(run, ' again');
    expect(run.timing.firstTokenMs).toBe(first);
    expect(orch.answerWireRuntime.append).toHaveBeenCalledTimes(2);
  });
});
