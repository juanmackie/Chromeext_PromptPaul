/**
 * @fileoverview Saving a finished workflow as a skill: bounded draft,
 * honest permission preview, and canonical SKILL.md generation with no
 * captured private context.
 * @module chatWorkflowSkills.test
 */

import { describe, expect, it } from 'vitest';
import {
  buildWorkflowSkillDraft,
  buildWorkflowSkillMarkdown,
  formatPermissionPreview,
  normalizeWorkflowTools,
  suggestWorkflowSkillName,
  validateWorkflowSkillDraft,
} from '../src/chat/ChatWorkflowSkills.js';

describe('suggestWorkflowSkillName', () => {
  it('makes a valid lowercase slug from the instruction', () => {
    expect(suggestWorkflowSkillName('Archive the failed builds!')).toBe(
      'archive-the-failed-builds'
    );
    expect(suggestWorkflowSkillName('  ')).toBe('saved-workflow');
    expect(suggestWorkflowSkillName('ééé')).toBe('saved-workflow');
    expect(suggestWorkflowSkillName('a'.repeat(200)).length).toBeLessThanOrEqual(64);
  });
});

describe('normalizeWorkflowTools', () => {
  it('keeps unique valid names in first-use order and caps the list', () => {
    expect(
      normalizeWorkflowTools(['page_click', 'page_click', 'bad name', '', 'read_url', null])
    ).toEqual(['page_click', 'read_url']);
    const many = Array.from({ length: 30 }, (_, index) => `tool_${index}`);
    expect(normalizeWorkflowTools(many)).toHaveLength(20);
    expect(normalizeWorkflowTools('page_click')).toEqual([]);
  });
});

describe('buildWorkflowSkillDraft', () => {
  it('captures only the instruction and tool names', () => {
    const draft = buildWorkflowSkillDraft({
      instruction: 'Archive failed builds and summarize them.',
      toolsUsed: ['page_get_state', 'page_click'],
      context: { type: 'page_content', text: 'PRIVATE PAGE TEXT' },
      apiKey: 'sk-secret-value',
      approvals: ['page_click'],
    });
    expect(draft).toEqual({
      name: 'archive-failed-builds-and-summarize-them',
      description: 'Archive failed builds and summarize them.',
      instructions: 'Archive failed builds and summarize them.',
      tools: ['page_get_state', 'page_click'],
    });
    expect(JSON.stringify(draft)).not.toContain('PRIVATE PAGE TEXT');
    expect(JSON.stringify(draft)).not.toContain('sk-secret-value');
  });

  it('bounds the instruction and honours explicit name and description', () => {
    const draft = buildWorkflowSkillDraft({
      instruction: 'x'.repeat(25_000),
      name: 'my-skill',
      description: 'Does one thing.',
    });
    expect(draft.instructions).toHaveLength(20_000);
    expect(draft.name).toBe('my-skill');
    expect(draft.description).toBe('Does one thing.');
  });
});

describe('formatPermissionPreview', () => {
  it('lists used tools and states what is not granted or captured', () => {
    const preview = formatPermissionPreview({ toolsUsed: ['page_click', 'read_url'] });
    expect(preview).toContain('page_click, read_url');
    expect(preview).toContain('grants no approvals');
    expect(preview).toContain('no page content');
    expect(preview).toContain('high-risk action always asks');
    expect(formatPermissionPreview({}).length).toBeGreaterThan(0);
  });
});

describe('validateWorkflowSkillDraft and markdown', () => {
  const draft = {
    name: 'archive-builds',
    description: 'Archives failed builds.',
    instructions: 'Archive failed builds and summarize them.',
    tools: ['page_click'],
  };

  it('requires every editable field', () => {
    expect(validateWorkflowSkillDraft({ ...draft, name: '' }).valid).toBe(false);
    expect(validateWorkflowSkillDraft({ ...draft, description: '' }).valid).toBe(false);
    expect(validateWorkflowSkillDraft({ ...draft, instructions: '  ' }).valid).toBe(false);
    expect(validateWorkflowSkillDraft({ ...draft, instructions: 'x'.repeat(20_001) }).valid).toBe(
      false
    );
    expect(validateWorkflowSkillDraft({ ...draft, name: 'Bad Name' }).valid).toBe(false);
    expect(validateWorkflowSkillDraft(draft).valid).toBe(true);
  });

  it('generates a canonical SKILL.md that parses back without private data', () => {
    const built = buildWorkflowSkillMarkdown(draft);
    expect(built.valid).toBe(true);
    expect(built.name).toBe('archive-builds');
    expect(built.skillMd).toContain('name: "archive-builds"');
    expect(built.skillMd).toContain('allowed-tools');
    expect(built.skillMd).toContain('Archive failed builds and summarize them.');
    expect(built.skillMd).not.toMatch(/https?:\/\//);
  });

  it('returns the validation error instead of writing a malformed skill', () => {
    const built = buildWorkflowSkillMarkdown({ ...draft, name: 'Bad Name' });
    expect(built).toEqual({ valid: false, error: expect.any(String) });
    expect(built.skillMd).toBeUndefined();
  });
});
