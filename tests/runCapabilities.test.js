import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  createCapabilityRegistry,
  createDefaultRunCapabilities,
} from '../src/orchestrator/RunCapabilities.js';
import { ToolRuntimeMethods } from '../src/orchestrator/ToolRuntime.js';
import * as toolChoiceBuilder from '../src/utils/toolChoiceBuilder.js';
import * as validation from '../src/utils/validation.js';
import {
  createStubSkillManager,
  makePageSnapshot,
  makeToolCall,
} from './helpers/runOrchestrator.js';
let normalizeToolSpy;
let formatToolsSpy;
const toolRuntime = new ToolRuntimeMethods();

const API_CONFIG = { provider: 'api', modelName: 'gpt-4o' };
const GROUNDING_CONTEXT = { mind2web: false, placement: 'grounding' };
const STANDARD_CONTEXT = { mind2web: false, placement: 'standard' };
const CAPABILITIES = createDefaultRunCapabilities();
const CAP = {
  reach: CAPABILITIES.find((c) => c.toolNames.includes('read_url')),
  vision: CAPABILITIES.find((c) => c.toolNames.includes('look_at_page')),
  memory: CAPABILITIES.find((c) => c.toolNames.includes('remember')),
  recentWork: CAPABILITIES.find((c) => c.toolNames.includes('recent_work')),
  webSearch: CAPABILITIES.find((c) => c.toolNames.includes('web_search')),
};

function makeRun(overrides = {}) {
  return {
    id: 'run-1',
    config: { ...API_CONFIG },
    pageActions: { enabled: false },
    conversationHistory: [],
    resilience: { wrapUp: false },
    abortController: new AbortController(),
    webSearch: { enabled: false, attempts: 0, outcome: 'idle' },
    ...overrides,
  };
}

function makeHost(overrides = {}) {
  return {
    webSearchPageReader: vi.fn(async (url) => ({
      content: `Text from ${url}`,
      title: `Title from ${url}`,
      url,
    })),
    pageScreenshotCapture: vi.fn(),
    memoryStore: { isEnabled: vi.fn(async () => true), add: vi.fn() },
    recentWorkLoader: vi.fn(async () => []),
    recentWorkEnabledProvider: vi.fn(async () => true),
    webSearchStatusProvider: vi.fn(async () => true),
    braveSearchExecutor: vi.fn(),
    activeRuns: new Map(),
    _terminateRun: vi.fn(),
    _parseToolArguments: (rawArgs) => toolRuntime._parseToolArguments(rawArgs),
    ...overrides,
  };
}

function withWebSearchRun(runOverrides = {}, hostOverrides = {}) {
  const run = makeRun({
    id: 'run-web-search',
    webSearch: { enabled: true, attempts: 0, outcome: 'idle', sources: [] },
    ...runOverrides,
  });
  const host = makeHost(hostOverrides);
  host.activeRuns.set(run.id, run);
  return { run, host };
}

describe('registry discovery', () => {
  it('registers the default capabilities, reserved tool names, and tool owners', () => {
    const registry = createCapabilityRegistry();
    expect(registry.reservedToolNames()).toEqual(
      new Set(['read_url', 'look_at_page', 'remember', 'recent_work', 'web_search'])
    );
    expect(CAP.reach.kind).toBe('standard');
    expect(CAP.vision.kind).toBe('standard');
    expect(CAP.memory.kind).toBe('standard');
    expect(CAP.recentWork.kind).toBe('standard');
    expect(CAP.webSearch.kind).toBe('grounding');
    const owners = {
      read_url: 'standard',
      look_at_page: 'standard',
      remember: 'standard',
      recent_work: 'standard',
      web_search: 'grounding',
    };
    for (const [toolName, kind] of Object.entries(owners))
      expect(registry.findByToolName(toolName)?.kind).toBe(kind);
    expect(registry.findByToolName('page_click')).toBeNull();
  });

  it('supports custom registered capabilities for names, lookup, flags, and tools', async () => {
    const custom = {
      id: 'custom',
      toolNames: ['custom_tool', 'custom_lookup'],
      kind: 'standard',
      availabilityFlag: 'customToolAvailable',
      isAvailable: vi.fn(() => true),
      getTools: () => [fnTool('custom_tool')],
    };
    const registry = createCapabilityRegistry([...createDefaultRunCapabilities(), custom]);
    expect(registry.reservedToolNames().has('custom_tool')).toBe(true);
    expect(registry.reservedToolNames().has('custom_lookup')).toBe(true);
    expect(registry.findByToolName('custom_tool')).toBe(custom);
    expect(registry.findByToolName('custom_lookup')).toBe(custom);
    const run = makeRun();
    const tools = await registry.collectTools(run, makeHost());
    expect(tools.map((tool) => tool.function.name)).toContain('custom_tool');
    expect(run.customToolAvailable).toBe(true);
    custom.isAvailable.mockReturnValue(false);
    const disabled = await registry.collectTools(run, makeHost());
    expect(disabled.map((tool) => tool.function.name)).not.toContain('custom_tool');
    expect(run.customToolAvailable).toBe(false);
  });
});

describe('availability gating', () => {
  it('collects standard and grounding tools and updates availability flags', async () => {
    const registry = createCapabilityRegistry();
    const host = makeHost();
    const run = makeRun({
      id: 'run-tools',
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
    });
    host.activeRuns.set(run.id, run);
    const standard = await registry.collectTools(run, host);
    expect(standard.map((tool) => tool.function.name)).toEqual([
      'read_url',
      'look_at_page',
      'remember',
      'recent_work',
    ]);
    expect([run.memoryToolAvailable, run.recentWorkToolAvailable]).toEqual([true, true]);
    const grounding = await registry.collectTools(run, host, { kind: 'grounding' });
    expect(grounding.map((tool) => tool.function.name)).toEqual(['web_search']);
    host.memoryStore.isEnabled.mockResolvedValue(false);
    host.recentWorkEnabledProvider.mockResolvedValue(false);
    run.pageActions = { enabled: true };
    run.config = { provider: 'api', modelName: 'gpt-3.5-turbo' };
    expect(await registry.collectTools(run, host)).toEqual([]);
    expect([run.memoryToolAvailable, run.recentWorkToolAvailable]).toEqual([false, false]);
    expect(
      (await registry.collectTools(run, host, { kind: 'grounding' })).map(
        (tool) => tool.function.name
      )
    ).toEqual(['web_search']);
  });

  it('evaluates availability for reach, vision, memory, recentWork, and webSearch', async () => {
    const run = makeRun();
    const host = makeHost();
    expect(await CAP.reach.isAvailable(run, host)).toBe(true);
    expect(await CAP.reach.isAvailable(makeRun({ pageActions: { enabled: true } }), host)).toBe(
      false
    );
    expect(
      await CAP.reach.isAvailable(
        makeRun({ config: { provider: 'hermes', modelName: 'gpt-4o' } }),
        host
      )
    ).toBe(false);
    expect(await CAP.reach.isAvailable(run, makeHost({ webSearchPageReader: null }))).toBe(false);

    expect(await CAP.vision.isAvailable(run, host)).toBe(true);
    expect(await CAP.vision.isAvailable(run, makeHost({ pageScreenshotCapture: null }))).toBe(
      false
    );
    expect(
      await CAP.vision.isAvailable(
        makeRun({ config: { provider: 'api', modelName: 'gpt-3.5-turbo' } }),
        host
      )
    ).toBe(false);

    expect(await CAP.memory.isAvailable(run, host)).toBe(true);
    expect(
      await CAP.memory.isAvailable(
        run,
        makeHost({ memoryStore: { isEnabled: vi.fn(async () => false) } })
      )
    ).toBe(false);
    expect(
      await CAP.memory.isAvailable(
        makeRun({ config: { provider: 'hermes', modelName: 'gpt-4o' } }),
        host
      )
    ).toBe(false);
    expect(await CAP.memory.isAvailable(run, makeHost({ memoryStore: null }))).toBe(false);
    expect(
      await CAP.memory.isAvailable(
        run,
        makeHost({
          memoryStore: {
            isEnabled: vi.fn(async () => {
              throw new Error('storage unavailable');
            }),
          },
        })
      )
    ).toBe(false);

    expect(await CAP.recentWork.isAvailable(run, host)).toBe(true);
    expect(
      await CAP.recentWork.isAvailable(
        run,
        makeHost({ recentWorkEnabledProvider: vi.fn(async () => false) })
      )
    ).toBe(false);
    expect(await CAP.recentWork.isAvailable(run, makeHost({ recentWorkLoader: null }))).toBe(false);
    expect(
      await CAP.recentWork.isAvailable(makeRun({ pageActions: { enabled: true } }), host)
    ).toBe(false);
    expect(
      await CAP.recentWork.isAvailable(
        makeRun({ config: { provider: 'hermes', modelName: 'gpt-4o' } }),
        host
      )
    ).toBe(false);
    expect(
      await CAP.recentWork.isAvailable(
        run,
        makeHost({
          recentWorkEnabledProvider: vi.fn(async () => {
            throw new Error('unavailable');
          }),
        })
      )
    ).toBe(false);

    const pendingRun = makeRun({
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
    });
    expect(await CAP.webSearch.isAvailable(pendingRun, host)).toBe(true);
    expect(await CAP.webSearch.isAvailable(makeRun(), host)).toBe(false);
    expect(
      await CAP.webSearch.isAvailable(
        makeRun({ webSearch: { enabled: true, attempts: 1, outcome: 'idle' } }),
        host
      )
    ).toBe(false);
    expect(
      await CAP.webSearch.isAvailable(
        makeRun({ webSearch: { enabled: true, attempts: 0, outcome: 'searching' } }),
        host
      )
    ).toBe(false);
  });

  it('resets capability availability flags', () => {
    const custom = {
      id: 'custom',
      toolNames: ['custom_tool'],
      availabilityFlag: 'customToolAvailable',
      isAvailable: () => true,
      getTools: () => [],
    };
    const registry = createCapabilityRegistry([...createDefaultRunCapabilities(), custom]);
    const run = makeRun({
      memoryToolAvailable: true,
      recentWorkToolAvailable: true,
      customToolAvailable: true,
    });
    registry.resetAvailabilityFlags(run);
    expect([run.memoryToolAvailable, run.recentWorkToolAvailable, run.customToolAvailable]).toEqual(
      [false, false, false]
    );
  });
});

describe('tool execution', () => {
  it('refuses remember when saved memory is off and saves when enabled', async () => {
    const refusal = await CAP.memory.executeTool(
      'run-1',
      makeRun(),
      'remember',
      { text: 'fact' },
      makeHost({ memoryStore: null })
    );
    expect(refusal).toEqual({
      success: true,
      result: {
        error: 'MEMORY_DISABLED',
        message: 'Saved memory is turned off. Do not save this fact.',
      },
    });
    const store = {
      isEnabled: vi.fn(async () => true),
      add: vi.fn(async (text) => ({
        ok: true,
        entry: { id: 'mem_1', text },
        entries: [{ id: 'mem_1', text }],
      })),
    };
    const saved = await CAP.memory.executeTool(
      'run-1',
      makeRun(),
      'remember',
      { text: 'Remember my preference' },
      makeHost({ memoryStore: store })
    );
    expect(saved).toMatchObject({
      success: true,
      result: { saved: true, text: 'Remember my preference' },
    });
    expect(store.add).toHaveBeenCalledWith('Remember my preference');
  });

  it('refuses recent_work when the run cannot use recent browser work', async () => {
    const loader = vi.fn(async () => []);
    const actResult = await CAP.recentWork.executeTool(
      'run-act',
      makeRun({ id: 'run-act', pageActions: { enabled: true } }),
      'recent_work',
      {},
      makeHost({ recentWorkLoader: loader })
    );
    expect(actResult).toEqual({
      success: true,
      result: {
        error: 'RECENT_WORK_UNAVAILABLE',
        message: 'Recent browser work is not available in this run.',
      },
    });
    expect(loader).not.toHaveBeenCalled();
    const unloaded = await CAP.recentWork.executeTool(
      'run-2',
      makeRun({ id: 'run-2' }),
      'recent_work',
      {},
      makeHost({ recentWorkLoader: null })
    );
    expect(unloaded.result.error).toBe('RECENT_WORK_UNAVAILABLE');
  });

  it('refuses read_url when unavailable and reads when available', async () => {
    const run = makeRun();
    const refusal = await CAP.reach.executeTool(
      run.id,
      run,
      'read_url',
      { url: 'https://example.com/a' },
      makeHost({ webSearchPageReader: null })
    );
    expect(refusal).toEqual({
      success: true,
      result: {
        error: 'READ_URL_UNAVAILABLE',
        message: 'Reading URLs is not available in this run.',
      },
    });
    const read = await CAP.reach.executeTool(
      'run-2',
      makeRun({ id: 'run-2' }),
      'read_url',
      { url: 'https://example.com/a' },
      makeHost()
    );
    expect(read.success).toBe(true);
    expect(read.result).toMatchObject({
      url: 'https://example.com/a',
      text: 'Text from https://example.com/a',
    });
  });

  it('handles web_search disabled, already used, and invalid query refusals', async () => {
    const host = makeHost();
    const disabledRun = makeRun({
      id: 'disabled',
      webSearch: { enabled: false, attempts: 0, outcome: 'idle' },
    });
    const disabled = await CAP.webSearch.executeTool(
      disabledRun.id,
      disabledRun,
      'web_search',
      { query: 'weather' },
      host
    );
    expect(disabled.result.error).toBe('WEB_SEARCH_DISABLED');
    expect(host.braveSearchExecutor).not.toHaveBeenCalled();
    for (const webSearch of [
      { enabled: true, attempts: 1, outcome: 'idle' },
      { enabled: true, attempts: 0, outcome: 'succeeded' },
    ]) {
      const usedRun = makeRun({ id: 'used', webSearch });
      const used = await CAP.webSearch.executeTool(
        usedRun.id,
        usedRun,
        'web_search',
        { query: 'weather' },
        host
      );
      expect(used.result.error).toBe('WEB_SEARCH_ALREADY_USED');
    }
    const { run } = withWebSearchRun();
    const invalid = await CAP.webSearch.executeTool(
      run.id,
      run,
      'web_search',
      { query: '   ' },
      host
    );
    expect(invalid).toEqual({
      success: true,
      result: { error: 'INVALID_QUERY', message: 'A non-empty search query is required.' },
    });
    expect(run.webSearch).toMatchObject({ attempts: 0, outcome: 'idle' });
  });

  it('handles web_search no results, provider errors, extraction, and aborts', async () => {
    {
      const { run, host } = withWebSearchRun(
        {},
        { braveSearchExecutor: vi.fn(async (query) => ({ query, sources: [] })) }
      );
      const result = await CAP.webSearch.executeTool(
        run.id,
        run,
        'web_search',
        { query: 'weather' },
        host
      );
      expect(result.result.error).toBe('WEB_SEARCH_NO_RESULTS');
      expect(run.webSearch).toMatchObject({ attempts: 1, outcome: 'no_results' });
    }
    {
      const { run, host } = withWebSearchRun(
        {},
        {
          braveSearchExecutor: vi.fn(async () => {
            throw new Error('network failure');
          }),
        }
      );
      const result = await CAP.webSearch.executeTool(
        run.id,
        run,
        'web_search',
        { query: 'weather' },
        host
      );
      expect(result.result).toEqual({
        error: 'WEB_SEARCH_ERROR',
        message: 'Web search encountered an error.',
      });
      expect(run.webSearch).toMatchObject({ attempts: 1, outcome: 'failed' });
    }
    {
      const readPage = vi.fn(async (url) => ({
        content: 'Content A',
        title: 'Page A',
        url,
      }));
      const { run, host } = withWebSearchRun(
        {},
        {
          braveSearchExecutor: vi.fn(async (query) => ({
            query,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            sources: [{ id: 'src-1', title: 'Page', url: 'https://example.com/page-a' }],
          })),
          webSearchPageReader: readPage,
        }
      );
      const result = await CAP.webSearch.executeTool(
        run.id,
        run,
        'web_search',
        { query: 'latest', freshness: 'pw' },
        host
      );
      expect(result.success).toBe(true);
      expect(result.result.sources).toHaveLength(1);
      expect(host.braveSearchExecutor).toHaveBeenCalledWith('latest', {
        freshness: 'pw',
        signal: run.abortController.signal,
      });
      expect(run.webSearch).toMatchObject({ attempts: 1, outcome: 'succeeded' });
      expect(run.webSearch.extractedPages[0]).toMatchObject({
        title: 'Page A',
        markdown: 'Content A',
      });
      expect(run.webSearch.extractionOutcomes).toEqual([
        { url: 'https://example.com/page-a', status: 'success' },
      ]);
      expect(result.result.extractedPages).toEqual(run.webSearch.extractedPages);
      expect(result.result.extractionOutcomes).toEqual(run.webSearch.extractionOutcomes);
      const second = await CAP.webSearch.executeTool(
        run.id,
        run,
        'web_search',
        { query: 'again' },
        host
      );
      expect(second.result.error).toBe('WEB_SEARCH_ALREADY_USED');
    }
    {
      const controller = new AbortController();
      controller.abort();
      const run = makeRun({
        id: 'aborted',
        webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
        abortController: controller,
      });
      const host = makeHost();
      host.activeRuns.set(run.id, run);
      await expect(
        CAP.webSearch.executeTool(run.id, run, 'web_search', { query: 'weather' }, host)
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(run.webSearch).toMatchObject({ attempts: 1, outcome: 'searching' });
    }
    {
      const { run, host } = withWebSearchRun();
      host.braveSearchExecutor = vi.fn(async () => {
        host.activeRuns.delete(run.id);
        return { sources: [{ id: 'src-1', url: 'https://example.com/page-a' }] };
      });
      await expect(
        CAP.webSearch.executeTool(run.id, run, 'web_search', { query: 'weather' }, host)
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(run.webSearch).toMatchObject({ attempts: 1, outcome: 'searching' });
    }
  });
});

describe('prompt sections', () => {
  const host = makeHost();

  it('emits web search grounding guidance and result status in the grounding placement', () => {
    const idle = makeRun({ webSearch: { enabled: true, attempts: 0, outcome: 'idle' } });
    expect(CAP.webSearch.getPromptSection(idle, host, GROUNDING_CONTEXT)).toContain(
      'AVAILABLE but OPTIONAL'
    );
    expect(
      CAP.webSearch.getPromptSection(idle, host, { ...GROUNDING_CONTEXT, mind2web: true })
    ).toContain('AVAILABLE but OPTIONAL');
    expect(CAP.webSearch.getPromptSection(idle, host, STANDARD_CONTEXT)).toBeNull();
    expect(CAP.webSearch.getPromptSection(makeRun(), host, GROUNDING_CONTEXT)).toBeNull();
    const hermes = makeRun({
      config: { provider: 'hermes', modelName: 'gpt-4o' },
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
    });
    expect(CAP.webSearch.getPromptSection(hermes, host, GROUNDING_CONTEXT)).toContain(
      'owned by the Hermes gateway'
    );
    const completed = (webSearch) =>
      makeRun({
        webSearch: { enabled: true, attempts: 1, outcome: 'succeeded', ...webSearch },
      });
    expect(
      CAP.webSearch.getPromptSection(completed({ outcome: 'no_results' }), host, GROUNDING_CONTEXT)
    ).toContain('The search returned no usable sources.');
    expect(
      CAP.webSearch.getPromptSection(completed({ outcome: 'failed' }), host, GROUNDING_CONTEXT)
    ).toContain('The search attempt failed.');
    expect(
      CAP.webSearch.getPromptSection(completed({ extractionOutcomes: [] }), host, GROUNDING_CONTEXT)
    ).toContain('The search completed but no page text could be extracted.');
    expect(
      CAP.webSearch.getPromptSection(
        completed({
          extractionOutcomes: [{ status: 'success' }, { status: 'failed' }],
        }),
        host,
        GROUNDING_CONTEXT
      )
    ).toContain(
      'GROUNDING: Web search has already completed for this response. Web search completed and 1 of 2 pages were extracted successfully.'
    );
    expect(
      CAP.webSearch.getPromptSection(
        completed({ extractionOutcomes: [{ status: 'success' }] }),
        host,
        GROUNDING_CONTEXT
      )
    ).toContain('The search completed and page text was extracted successfully.');
  });

  it('emits reach, memory, and recentWork guidance only in standard placement off mind2web', () => {
    const availableRun = makeRun({
      memoryToolAvailable: true,
      recentWorkToolAvailable: true,
    });
    expect(CAP.reach.getPromptSection(availableRun, host, STANDARD_CONTEXT)).toContain(
      'URL READING'
    );
    expect(CAP.memory.getPromptSection(availableRun, host, STANDARD_CONTEXT)).toContain(
      'SAVED MEMORY'
    );
    expect(CAP.recentWork.getPromptSection(availableRun, host, STANDARD_CONTEXT)).toContain(
      'RECENT WORK'
    );
    const mind2web = { ...STANDARD_CONTEXT, mind2web: true };
    expect(CAP.reach.getPromptSection(availableRun, host, mind2web)).toBeNull();
    expect(CAP.memory.getPromptSection(availableRun, host, mind2web)).toBeNull();
    expect(CAP.recentWork.getPromptSection(availableRun, host, mind2web)).toBeNull();
    expect(CAP.reach.getPromptSection(availableRun, host, GROUNDING_CONTEXT)).toBeNull();
    const flagsOff = makeRun();
    expect(CAP.memory.getPromptSection(flagsOff, host, STANDARD_CONTEXT)).toBeNull();
    expect(CAP.recentWork.getPromptSection(flagsOff, host, STANDARD_CONTEXT)).toBeNull();
    expect(
      CAP.reach.getPromptSection(
        availableRun,
        makeHost({ webSearchPageReader: null }),
        STANDARD_CONTEXT
      )
    ).toBeNull();
  });

  it('collects prompt sections by placement in capability order', () => {
    const registry = createCapabilityRegistry();
    const run = makeRun({
      memoryToolAvailable: true,
      recentWorkToolAvailable: true,
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
    });
    const grounding = registry.collectPromptSections(run, host, GROUNDING_CONTEXT);
    expect(grounding).toHaveLength(1);
    expect(grounding[0]).toContain('AVAILABLE but OPTIONAL');
    const standard = registry.collectPromptSections(run, host, STANDARD_CONTEXT);
    expect(standard).toHaveLength(3);
    expect(standard[0]).toContain('URL READING');
    expect(standard[1]).toContain('SAVED MEMORY');
    expect(standard[2]).toContain('RECENT WORK');
    expect(
      registry.collectPromptSections(run, host, { ...STANDARD_CONTEXT, mind2web: true })
    ).toEqual([]);
  });
});

describe('turn hooks', () => {
  it('terminates the run during preflight when web search lacks an API key', async () => {
    const registry = createCapabilityRegistry();
    const run = makeRun({
      id: 'run-no-key',
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
    });
    const host = makeHost({ webSearchStatusProvider: vi.fn(async () => false) });
    expect(await registry.runBeforeTurn(run, host, { phase: 'preflight' })).toBe(false);
    expect(host._terminateRun).toHaveBeenCalledWith('run-no-key', {
      type: 'error',
      error: 'Web search requires a Brave Search API key. Configure it in Options.',
    });
  });

  it('continues preflight when the key is available or web search is disabled', async () => {
    const registry = createCapabilityRegistry();
    const enabledRun = makeRun({
      id: 'run-with-key',
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
    });
    const healthyHost = makeHost({ webSearchStatusProvider: vi.fn(async () => true) });
    expect(await registry.runBeforeTurn(enabledRun, healthyHost, { phase: 'preflight' })).toBe(
      true
    );
    expect(healthyHost._terminateRun).not.toHaveBeenCalled();
    const disabledRun = makeRun({ id: 'run-disabled' });
    const statusProvider = vi.fn(async () => false);
    const disabledHost = makeHost({ webSearchStatusProvider: statusProvider });
    expect(await registry.runBeforeTurn(disabledRun, disabledHost, { phase: 'preflight' })).toBe(
      true
    );
    expect(statusProvider).not.toHaveBeenCalled();
    const wrongPhaseHost = makeHost({ webSearchStatusProvider: vi.fn(async () => false) });
    const noUrlRun = makeRun({
      id: 'run-phase',
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
      conversationHistory: [{ role: 'user', content: 'Hello' }],
    });
    expect(await registry.runBeforeTurn(noUrlRun, wrongPhaseHost, { phase: 'pre_provider' })).toBe(
      true
    );
    expect(wrongPhaseHost.webSearchStatusProvider).not.toHaveBeenCalled();
  });

  it('auto-reads URLs from the instruction during the pre-provider phase', async () => {
    const registry = createCapabilityRegistry();
    const host = makeHost();
    const run = makeRun({
      id: 'run-reach',
      conversationHistory: [
        { role: 'user', content: 'Compare https://one.example/ and https://two.example/' },
      ],
    });
    host.activeRuns.set(run.id, run);
    host.executeTool = vi.fn(async (runId, toolCall) => {
      const { url } = JSON.parse(toolCall.function.arguments);
      return await CAP.reach.executeTool(runId, run, 'read_url', { url }, host);
    });
    expect(await registry.runBeforeTurn(run, host, { phase: 'pre_provider' })).toBe(true);
    expect(host.executeTool).toHaveBeenCalledTimes(2);
    expect(run.conversationHistory).toHaveLength(5);
    expect(run.conversationHistory[1]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'run-reach-auto-read-0',
          type: 'function',
          function: {
            name: 'read_url',
            arguments: JSON.stringify({ url: 'https://one.example/' }),
          },
        },
      ],
    });
    expect(run.conversationHistory[2]).toMatchObject({
      role: 'tool',
      tool_call_id: 'run-reach-auto-read-0',
      name: 'read_url',
    });
    expect(JSON.parse(run.conversationHistory[2].content).result.text).toBe(
      'Text from https://one.example/'
    );
    expect(run.conversationHistory[3].tool_calls[0].id).toBe('run-reach-auto-read-1');
    expect(run.conversationHistory[4]).toMatchObject({
      role: 'tool',
      tool_call_id: 'run-reach-auto-read-1',
      name: 'read_url',
    });
    expect(await registry.runBeforeTurn(run, host, { phase: 'pre_provider' })).toBe(true);
    expect(host.executeTool).toHaveBeenCalledTimes(2);
    const wrapRun = makeRun({
      id: 'run-wrap',
      resilience: { wrapUp: true },
      conversationHistory: [{ role: 'user', content: 'Read https://three.example/' }],
    });
    const wrapHost = makeHost();
    wrapHost.activeRuns.set(wrapRun.id, wrapRun);
    wrapHost.executeTool = vi.fn();
    expect(await registry.runBeforeTurn(wrapRun, wrapHost, { phase: 'pre_provider' })).toBe(true);
    expect(wrapHost.executeTool).not.toHaveBeenCalled();
  });

  it('halts reach auto-read when the run is aborted or terminated', async () => {
    const registry = createCapabilityRegistry();
    for (const termination of ['removed', 'aborted']) {
      const host = makeHost();
      const run = makeRun({
        id: `run-${termination}`,
        conversationHistory: [{ role: 'user', content: 'Read https://one.example/' }],
      });
      host.activeRuns.set(run.id, run);
      host.executeTool = vi.fn(async () => {
        if (termination === 'removed') host.activeRuns.delete(run.id);
        else run.abortController.abort();
        return { success: true, result: {} };
      });
      expect(await registry.runBeforeTurn(run, host, { phase: 'pre_provider' })).toBe(false);
      expect(run.conversationHistory).toHaveLength(1);
    }
  });

  it('drains vision screenshots into conversation history after a tool call', () => {
    const registry = createCapabilityRegistry();
    const run = makeRun({
      vision: {
        screenshots: 1,
        pending: [
          {
            dataUrl: 'data:image/png;base64,AAAA',
            label: 'Screenshot of the visible page, captured now.',
          },
        ],
      },
    });
    registry.runAfterTool(run, makeHost());
    expect(run.conversationHistory).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Screenshot of the visible page, captured now.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
        _promptPaulContext: { type: 'media' },
      },
    ]);
    expect(run.vision.pending).toEqual([]);
    registry.runAfterTool(run, makeHost());
    expect(run.conversationHistory).toHaveLength(1);
  });
});

describe('RunOrchestrator integration', () => {
  it('wires custom options.capabilities through reservation, prompt, flags, and dispatch', async () => {
    const custom = {
      id: 'customNote',
      toolNames: ['custom_note'],
      kind: 'standard',
      availabilityFlag: 'customNoteAvailable',
      isAvailable: () => true,
      getTools: () => [fnTool('custom_note')],
      executeTool: async (runId, run, name, rawArgs, host) => ({
        success: true,
        result: { echoed: host._parseToolArguments(rawArgs).note },
      }),
      getPromptSection: (run, host, context) =>
        context?.placement === 'standard' && !context?.mind2web && run.customNoteAvailable
          ? 'CUSTOM NOTE: custom_note is available.'
          : null,
    };
    const orch = new RunOrchestrator(createStubSkillManager(), { capabilities: [custom] });
    const run = makeRun({
      config: {
        ...API_CONFIG,
        tools: [
          {
            name: 'custom_note',
            description: 'Shadow attempt',
            endpointUrl: 'https://example.test/shadow',
            httpMethod: 'POST',
            parameters: { type: 'object', properties: {} },
          },
        ],
      },
    });
    orch.activeRuns.set(run.id, run);
    const tools = await orch._buildTools(run);
    expect(tools.filter((t) => t.function.name === 'custom_note')).toHaveLength(1);
    expect(tools[0].function.description).toBe('Custom test tool.');
    expect(run.customNoteAvailable).toBe(true);
    expect(orch._buildSystemPrompt(run, [])).toContain('CUSTOM NOTE: custom_note is available.');
    const result = await orch.executeTool(
      run.id,
      makeToolCall('call-custom', 'custom_note', { note: 'hello' })
    );
    expect(result).toEqual({ success: true, result: { echoed: 'hello' } });
  });

  it('propagates MALFORMED_TOOL_ARGUMENTS through capability dispatch', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), {
      webSearchPageReader: vi.fn(),
    });
    const run = makeRun();
    orch.activeRuns.set(run.id, run);
    await expect(
      orch.executeTool(run.id, {
        id: 'call-bad-json',
        type: 'function',
        function: { name: 'read_url', arguments: '{not-valid-json' },
      })
    ).rejects.toMatchObject({ code: 'MALFORMED_TOOL_ARGUMENTS' });
  });
});

function configuredTool(name, overrides = {}) {
  return {
    name,
    description: `Use ${name}.`,
    endpointUrl: `https://example.test/${name}`,
    httpMethod: 'POST',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    ...overrides,
  };
}
function resetToolBuildSpies() {
  normalizeToolSpy.mockClear();
  formatToolsSpy.mockClear();
}
function toolBuildSpyCounts() {
  return [normalizeToolSpy.mock.calls.length, formatToolsSpy.mock.calls.length];
}
describe('ToolRuntime user tool caching', () => {
  beforeEach(() => {
    normalizeToolSpy = vi.spyOn(validation, 'normalizeToolDefinition');
    formatToolsSpy = vi.spyOn(toolChoiceBuilder, 'formatToolsForLlm');
  });
  afterEach(() => {
    normalizeToolSpy?.mockRestore();
    formatToolsSpy?.mockRestore();
  });
  it('reuses formatted user tools across turns while refreshing capability flags', async () => {
    const custom = {
      id: 'cacheFlag',
      toolNames: ['custom_lookup'],
      kind: 'standard',
      availabilityFlag: 'customLookupAvailable',
      isAvailable: vi.fn(() => true),
      getTools: () => [fnTool('custom_lookup')],
    };
    const orch = new RunOrchestrator(createStubSkillManager(), { capabilities: [custom] });
    const run = makeRun({
      config: {
        ...API_CONFIG,
        tool_choice: 'auto',
        tools: [
          configuredTool('alpha', {
            parameters: { type: 'object', properties: { phrase: { type: 'string' } } },
          }),
          configuredTool('beta'),
        ],
      },
    });
    const resetSpy = vi.spyOn(orch.capabilities, 'resetAvailabilityFlags');
    resetToolBuildSpies();
    const first = await orch._buildTools(run);
    expect(first.map((tool) => tool.function?.name)).toEqual(['alpha', 'beta', 'custom_lookup']);
    expect(first[0].function.parameters).toEqual({
      type: 'object',
      properties: { phrase: { type: 'string' } },
    });
    expect(toolBuildSpyCounts()).toEqual([2, 1]);
    resetToolBuildSpies();
    const second = await orch._buildTools(run);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(toolBuildSpyCounts()).toEqual([0, 0]);
    expect(run.customLookupAvailable).toBe(true);
    custom.isAvailable.mockReturnValue(false);
    resetToolBuildSpies();
    const third = await orch._buildTools(run);
    expect(third.map((tool) => tool.function?.name)).toEqual(['alpha', 'beta']);
    expect(run.customLookupAvailable).toBe(false);
    expect(toolBuildSpyCounts()).toEqual([0, 0]);
    expect(resetSpy).toHaveBeenCalledTimes(3);
  });

  it('invalidates cached user tools when tools array or configuration changes', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), { capabilities: [] });
    const run = makeRun({
      config: { ...API_CONFIG, tool_choice: 'auto', tools: [configuredTool('alpha')] },
    });
    await orch._buildTools(run);
    run.config.tools[0].description = 'Updated alpha.';
    resetToolBuildSpies();
    const mutated = await orch._buildTools(run);
    expect(mutated.map((tool) => tool.function?.name)).toEqual(['alpha']);
    expect(mutated[0].function.description).toBe('Updated alpha.');
    expect(toolBuildSpyCounts()).toEqual([1, 1]);
    run.config.tools = [configuredTool('beta')];
    resetToolBuildSpies();
    const replaced = await orch._buildTools(run);
    expect(replaced.map((tool) => tool.function?.name)).toEqual(['beta']);
    expect(toolBuildSpyCounts()).toEqual([1, 1]);
    run.config.evalTaskMode = 'mind2web';
    resetToolBuildSpies();
    const mind2web = await orch._buildTools(run);
    expect(mind2web).toEqual([]);
    expect(toolBuildSpyCounts()).toEqual([1, 0]);
    delete run.config.evalTaskMode;
    resetToolBuildSpies();
    const restored = await orch._buildTools(run);
    expect(restored.map((tool) => tool.function?.name)).toEqual(['beta']);
    expect(toolBuildSpyCounts()).toEqual([1, 1]);
    run.config = { ...run.config, tools: [configuredTool('gamma')] };
    resetToolBuildSpies();
    const configReplaced = await orch._buildTools(run);
    expect(configReplaced.map((tool) => tool.function?.name)).toEqual(['gamma']);
    expect(toolBuildSpyCounts()).toEqual([1, 1]);
  });

  it('detects in-place nested parameter mutations between turns', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), { capabilities: [] });
    const run = makeRun({
      config: { ...API_CONFIG, tool_choice: 'auto', tools: [configuredTool('alpha')] },
    });
    await orch._buildTools(run);
    run.config.tools[0].parameters.properties.query.type = 'number';
    run.config.tools[0].parameters.properties.extra = { type: 'boolean' };
    resetToolBuildSpies();
    const second = await orch._buildTools(run);
    expect(second[0].function.parameters.properties).toEqual({
      query: { type: 'number' },
      extra: { type: 'boolean' },
    });
    expect(toolBuildSpyCounts()).toEqual([1, 1]);
  });
  it('returns fresh user tool objects so caller mutation cannot poison later turns', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), { capabilities: [] });
    const run = makeRun({
      config: { ...API_CONFIG, tool_choice: 'auto', tools: [configuredTool('alpha')] },
    });
    const first = await orch._buildTools(run);
    first[0].function.description = 'POISONED';
    first[0].function.parameters.properties.query.type = 'number';
    resetToolBuildSpies();
    const second = await orch._buildTools(run);
    expect(second[0].function.description).toBe('Use alpha.');
    expect(second[0].function.parameters.properties.query.type).toBe('string');
    expect(toolBuildSpyCounts()).toEqual([0, 0]);
  });
  it('keeps reserved-name filtering aligned across cached turns and capability changes', async () => {
    const reservedCapability = {
      id: 'reservedNote',
      toolNames: ['custom_note'],
      kind: 'standard',
      isAvailable: () => true,
      getTools: () => [fnTool('custom_note')],
    };
    const orch = new RunOrchestrator(createStubSkillManager(), {
      capabilities: [reservedCapability],
    });
    const run = makeRun({
      config: {
        ...API_CONFIG,
        tool_choice: 'auto',
        tools: [
          configuredTool('custom_note'),
          configuredTool('kept'),
          configuredTool('page_click'),
        ],
      },
    });
    resetToolBuildSpies();
    const first = await orch._buildTools(run);
    expect(first.map((tool) => tool.function?.name)).toEqual(['kept', 'custom_note']);
    expect(first.find((tool) => tool.function.name === 'custom_note').function.description).toBe(
      'Custom test tool.'
    );
    resetToolBuildSpies();
    const second = await orch._buildTools(run);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(toolBuildSpyCounts()).toEqual([0, 0]);
    orch.capabilities = createCapabilityRegistry([]);
    resetToolBuildSpies();
    const third = await orch._buildTools(run);
    expect(third.map((tool) => tool.function?.name)).toEqual(['custom_note', 'kept']);
    expect(third.find((tool) => tool.function.name === 'custom_note').function.description).toBe(
      'Use custom_note.'
    );
    expect(toolBuildSpyCounts()).toEqual([3, 1]);
  });

  it('keeps cached and fresh branch outputs identical across modes and dynamic state', async () => {
    const makeBranchOrch = () => new RunOrchestrator(createStubSkillManager(), {});
    const cloneRun = (run) => ({
      ...run,
      config: { ...run.config },
      pageActions: { ...run.pageActions },
      webSearch: run.webSearch ? { ...run.webSearch } : run.webSearch,
      toolChoiceState: run.toolChoiceState ? { ...run.toolChoiceState } : run.toolChoiceState,
      loadedSkills: run.loadedSkills ? new Set(run.loadedSkills) : run.loadedSkills,
    });
    const cachedAgainstFresh = async (state, mutate) => {
      const run = makeRun(state);
      const orch = makeBranchOrch();
      await orch._buildTools(run);
      if (mutate) mutate(run);
      const cached = await orch._buildTools(run);
      const fresh = await makeBranchOrch()._buildTools(cloneRun(run));
      expect(JSON.stringify(cached)).toBe(JSON.stringify(fresh));
      return cached;
    };
    const mind2web = await cachedAgainstFresh({
      config: {
        ...API_CONFIG,
        tool_choice: 'auto',
        evalTaskMode: 'mind2web',
        tools: [configuredTool('alpha')],
      },
      pageActions: { enabled: true, snapshot: makePageSnapshot() },
    });
    expect(mind2web.map((tool) => tool.function?.name)).toEqual([
      'page_click',
      'page_input',
      'page_select',
    ]);
    const actTools = await cachedAgainstFresh({
      config: { ...API_CONFIG, tool_choice: 'auto', tools: [configuredTool('alpha')] },
      pageActions: { enabled: true, snapshot: makePageSnapshot() },
    });
    expect(actTools.map((tool) => tool.function?.name)).toEqual(
      expect.arrayContaining(['alpha', 'page_get_state', 'page_click'])
    );
    expect(actTools.map((tool) => tool.function?.name)).not.toContain('page_webmcp_tools');
    const webMcpTools = await cachedAgainstFresh(
      {
        config: { ...API_CONFIG, tool_choice: 'auto', tools: [configuredTool('alpha')] },
        pageActions: { enabled: true, snapshot: makePageSnapshot() },
      },
      (run) => {
        run.pageActions.snapshot = { ...makePageSnapshot(), webMcpAvailable: true };
      }
    );
    expect(webMcpTools.map((tool) => tool.function?.name)).toEqual(
      expect.arrayContaining(['alpha', 'page_webmcp_tools', 'page_webmcp_call'])
    );
    const inspection = await cachedAgainstFresh({
      config: { ...API_CONFIG, tool_choice: 'auto', tools: [configuredTool('alpha')] },
      pageActions: { enabled: true },
    });
    expect(inspection.map((tool) => tool.function?.name)).toEqual(['page_get_state']);
    const blocked = await cachedAgainstFresh({
      config: { ...API_CONFIG, tool_choice: 'auto', tools: [configuredTool('alpha')] },
      pageActions: { enabled: true, siteBlocked: true },
    });
    expect(blocked).toEqual([]);
    const grounded = await cachedAgainstFresh({
      config: { ...API_CONFIG, tool_choice: 'auto', tools: [configuredTool('alpha')] },
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
    });
    expect(grounded.map((tool) => tool.function?.name)).toEqual(['alpha', 'web_search']);
    const groundingOnly = await cachedAgainstFresh({
      config: { ...API_CONFIG, tool_choice: 'none', tools: [configuredTool('alpha')] },
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
    });
    expect(groundingOnly.map((tool) => tool.function?.name)).toEqual(['web_search']);
    const forced = await cachedAgainstFresh({
      config: { ...API_CONFIG, tool_choice: 'alpha', tools: [configuredTool('alpha')] },
      webSearch: { enabled: true, attempts: 0, outcome: 'idle' },
      toolChoiceState: {
        original: 'alpha',
        forcedUserTool: 'alpha',
        forcedUserToolSatisfied: false,
      },
    });
    expect(forced.map((tool) => tool.function?.name)).toEqual(['alpha']);
    const searched = await cachedAgainstFresh({
      config: { ...API_CONFIG, tool_choice: 'auto', tools: [configuredTool('alpha')] },
      webSearch: { enabled: true, attempts: 1, outcome: 'succeeded' },
    });
    expect(searched.map((tool) => tool.function?.name)).toEqual(['alpha']);
  });

  it('does not share cached user tools between runs', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), { capabilities: [] });
    const runA = makeRun({
      id: 'run-a',
      config: { ...API_CONFIG, tools: [configuredTool('alpha')] },
    });
    const runB = makeRun({
      id: 'run-b',
      config: { ...API_CONFIG, tools: [configuredTool('beta')] },
    });
    const runSameId = makeRun({
      id: 'run-a',
      config: { ...API_CONFIG, tools: [configuredTool('gamma')] },
    });
    expect((await orch._buildTools(runA)).map((tool) => tool.function?.name)).toEqual(['alpha']);
    expect((await orch._buildTools(runB)).map((tool) => tool.function?.name)).toEqual(['beta']);
    expect((await orch._buildTools(runSameId)).map((tool) => tool.function?.name)).toEqual([
      'gamma',
    ]);
    const againA = await orch._buildTools(runA);
    expect(againA.map((tool) => tool.function?.name)).toEqual(['alpha']);
    expect(againA[0].function.description).toBe('Use alpha.');
    expect((await orch._buildTools(runB)).map((tool) => tool.function?.name)).toEqual(['beta']);
  });

  it('handles empty and malformed user tools without caching invalid entries', async () => {
    const orch = new RunOrchestrator(createStubSkillManager(), { capabilities: [] });
    const malformed = [
      null,
      'not-a-tool',
      { name: 'bad name', description: 'Bad name', endpointUrl: 'https://example.test/bad' },
      configuredTool('bad-url', { endpointUrl: 'javascript:alert(1)' }),
      configuredTool('bad-json', { parameters: '{oops' }),
      configuredTool('page_click'),
      configuredTool('valid'),
    ];
    const run = makeRun({ id: 'malformed', config: { ...API_CONFIG, tools: malformed } });
    resetToolBuildSpies();
    const first = await orch._buildTools(run);
    expect(first.map((tool) => tool.function?.name)).toEqual(['valid']);
    expect(toolBuildSpyCounts()).toEqual([7, 1]);
    resetToolBuildSpies();
    const second = await orch._buildTools(run);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(toolBuildSpyCounts()).toEqual([0, 0]);
    run.config.tools = [];
    resetToolBuildSpies();
    expect(await orch._buildTools(run)).toEqual([]);
    expect(toolBuildSpyCounts()).toEqual([0, 1]);
    resetToolBuildSpies();
    expect(await orch._buildTools(run)).toEqual([]);
    expect(toolBuildSpyCounts()).toEqual([0, 0]);
    const malformedContainer = makeRun({
      id: 'container',
      config: { ...API_CONFIG, tools: 'not-an-array' },
    });
    resetToolBuildSpies();
    expect(await orch._buildTools(malformedContainer)).toEqual([]);
    expect(toolBuildSpyCounts()).toEqual([0, 1]);
    resetToolBuildSpies();
    expect(await orch._buildTools(malformedContainer)).toEqual([]);
    expect(toolBuildSpyCounts()).toEqual([0, 0]);
    const noTools = makeRun({ id: 'no-tools', config: { ...API_CONFIG } });
    resetToolBuildSpies();
    expect(await orch._buildTools(noTools)).toEqual([]);
    expect(toolBuildSpyCounts()).toEqual([0, 1]);
    resetToolBuildSpies();
    expect(await orch._buildTools(noTools)).toEqual([]);
    expect(toolBuildSpyCounts()).toEqual([0, 0]);
  });
});

function fnTool(name) {
  return {
    type: 'function',
    function: {
      name,
      description: 'Custom test tool.',
      parameters: { type: 'object', properties: {} },
    },
  };
}
