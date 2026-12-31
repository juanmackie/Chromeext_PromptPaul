import { describe, expect, it } from 'vitest';
import {
  parseCommand,
  detectSkillIntent,
  resolveSkillName,
  formatSkillsList,
  buildSlashCandidates,
  filterSlashCandidates,
} from '../src/chat/ChatSkills.js';
import { normalizeSkillName } from '../src/utils/skillParser.js';
function referenceLevenshtein(a, b) {
  const an = a.length;
  const bn = b.length;
  const matrix = [];
  for (let i = 0; i <= bn; i++) matrix[i] = [i];
  for (let j = 0; j <= an; j++) matrix[0][j] = j;
  for (let i = 1; i <= bn; i++) {
    for (let j = 1; j <= an; j++)
      matrix[i][j] =
        a[j - 1] === b[i - 1]
          ? matrix[i - 1][j - 1]
          : 1 + Math.min(matrix[i - 1][j], matrix[i][j - 1], matrix[i - 1][j - 1]);
  }
  return matrix[bn][an];
}
const referenceFlatten = (name) => name.replace(/-/g, '');
function referenceFindExactSkillMatches(query, availableSkills) {
  const q = normalizeSkillName(query);
  const qFlat = referenceFlatten(q);
  return availableSkills.filter((s) => {
    const sn = normalizeSkillName(s.name);
    return sn === q || referenceFlatten(sn) === qFlat;
  });
}
function referenceResolveSkillName(query, availableSkills) {
  if (!query || !availableSkills || availableSkills.length === 0) return null;
  const q = normalizeSkillName(query);
  const qFlat = referenceFlatten(q);
  const exactMatches = referenceFindExactSkillMatches(query, availableSkills);
  if (exactMatches.length > 1) return null;
  if (exactMatches.length === 1) return exactMatches[0];
  const threshold = q.length >= 6 ? 2 : 1;
  let best = null;
  let bestDist = Infinity;
  let tied = false;
  for (const s of availableSkills) {
    const sn = normalizeSkillName(s.name);
    const snFlat = referenceFlatten(sn);
    let dist = referenceLevenshtein(q, sn);
    if (snFlat !== sn) dist = Math.min(dist, referenceLevenshtein(qFlat, snFlat));
    if (dist > threshold) continue;
    if (dist < bestDist) {
      bestDist = dist;
      best = s;
      tied = false;
    } else if (dist === bestDist && s !== best) tied = true;
  }
  return tied ? null : best;
}
const mockSkills = [
  { name: 'humanizer', description: 'Makes text natural', userInvocable: true },
  { name: 'summarizer', description: 'Summarizes text', userInvocable: true },
  { name: 'weather-guide', description: 'Weather info', userInvocable: false },
];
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
  expect(resolveSkillName('humanizer', [{ name: 'human-izer' }])).toEqual({ name: 'human-izer' });
});
describe('resolveSkillName parity with the full-matrix reference', () => {
  const paritySkills = [
    { name: 'humanizer', tag: 'humanizer' },
    { name: 'summarizer', tag: 'summarizer' },
    { name: 'summarized', tag: 'summarized' },
    { name: 'café-skill', tag: 'cafe' },
    { name: 'naïve', tag: 'naive' },
    { name: '中文技能', tag: 'cjk-a' },
    { name: '日本語', tag: 'cjk-b' },
    { name: '---', tag: 'hyphens' },
    { name: '!!!', tag: 'punctuation' },
    { name: 'a', tag: 'len-1' },
    { name: 'ab', tag: 'len-2' },
    { name: 'abcde', tag: 'len-5' },
    { name: 'abcdef', tag: 'len-6' },
    { name: 'abcdeg', tag: 'len-6-tie' },
  ];
  const parityQueries = [
    null,
    undefined,
    '',
    '   ',
    'humanizer',
    'HUMANIZER',
    'human-izer',
    'humanizr',
    'humaniser',
    'humanizer-x',
    'summarize',
    'summarise',
    'café-skill',
    'CAFE-SKILL',
    'caf-skil',
    'naive',
    'naïve',
    '中文技能',
    '日本',
    '!!!',
    '---',
    'abcd',
    'abcdf',
    'abcde',
    'abcdeh',
    'abcdef',
    'abcdfg',
    'ab',
    'abc',
    'a',
    'zzzzzz',
  ];
  it('matches every query on fixed names, length boundaries, ties, unicode, CJK, and punctuation', () => {
    for (const query of parityQueries)
      expect(resolveSkillName(query, paritySkills)).toBe(
        referenceResolveSkillName(query, paritySkills)
      );
  });
  it('returns null for missing catalogs and duplicate exact identities like the reference', () => {
    for (const query of parityQueries)
      expect(resolveSkillName(query, [])).toBe(referenceResolveSkillName(query, []));
    expect(resolveSkillName('humanizer', null)).toBe(referenceResolveSkillName('humanizer', null));
    const duplicates = [{ name: 'humanizer' }, { name: 'human-izer' }];
    expect(resolveSkillName('humanizer', duplicates)).toBe(
      referenceResolveSkillName('humanizer', duplicates)
    );
    const shared = { name: 'humanizer' };
    const repeated = [shared, shared];
    expect(resolveSkillName('humanizer', repeated)).toBe(
      referenceResolveSkillName('humanizer', repeated)
    );
  });
  it('matches a 500-skill catalog across exact, near-match, and non-match queries', () => {
    const catalog = Array.from({ length: 500 }, (_, i) => ({ name: `skill-${i}-automation` }));
    let seed = 20260317;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x80000000;
    };
    const queries = [
      'skill-0-automation',
      'SKILL-250-AUTOMATION',
      'skill250automation',
      'skill-12-automatio',
      'skill-499-automationx',
      'zzzzzzzz',
      'skill-500-automation',
      'skill-',
    ];
    for (let i = 0; i < 100; i++) {
      const index = Math.floor(next() * 510);
      const suffix = ['', 'x', 'xy', 'xyz'][Math.floor(next() * 4)];
      queries.push(`skill-${index}-automatio${suffix}`);
    }
    for (const query of queries)
      expect(resolveSkillName(query, catalog)).toBe(referenceResolveSkillName(query, catalog));
  });
});
describe('skill catalog cache invalidation', () => {
  it('returns objects from a cloned catalog with the same names', () => {
    const first = [{ name: 'humanizer' }, { name: 'summarizer' }];
    const second = first.map((skill) => ({ ...skill }));
    expect(resolveSkillName('humanizr', first)).toBe(first[0]);
    expect(resolveSkillName('humanizr', second)).toBe(second[0]);
    expect(resolveSkillName('humanizr', second)).not.toBe(first[0]);
  });
  it('invalidates when names change in place, are added, or the list is replaced', () => {
    const skills = [{ name: 'alpha' }];
    expect(resolveSkillName('alpha', skills)).toBe(skills[0]);
    skills[0].name = 'beta';
    expect(resolveSkillName('alpha', skills)).toBeNull();
    expect(resolveSkillName('beta', skills)).toBe(skills[0]);
    const added = { name: 'alpha' };
    skills.push(added);
    expect(resolveSkillName('alpha', skills)).toBe(added);
    const replaced = [{ name: 'gamma' }];
    expect(resolveSkillName('alpha', replaced)).toBeNull();
    expect(resolveSkillName('gamma', replaced)).toBe(replaced[0]);
    expect(resolveSkillName('beta', replaced)).toBeNull();
  });
  it('reads invocability from the current skill object instead of cached metadata', () => {
    const skills = [{ name: 'humanizer', userInvocable: false }];
    expect(parseCommand('/humanizer', skills).type).toBeNull();
    skills[0].userInvocable = true;
    expect(parseCommand('/humanizer', skills)).toMatchObject({
      type: 'skill',
      skillName: 'humanizer',
    });
  });
});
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
  for (const candidate of ['Available skills', 'humanizer']) expect(result).toContain(candidate);
  for (const expected2 of ['Commands', '/humanizer']) expect(result).toContain(expected2);
});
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
