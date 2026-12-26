import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getInstructionSearchTerms,
  matchesInstructionSearch,
  normalizeInstructionRecord,
  normalizeInstructionTags,
} from '../src/options/OptionsInstructions.js';
import {
  MAX_INSTRUCTION_CONTENT_CHARS,
  MAX_INSTRUCTION_NAME_CHARS,
  MAX_IMPORTED_RECORDS,
} from '../src/options/OptionsLimits.js';
import { normalizeToolsForImport } from '../src/options/OptionsTools.js';
import {
  extractSiteKey,
  getAllSuggestions,
  getSuggestionsForSite,
} from '../src/utils/suggestionStorage.js';
it('normalizes tags, removes case-insensitive duplicates, and enforces bounds', () => {
  expect(normalizeInstructionTags('  Research   Notes, research notes; Planning ')).toEqual([
    'Research Notes',
    'Planning',
  ]);
  expect(
    normalizeInstructionTags(Array.from({ length: 14 }, (_, index) => `tag-${index}`))
  ).toHaveLength(12);
  expect(normalizeInstructionTags(['x'.repeat(55)])[0]).toHaveLength(40);
});
it('rejects empty or over-limit records and assigns stable normalized fields', () => {
  expect(normalizeInstructionRecord({ name: 'Missing content' })).toBeNull();
  expect(
    normalizeInstructionRecord({ name: 'x'.repeat(MAX_INSTRUCTION_NAME_CHARS + 1), content: 'b' })
  ).toBeNull();
  expect(
    normalizeInstructionRecord({
      name: 'Valid',
      content: 'x'.repeat(MAX_INSTRUCTION_CONTENT_CHARS + 1),
    })
  ).toBeNull();
  const record = normalizeInstructionRecord({
    id: ' My Instruction! ',
    name: '  A useful title  ',
    content: '  Keep this context bounded.  ',
    tags: 'Research, Planning',
    tool_choice: ['auto', '  '],
    modalities: ['text', 'unknown', 'image', 'text'],
    createdAt: '2026-01-02T03:04:05.000Z',
  });
  expect(record).toMatchObject({
    id: 'my-instruction',
    name: 'A useful title',
    content: 'Keep this context bounded.',
    tags: ['Research', 'Planning'],
    tool_choice: ['auto'],
    modalities: ['text', 'image'],
    lastUpdated: '2026-01-02T03:04:05.000Z',
  });
  expect(
    normalizeInstructionRecord({ name: 'Title', content: 'Body', createdAt: record.createdAt }).id
  ).toMatch(/^inst_[a-z0-9]+$/);
});
it('requires every normalized search term to match across instruction fields', () => {
  const instruction = {
    name: 'Team report',
    content: 'Summarize the weekly progress',
    tool_choice: 'auto',
    tags: ['planning', 'work'],
  };
  const terms = getInstructionSearchTerms('  TEAM   AUTO  ');
  expect([terms, matchesInstructionSearch(instruction, terms)]).toEqual([['team', 'auto'], true]);
  expect(matchesInstructionSearch(instruction, ['team', 'missing'])).toBe(false);
  expect(matchesInstructionSearch(instruction, [])).toBe(true);
});
it('keeps valid tools and counts invalid or reserved entries for the user notice', () => {
  expect(
    normalizeToolsForImport([
      {
        id: 'tool-1',
        name: 'lookup_weather',
        description: 'Look up current weather.',
        parameters: { type: 'object', properties: {} },
        endpointUrl: 'https://api.example.test/weather',
        httpMethod: 'POST',
      },
      { name: 'web_search', description: 'Reserved tool name' },
      { name: 'missing-description' },
    ])
  ).toEqual({
    valid: true,
    tools: [
      {
        id: 'tool-1',
        name: 'lookup_weather',
        description: 'Look up current weather.',
        parameters: '{"type":"object","properties":{}}',
        endpointUrl: 'https://api.example.test/weather',
        httpMethod: 'POST',
      },
    ],
    skippedCount: 2,
  });
});
it('rejects malformed and over-limit imports before merging them', () => {
  expect(normalizeToolsForImport(null)).toEqual({ valid: false, reason: 'format' });
  expect(normalizeToolsForImport(Array.from({ length: MAX_IMPORTED_RECORDS + 1 }))).toEqual({
    valid: false,
    reason: 'too_many',
  });
});
describe('site suggestions', () => {
  const store = {};
  const chromeMock = {
    storage: {
      local: {
        async get(key) {
          if (typeof key === 'string') return { [key]: store[key] };
          const out = {};
          for (const k of key) out[k] = store[k];
          return out;
        },
        async set(values) {
          Object.assign(store, values);
        },
      },
    },
  };
  beforeEach(() => {
    for (const key of Object.keys(store)) delete store[key];
    globalThis.chrome = chromeMock;
  });
  afterEach(() => {
    delete globalThis.chrome;
  });
  it('canonicalizes full URLs and bare hostnames into one site key', () => {
    expect(extractSiteKey('https://www.Example.com/path?q=1')).toBe('example.com');
    expect(extractSiteKey('example.com')).toBe('example.com');
    expect(extractSiteKey('  sub.example.org  ')).toBe('sub.example.org');
    expect([extractSiteKey(''), extractSiteKey('   ')]).toEqual([null, null]);
  });
  it('reads, canonicalizes, dedupes, and filters stored suggestions', async () => {
    store.customSiteSuggestions = [
      {
        id: 'full-url',
        siteKey: 'https://www.Example.com/path?q=1',
        siteLabel: 'Example',
        command: '/go',
        prompt: 'Do the thing',
        createdAt: 2,
      },
      {
        id: 'duplicate',
        siteKey: 'example.com',
        siteLabel: 'Example',
        command: '/go',
        prompt: 'Do the thing',
        createdAt: 1,
      },
      {
        id: 'second',
        siteKey: 'example.com',
        siteLabel: 'Example',
        command: '/other',
        prompt: 'A different prompt',
        createdAt: 3,
      },
      {
        id: 'invalid',
        siteKey: 'example.com',
        siteLabel: 'Example',
        command: '',
        prompt: 'Missing command',
        createdAt: 4,
      },
    ];
    const reloaded = await getAllSuggestions();
    expect(reloaded.map((suggestion) => suggestion.id)).toEqual(['second', 'full-url']);
    expect(reloaded.map((suggestion) => suggestion.siteKey)).toEqual([
      'example.com',
      'example.com',
    ]);
    expect((await getSuggestionsForSite('example.com')).map((s) => s.prompt)).toEqual([
      'A different prompt',
      'Do the thing',
    ]);
    expect(await getSuggestionsForSite('')).toEqual([]);
  });
});
