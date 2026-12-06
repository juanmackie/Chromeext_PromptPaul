/**
 * @fileoverview SKILL.md frontmatter parsing, metadata validation, generation.
 * @module skillParser.test
 */

import { describe, expect, it } from 'vitest';
import {
  parseSkillMarkdown,
  parseFrontmatter,
  validateMetadata,
  generateSkillMarkdown,
  MAX_SKILL_MARKDOWN_CHARS,
} from '../src/utils/skillParser.js';

const skillMarkdown = [
  '---',
  'name: humanizer',
  'description: Makes text sound more natural',
  '---',
  '# Instructions',
  'Rewrite the text.',
].join('\n');

describe('parseSkillMarkdown', () => {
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
});

describe('parseFrontmatter', () => {
  it('parses key-values, inline arrays, and nested metadata', () => {
    expect(parseFrontmatter('name: test\ndescription: a test skill')).toMatchObject({
      name: 'test',
      description: 'a test skill',
    });
    expect(parseFrontmatter('tags: [coding, python, test]').tags).toEqual([
      'coding',
      'python',
      'test',
    ]);
    expect(
      parseFrontmatter(['metadata:', "  tags: 'coding, python'", "  version: '1.0.0'"].join('\n'))
        .metadata
    ).toEqual({ tags: 'coding, python', version: '1.0.0' });
  });

  it('rejects unexpected indentation', () => {
    expect(() => parseFrontmatter('name: test\n  bad: indent')).toThrow(/unexpected indentation/);
  });
});

describe('validateMetadata', () => {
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
});

describe('generateSkillMarkdown', () => {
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
    expect(full).toContain('metadata:');
    expect(full).toContain('tags:');
  });
});
