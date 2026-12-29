import { afterEach, describe, expect, it, vi } from 'vitest';
import * as K from '../src/utils/keylessSearch.js';
import {
  MAX_NORMALIZED_SOURCES,
  MAX_QUERY_LENGTH,
  MAX_QUERY_WORDS,
  combineAbortSignalsWithCleanup,
} from '../src/utils/searchProvider.js';
import { textResponse } from './helpers/fetch.js';
const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});
const eq = (actual, expected) => expect(actual).toBe(expected);
const same = (actual, expected) => expect(actual).toEqual(expected);
const rejects = (promise, expected) => expect(promise).rejects.toMatchObject(expected);
const rejectsCode = (promise, code) => rejects(promise, { code });
const timeout = { name: 'KeylessSearchError', code: 'TIMEOUT' };
const sseBody = (text) =>
  `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } })}\n\n`;
const exaBlock = (title, url, lines, kind = 'Highlights') =>
  `Title: ${title}\nURL: ${url}\nPublished: N/A\nAuthor: N/A\n${kind}:\n${lines.join('\n')}`;
const exaResponse = (...blocks) => textResponse(sseBody(blocks.join('\n\n---\n\n')));
const parallelResultsText = (results) => JSON.stringify({ search_id: 'search-1', results });
const jsonRpcBody = (text) =>
  JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } });
const mcpCall = (overrides = {}) =>
  K.callMcpTool({ endpoint: K.EXA_MCP_ENDPOINT, tool: K.EXA_TOOL_NAME, args: {}, ...overrides });
const makeBlocks = (count, make) => Array.from({ length: count }, (_, i) => make(i + 1));
const noResults = () => sseBody('No search results found. Please try a different query.');
async function searchCalls(responses, query = 'quantum computing', options) {
  const calls = installFetchStub(responses);
  const result = await K.executeKeylessSearch(query, options);
  return { calls, result };
}
function installFetchStub(responses) {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    if (init?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    const next = responses.shift();
    if (!next) throw new Error('fetch stub exhausted');
    return next;
  };
  return calls;
}
function headerValue(init, name) {
  const headers = init?.headers;
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name);
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) return value;
  }
  return undefined;
}
const parallelOk = () =>
  textResponse(
    jsonRpcBody(
      parallelResultsText([
        {
          url: 'https://p.example.com/a',
          title: 'Parallel One',
          publish_date: null,
          excerpts: ['e'],
        },
      ])
    )
  );
const exaToolError = () =>
  `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: 'web_search_exa error (429)' }] } })}\n\n`;
async function withNow(now, run) {
  const clock = vi.spyOn(performance, 'now').mockImplementation(now);
  try {
    return await run();
  } finally {
    clock.mockRestore();
  }
}
describe('executeKeylessSearch provider results', () => {
  it('normalizes Exa SSE blocks into bounded src ids', async () => {
    const text = [
      exaBlock('First Result', 'https://example.com/first', [
        'First highlight one.',
        '...',
        'First highlight two.',
      ]),
      exaBlock('Second Result', 'https://example.com/second', ['Some body text here.'], 'Text'),
    ].join('\n\n---\n\n');
    const { calls, result } = await searchCalls([textResponse(sseBody(text))]);
    same([calls.length, calls[0].url], [1, K.EXA_MCP_ENDPOINT]);
    same(
      result.sources.map((source) => source.id),
      ['src-1', 'src-2']
    );
    const snippet = result.sources[0].snippets[0];
    for (const text of ['First highlight one.', 'First highlight two.']) {
      expect(snippet).toContain(text);
    }
    for (const hidden of ['...', 'Highlights:']) expect(snippet).not.toContain(hidden);
    eq(result.sources[1].url, 'https://example.com/second');
  });
  it('falls back to Parallel after an Exa HTTP or tool-level failure', async () => {
    for (const exaFailure of [
      textResponse('rate limited', { ok: false, status: 429 }),
      textResponse(exaToolError()),
    ]) {
      const { calls, result } = await searchCalls([exaFailure, parallelOk()]);
      same(
        calls.map((call) => call.url),
        [K.EXA_MCP_ENDPOINT, K.PARALLEL_MCP_ENDPOINT]
      );
      expect(result.sources[0]).toMatchObject({ url: 'https://p.example.com/a' });
    }
    installFetchStub([textResponse(exaToolError())]);
    await rejectsCode(
      mcpCall({ args: { query: 'quantum computing', numResults: K.NUM_RESULTS } }),
      'RATE_LIMIT'
    );
  });
  it('rejects NO_RESULTS only after both legs are empty or failing', async () => {
    const calls = installFetchStub([
      textResponse(noResults()),
      textResponse('boom', { ok: false, status: 500 }),
    ]);
    await rejectsCode(K.executeKeylessSearch('quantum computing'), 'NO_RESULTS');
    await expect(K.executeKeylessSearch('quantum computing')).rejects.toThrow(K.KeylessSearchError);
    eq(
      calls.some((call) => call.url === K.PARALLEL_MCP_ENDPOINT),
      true
    );
  });
  it('reports provider failure, not NO_RESULTS, when every leg fails', async () => {
    installFetchStub([
      textResponse('exa down', { ok: false, status: 500 }),
      textResponse('parallel down', { ok: false, status: 502 }),
    ]);
    await rejects(K.executeKeylessSearch('quantum computing'), {
      name: 'KeylessSearchError',
      code: 'SEARCH_FAILED',
    });
  });
  it('deduplicates URLs and caps unique sources', async () => {
    const blocks = makeBlocks(10, (i) =>
      exaBlock(`Result ${i}`, `https://unique.example.com/${i}`, [`snippet ${i}`])
    );
    blocks.push(
      exaBlock('Dup A', 'https://unique.example.com/1', ['dup a']),
      exaBlock('Dup B', 'https://unique.example.com/2', ['dup b'])
    );
    const { result } = await searchCalls([exaResponse(...blocks)]);
    eq(result.sources.length, MAX_NORMALIZED_SOURCES);
    eq(new Set(result.sources.map((source) => source.url)).size, MAX_NORMALIZED_SOURCES);
  });
  it('counts the snippet budget in UTF-8 bytes', async () => {
    const cjkSnippet = '漢'.repeat(2000);
    const blocks = makeBlocks(MAX_NORMALIZED_SOURCES, (i) =>
      exaBlock(`Result ${i}`, `https://example.com/${i}`, [cjkSnippet])
    );
    const { result } = await searchCalls([exaResponse(...blocks)], 'multi-byte budget');
    expect(result.sources.length).toBeGreaterThan(0);
    expect(result.sources.length).toBeLessThan(MAX_NORMALIZED_SOURCES);
  });
});
describe('executeKeylessSearch shared deadline', () => {
  it('stops at one deadline instead of one per leg and reports TIMEOUT', async () => {
    vi.useFakeTimers();
    try {
      const calls = [];
      global.fetch = (url, init) =>
        new Promise((_resolve, reject) => {
          calls.push(String(url));
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          );
        });
      const promise = K.executeKeylessSearch('quantum computing');
      const expectation = expect(promise).rejects.toMatchObject(timeout);
      await vi.advanceTimersByTimeAsync(K.TIMEOUT_MS + 1);
      await expectation;
      same(calls, [K.EXA_MCP_ENDPOINT]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('checks elapsed monotonic time before starting the fallback leg', async () => {
    let now = 0;
    const calls = [];
    global.fetch = async (url) => {
      calls.push(String(url));
      now = K.TIMEOUT_MS + 1;
      return textResponse(noResults());
    };
    await withNow(
      () => now,
      async () => {
        await rejects(K.executeKeylessSearch('quantum computing'), timeout);
        same(calls, [K.EXA_MCP_ENDPOINT]);
      }
    );
  });
  it('rejects a nonpositive remaining budget at the exact deadline', async () => {
    let call = 0;
    const times = [0, 0, 0, K.TIMEOUT_MS];
    const calls = [];
    global.fetch = async (url) => {
      calls.push(String(url));
      return textResponse(noResults());
    };
    await withNow(
      () => times[Math.min(call++, times.length - 1)],
      async () => {
        await rejects(K.executeKeylessSearch('quantum computing'), timeout);
        same(calls, [K.EXA_MCP_ENDPOINT]);
      }
    );
  });
});
describe('callMcpTool protocol handling', () => {
  it('rejects PARSE for unusable bodies and accepts split data lines', async () => {
    installFetchStub([textResponse('event: message\nno data line here\n\n')]);
    await rejectsCode(mcpCall(), 'PARSE');
    installFetchStub([textResponse(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }))]);
    await rejectsCode(
      mcpCall({
        endpoint: K.PARALLEL_MCP_ENDPOINT,
        tool: K.PARALLEL_TOOL_NAME,
        args: { objective: 'o', search_queries: ['q'] },
      }),
      'PARSE'
    );
    const json = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'split payload' }] },
    });
    const cut = json.indexOf('"result"');
    installFetchStub([
      textResponse(`event: message\ndata: ${json.slice(0, cut)}\ndata: ${json.slice(cut)}\n\n`),
    ]);
    await expect(mcpCall()).resolves.toBe('split payload');
  });
  it('maps JSON-RPC error members to RATE_LIMIT or HTTP_ERROR', async () => {
    const payloads = [
      [{ code: -32000, message: '429' }, 'RATE_LIMIT'],
      [{ code: -32602, message: 'Invalid params' }, 'HTTP_ERROR'],
    ];
    for (const [error, code] of payloads) {
      const body = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, error })}\n\n`;
      installFetchStub([textResponse(body)]);
      await rejectsCode(mcpCall(), code);
    }
  });
  it('covers a stalled body with the request budget and reports caller cancellation', async () => {
    const stalled = { ok: true, status: 200, text: () => new Promise(() => {}) };
    global.fetch = async () => stalled;
    const started = Date.now();
    await rejects(
      mcpCall({ args: { query: 'stalled', numResults: K.NUM_RESULTS }, timeoutMs: 30 }),
      timeout
    );
    expect(Date.now() - started).toBeLessThan(5000);
    const controller = new AbortController();
    global.fetch = async () => stalled;
    const request = mcpCall({
      args: { query: 'cancelled' },
      signal: controller.signal,
      timeoutMs: 60_000,
    });
    setTimeout(() => controller.abort(), 10);
    await rejects(request, { name: 'AbortError' });
  });
});
describe('executeKeylessSearch request shape and guards', () => {
  it('sends JSON-RPC tools/call with x-api-key only when supplied', async () => {
    const failed = textResponse('boom', { ok: false, status: 500 });
    const { calls } = await searchCalls([failed, parallelOk()], '  quantum computing  ', {
      exaApiKey: 'exa-key-123',
    });
    const exaBody = JSON.parse(calls[0].init.body);
    expect(exaBody).toMatchObject({ jsonrpc: '2.0', method: 'tools/call' });
    eq(exaBody.params.name, K.EXA_TOOL_NAME);
    expect(exaBody.params.arguments).toMatchObject({
      query: 'quantum computing',
      numResults: K.NUM_RESULTS,
    });
    expect(headerValue(calls[0].init, 'content-type')).toContain('application/json');
    eq(headerValue(calls[0].init, 'x-api-key'), 'exa-key-123');
    const parallelBody = JSON.parse(calls[1].init.body);
    eq(parallelBody.params.name, K.PARALLEL_TOOL_NAME);
    same(parallelBody.params.arguments.search_queries, ['quantum computing']);
    eq(headerValue(calls[1].init, 'x-api-key'), undefined);
    const { calls: keylessCalls } = await searchCalls([failed, parallelOk()]);
    same(
      keylessCalls.map((call) => headerValue(call.init, 'x-api-key')),
      [undefined, undefined]
    );
  });
  it.each([
    ['missing', null],
    ['blank', '   '],
    ['too long', 'a'.repeat(MAX_QUERY_LENGTH + 1)],
    ['too many words', Array.from({ length: MAX_QUERY_WORDS + 1 }, () => 'word').join(' ')],
  ])('rejects INVALID_QUERY with no fetch for: %s', async (_label, query) => {
    const calls = installFetchStub([]);
    await rejectsCode(K.executeKeylessSearch(query), 'INVALID_QUERY');
    eq(calls.length, 0);
  });
  it('returns {query, retrievedAt, sources} and aborts without reaching Parallel', async () => {
    const response = exaResponse(exaBlock('Only Result', 'https://only.example.com/x', ['s']));
    const { result } = await searchCalls([response], '  cats and dogs  ');
    eq(result.query, 'cats and dogs');
    expect(result.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/);
    same(result.sources, [
      { id: 'src-1', title: 'Only Result', url: 'https://only.example.com/x', snippets: ['s'] },
    ]);
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedCalls = installFetchStub([parallelOk(), parallelOk()]);
    await rejects(K.executeKeylessSearch('quantum computing', { signal: preAborted.signal }), {
      name: 'AbortError',
    });
    eq(
      preAbortedCalls.every((call) => call.url !== K.PARALLEL_MCP_ENDPOINT),
      true
    );
    const controller = new AbortController();
    const calledUrls = [];
    global.fetch = async (url) => {
      calledUrls.push(String(url));
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    };
    await rejects(K.executeKeylessSearch('aborted mid-flight', { signal: controller.signal }), {
      name: 'AbortError',
    });
    same(calledUrls, [K.EXA_MCP_ENDPOINT]);
  });
});
describe('result text parsers', () => {
  it('keeps CRLF-separated Exa blocks as separate sources', () => {
    const text = [
      exaBlock('Alpha', 'https://example.com/a', ['alpha snippet']),
      exaBlock('Beta', 'https://example.com/b', ['beta'], 'Text'),
    ]
      .join('\n\n---\n\n')
      .replace(/\n/g, '\r\n');
    const results = K.parseExaResultText(text);
    same(
      results.map((result) => result.url),
      ['https://example.com/a', 'https://example.com/b']
    );
    same(results[0].snippets, ['alpha snippet']);
  });
  it('parses Parallel results and rejects malformed JSON', () => {
    expect(() => K.parseParallelResultText('this is not json')).toThrow(
      expect.objectContaining({ code: 'PARSE' })
    );
    const parsed = K.parseParallelResultText(
      parallelResultsText([
        {
          url: 'https://a.example/one',
          title: 'One',
          publish_date: null,
          excerpts: ['excerpts one', 'excerpts two'],
        },
      ])
    );
    same(parsed, [
      { title: 'One', url: 'https://a.example/one', snippets: ['excerpts one', 'excerpts two'] },
    ]);
  });
});
describe('combineAbortSignalsWithCleanup', () => {
  it('removes abort listeners from long-lived parent signals on cleanup', () => {
    const parent = new AbortController();
    const child = new AbortController();
    const removeSpy = vi.spyOn(parent.signal, 'removeEventListener');
    const { signal, cleanup } = combineAbortSignalsWithCleanup(parent.signal, child.signal);
    expect(signal.aborted).toBe(false);
    cleanup();
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    parent.abort();
    expect(signal.aborted).toBe(false);
    removeSpy.mockRestore();
  });
});
