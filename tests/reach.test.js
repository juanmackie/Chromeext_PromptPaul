import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { createStubSkillManager } from './helpers/runOrchestrator.js';
import { composeUserPrompt, resolveUserInstruction } from '../src/prompts.js';
import { describe, expect, it } from 'vitest';
import {
  REACH_CAPS,
  claimAutoReadUrls,
  findMessageUrls,
  getReadUrlTool,
  readRunUrl,
} from '../src/reach/index.js';

const readPage =
  (contentByUrl = {}) =>
  async (url) => ({
    content: contentByUrl[url] ?? `Readable text from ${url}`,
    title: `Title for ${url}`,
    url,
  });

describe('findMessageUrls', () => {
  it('keeps public URLs in message order and drops the rest', () => {
    expect(
      findMessageUrls('Check https://example.com/a, then http://127.0.0.1/x and chrome://settings.')
    ).toEqual(['https://example.com/a']);
  });

  it('strips sentence and bracket punctuation from written URLs', () => {
    expect(findMessageUrls('See (https://example.com/b) and https://example.com/c.')).toEqual([
      'https://example.com/b',
      'https://example.com/c',
    ]);
  });

  it('deduplicates and respects the automatic read cap', () => {
    const urls = findMessageUrls(
      'https://one.example/ https://one.example/ https://two.example/ https://three.example/'
    );
    expect(urls).toHaveLength(REACH_CAPS.maxAutoUrls);
    expect(urls).toEqual(['https://one.example/', 'https://two.example/']);
  });

  it('ignores private and non-HTTP targets', () => {
    expect(
      findMessageUrls('localhost http://localhost:3000/x http://10.0.0.1/y ftp://example.com/z')
    ).toEqual([]);
  });

  it('returns nothing for text without a URL', () => {
    expect(findMessageUrls('Summarize the page.')).toEqual([]);
    expect(findMessageUrls(undefined)).toEqual([]);
  });

  it('reads text parts from multimodal content and ignores non-text parts', () => {
    expect(
      findMessageUrls([
        { type: 'text', text: 'read https://example.com/part' },
        { type: 'image_url', image_url: { url: 'https://example.com/not-text' } },
      ])
    ).toEqual(['https://example.com/part']);
  });
});

describe('claimAutoReadUrls', () => {
  it('claims the automatic read slot exactly once per run', () => {
    const run = {};
    expect(claimAutoReadUrls(run, 'read https://example.com/a')).toEqual(['https://example.com/a']);
    expect(claimAutoReadUrls(run, 'read https://example.com/b')).toEqual([]);
  });

  it('never reads a URL that only appears in appended page context', () => {
    const composed = composeUserPrompt({
      instruction: 'Summarize the page.',
      context: { type: 'page_content', text: 'See https://example.com/hidden' },
    });
    const instruction = resolveUserInstruction({}, [{ role: 'user', content: composed }]);

    expect(claimAutoReadUrls({}, instruction)).toEqual([]);
  });

  it('reads a URL written in a multimodal text part', () => {
    const content = [{ type: 'text', text: 'read https://example.com/part' }];
    const instruction = resolveUserInstruction({}, [{ role: 'user', content }]);

    expect(claimAutoReadUrls({}, instruction)).toEqual(['https://example.com/part']);
  });
});

describe('getReadUrlTool', () => {
  it('requires one URL and caps its length', () => {
    const tool = getReadUrlTool();
    expect(tool.function.name).toBe('read_url');
    expect(tool.function.parameters.required).toEqual(['url']);
    expect(tool.function.parameters.properties.url.maxLength).toBe(REACH_CAPS.maxUrlChars);
  });
});

describe('readRunUrl', () => {
  it('returns readable text for one public page', async () => {
    const run = {};
    const result = await readRunUrl(run, 'https://example.com/a', readPage());

    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({
      url: 'https://example.com/a',
      title: 'Title for https://example.com/a',
      text: 'Readable text from https://example.com/a',
      truncated: false,
    });
  });

  it('marks text that hit the page byte cap', async () => {
    const run = {};
    const result = await readRunUrl(
      run,
      'https://example.com/long',
      readPage({ 'https://example.com/long': 'x'.repeat(9_000) })
    );

    expect(result.result.truncated).toBe(true);
    expect(result.result.chars).toBeLessThanOrEqual(8_000);
  });

  it('refuses private targets without reading them', async () => {
    const run = {};
    let reads = 0;
    const result = await readRunUrl(run, 'http://192.168.1.10/admin', async () => {
      reads += 1;
      return { content: 'secret' };
    });

    expect(result.result.error).toBe('READ_URL_BLOCKED');
    expect(reads).toBe(0);
    expect(run.reach.reads).toBe(0);
  });

  it('refuses to read the same page twice', async () => {
    const run = {};
    await readRunUrl(run, 'https://example.com/a', readPage());
    const repeated = await readRunUrl(run, 'https://example.com/a', readPage());

    expect(repeated.result.error).toBe('READ_URL_ALREADY_READ');
    expect(run.reach.reads).toBe(1);
  });

  it('stops at the per-run read cap', async () => {
    const run = {};
    for (let index = 0; index < REACH_CAPS.maxReadsPerRun; index += 1) {
      const result = await readRunUrl(run, `https://example.com/${index}`, readPage());
      expect(result.success).toBe(true);
    }
    const overLimit = await readRunUrl(run, 'https://example.com/one-too-many', readPage());

    expect(overLimit.result.error).toBe('READ_URL_LIMIT');
    expect(run.reach.reads).toBe(REACH_CAPS.maxReadsPerRun);
  });

  it('reports an unreadable page and still charges the budget', async () => {
    const run = {};
    const result = await readRunUrl(run, 'https://example.com/empty', async () => null);

    expect(result.result.error).toBe('READ_URL_FAILED');
    expect(run.reach.reads).toBe(1);
  });

  it('does not treat a failed read as already read', async () => {
    const run = {};
    const failed = await readRunUrl(run, 'https://example.com/flaky', async () => null);
    expect(failed.result.error).toBe('READ_URL_FAILED');

    const retried = await readRunUrl(run, 'https://example.com/flaky', readPage());
    expect(retried.success).toBe(true);
    expect(retried.result.text).toBe('Readable text from https://example.com/flaky');
    expect(run.reach.reads).toBe(2);
  });

  it('coalesces concurrent reads of one URL into a single extraction', async () => {
    const run = {};
    let reads = 0;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const slowRead = async (url) => {
      reads += 1;
      await gate;
      return { content: `Content from ${url}`, url };
    };

    const first = readRunUrl(run, 'https://example.com/shared', slowRead);
    const second = readRunUrl(run, 'https://example.com/shared', slowRead);
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(reads).toBe(1);
    expect(run.reach.reads).toBe(1);
    expect(a).toEqual(b);
    expect(a.success).toBe(true);
  });

  it('allows a retry after a coalesced read fails', async () => {
    const run = {};
    let fail = true;
    const flakyRead = async (url) => {
      if (fail) throw new Error('unavailable');
      return { content: 'Recovered', url };
    };

    const [first, second] = await Promise.all([
      readRunUrl(run, 'https://example.com/flaky', flakyRead),
      readRunUrl(run, 'https://example.com/flaky', flakyRead),
    ]);

    expect(first.result.error).toBe('READ_URL_FAILED');
    expect(second.result.error).toBe('READ_URL_FAILED');
    expect(run.reach.readUrls.has('https://example.com/flaky')).toBe(false);

    fail = false;
    const retried = await readRunUrl(run, 'https://example.com/flaky', flakyRead);
    expect(retried.success).toBe(true);
    expect(retried.result.text).toBe('Recovered');
    expect(run.reach.reads).toBe(2);
  });

  it('reports truncation from extraction metadata, not the content suffix', async () => {
    const run = {};
    const result = await readRunUrl(run, 'https://example.com/short', async (url) => ({
      content: 'Short page.\n\n[page content truncated]',
      url,
    }));

    expect(result.success).toBe(true);
    expect(result.result.truncated).toBe(false);
  });

  it('returns a refusal instead of throwing when no reader is wired', async () => {
    const result = await readRunUrl({}, 'https://example.com/a', undefined);
    expect(result.result.error).toBe('READ_URL_UNAVAILABLE');
  });
});

describe('read_url wiring', () => {
  const wired = async (url) => ({ content: `Text from ${url}`, title: 'T', url });

  it('offers read_url when a page reader is wired and Act is off', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch.webSearchPageReader = wired;
    const tools = await orch._buildTools({ config: {}, webSearch: { enabled: false } });
    expect(tools.map((tool) => tool.function?.name)).toContain('read_url');
  });

  it('does not offer read_url inside Act runs or without a reader', async () => {
    const actOrch = new RunOrchestrator(createStubSkillManager());
    actOrch.webSearchPageReader = wired;
    const actTools = await actOrch._buildTools({
      config: {},
      webSearch: { enabled: false },
      pageActions: { enabled: true },
    });
    expect(actTools.map((tool) => tool.function?.name)).not.toContain('read_url');

    const bareOrch = new RunOrchestrator(createStubSkillManager());
    const bareTools = await bareOrch._buildTools({
      config: {},
      webSearch: { enabled: false },
    });
    expect(bareTools.map((tool) => tool.function?.name)).not.toContain('read_url');
  });

  it('executes a requested read through the wired page reader', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch.activeRuns = new Map();
    orch.webSearchPageReader = wired;
    const run = { id: 'r1', config: {}, abortController: new AbortController() };
    orch.activeRuns.set(run.id, run);

    const result = await orch.executeTool(run.id, {
      id: 'tc1',
      function: { name: 'read_url', arguments: JSON.stringify({ url: 'https://example.com/x' }) },
    });

    expect(result.success).toBe(true);
    expect(result.result.text).toBe('Text from https://example.com/x');
  });

  it('refuses a read when the run was not offered the tool', async () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch.activeRuns = new Map();
    orch.webSearchPageReader = wired;
    const run = {
      id: 'r1',
      config: {},
      pageActions: { enabled: true },
      abortController: new AbortController(),
    };
    orch.activeRuns.set(run.id, run);

    const result = await orch.executeTool(run.id, {
      id: 'tc1',
      function: { name: 'read_url', arguments: JSON.stringify({ url: 'https://example.com/x' }) },
    });

    expect(result.result.error).toBe('READ_URL_UNAVAILABLE');
  });

  it('adds URL reading guidance only when the tool is available', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    orch.webSearchPageReader = wired;

    const available = orch._buildSystemPrompt(
      { config: {}, webSearch: { enabled: false }, conversationHistory: [] },
      []
    );
    expect(available).toContain('URL READING');

    const unavailable = orch._buildSystemPrompt(
      {
        config: {},
        webSearch: { enabled: false },
        conversationHistory: [],
        pageActions: { enabled: true },
      },
      []
    );
    expect(unavailable).not.toContain('URL READING');
  });
});
