/**
 * @fileoverview Keyless Exa MCP search client with the Parallel fallback.
 *
 * global.fetch is always stubbed; no live network request can escape.
 *
 * @module keylessSearch.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  executeKeylessSearch,
  callMcpTool,
  parseParallelResultText,
  parseExaResultText,
  EXA_MCP_ENDPOINT,
  PARALLEL_MCP_ENDPOINT,
  EXA_TOOL_NAME,
  PARALLEL_TOOL_NAME,
  NUM_RESULTS,
  MAX_QUERY_LENGTH,
  MAX_QUERY_WORDS,
  MAX_NORMALIZED_SOURCES,
  TIMEOUT_MS,
  KeylessSearchError,
} from '../src/utils/keylessSearch.js';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
});

function textResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, text: async () => body };
}

function sseBody(text) {
  return `event: message\ndata: ${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text }] },
  })}\n\n`;
}

function exaBlock({ title, url, kind = 'Highlights', lines }) {
  return [
    'Title: ' + title,
    'URL: ' + url,
    'Published: N/A',
    'Author: N/A',
    kind + ':',
    ...lines,
  ].join('\n');
}

function parallelResultsText(results) {
  return JSON.stringify({ search_id: 'search-1', results });
}

function jsonRpcBody(text) {
  return JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } });
}

function installFetchStub(responses) {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init: init || {} });
    if (init?.signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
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

const exaToolErrorBody = () =>
  `event: message\ndata: ${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: { isError: true, content: [{ type: 'text', text: 'web_search_exa error (429)' }] },
  })}\n\n`;

describe('executeKeylessSearch provider results', () => {
  it('normalizes Exa SSE blocks into bounded src ids', async () => {
    const text = [
      exaBlock({
        title: 'First Result',
        url: 'https://example.com/first',
        lines: ['First highlight one.', '...', 'First highlight two.'],
      }),
      exaBlock({
        title: 'Second Result',
        url: 'https://example.com/second',
        kind: 'Text',
        lines: ['Some body text here.'],
      }),
    ].join('\n\n---\n\n');

    const calls = installFetchStub([textResponse(sseBody(text))]);
    const result = await executeKeylessSearch('quantum computing');

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(EXA_MCP_ENDPOINT);
    expect(result.sources.map((source) => source.id)).toEqual(['src-1', 'src-2']);
    const snippet = result.sources[0].snippets[0];
    expect(snippet).toContain('First highlight one.');
    expect(snippet).toContain('First highlight two.');
    expect(snippet).not.toContain('...');
    expect(snippet).not.toContain('Highlights:');
    expect(result.sources[1].url).toBe('https://example.com/second');
  });

  it('falls back to Parallel after an Exa HTTP or tool-level failure', async () => {
    for (const exaFailure of [
      textResponse('rate limited', { ok: false, status: 429 }),
      textResponse(exaToolErrorBody()),
    ]) {
      const calls = installFetchStub([exaFailure, parallelOk()]);
      const result = await executeKeylessSearch('quantum computing');

      expect(calls.map((call) => call.url)).toEqual([EXA_MCP_ENDPOINT, PARALLEL_MCP_ENDPOINT]);
      expect(result.sources[0]).toMatchObject({ url: 'https://p.example.com/a' });
    }

    installFetchStub([textResponse(exaToolErrorBody())]);
    await expect(
      callMcpTool({
        endpoint: EXA_MCP_ENDPOINT,
        tool: EXA_TOOL_NAME,
        args: { query: 'quantum computing', numResults: NUM_RESULTS },
      })
    ).rejects.toMatchObject({ code: 'RATE_LIMIT' });
  });

  it('rejects NO_RESULTS only after both legs are empty or failing', async () => {
    const calls = installFetchStub([
      textResponse(sseBody('No search results found. Please try a different query.')),
      textResponse('boom', { ok: false, status: 500 }),
    ]);

    await expect(executeKeylessSearch('quantum computing')).rejects.toMatchObject({
      code: 'NO_RESULTS',
    });
    await expect(executeKeylessSearch('quantum computing')).rejects.toThrow(KeylessSearchError);
    expect(calls.some((call) => call.url === PARALLEL_MCP_ENDPOINT)).toBe(true);
  });

  it('reports provider failure, not NO_RESULTS, when every leg fails', async () => {
    installFetchStub([
      textResponse('exa down', { ok: false, status: 500 }),
      textResponse('parallel down', { ok: false, status: 502 }),
    ]);

    await expect(executeKeylessSearch('quantum computing')).rejects.toMatchObject({
      name: 'KeylessSearchError',
      code: 'SEARCH_FAILED',
    });
  });

  it('deduplicates URLs and caps unique sources', async () => {
    const blocks = Array.from({ length: 10 }, (_, index) =>
      exaBlock({
        title: `Result ${index + 1}`,
        url: `https://unique.example.com/${index + 1}`,
        lines: [`snippet ${index + 1}`],
      })
    );
    blocks.push(
      exaBlock({ title: 'Dup A', url: 'https://unique.example.com/1', lines: ['dup a'] }),
      exaBlock({ title: 'Dup B', url: 'https://unique.example.com/2', lines: ['dup b'] })
    );

    installFetchStub([textResponse(sseBody(blocks.join('\n\n---\n\n')))]);
    const result = await executeKeylessSearch('quantum computing');

    expect(result.sources).toHaveLength(MAX_NORMALIZED_SOURCES);
    expect(new Set(result.sources.map((source) => source.url)).size).toBe(MAX_NORMALIZED_SOURCES);
  });

  it('counts the snippet budget in UTF-8 bytes', async () => {
    const cjkSnippet = '漢'.repeat(2000);
    const text = Array.from({ length: MAX_NORMALIZED_SOURCES }, (_, index) =>
      exaBlock({
        title: `Result ${index + 1}`,
        url: `https://example.com/${index + 1}`,
        lines: [cjkSnippet],
      })
    ).join('\n\n---\n\n');

    installFetchStub([textResponse(sseBody(text))]);
    const result = await executeKeylessSearch('multi-byte budget');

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

      const promise = executeKeylessSearch('quantum computing');
      const expectation = expect(promise).rejects.toMatchObject({
        name: 'KeylessSearchError',
        code: 'TIMEOUT',
      });
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 1);
      await expectation;

      // The second leg never starts once the shared budget is gone.
      expect(calls).toEqual([EXA_MCP_ENDPOINT]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks elapsed monotonic time before starting the fallback leg', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const calls = [];
    global.fetch = async (url) => {
      calls.push(String(url));
      now = TIMEOUT_MS + 1;
      return textResponse(sseBody('No search results found. Please try a different query.'));
    };
    try {
      await expect(executeKeylessSearch('quantum computing')).rejects.toMatchObject({
        name: 'KeylessSearchError',
        code: 'TIMEOUT',
      });
      expect(calls).toEqual([EXA_MCP_ENDPOINT]);
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects a nonpositive remaining budget at the exact deadline', async () => {
    let call = 0;
    const times = [0, 0, 0, TIMEOUT_MS];
    const clock = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => times[Math.min(call++, times.length - 1)]);
    const calls = [];
    global.fetch = async (url) => {
      calls.push(String(url));
      return textResponse(sseBody('No search results found. Please try a different query.'));
    };
    try {
      await expect(executeKeylessSearch('quantum computing')).rejects.toMatchObject({
        name: 'KeylessSearchError',
        code: 'TIMEOUT',
      });
      expect(calls).toEqual([EXA_MCP_ENDPOINT]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('callMcpTool protocol handling', () => {
  it('rejects PARSE for unusable bodies and accepts split data lines', async () => {
    installFetchStub([textResponse('event: message\nno data line here\n\n')]);
    await expect(
      callMcpTool({ endpoint: EXA_MCP_ENDPOINT, tool: EXA_TOOL_NAME, args: {} })
    ).rejects.toMatchObject({ code: 'PARSE' });

    installFetchStub([textResponse(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }))]);
    await expect(
      callMcpTool({
        endpoint: PARALLEL_MCP_ENDPOINT,
        tool: PARALLEL_TOOL_NAME,
        args: { objective: 'o', search_queries: ['q'] },
      })
    ).rejects.toMatchObject({ code: 'PARSE' });

    const json = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'split payload' }] },
    });
    const cut = json.indexOf('"result"');
    installFetchStub([
      textResponse(`event: message\ndata: ${json.slice(0, cut)}\ndata: ${json.slice(cut)}\n\n`),
    ]);
    await expect(
      callMcpTool({ endpoint: EXA_MCP_ENDPOINT, tool: EXA_TOOL_NAME, args: {} })
    ).resolves.toBe('split payload');
  });

  it('maps JSON-RPC error members to RATE_LIMIT or HTTP_ERROR', async () => {
    const ssePayload = (payload) => `event: message\ndata: ${JSON.stringify(payload)}\n\n`;

    installFetchStub([
      textResponse(ssePayload({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: '429' } })),
    ]);
    await expect(
      callMcpTool({ endpoint: EXA_MCP_ENDPOINT, tool: EXA_TOOL_NAME, args: {} })
    ).rejects.toMatchObject({ code: 'RATE_LIMIT' });

    installFetchStub([
      textResponse(
        ssePayload({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params' } })
      ),
    ]);
    await expect(
      callMcpTool({ endpoint: EXA_MCP_ENDPOINT, tool: EXA_TOOL_NAME, args: {} })
    ).rejects.toMatchObject({ code: 'HTTP_ERROR' });
  });

  it('covers a stalled body with the request budget and reports caller cancellation', async () => {
    global.fetch = async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) });
    const started = Date.now();
    await expect(
      callMcpTool({
        endpoint: EXA_MCP_ENDPOINT,
        tool: EXA_TOOL_NAME,
        args: { query: 'stalled', numResults: NUM_RESULTS },
        timeoutMs: 30,
      })
    ).rejects.toMatchObject({ name: 'KeylessSearchError', code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(5000);

    const controller = new AbortController();
    global.fetch = async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) });
    const promise = callMcpTool({
      endpoint: EXA_MCP_ENDPOINT,
      tool: EXA_TOOL_NAME,
      args: { query: 'cancelled' },
      signal: controller.signal,
      timeoutMs: 60_000,
    });
    setTimeout(() => controller.abort(), 10);
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('executeKeylessSearch request shape and guards', () => {
  it('sends JSON-RPC tools/call with x-api-key only when supplied', async () => {
    const calls = installFetchStub([
      textResponse('boom', { ok: false, status: 500 }),
      parallelOk(),
    ]);
    await executeKeylessSearch('  quantum computing  ', { exaApiKey: 'exa-key-123' });

    const exaBody = JSON.parse(calls[0].init.body);
    expect(exaBody).toMatchObject({ jsonrpc: '2.0', method: 'tools/call' });
    expect(exaBody.params.name).toBe(EXA_TOOL_NAME);
    expect(exaBody.params.arguments).toMatchObject({
      query: 'quantum computing',
      numResults: NUM_RESULTS,
    });
    expect(headerValue(calls[0].init, 'content-type')).toContain('application/json');
    expect(headerValue(calls[0].init, 'x-api-key')).toBe('exa-key-123');

    const parallelBody = JSON.parse(calls[1].init.body);
    expect(parallelBody.params.name).toBe(PARALLEL_TOOL_NAME);
    expect(parallelBody.params.arguments.search_queries).toEqual(['quantum computing']);
    expect(headerValue(calls[1].init, 'x-api-key')).toBeUndefined();

    const keylessCalls = installFetchStub([
      textResponse('boom', { ok: false, status: 500 }),
      parallelOk(),
    ]);
    await executeKeylessSearch('quantum computing');
    expect(keylessCalls.map((call) => headerValue(call.init, 'x-api-key'))).toEqual([
      undefined,
      undefined,
    ]);
  });

  it.each([
    ['missing', null],
    ['blank', '   '],
    ['too long', 'a'.repeat(MAX_QUERY_LENGTH + 1)],
    ['too many words', Array.from({ length: MAX_QUERY_WORDS + 1 }, () => 'word').join(' ')],
  ])('rejects INVALID_QUERY with no fetch for: %s', async (_label, query) => {
    const calls = installFetchStub([]);
    await expect(executeKeylessSearch(query)).rejects.toMatchObject({ code: 'INVALID_QUERY' });
    expect(calls).toHaveLength(0);
  });

  it('returns {query, retrievedAt, sources} and aborts without reaching Parallel', async () => {
    installFetchStub([
      textResponse(
        sseBody(exaBlock({ title: 'Only Result', url: 'https://only.example.com/x', lines: ['s'] }))
      ),
    ]);
    const result = await executeKeylessSearch('  cats and dogs  ');
    expect(result.query).toBe('cats and dogs');
    expect(result.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/);
    expect(result.sources).toEqual([
      { id: 'src-1', title: 'Only Result', url: 'https://only.example.com/x', snippets: ['s'] },
    ]);

    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedCalls = installFetchStub([parallelOk(), parallelOk()]);
    await expect(
      executeKeylessSearch('quantum computing', { signal: preAborted.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(preAbortedCalls.every((call) => call.url !== PARALLEL_MCP_ENDPOINT)).toBe(true);

    const controller = new AbortController();
    const calledUrls = [];
    global.fetch = async (url) => {
      calledUrls.push(String(url));
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    };
    await expect(
      executeKeylessSearch('aborted mid-flight', { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calledUrls).toEqual([EXA_MCP_ENDPOINT]);
  });
});

describe('result text parsers', () => {
  it('keeps CRLF-separated Exa blocks as separate sources', () => {
    const text = [
      exaBlock({ title: 'Alpha', url: 'https://example.com/a', lines: ['alpha snippet'] }),
      exaBlock({ title: 'Beta', url: 'https://example.com/b', kind: 'Text', lines: ['beta'] }),
    ]
      .join('\n\n---\n\n')
      .replace(/\n/g, '\r\n');

    const results = parseExaResultText(text);
    expect(results.map((result) => result.url)).toEqual([
      'https://example.com/a',
      'https://example.com/b',
    ]);
    expect(results[0].snippets).toEqual(['alpha snippet']);
  });

  it('parses Parallel results and rejects malformed JSON', () => {
    expect(() => parseParallelResultText('this is not json')).toThrow(
      expect.objectContaining({ code: 'PARSE' })
    );
    expect(
      parseParallelResultText(
        parallelResultsText([
          {
            url: 'https://a.example/one',
            title: 'One',
            publish_date: null,
            excerpts: ['excerpts one', 'excerpts two'],
          },
        ])
      )
    ).toEqual([
      { title: 'One', url: 'https://a.example/one', snippets: ['excerpts one', 'excerpts two'] },
    ]);
  });
});
