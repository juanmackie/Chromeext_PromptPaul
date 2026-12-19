/**
 * @fileoverview Chat skill commands, intent detection, and slash candidates.
 * @module chatSkills.test
 */

import { describe, expect, it } from 'vitest';
import {
  parseCommand,
  detectSkillIntent,
  resolveSkillName,
  formatSkillsList,
  buildSlashCandidates,
  filterSlashCandidates,
} from '../src/chat/ChatSkills.js';

const mockSkills = [
  { name: 'humanizer', description: 'Makes text natural', userInvocable: true },
  { name: 'summarizer', description: 'Summarizes text', userInvocable: true },
  { name: 'weather-guide', description: 'Weather info', userInvocable: false },
];

describe('parseCommand', () => {
  it.each([
    ['hello world', { type: null, body: 'hello world' }],
    ['/skills', { type: 'skills', skillName: null }],
    [
      '/skill humanizer rewrite this',
      { type: 'skill', skillName: 'humanizer', body: 'rewrite this' },
    ],
    ['/skill humanizer', { type: 'skill', skillName: 'humanizer', body: '' }],
    [
      '/humanizer make it natural',
      { type: 'skill', skillName: 'humanizer', body: 'make it natural' },
    ],
    ['/HUMANIZER test', { type: 'skill', skillName: 'humanizer' }],
    ['/humanizr rewrite this', { type: 'skill', skillName: 'humanizer' }],
    ['/skill humaniser rewrite this', { type: 'skill', skillName: 'humanizer' }],
    ['/weather-guide check forecast', { type: null, body: '/weather-guide check forecast' }],
    ['/unknown-cmd do something', { type: null, body: '/unknown-cmd do something' }],
  ])('parses %s', (input, expected) => {
    expect(parseCommand(input, mockSkills)).toMatchObject(expected);
  });

  it('matches skill names while ignoring hyphens', () => {
    expect(
      parseCommand('/humanizer test', [
        { name: 'human-izer', description: 'test', userInvocable: true },
      ])
    ).toMatchObject({ type: 'skill', skillName: 'human-izer' });
  });
});

describe('detectSkillIntent', () => {
  it.each([
    ['use humanizer skill to rewrite', 'humanizer'],
    ['apply summarizer to this text', 'summarizer'],
    ['with humanizer to rewrite this', 'humanizer'],
    ['use /humanizer and rewrite', 'humanizer'],
    ['use /humanizr and rewrite this', 'humanizer'],
    ['please use humanizer to rewrite this', 'humanizer'],
    ['use weatherguide skill', 'weather-guide'],
    ['use humaniser skill to rewrite', 'humanizer'],
  ])('detects "%s"', (message, skillName) => {
    expect(detectSkillIntent(message, mockSkills)).toMatchObject({ skillName });
  });

  it.each([
    ['hello world', mockSkills],
    ['I like coding', mockSkills],
    ['use unknown-skill to do things', mockSkills],
    ['please use summarise to condense this', mockSkills],
    ['Turn this page into a concise research brief with next steps.', mockSkills],
    ['use humanizer', []],
    ['use humanizer', null],
  ])('ignores "%s"', (message, skills) => {
    expect(detectSkillIntent(message, skills)).toBeNull();
  });

  it('does not silently pick between two skills with the same identity', () => {
    expect(
      detectSkillIntent('please use humanizer to rewrite this', [
        { name: 'human-izer' },
        { name: 'humanizer' },
      ])
    ).toBeNull();
  });
});

describe('resolveSkillName', () => {
  it.each([
    ['humanizer', 'humanizer'],
    ['HUMANIZER', 'humanizer'],
    ['weatherguide', 'weather-guide'],
    ['humaniser', 'humanizer'],
    ['summarise', 'summarizer'],
    ['humanizr', 'humanizer'],
    ['editor', null],
    ['summer', null],
    ['', null],
  ])('resolves %s', (query, expected) => {
    expect(resolveSkillName(query, mockSkills)?.name ?? null).toBe(expected);
  });

  it('returns null without a skill list', () => {
    expect(resolveSkillName('humanizer', [])).toBeNull();
    expect(resolveSkillName('humanizer', null)).toBeNull();
  });

  it('returns null when two skills share a normalized name', () => {
    const ambiguous = [{ name: 'human-izer' }, { name: 'humanizer' }];
    expect(resolveSkillName('humanizer', ambiguous)).toBeNull();
    expect(resolveSkillName('human-izer', ambiguous)).toBeNull();
  });

  it('returns null on a fuzzy tie instead of the first candidate', () => {
    const tied = [{ name: 'summarizer' }, { name: 'summarized' }];
    expect(resolveSkillName('summarize', tied)).toBeNull();
  });

  it('does not count one skill as its own tie across hyphen variants', () => {
    expect(resolveSkillName('humanizer', [{ name: 'human-izer' }])).toEqual({
      name: 'human-izer',
    });
  });
});

describe('formatSkillsList', () => {
  it('reports an empty install and hides model-disabled skills', () => {
    expect(formatSkillsList([])).toBe('No skills installed.');

    const formatted = formatSkillsList([
      { name: 'alpha', description: 'Alpha skill', disableModelInvocation: true },
      { name: 'bravo', description: 'Bravo skill' },
    ]);
    expect(formatted).not.toContain('alpha');
    expect(formatted).toContain('bravo');
  });

  it('lists available skills and provided commands', () => {
    const result = formatSkillsList(mockSkills, [{ name: 'humanizer', description: 'Humanize' }]);
    expect(result).toContain('Available skills');
    expect(result).toContain('humanizer');
    expect(result).toContain('Commands');
    expect(result).toContain('/humanizer');
  });
});

describe('slash candidates', () => {
  it('always leads with the /skills builtin and de-duplicates it', () => {
    const result = buildSlashCandidates(mockSkills, [
      { name: 'skills', description: 'List' },
      { name: 'humanizer', description: 'Humanize' },
    ]);
    expect(result[0]).toEqual({
      name: 'skills',
      label: '/skills',
      description: 'List available skills',
      kind: 'builtin',
    });
    expect(result.filter((candidate) => candidate.name === 'skills')).toHaveLength(1);
    expect(result[1].name).toBe('humanizer');
  });

  it('falls back to user-invocable skills', () => {
    const names = buildSlashCandidates(mockSkills, [])
      .slice(1)
      .map((candidate) => candidate.name);
    expect(names).toEqual(['humanizer', 'summarizer']);
  });

  it('filters by prefix and ranks prefix matches before substrings', () => {
    const candidates = [
      { name: 'skills', label: '/skills', description: 'List', kind: 'builtin' },
      { name: 'humanizer', label: '/humanizer', description: 'Humanize', kind: 'skill' },
      { name: 'some-humility', label: '/some-humility', description: 'Other', kind: 'skill' },
      { name: 'weather-guide', label: '/weather-guide', description: 'Weather', kind: 'skill' },
    ];

    expect(filterSlashCandidates('', candidates)).toEqual(candidates);
    expect(filterSlashCandidates('HUM', candidates).map((c) => c.name)).toEqual([
      'humanizer',
      'some-humility',
    ]);
    expect(filterSlashCandidates('weatherguide', candidates).map((c) => c.name)).toEqual([
      'weather-guide',
    ]);
    expect(filterSlashCandidates('zzz', candidates)).toEqual([]);
  });
});
