import { expect, it } from 'vitest';
import {
  parseSkillMarkdown,
  validateMetadata,
  generateSkillMarkdown,
  convertInstructionsToSkills,
  MAX_SKILL_MARKDOWN_CHARS,
} from '../src/utils/skillParser.js';
import { parseFrontmatter } from '../src/utils/skillFrontmatter.js';
import { same } from './helpers/assertions.js';
const skillMarkdown = [
  '---',
  'name: humanizer',
  'description: Makes text sound more natural',
  '---',
  '# Instructions',
  'Rewrite the text.',
].join('\n');
it('parses a valid frontmatter skill', () => {
  const result = parseSkillMarkdown(skillMarkdown);
  expect(result).toMatchObject({ valid: true });
  expect(result.metadata).toMatchObject({
    name: 'humanizer',
    description: 'Makes text sound more natural',
  });
  expect(result.instructions).toContain('# Instructions');
});
it.each([
  ['', /Empty or invalid/],
  [null, /Empty or invalid/],
  ['Just some instructions with no frontmatter.', /requires YAML frontmatter/],
  [['---', 'name: test', 'description: test'].join('\n'), /missing closing/],
  [['---', 'name: Humanizer', 'description: Makes text natural', '---'].join('\n'), /lowercase/],
  [['---', 'name: -bad', 'description: test', '---'].join('\n'), /hyphen/],
  ['x'.repeat(MAX_SKILL_MARKDOWN_CHARS + 1), /exceeds/],
])('rejects invalid input #%#', (input, error) => {
  const result = parseSkillMarkdown(input);
  expect(result.valid).toBe(false);
  expect(result.error).toMatch(error);
});
it('parses key-values, inline arrays, and nested metadata', () => {
  expect(parseFrontmatter('name: test\ndescription: a test skill')).toMatchObject({
    name: 'test',
    description: 'a test skill',
  });
  same(parseFrontmatter('tags: [coding, python, test]').tags, ['coding', 'python', 'test']);
  expect(
    parseFrontmatter(['metadata:', "  tags: 'coding, python'", "  version: '1.0.0'"].join('\n'))
      .metadata
  ).toEqual({ tags: 'coding, python', version: '1.0.0' });
});
it('rejects unexpected indentation', () => {
  expect(() => parseFrontmatter('name: test\n  bad: indent')).toThrow(/unexpected indentation/);
});
it('requires a name and description', () => {
  expect(validateMetadata({ description: 'test' })).toMatchObject({ valid: false });
  expect(validateMetadata({ name: 'test' }).error).toMatch(/description/);
  expect(validateMetadata({ name: 'my-skill', description: 'A valid skill' })).toMatchObject({
    valid: true,
  });
});
it.each([
  [{ name: 'a'.repeat(65), description: 'test' }, /64 characters/],
  [{ name: 'my--skill', description: 'test' }, /consecutive hyphens/],
  [{ name: 'test', description: 'test', 'user-invocable': 'not-a-boolean' }, /boolean/],
  [{ name: 'test', description: 'test', 'command-dispatch': 'invalid' }, /must be one of/],
])('rejects invalid metadata #%#', (metadata, error) => {
  const result = validateMetadata(metadata);
  expect(result.valid).toBe(false);
  expect(result.error).toMatch(error);
});
it('requires the directory name to match the skill name', () => {
  expect(
    validateMetadata(
      { name: 'humanizer', description: 'test' },
      { expectedDirectoryName: 'humanizer' }
    ).valid
  ).toBe(true);
  expect(
    validateMetadata(
      { name: 'humanizer', description: 'test' },
      { expectedDirectoryName: 'wrong-name' }
    ).error
  ).toMatch(/must match directory/);
});
it('generates frontmatter with optional license and metadata', () => {
  const minimal = generateSkillMarkdown({
    name: 'test-skill',
    description: 'A test skill',
    instructions: 'Do the thing.',
  });
  expect(minimal).toMatch(/^---\n/);
  expect(minimal).toContain('name: "test-skill"');
  expect(minimal).toContain('description: "A test skill"');
  expect(minimal).toContain('Do the thing.');
  const full = generateSkillMarkdown({
    name: 'test',
    description: 'test',
    instructions: '',
    options: { license: 'MIT', metadata: { tags: 'coding', version: '1.0.0' } },
  });
  expect(full).toContain('license: "MIT"');
  for (const expected3 of ['metadata:', 'tags:']) expect(full).toContain(expected3);
});
it('converts instructions to round-trippable SKILL.md entries with deduplication and pin metadata', () => {
  const instructions = [
    {
      id: 'i1',
      name: 'Code Review',
      content: 'Review diffs carefully.\nCheck edge cases.',
      tags: ['dev', 'review'],
      modalities: ['text'],
      tool_choice: 'auto',
    },
    {
      id: 'i2',
      name: 'Code Review',
      content: 'Alternate review prompt.',
      tags: ['qa'],
      tool_choice: ['web_search'],
    },
    {
      id: 'i3',
      name: 'My Skill',
      content: 'Avoid hyphen-collapsed collision.',
    },
    {
      id: 'i4',
      name: '!!!',
      content: 'Punctuation name falls back safely.',
    },
    { id: 'bad-empty-content', name: 'Empty', content: '   ' },
    { id: 'bad-empty-name', name: '', content: 'Orphan content' },
    { id: 'bad-oversized', name: 'Huge', content: 'x'.repeat(MAX_SKILL_MARKDOWN_CHARS + 1) },
    null,
  ];
  const existingSkills = [{ name: 'myskill' }, { name: 'code-review-2' }];
  const result = convertInstructionsToSkills(instructions, ['i2', 'i1'], existingSkills);
  expect(result.converted.map((entry) => entry.name)).toEqual([
    'code-review',
    'code-review-3',
    'my-skill-2',
    'instruction-i4',
  ]);
  expect(result.skipped.map((entry) => entry.id)).toEqual([
    'bad-empty-content',
    'bad-empty-name',
    'bad-oversized',
    null,
  ]);
  for (const entry of result.converted) {
    const reparsed = parseSkillMarkdown(entry.skillMd);
    expect(reparsed.valid).toBe(true);
    expect(reparsed.metadata.name).toBe(entry.name);
    expect(reparsed.metadata.metadata.source).toBe('instruction');
  }
  expect(result.converted[0].pinned).toBe(true);
  expect(result.converted[0].metadata.metadata).toMatchObject({
    source: 'instruction',
    instructionId: 'i1',
    pinned: 'true',
    pinnedOrder: '1',
    tags: ['dev', 'review'],
    modalities: ['text'],
    toolChoice: 'auto',
  });
  expect(result.converted[1].metadata.metadata).toMatchObject({
    pinned: 'true',
    pinnedOrder: '0',
    toolChoice: ['web_search'],
  });
  expect(result.converted[2].pinned).toBe(false);
  expect(result.converted[2].metadata.metadata.pinned).toBeUndefined();
});
