/**
 * @fileoverview Chat grounding: source rendering, final-answer notices, recovery.
 * @module chatGrounding.test
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  isWebSearchEnabled,
  formatSourcesBlock,
  buildBodyWithSources,
  buildFinalResponseBody,
  buildRecoveredBody,
  resolveAssistantHistoryContent,
  normalizeSources,
  classifyToolExecutionResult,
} from '../src/chat/ChatGrounding.js';

afterEach(() => {
  delete global.chrome;
});

describe('isWebSearchEnabled', () => {
  it('requires both the stored preference and a configured background key', async () => {
    let requestedKeys;
    global.chrome = {
      runtime: {
        lastError: null,
        sendMessage: (_request, callback) => callback({ configured: true }),
      },
      storage: {
        local: {
          get: (keys, cb) => {
            requestedKeys = keys;
            cb({ webSearchEnabled: true });
          },
        },
      },
    };

    expect(await isWebSearchEnabled()).toBe(true);
    expect(requestedKeys).toEqual(['webSearchEnabled']);
    expect(requestedKeys).not.toContain('braveSearchApiKey');

    global.chrome.storage.local.get = (keys, cb) => cb({});
    expect(await isWebSearchEnabled()).toBe(false);

    global.chrome.runtime.sendMessage = (_request, callback) => callback({ configured: false });
    global.chrome.storage.local.get = (keys, cb) => cb({ webSearchEnabled: true });
    expect(await isWebSearchEnabled()).toBe(false);
  });
});

describe('source rendering', () => {
  it('escapes source-title Markdown injection', () => {
    const block = formatSourcesBlock([
      {
        id: 'src-1',
        title: 'Trusted](https://evil.example) - [Injected',
        url: 'https://trusted.example',
      },
    ]);

    expect(block).toContain('**Sources:**');
    expect(block).not.toContain('evil.example');
    expect(block).toContain('trusted.example');
  });

  it('strips non-http(s) URLs and drops a group with no usable entry', () => {
    const block = formatSourcesBlock([
      { id: 's1', title: 'Bad', url: 'javascript:void(0)' },
      { id: 's2', title: 'Good', url: 'https://ok.com' },
    ]);
    expect(block).not.toContain('javascript');
    expect(block).toContain('https://ok.com');

    expect(
      formatSourcesBlock([
        { id: 's1', title: 'Bad', url: 'javascript:void(0)' },
        { id: 's2', title: 'Also bad', url: 'ftp://x.com' },
      ])
    ).toBe('');
    expect(formatSourcesBlock([])).toBe('');
    expect(formatSourcesBlock(null)).toBe('');
  });

  it('lists only cited sources, ignoring trailing sentence punctuation', () => {
    const sources = [
      { id: 'src-1', title: 'Cited', url: 'https://cited.example/a' },
      { id: 'src-2', title: 'Unused', url: 'https://unused.example/b' },
    ];
    const cited = buildBodyWithSources('See https://cited.example/a.', sources);
    expect(cited).toContain('https://cited.example/a');
    expect(cited).not.toContain('https://unused.example/b');

    const uncited = buildBodyWithSources('Answer that cites no link.', sources);
    expect(uncited).toContain('**Retrieved sources (not cited in the answer):**');
    expect(uncited).toContain('https://cited.example/a');
    expect(uncited).toContain('https://unused.example/b');
    expect(buildBodyWithSources('Hello world', [])).toBe('Hello world');
  });

  it('normalizes sources by deduplicating ids and bounding titles', () => {
    const result = normalizeSources([
      { id: 's1', title: 'First', url: 'https://a.com' },
      { id: 's1', title: 'Second', url: 'https://b.com' },
      { id: 's2', title: 'Bad', url: 'javascript:void(0)' },
      { title: 'No URL' },
      { id: 's3', title: 'x'.repeat(300), url: 'https://c.com' },
    ]);

    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ id: 's1', title: 'First' });
    expect(result[1].title).toHaveLength(200);
    expect(normalizeSources('not-array')).toEqual([]);
  });
});

describe('final answer notices', () => {
  it('reports confirmed token exhaustion only with completion metadata', () => {
    expect(buildFinalResponseBody('Final answer', '', [], { hasReasoning: true })).toBe(
      'Final answer'
    );
    expect(
      buildFinalResponseBody('', '', [], { hasReasoning: true, exhausted: true, reason: 'length' })
    ).toBe('⚠️ No final answer. The model used its token budget thinking.');
    expect(
      buildFinalResponseBody('', '', [], { hasReasoning: true, exhausted: false, reason: 'stop' })
    ).toBe(
      '⚠️ The model returned reasoning but no final answer. Try again or choose a different model.'
    );
    expect(buildFinalResponseBody('', '', [], { hasReasoning: false, reason: 'stop' })).toBe(
      '⚠️ The model returned no final answer. Try again or choose a different model.'
    );
    expect(buildFinalResponseBody('', '', [])).toBe('');
  });

  it('persists the raw answer, not the rendered body or streamed append', () => {
    expect(
      resolveAssistantHistoryContent(
        { content: 'Raw answer' },
        'Streamed text\n\nRetrieved sources (not cited in the answer)'
      )
    ).toBe('Raw answer');
    expect(resolveAssistantHistoryContent({ content: '' }, 'Streamed text')).toBe('Streamed text');
    expect(resolveAssistantHistoryContent(null)).toBe('');
  });

  it('marks a journal-truncated recovered answer and keeps its sources', () => {
    const truncated = buildRecoveredBody({
      content: 'partial answer',
      contentTruncated: true,
      originalLength: 12_000,
      grounding: {
        enabled: true,
        attempts: 1,
        sources: [{ title: 'Example', url: 'https://example.test' }],
      },
    });
    expect(truncated).toContain('Response truncated');
    expect(truncated).toContain('this answer is partial');
    expect(truncated).toContain('https://example.test');

    expect(buildRecoveredBody({ content: 'normal complete answer' })).toBe(
      'normal complete answer'
    );
    expect(buildRecoveredBody({ contentTruncated: true, content: '' })).toContain(
      'Response truncated'
    );
  });
});

describe('tool result classification', () => {
  it('separates errors, empty searches, and successful payloads', () => {
    expect(
      classifyToolExecutionResult({
        success: true,
        result: { error: 'WEB_SEARCH_ALREADY_USED', message: 'Continue without searching again.' },
      })
    ).toMatchObject({ status: 'error', error: 'WEB_SEARCH_ALREADY_USED' });
    expect(
      classifyToolExecutionResult({
        success: true,
        result: { error: 'WEB_SEARCH_NO_RESULTS', message: 'No usable sources.' },
      })
    ).toMatchObject({ status: 'no_results' });
    expect(
      classifyToolExecutionResult({
        success: true,
        result: { query: 'weather', sources: [{ id: 'src-1' }] },
      }).status
    ).toBe('success');
  });

  it('classifies nested page-tool errors and domain outcomes once', () => {
    expect(
      classifyToolExecutionResult({
        success: true,
        result: { error: 'PAGE_STATE_STALE', message: 'Inspect the page again.' },
      })
    ).toMatchObject({ status: 'error', error: 'PAGE_STATE_STALE', executionFailed: true });

    expect(
      classifyToolExecutionResult({
        success: true,
        result: { error: 'PAGE_ACTION_TAB_GONE', handled: true, scope: 'tab' },
      })
    ).toMatchObject({ status: 'error', executionFailed: false, handledTabFailure: true });

    expect(
      classifyToolExecutionResult({
        success: true,
        result: {
          error: 'PAGE_ACTION_DENIED',
          actionReceipt: { disposition: 'not_delivered' },
        },
      })
    ).toMatchObject({ status: 'error', executionFailed: true, actOutcomeNotFailure: true });
  });
});
