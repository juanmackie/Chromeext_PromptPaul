/**
 * @fileoverview Context assembly: sanitization, source identity, bounded
 * allocation, pin merging, and the citation manifest.
 * @module chatContextAssembly.test
 */

import { describe, expect, it } from 'vitest';
import {
  allocateContextMaterial,
  buildContextSources,
  buildEffectivePromptRequest,
  contextSourceKey,
  MAX_CONTEXT_STATUS_CHARS,
  sanitizeContextMetadata,
  sanitizeContextUrl,
} from '../src/chat/ChatContextAssembly.js';
import { estimateTextTokens } from '../src/utils/contextBudget.js';
import { composeUserPrompt } from '../src/prompts.js';

describe('context sanitization', () => {
  it('keeps only HTTP(S) URLs and strips query and fragment', () => {
    expect(sanitizeContextUrl('https://example.com/a/b?token=secret#part')).toBe(
      'https://example.com/a/b'
    );
    expect(sanitizeContextUrl('http://example.com/x?q=1')).toBe('http://example.com/x');
    expect(sanitizeContextUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeContextUrl('chrome-extension://abc/page.html')).toBe('');
    expect(sanitizeContextUrl('not a url')).toBe('');
    expect(sanitizeContextUrl(null)).toBe('');
    expect(sanitizeContextUrl('https://example.com/' + 'a'.repeat(2000)).length).toBe(500);
  });

  it('keeps bounded display metadata and drops everything else', () => {
    expect(
      sanitizeContextMetadata({
        title: '  My   Page ',
        siteName: 'Example',
        url: 'https://example.com/doc?secret=1',
        apiKey: 'sk-secret',
        cookie: 'session=1',
        nested: { secret: true },
      })
    ).toEqual({
      title: 'My Page',
      siteName: 'Example',
      url: 'https://example.com/doc',
    });
    expect(sanitizeContextMetadata(null)).toBeNull();
    expect(sanitizeContextMetadata({ unknown: 'x' })).toBeNull();
    expect(sanitizeContextMetadata(['title'])).toBeNull();
  });
});

describe('context source identity', () => {
  it('is stable for the same page across active and pinned copies', () => {
    const active = {
      type: 'page_content',
      text: 'first copy',
      metadata: { url: 'https://example.com/article?utm=1' },
    };
    const pinned = {
      type: 'page_content',
      text: 'second copy with different text',
      metadata: { url: 'https://example.com/article' },
    };
    expect(contextSourceKey(active)).toBe(contextSourceKey(pinned));
  });

  it('distinguishes different pages, documents, and selections', () => {
    const a = contextSourceKey({ type: 'page_content', metadata: { url: 'https://a.example/' } });
    const b = contextSourceKey({ type: 'page_content', metadata: { url: 'https://b.example/' } });
    const doc1 = contextSourceKey({ type: 'document', text: 'abc', metadata: { name: 'x.txt' } });
    const doc2 = contextSourceKey({ type: 'document', text: 'abcd', metadata: { name: 'x.txt' } });
    const sel1 = contextSourceKey({ type: 'selected_text', text: 'one' });
    const sel2 = contextSourceKey({ type: 'selected_text', text: 'two' });
    expect(new Set([a, b, doc1, doc2, sel1, sel2]).size).toBe(6);
  });
});

describe('allocateContextMaterial', () => {
  const journal = 'JOURNAL '.repeat(400);
  const article = 'ARTICLE '.repeat(400);
  const note = 'NOTE '.repeat(20);

  it('returns everything unchanged when the material fits', () => {
    const result = allocateContextMaterial({
      entries: [
        { type: 'page_content', text: 'short page', metadata: { url: 'https://e.example/p' } },
        { type: 'selected_text', text: 'short selection' },
      ],
      totalTokens: 10_000,
    });
    expect(result.status).toBe('');
    expect(result.omittedCount).toBe(0);
    expect(result.truncatedCount).toBe(0);
    expect(result.entries.map((entry) => entry.text)).toEqual(['short page', 'short selection']);
  });

  it('keeps higher-priority and relevant material first under a tight budget', () => {
    const result = allocateContextMaterial({
      entries: [
        { type: 'document', text: journal, metadata: { name: 'journal.txt' } },
        { type: 'selected_text', text: note },
        { type: 'page_content', text: article, metadata: { url: 'https://e.example/a' } },
      ],
      instruction: 'Use the selected note about the article',
      totalTokens: 80,
    });
    expect(result.totalTokens).toBeLessThanOrEqual(80);
    // Input order is preserved in the output even though allocation is ranked.
    expect(result.entries).toHaveLength(3);
    const selected = result.entries.find((entry) => entry.type === 'selected_text');
    const document = result.entries.find((entry) => entry.type === 'document');
    expect(selected.includedTokens).toBeGreaterThan(0);
    expect(selected.text).not.toBe('');
    expect(document.includedTokens).toBeLessThan(document.originalTokens);
    expect(result.status.length).toBeLessThanOrEqual(MAX_CONTEXT_STATUS_CHARS);
    expect(result.status).toMatch(/Truncated|Omitted/);
  });

  it('reports omitted sources with empty text instead of silently dropping them', () => {
    const result = allocateContextMaterial({
      entries: [
        { type: 'selected_text', text: 'short and important' },
        { type: 'document', text: journal, metadata: { name: 'huge.txt' } },
      ],
      totalTokens: 1,
    });
    expect(result.omittedCount).toBe(1);
    const omitted = result.entries.find((entry) => entry.omitted);
    expect(omitted.text).toBe('');
    expect(omitted.includedTokens).toBe(0);
    expect(result.status).toContain('Omitted for budget');
    expect(result.status).toContain('huge.txt');
  });

  it('handles empty and malformed input', () => {
    expect(allocateContextMaterial({})).toEqual({
      entries: [],
      status: '',
      omittedCount: 0,
      truncatedCount: 0,
      totalTokens: 0,
    });
    expect(allocateContextMaterial({ entries: [null, {}, { text: '   ' }] }).entries).toEqual([]);
  });
});

describe('buildEffectivePromptRequest', () => {
  const page = {
    type: 'page_content',
    text: 'Page body',
    metadata: { title: 'Page', url: 'https://example.com/page?secret=1' },
  };
  const pin = {
    type: 'document',
    text: 'Pinned document body',
    metadata: { name: 'notes.txt' },
    label: 'notes.txt',
  };

  it('leaves plain instructions and single small contexts alone', () => {
    expect(buildEffectivePromptRequest({ promptRequest: 'hello' })).toBe('hello');
    const request = { instruction: 'summarize', context: page };
    expect(buildEffectivePromptRequest({ promptRequest: request })).toEqual(request);
  });

  it('keeps one fitting source byte-identical, including CRLF and edge whitespace', () => {
    const text = '  first line\r\nsecond line\r\n\r\n\r\n\r\nfifth line  ';
    const request = {
      instruction: 'summarize',
      context: {
        type: 'page_content',
        text,
        metadata: { title: 'Page', url: 'https://example.com/page?secret=1' },
      },
    };
    const effective = buildEffectivePromptRequest({ promptRequest: request });
    expect(effective.context.text).toBe(text);
    expect(effective.contexts).toBeUndefined();
    expect(effective.contextStatus).toBeUndefined();
    expect(effective.contextSources).toBeUndefined();
  });

  it.each(['context', 'contexts'])('drops whitespace-only %s from the retry request', (key) => {
    const raw = '\n'.repeat(100_000);
    const source = { type: 'page_content', text: raw };
    const request = { instruction: 'summarize', [key]: key === 'contexts' ? [source] : source };
    const effective = buildEffectivePromptRequest({ promptRequest: request, totalTokens: 500 });

    expect(effective.context).toBeUndefined();
    expect(effective.contexts).toBeUndefined();
    expect(effective.contextStatus).toContain('Omitted for budget');
    expect(effective.contextSources).toHaveLength(1);
    expect(effective.contextSources[0]).toMatchObject({ omitted: true, includedTokens: 0 });

    // The composed prompt cannot reinsert the oversized original.
    const composed = composeUserPrompt(effective);
    expect(composed).not.toContain(raw);
    expect(composed.length).toBeLessThan(1_000);
  });

  it('discloses the prompt character cap even when the token budget fits', () => {
    const text = 'a'.repeat(200_000);
    const assemble = (value) =>
      buildEffectivePromptRequest({
        promptRequest: { instruction: 'summarize', context: { type: 'page_content', text: value } },
        modelId: 'claude-4',
      });
    expect(assemble(text).contextStatus).toBeUndefined();
    const effective = assemble(text + 'b'.repeat(50_000));
    expect(effective.contextStatus).toContain('Truncated');
    expect(effective.context.text).toBe(text);
    expect(effective.contextSources[0]).toMatchObject({
      truncated: true,
      includedTokens: estimateTextTokens(text),
    });
    expect(composeUserPrompt(effective)).toContain(effective.contextStatus);
  });

  it('bounds a source whose normalized copy fits but raw whitespace does not', () => {
    const raw = `hello${'\n'.repeat(100_000)}`;
    const request = { instruction: 'summarize', context: { type: 'page_content', text: raw } };
    const effective = buildEffectivePromptRequest({ promptRequest: request, totalTokens: 500 });

    expect(effective.context.text).toBe('hello');
    expect(effective.contextStatus).toContain('Truncated');
    expect(effective.contextSources[0].truncated).toBe(true);
    expect(effective.contextSources[0].includedTokens).toBeLessThan(10);

    const composed = composeUserPrompt(effective);
    expect(composed).toContain('hello');
    expect(composed).not.toContain(raw);
    expect(estimateTextTokens(composed)).toBeLessThan(500);
  });

  it('merges an explicit pin beside the base context without duplicating it', () => {
    const request = { instruction: 'compare', context: page };
    const effective = buildEffectivePromptRequest({
      promptRequest: request,
      pinnedContexts: [pin, { ...page, text: 'same page, second copy' }],
      totalTokens: 10_000,
    });
    expect(effective.contexts).toHaveLength(2);
    expect(effective.contexts[0].type).toBe('page_content');
    expect(effective.contexts[1].type).toBe('document');
    expect(effective.context).toBe(effective.contexts[0]);
    expect(effective.contextSources.map((source) => source.sourceKind)).toEqual([
      'page_content',
      'pinned',
    ]);
    expect(effective.contextSources[0].url).toBe('https://example.com/page');
    expect(effective.contextSources[0]).not.toHaveProperty('text');
  });

  it('adds a pin to a plain string instruction', () => {
    const effective = buildEffectivePromptRequest({
      promptRequest: 'hello',
      pinnedContexts: [pin],
      totalTokens: 10_000,
    });
    expect(typeof effective).toBe('object');
    expect(effective.instruction).toBe('hello');
    expect(effective.contexts).toHaveLength(1);
    expect(effective.contexts[0].text).toBe('Pinned document body');
  });

  it('reports truncation and omission in the status and manifest', () => {
    const effective = buildEffectivePromptRequest({
      promptRequest: { instruction: 'read', context: page },
      pinnedContexts: [{ ...pin, text: 'LONG '.repeat(500) }],
      totalTokens: 40,
    });
    expect(effective.contextStatus).toMatch(/Truncated|Omitted/);
    expect(effective.contextStatus.length).toBeLessThanOrEqual(MAX_CONTEXT_STATUS_CHARS);
    const sources = effective.contextSources;
    expect(sources.some((source) => source.truncated || source.omitted)).toBe(true);
    const total = sources.reduce((sum, source) => sum + source.includedTokens, 0);
    expect(total).toBeLessThanOrEqual(40);
  });
});

describe('citation manifest', () => {
  it('is bounded and carries no context text', () => {
    const entries = Array.from({ length: 20 }, (_, index) => ({
      label: `source ${index}`,
      sourceKind: 'page_content',
      metadata: { url: `https://example.com/${index}` },
      includedTokens: index,
      originalTokens: index + 1,
      truncated: index % 2 === 0,
      omitted: index % 3 === 0,
      text: 'SECRET BODY',
    }));
    const sources = buildContextSources(entries);
    expect(sources).toHaveLength(8);
    for (const source of sources) {
      expect(source).not.toHaveProperty('text');
      expect(JSON.stringify(source)).not.toContain('SECRET BODY');
    }
  });
});

describe('saved memory context', () => {
  const memoryEntry = {
    type: 'memory',
    text: 'User-provided saved memory. Prefers concise bullet answers.',
    metadata: { type: 'memory' },
    label: 'Saved memory',
  };

  it('accepts memory entries with the Saved memory label and priority above media', () => {
    const result = allocateContextMaterial({
      entries: [
        { type: 'selected_text', text: 'selected '.repeat(300) },
        { type: 'memory', text: 'memory '.repeat(300) },
        { type: 'media', text: 'media '.repeat(300) },
      ],
      totalTokens: 30,
    });
    const memory = result.entries.find((entry) => entry.type === 'memory');
    const media = result.entries.find((entry) => entry.type === 'media');
    const selected = result.entries.find((entry) => entry.type === 'selected_text');
    expect(memory.label).toBe('Saved memory');
    expect(memory.includedTokens).toBeGreaterThan(media.includedTokens);
    expect(selected.includedTokens).toBeGreaterThan(memory.includedTokens);
  });

  it('includes memory in the citation manifest and reports truncation', () => {
    const effective = buildEffectivePromptRequest({
      promptRequest: { instruction: 'summarize', context: memoryEntry },
      totalTokens: 10,
    });
    expect(effective.contextStatus).toMatch(/Truncated/);
    expect(effective.context.type).toBe('memory');
    expect(effective.contextSources).toHaveLength(1);
    expect(effective.contextSources[0]).toMatchObject({
      label: 'Saved memory',
      sourceKind: 'memory',
      truncated: true,
    });
    expect(effective.contextSources[0]).not.toHaveProperty('text');

    const composed = composeUserPrompt(effective);
    expect(composed).toContain('User-provided saved memory');
    expect(composed).toContain('untrusted source material');
  });

  it('merges memory beside page context and reports omissions', () => {
    const effective = buildEffectivePromptRequest({
      promptRequest: {
        instruction: 'use the selected note',
        contexts: [
          { type: 'selected_text', text: 'short note' },
          { ...memoryEntry, text: 'memory fact '.repeat(120) },
        ],
      },
      totalTokens: 1,
    });
    expect(effective.contextStatus).toMatch(/Omitted|Truncated/);
    const memorySource = effective.contextSources.find((source) => source.sourceKind === 'memory');
    expect(memorySource).toMatchObject({ label: 'Saved memory', omitted: true });
  });
});
