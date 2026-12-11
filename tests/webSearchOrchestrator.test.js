/**
 * @fileoverview Web search grounding: tool offering, budget, and page extraction.
 * @module webSearchOrchestrator.test
 */

import { afterEach, describe, expect, it } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { createStubSkillManager } from './helpers/runOrchestrator.js';

const searchTool = {
  name: 'lookup',
  endpointUrl: 'https://example.com/lookup',
  description: 'Lookup data',
  parameters: { type: 'object', properties: {} },
};

const toolCall = (id, query = 'weather') => ({
  id,
  function: { name: 'web_search', arguments: JSON.stringify({ query }) },
});

const braveResult = (query, sources) => ({
  query,
  retrievedAt: new Date().toISOString(),
  sources: sources || [
    { id: 'src-1', title: 'Weather', url: 'https://example.com', snippets: ['s'] },
  ],
});

afterEach(() => {
  delete global.chrome;
  delete global.fetch;
});

describe('web search tool offering', () => {
  it('offers web_search only while grounding is enabled and unused', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const toolsFor = async (webSearch) =>
      (await orch._buildTools({ config: {}, webSearch })).map((tool) => tool.function?.name);

    expect(await toolsFor({ enabled: false, attempts: 0, outcome: 'idle' })).not.toContain(
      'web_search'
    );
    expect(await toolsFor({ enabled: true, attempts: 0, outcome: 'idle' })).toContain('web_search');
    expect(await toolsFor({ enabled: true, outcome: 'searching' })).not.toContain('web_search');
    expect(await toolsFor({ enabled: true, outcome: 'failed' })).not.toContain('web_search');
  });

  it('keeps web_search optional across auto, none, and specific user-tool choices', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());

    const autoId = await orch.startRun({
      webSearch: true,
      tool_choice: 'auto',
      tools: [searchTool],
    });
    const autoRun = orch.activeRuns.get(autoId);
    expect((await orch._buildTools(autoRun)).map((tool) => tool.function.name)).toEqual([
      'lookup',
      'web_search',
    ]);
    expect(orch._getEffectiveToolChoice(autoRun)).toBe('auto');

    const noneId = await orch.startRun({
      webSearch: true,
      tool_choice: 'none',
      tools: [searchTool],
    });
    const noneRun = orch.activeRuns.get(noneId);
    expect((await orch._buildTools(noneRun)).map((tool) => tool.function.name)).toEqual([
      'web_search',
    ]);
    noneRun.webSearch.outcome = 'searching';
    expect(await orch._buildTools(noneRun)).toEqual([]);
    expect(orch._getEffectiveToolChoice(noneRun)).toBe('none');

    const forcedId = await orch.startRun({
      webSearch: true,
      tool_choice: 'lookup',
      tools: [searchTool],
    });
    const forcedRun = orch.activeRuns.get(forcedId);
    expect((await orch._buildTools(forcedRun)).map((tool) => tool.function.name)).toEqual([
      'lookup',
    ]);
    forcedRun.toolChoiceState.forcedUserToolSatisfied = true;
    expect((await orch._buildTools(forcedRun)).map((tool) => tool.function.name)).toEqual([
      'web_search',
    ]);
  });

  it('never forces a search for rewriting prompts and leaves retrieval to Hermes', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const runId = await orch.startRun({
      webSearch: true,
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Rewrite this paragraph' }],
    });
    const state = orch.activeRuns.get(runId);

    expect(orch._getEffectiveToolChoice(state)).toBe('auto');
    expect((await orch._buildTools(state)).map((tool) => tool.function.name)).toContain(
      'web_search'
    );
    const prompt = orch._buildSystemPrompt(state, []);
    expect(prompt).toContain('AVAILABLE but OPTIONAL');
    expect(prompt).toContain('Do NOT call web_search for rewriting');

    const hermesId = await orch.startRun({
      webSearch: true,
      tool_choice: 'auto',
      provider: 'hermes',
      hermesEndpoint: 'https://hermes.test',
      messages: [{ role: 'user', content: 'What is the latest pricing?' }],
    });
    const hermesPrompt = orch._buildSystemPrompt(orch.activeRuns.get(hermesId), []);
    expect(hermesPrompt).toContain('owned by the Hermes gateway');
    expect(hermesPrompt).not.toContain('Do NOT call web_search for rewriting');
  });
});

describe('web search budget and errors', () => {
  function makeRun(webSearch) {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch.activeRuns = new Map();
    orch._emitEvent = () => {};
    const run = {
      id: 'r1',
      config: { apiKey: 'test-key' },
      webSearch: { sources: [], outcome: 'idle', ...webSearch },
      abortController: new AbortController(),
    };
    orch.activeRuns.set(run.id, run);
    return { orch, run };
  }

  it('rejects a second attempt and a disabled run without calling the provider', async () => {
    const alreadyUsed = makeRun({ enabled: true, attempts: 1 });
    await expect(alreadyUsed.orch.executeTool('r1', toolCall('tc1'))).resolves.toMatchObject({
      result: { error: 'WEB_SEARCH_ALREADY_USED' },
    });

    const disabled = makeRun({ enabled: false, attempts: 0 });
    await expect(disabled.orch.executeTool('r1', toolCall('tc1'))).resolves.toMatchObject({
      result: { error: 'WEB_SEARCH_DISABLED' },
    });
  });

  it('marks a failed provider call and consumes the single search slot', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      braveSearchExecutor: async () => {
        throw new Error('network failure');
      },
    });
    const runId = await orch.startRun({ webSearch: true, messages: [] });
    const run = orch.activeRuns.get(runId);

    const first = await orch.executeTool(runId, toolCall('search-1'));
    const second = await orch.executeTool(runId, toolCall('search-2'));

    expect(first.result.error).toBe('WEB_SEARCH_ERROR');
    expect(run.webSearch.outcome).toBe('failed');
    expect(second.result.error).toBe('WEB_SEARCH_ALREADY_USED');
  });

  it('reports no usable sources and stops offering the tool', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      braveSearchExecutor: async (query) => braveResult(query, []),
    });
    const runId = await orch.startRun({ webSearch: true, messages: [] });
    const run = orch.activeRuns.get(runId);

    const result = await orch.executeTool(runId, toolCall('search-empty', 'weather'));

    expect(result.result.error).toBe('WEB_SEARCH_NO_RESULTS');
    expect(run.webSearch).toMatchObject({
      attempts: 1,
      outcome: 'no_results',
    });
    expect(orch._getEffectiveToolChoice(run)).toBe('none');
  });

  it('executes one provider request for parallel web_search calls', async () => {
    let braveCalls = 0;
    const orch = new RunOrchestrator(createStubSkillManager(), {
      braveSearchExecutor: async (query) => {
        braveCalls += 1;
        return braveResult(query);
      },
    });
    const events = [];
    orch._emitEvent = (_id, event) => events.push(event);
    orch.execute = async () => {};
    const runId = await orch.startRun({ webSearch: true, messages: [] });
    const run = orch.activeRuns.get(runId);
    run.activeToolCalls = new Map([
      [0, toolCall('parallel-1', 'Gold Coast weather')],
      [1, toolCall('parallel-2', 'Gold Coast forecast')],
    ]);

    await orch._finalizeToolCall(run);

    expect(braveCalls).toBe(1);
    const completions = events.filter((event) => event.type === 'tool_complete');
    expect(completions[0].result.result.sources).toHaveLength(1);
    expect(completions[1].result.result.error).toBe('WEB_SEARCH_ALREADY_USED');
  });

  it('emits an error event when grounding is on but no key is configured', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      webSearchStatusProvider: async () => false,
    });
    orch.activeRuns = new Map();
    const events = [];
    orch._emitEvent = (_id, event) => events.push(event);
    const run = {
      id: 'missing-key',
      config: { llmEndpoint: 'https://example.com/v1/chat/completions' },
      webSearch: { enabled: true },
      conversationHistory: [],
    };
    orch.activeRuns.set(run.id, run);

    await orch.execute(run.id, { conversationHistory: [] });

    expect(events.find((event) => event.type === 'error').error).toContain('Brave Search API key');
  });
});

describe('web search credential and page extraction', () => {
  it('passes no provider credentials to the search executor', async () => {
    let capturedOptions;
    const orch = new RunOrchestrator(createStubSkillManager(), {
      braveSearchExecutor: async (query, options) => {
        capturedOptions = { query, ...options };
        return braveResult(query);
      },
    });
    const runId = await orch.startRun({
      apiKey: 'llm-provider-secret',
      webSearch: true,
      tool_choice: 'auto',
      messages: [],
    });
    const result = await orch.executeTool(runId, toolCall('search-1'));

    expect(result.success).toBe(true);
    expect(capturedOptions.query).toBe('weather');
    expect(capturedOptions.apiKey).toBeUndefined();
    expect(orch.activeRuns.get(runId).config.apiKey).toBe('llm-provider-secret');
  });

  it('records extracted pages and per-source extraction outcomes', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      braveSearchExecutor: async (query) =>
        braveResult(query, [
          { id: 'src-1', title: 'Page A', url: 'https://a.example/' },
          { id: 'src-2', title: 'Page B', url: 'https://b.example/' },
        ]),
      webSearchPageReader: async (url) => {
        if (url === 'https://a.example/') return { content: 'Content A', title: 'Page A', url };
        throw new Error('unavailable');
      },
    });
    const runId = await orch.startRun({ webSearch: true, messages: [] });
    const result = await orch.executeTool(runId, toolCall('search-outcomes', 'test'));
    const run = orch.activeRuns.get(runId);

    expect(run.webSearch.extractedPages).toMatchObject([
      { title: 'Page A', markdown: 'Content A' },
    ]);
    expect(run.webSearch.extractionOutcomes).toMatchObject([
      { url: 'https://a.example/', status: 'success' },
      { url: 'https://b.example/', status: 'failed' },
    ]);
    expect(result.result.extractionOutcomes).toEqual(run.webSearch.extractionOutcomes);
  });

  it('discloses unreadable pages but still returns the search sources', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      braveSearchExecutor: async (query) =>
        braveResult(query, [{ id: 'src-1', url: 'https://empty.example/' }]),
      webSearchPageReader: async () => null,
    });
    const runId = await orch.startRun({ webSearch: true, messages: [] });
    const result = await orch.executeTool(runId, toolCall('search-unreadable'));

    expect(orch.activeRuns.get(runId).webSearch.extractionOutcomes[0].status).toBe('empty');
    expect(result.result.sources).toHaveLength(1);
  });

  it('carries normalized source metadata through the complete event', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch.activeRuns = new Map();
    orch._emitEvent = (_id, event) => (orch.lastEvent = event);
    const run = {
      id: 'r1',
      config: {},
      accumulatedText: 'Answer.',
      conversationHistory: [],
      webSearch: {
        enabled: true,
        attempts: 1,
        sources: [{ id: 'src-1', title: 'Page', url: 'https://x.com', snippets: ['snippet'] }],
      },
      abortController: new AbortController(),
    };
    orch.activeRuns.set(run.id, run);
    await orch._finalizeTextResponse(run);
    expect(orch.lastEvent.grounding.sources[0].title).toBe('Page');

    const plain = new RunOrchestrator(createStubSkillManager());
    plain.activeRuns = new Map();
    plain._emitEvent = (_id, event) => (plain.lastEvent = event);
    const ungrounded = {
      ...run,
      id: 'r2',
      webSearch: { enabled: false, attempts: 0, sources: [] },
    };
    plain.activeRuns.set(ungrounded.id, ungrounded);
    await plain._finalizeTextResponse(ungrounded);
    expect(plain.lastEvent.grounding).toBeUndefined();
  });

  it('performs exactly one provider request when the model chooses web_search', async () => {
    let braveCalls = 0;
    const orch = new RunOrchestrator(createStubSkillManager(), {
      braveSearchExecutor: async (query) => {
        braveCalls += 1;
        return braveResult(query);
      },
    });
    const events = [];
    orch._emitEvent = (_id, event) => events.push(event);
    global.chrome = { runtime: { sendMessage: async () => {} } };

    const seenBodies = [];
    global.fetch = async (_url, options) => {
      seenBodies.push(JSON.parse(options.body));
      let delivered = false;
      const delta =
        seenBodies.length === 1
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_ws',
                  function: {
                    name: 'web_search',
                    arguments: JSON.stringify({ query: 'latest AI news' }),
                  },
                },
              ],
            }
          : { content: 'Grounded answer.' };
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (delivered) return { done: true, value: undefined };
              delivered = true;
              const data = JSON.stringify({ choices: [{ delta, finish_reason: 'stop' }] });
              return { done: false, value: new TextEncoder().encode(`data: ${data}\n\n`) };
            },
          }),
        },
      };
    };

    const runId = await orch.startRun({
      llmEndpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: 'sk-test',
      modelName: 'gpt-4o',
      webSearch: true,
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'What is the latest AI news?' }],
    });
    await orch.execute(runId, {});

    expect(braveCalls).toBe(1);
    const complete = events.find((event) => event.type === 'complete');
    expect(complete.grounding.sources).toHaveLength(1);
    // After the attempt, the follow-up request must not re-offer web_search.
    expect(seenBodies[1].tools).toBeUndefined();
  });
});
