import { afterEach, describe, expect, it } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { createStubSkillManager } from './helpers/runOrchestrator.js';
import { sseFetchResponse } from './helpers/fetch.js';
import { eq, match as matches, same } from './helpers/assertions.js';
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
const toolNames = (tools) => tools.map((tool) => tool.function?.name);
const makeOrch = (options) => new RunOrchestrator(createStubSkillManager(), options);
afterEach(() => {
  delete global.chrome;
  delete global.fetch;
});
it('offers web_search only while grounding is enabled and unused', async () => {
  const orch = makeOrch();
  const offers = async (webSearch) =>
    toolNames(await orch._buildTools({ config: {}, webSearch })).includes('web_search');
  eq(await offers({ enabled: false, attempts: 0, outcome: 'idle' }), false);
  eq(await offers({ enabled: true, attempts: 0, outcome: 'idle' }), true);
  eq(await offers({ enabled: true, outcome: 'searching' }), false);
  eq(await offers({ enabled: true, outcome: 'failed' }), false);
});
it('keeps web_search optional across auto, none, and specific user-tool choices', async () => {
  const orch = makeOrch();
  const start = (tool_choice) =>
    orch.startRun({ webSearch: true, tool_choice, tools: [searchTool] });
  const autoRun = orch.activeRuns.get(await start('auto'));
  same(toolNames(await orch._buildTools(autoRun)), ['lookup', 'web_search']);
  eq(orch._getEffectiveToolChoice(autoRun), 'auto');
  const noneRun = orch.activeRuns.get(await start('none'));
  same(toolNames(await orch._buildTools(noneRun)), ['web_search']);
  noneRun.webSearch.outcome = 'searching';
  same(await orch._buildTools(noneRun), []);
  eq(orch._getEffectiveToolChoice(noneRun), 'none');
  const forcedRun = orch.activeRuns.get(await start('lookup'));
  same(toolNames(await orch._buildTools(forcedRun)), ['lookup']);
  forcedRun.toolChoiceState.forcedUserToolSatisfied = true;
  same(toolNames(await orch._buildTools(forcedRun)), ['web_search']);
});
it('never forces a search for rewriting prompts and leaves retrieval to Hermes', async () => {
  const orch = makeOrch();
  const runId = await orch.startRun({
    webSearch: true,
    tool_choice: 'auto',
    messages: [{ role: 'user', content: 'Rewrite this paragraph' }],
  });
  const state = orch.activeRuns.get(runId);
  eq(orch._getEffectiveToolChoice(state), 'auto');
  expect(toolNames(await orch._buildTools(state))).toContain('web_search');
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
describe('web search budget and errors', () => {
  function makeRun(webSearch) {
    const orch = makeOrch();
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
    matches(await alreadyUsed.orch.executeTool('r1', toolCall('tc1')), {
      result: { error: 'WEB_SEARCH_ALREADY_USED' },
    });
    const disabled = makeRun({ enabled: false, attempts: 0 });
    matches(await disabled.orch.executeTool('r1', toolCall('tc1')), {
      result: { error: 'WEB_SEARCH_DISABLED' },
    });
  });
  it('marks a failed provider call and consumes the single search slot', async () => {
    const orch = makeOrch({
      braveSearchExecutor: async () => {
        throw new Error('network failure');
      },
    });
    const runId = await orch.startRun({ webSearch: true, messages: [] });
    const run = orch.activeRuns.get(runId);
    const first = await orch.executeTool(runId, toolCall('search-1'));
    const second = await orch.executeTool(runId, toolCall('search-2'));
    expect([first.result.error, run.webSearch.outcome]).toEqual(['WEB_SEARCH_ERROR', 'failed']);
    eq(second.result.error, 'WEB_SEARCH_ALREADY_USED');
  });
  it('reports no usable sources and stops offering the tool', async () => {
    const orch = makeOrch({ braveSearchExecutor: async (query) => braveResult(query, []) });
    const runId = await orch.startRun({ webSearch: true, messages: [] });
    const run = orch.activeRuns.get(runId);
    const result = await orch.executeTool(runId, toolCall('search-empty', 'weather'));
    eq(result.result.error, 'WEB_SEARCH_NO_RESULTS');
    matches(run.webSearch, { attempts: 1, outcome: 'no_results' });
    eq(orch._getEffectiveToolChoice(run), 'none');
  });
  it('executes one provider request for parallel web_search calls', async () => {
    let braveCalls = 0;
    const longSnippet = 'Grounding evidence '.repeat(400);
    const orch = makeOrch({
      braveSearchExecutor: async (query) => {
        braveCalls += 1;
        return braveResult(query, [
          {
            id: 'src-1',
            title: 'Weather',
            url: 'https://example.com',
            snippets: [longSnippet],
          },
        ]);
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
    eq(braveCalls, 1);
    const completions = events.filter((event) => event.type === 'tool_complete');
    eq(completions[0].result.result.sources.length, 1);
    eq(completions[0].result.result.sources[0].snippets[0], longSnippet);
    eq(completions[1].result.result.error, 'WEB_SEARCH_ALREADY_USED');
  });
  it('emits an error event when grounding is on but no key is configured', async () => {
    const orch = makeOrch({ webSearchStatusProvider: async () => false });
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
it('passes no provider credentials to the search executor', async () => {
  let capturedOptions;
  const orch = makeOrch({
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
  expect([result.success, capturedOptions.query]).toEqual([true, 'weather']);
  eq(capturedOptions.apiKey, undefined);
  eq(orch.activeRuns.get(runId).config.apiKey, 'llm-provider-secret');
});
it('records extracted pages and per-source extraction outcomes', async () => {
  const orch = makeOrch({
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
  matches(run.webSearch.extractedPages, [{ title: 'Page A', markdown: 'Content A' }]);
  matches(run.webSearch.extractionOutcomes, [
    { url: 'https://a.example/', status: 'success' },
    { url: 'https://b.example/', status: 'failed' },
  ]);
  same(result.result.extractionOutcomes, run.webSearch.extractionOutcomes);
});
it('discloses unreadable pages but still returns the search sources', async () => {
  const orch = makeOrch({
    braveSearchExecutor: async (query) =>
      braveResult(query, [{ id: 'src-1', url: 'https://empty.example/' }]),
    webSearchPageReader: async () => null,
  });
  const runId = await orch.startRun({ webSearch: true, messages: [] });
  const result = await orch.executeTool(runId, toolCall('search-unreadable'));
  eq(orch.activeRuns.get(runId).webSearch.extractionOutcomes[0].status, 'empty');
  eq(result.result.sources.length, 1);
});
it('carries normalized source metadata through the complete event', async () => {
  const orch = makeOrch();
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
  eq(orch.lastEvent.grounding.sources[0].title, 'Page');
  const plain = makeOrch();
  plain.activeRuns = new Map();
  plain._emitEvent = (_id, event) => (plain.lastEvent = event);
  const ungrounded = { ...run, id: 'r2', webSearch: { enabled: false, attempts: 0, sources: [] } };
  plain.activeRuns.set(ungrounded.id, ungrounded);
  await plain._finalizeTextResponse(ungrounded);
  eq(plain.lastEvent.grounding, undefined);
});
it('performs exactly one provider request when the model chooses web_search', async () => {
  let braveCalls = 0;
  const orch = makeOrch({
    braveSearchExecutor: async (query) => {
      braveCalls += 1;
      return braveResult(query);
    },
  });
  const events = [];
  orch._emitEvent = (_id, event) => events.push(event);
  global.chrome = { runtime: { sendMessage: async () => {} } };
  const seenBodies = [];
  const responses = [
    sseFetchResponse({
      choices: [
        {
          delta: {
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
          },
          finish_reason: 'stop',
        },
      ],
    }),
    sseFetchResponse({
      choices: [{ delta: { content: 'Grounded answer.' }, finish_reason: 'stop' }],
    }),
  ];
  global.fetch = async (_url, options) => {
    seenBodies.push(JSON.parse(options.body));
    return responses[seenBodies.length - 1];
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
  eq(braveCalls, 1);
  const complete = events.find((event) => event.type === 'complete');
  expect([complete.grounding.sources.length, seenBodies[1].tools]).toEqual([1, undefined]);
});
