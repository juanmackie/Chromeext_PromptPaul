/**
 * @fileoverview Brave Search client: validation, errors, request, and parsing.
 * @module braveSearch.test
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  executeBraveSearch,
  BRAVE_LLM_CONTEXT_ENDPOINT,
  isValidSourceUrl,
  maskApiKey,
  MAX_QUERY_LENGTH,
  MAX_QUERY_WORDS,
  Freshness,
  BraveSearchError,
  MAX_NORMALIZED_SOURCES,
  extractBraveErrorReason,
  isPlanRestricted,
} from '../src/utils/braveSearch.js';

const originalFetch = global.fetch;

beforeEach(() => {
  global.fetch = originalFetch;
});

afterEach(() => {
  global.fetch = originalFetch;
});

function mockFetch(status, body = '') {
  global.fetch = async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    json: async () => JSON.parse(body),
  });
}

function mockFetchWithData(data) {
  global.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(data),
    json: async () => data,
  });
}

describe('executeBraveSearch input validation', () => {
  it('rejects missing or oversized queries, missing keys, and invalid freshness', async () => {
    for (const query of [
      null,
      undefined,
      '',
      '   ',
      'a'.repeat(MAX_QUERY_LENGTH + 1),
      Array.from({ length: MAX_QUERY_WORDS + 1 }, () => 'word').join(' '),
    ]) {
      await expect(executeBraveSearch(query, 'key')).rejects.toThrow(BraveSearchError);
    }
    await expect(executeBraveSearch('test', '')).rejects.toThrow(BraveSearchError);
    await expect(executeBraveSearch('test', null)).rejects.toThrow(BraveSearchError);
    await expect(executeBraveSearch('test', 'key', { freshness: 'invalid' })).rejects.toThrow(
      BraveSearchError
    );
    expect(Freshness.WEEK).toBe('pw');
  });
});

describe('executeBraveSearch HTTP error mapping', () => {
  it.each([
    [401, '', /invalid or expired/],
    [403, '', /invalid or expired/],
    [429, '', /rate limit/],
    [500, '', /HTTP 500/],
  ])('maps HTTP %s to a bounded user message', async (status, body, message) => {
    mockFetch(status, body);
    await expect(executeBraveSearch('test', 'key')).rejects.toThrow(message);
  });

  it('keeps a 400 response a safe bad-request error unless the plan is restricted', async () => {
    mockFetch(400, '{"error":"unsupported parameter"}');
    await expect(executeBraveSearch('test', 'key')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      status: 400,
      cause: '{"error":"unsupported parameter"}',
    });

    mockFetch(400, '{"reason":"query text too long for this plan"}');
    await expect(executeBraveSearch('test', 'key')).rejects.toMatchObject({
      userMessage: expect.stringContaining('Reason: query text too long for this plan'),
    });

    mockFetch(400, '');
    await expect(executeBraveSearch('test', 'key')).rejects.toMatchObject({
      userMessage:
        'Brave Search rejected the request. Try a shorter query or check the search settings.',
    });
  });

  it('surfaces a plan restriction with a remediation message', async () => {
    const body =
      '{"error":{"code":"OPTION_NOT_IN_PLAN","detail":"LLM Context is not included in this plan"}}';
    expect(isPlanRestricted(body)).toBe(true);
    expect(isPlanRestricted('{"error":"unsupported parameter"}')).toBe(false);
    expect(isPlanRestricted('not json at all')).toBe(false);

    mockFetch(400, body);
    await expect(executeBraveSearch('test', 'key')).rejects.toMatchObject({
      code: 'PLAN_RESTRICTED',
      userMessage:
        'Your Brave Search API plan does not include LLM Context. Use a Brave API key with LLM Context access in Options.',
    });
  });

  it('redacts credential-shaped error detail and never emits [object Object]', () => {
    expect(extractBraveErrorReason('{"message":"bad token=supersecretvalue here"}')).not.toMatch(
      /supersecretvalue/
    );
    expect(extractBraveErrorReason('')).toBe('');
    for (const body of ['{"error":{}}', '{"errors":[{"detail":"x"}]}', '{']) {
      expect(extractBraveErrorReason(body)).not.toContain('[object Object]');
    }
    const nested = extractBraveErrorReason(
      '{"error":{"code":"OPTION_NOT_IN_PLAN","detail":"LLM Context is not included in this plan"}}'
    );
    expect(nested).toContain('LLM Context is not included in this plan');
    expect(nested.length).toBeLessThanOrEqual(300);
  });

  it('maps fetch rejection to a network error and abort to cancellation', async () => {
    global.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(executeBraveSearch('test', 'key')).rejects.toThrow(/request failed/);

    const controller = new AbortController();
    controller.abort();
    global.fetch = async () => {
      throw new DOMException('The operation was aborted', 'AbortError');
    };
    await expect(executeBraveSearch('test', 'key', { signal: controller.signal })).rejects.toThrow(
      /cancelled/
    );
  });
});

describe('executeBraveSearch request contract', () => {
  const grounding = {
    grounding: { generic: [{ url: 'https://example.com', title: 'Example', snippets: ['A'] }] },
  };

  it('uses only documented LLM Context query parameters', async () => {
    let request;
    global.fetch = async (url, init) => {
      request = { url, init };
      return { ok: true, status: 200, json: async () => grounding };
    };

    await executeBraveSearch('test query', 'redacted-key', { freshness: Freshness.WEEK });

    const parsedUrl = new URL(request.url);
    expect(`${parsedUrl.origin}${parsedUrl.pathname}`).toBe(BRAVE_LLM_CONTEXT_ENDPOINT);
    expect([...parsedUrl.searchParams.keys()].sort()).toEqual([
      'count',
      'freshness',
      'maximum_number_of_snippets',
      'maximum_number_of_snippets_per_url',
      'maximum_number_of_tokens',
      'maximum_number_of_tokens_per_url',
      'maximum_number_of_urls',
      'q',
    ]);
    expect(parsedUrl.searchParams.get('q')).toBe('test query');
    expect(parsedUrl.searchParams.get('freshness')).toBe(Freshness.WEEK);
    expect(parsedUrl.searchParams.has('extra_snippets')).toBe(false);
    expect(request.init.method).toBe('GET');
    expect(request.init.headers['X-Subscription-Token']).toBe('redacted-key');
  });

  it('omits optional freshness when it is not supplied', async () => {
    let requestedUrl;
    global.fetch = async (url) => {
      requestedUrl = new URL(url);
      return { ok: true, status: 200, json: async () => grounding };
    };

    await executeBraveSearch('test query', 'redacted-key');
    expect(requestedUrl.searchParams.has('freshness')).toBe(false);
  });
});

describe('executeBraveSearch response parsing', () => {
  it('normalizes sources and drops non-http(s) URLs', async () => {
    mockFetchWithData({
      grounding: {
        generic: [
          {
            url: 'https://example.com/page-1',
            title: 'Example Page 1',
            snippets: ['First snippet.', 'Second snippet.'],
          },
          { url: 'javascript:void(0)', title: 'Bad', snippets: ['bad'] },
          { url: 'ftp://example.com', title: 'FTP', snippets: ['bad'] },
        ],
      },
    });

    const result = await executeBraveSearch('test query', 'valid-key');
    expect(result.query).toBe('test query');
    expect(result.retrievedAt).toBeTruthy();
    expect(result.sources).toEqual([
      {
        id: 'src-1',
        title: 'Example Page 1',
        url: 'https://example.com/page-1',
        snippets: ['First snippet.', 'Second snippet.'],
      },
    ]);
  });

  it('caps snippets, source entries, and the total byte budget', async () => {
    mockFetchWithData({
      grounding: {
        generic: [
          {
            url: 'https://example.com',
            title: 'E',
            snippets: Array.from({ length: 10 }, (_, index) => `snippet ${index}`),
          },
        ],
      },
    });
    const capped = await executeBraveSearch('test', 'key');
    expect(capped.sources[0].snippets).toHaveLength(5);

    mockFetchWithData({
      grounding: {
        generic: Array.from({ length: 20 }, (_, index) => ({
          url: `https://example.com/page-${index}`,
          title: `Page ${index}`,
          snippets: [`snippet ${index}`],
        })),
      },
    });
    const many = await executeBraveSearch('test', 'key');
    expect(many.sources.length).toBeLessThanOrEqual(MAX_NORMALIZED_SOURCES);

    mockFetchWithData({
      grounding: {
        generic: Array.from({ length: 10 }, (_, index) => ({
          url: `https://example.com/${index}`,
          title: `Page ${index}`,
          snippets: ['x'.repeat(6000)],
        })),
      },
    });
    const oversized = await executeBraveSearch('test', 'key');
    expect(oversized.sources.length).toBeGreaterThan(0);
    expect(oversized.sources.length).toBeLessThan(10);
  });

  it('rejects unexpected payloads and reports no usable sources safely', async () => {
    mockFetchWithData({});
    await expect(executeBraveSearch('test', 'key')).rejects.toThrow(/unexpected/);
    mockFetchWithData({ grounding: null });
    await expect(executeBraveSearch('test', 'key')).rejects.toThrow(/unexpected/);

    mockFetchWithData({ grounding: { generic: [] } });
    await expect(executeBraveSearch('test', 'key')).rejects.toMatchObject({
      code: 'NO_RESULTS',
      userMessage: 'Web search returned no usable sources.',
    });
  });

  it('strips empty snippets when the response has none', async () => {
    mockFetchWithData({
      grounding: {
        generic: [
          { url: 'https://example.com', title: 'No snippets' },
          { url: 'https://other.example', title: 'Mixed', snippets: ['good', '', '  '] },
        ],
      },
    });
    const result = await executeBraveSearch('test', 'key');
    expect(result.sources[0].snippets).toEqual([]);
    expect(result.sources[1].snippets).toEqual(['good']);
  });
});

describe('Brave helpers', () => {
  it('accepts only http(s) source URLs', () => {
    expect(isValidSourceUrl('https://example.com')).toBe(true);
    expect(isValidSourceUrl('http://example.com')).toBe(true);
    for (const invalid of ['ftp://example.com', 'javascript:void(0)', '', null, 42, 'not a url']) {
      expect(isValidSourceUrl(invalid)).toBe(false);
    }
  });

  it('masks API keys and reports bound error state', () => {
    expect(maskApiKey('abcdef1234567890')).toContain('…');
    expect(maskApiKey('abcdef1234567890')).not.toContain('123456');
    expect(maskApiKey('abcdef1234567890', 3)).toMatch(/^abc.*890$/);
    expect(maskApiKey('')).toBe('');
    expect(maskApiKey(null)).toBe('');

    const error = new BraveSearchError('Something went wrong', { code: 'TEST', status: 500 });
    expect(error).toMatchObject({ name: 'BraveSearchError', code: 'TEST', status: 500 });
    expect(new BraveSearchError('msg')).toMatchObject({ code: 'UNKNOWN', status: null });
  });
});
