import { describe, expect, it } from 'vitest';
import {
  buildWorkflowSkillDraft,
  buildWorkflowSkillMarkdown,
  containsWorkflowSecret,
  formatPermissionPreview,
  normalizeWorkflowTools,
  readWorkflowProcedure,
  redactWorkflowSensitiveText,
  replaceProcedureBlockInMarkdown,
  suggestWorkflowSkillName,
  summarizeWorkflowProcedure,
  validateWorkflowSkillDraft,
} from '../src/chat/ChatWorkflowSkills.js';
import { compileActProcedure } from '../src/act/ActProcedure.js';
import { parseSkillMarkdown } from '../src/utils/skillParser.js';
import { pageActionReceipt } from './helpers/runOrchestrator.js';
import { eq, same } from './helpers/assertions.js';
function sampleProcedure() {
  const result = compileActProcedure({
    actOutcome: { status: 'done', reason: null },
    origin: 'https://app.example.com/issues',
    now: '2026-01-02T03:04:05.000Z',
    receipts: [
      pageActionReceipt(
        'delivered_verified',
        { kind: 'executor_observation', matched: true },
        { tool: 'page_input', role: 'textbox', label: 'Filter issues', riskClass: 'low' }
      ),
      {
        tool: 'page_click',
        disposition: 'delivered_verified',
        role: 'button',
        label: 'Apply filter',
        riskClass: 'medium',
      },
    ],
  });
  if (!result.ok) throw new Error(result.reason);
  return result.procedure;
}
it('makes a valid lowercase slug from the instruction', () => {
  eq(suggestWorkflowSkillName('Archive the failed builds!'), 'archive-the-failed-builds');
  expect(suggestWorkflowSkillName('  ')).toBe('saved-workflow');
  expect(suggestWorkflowSkillName('ééé')).toBe('saved-workflow');
  expect(suggestWorkflowSkillName('a'.repeat(200)).length).toBeLessThanOrEqual(64);
});
it('keeps unique valid names in first-use order and caps the list', () => {
  expect(
    normalizeWorkflowTools(['page_click', 'page_click', 'bad name', '', 'read_url', null])
  ).toEqual(['page_click', 'read_url']);
  const many = Array.from({ length: 30 }, (_, index) => `tool_${index}`);
  expect(normalizeWorkflowTools(many)).toHaveLength(20);
  expect(normalizeWorkflowTools('page_click')).toEqual([]);
});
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
  expect([draft.name, draft.description]).toEqual(['my-skill', 'Does one thing.']);
});
it('never copies a URL or credential from the first line into generated fields', () => {
  const instruction =
    'Use sk-test-1234567890abcdef at https://example.com/private?token=abc to archive builds.';
  const draft = buildWorkflowSkillDraft({ instruction });
  expect(draft.instructions).toBe(instruction);
  for (const field of [draft.name, draft.description]) {
    expect(field).not.toContain('sk-test-1234567890abcdef');
    expect(field).not.toContain('example.com');
  }
  expect(draft.description).not.toMatch(/https?:\/\//);
});
it('refuses to save a credential pasted anywhere in the draft', () => {
  const draft = buildWorkflowSkillDraft({
    instruction: 'sk-test-1234567890abcdef archive the failed builds',
  });
  const validation = validateWorkflowSkillDraft(draft);
  expect(validation.valid).toBe(false);
  expect(validation.error).toMatch(/credential or secret/i);
  expect(buildWorkflowSkillMarkdown(draft)).toMatchObject({ valid: false });
  expect(
    validateWorkflowSkillDraft(
      buildWorkflowSkillDraft({ instruction: 'Open https://example.com and read the changelog.' })
    ).valid
  ).toBe(true);
});
it('lists used tools and states what is not granted or captured', () => {
  const preview = formatPermissionPreview({ toolsUsed: ['page_click', 'read_url'] });
  expect(preview).toContain('page_click, read_url');
  expect(preview).toContain('grants no approvals');
  expect(preview).toContain('no page content');
  expect(preview).toContain('high-risk action always asks');
  expect(formatPermissionPreview({}).length).toBeGreaterThan(0);
});
it('describes a verified fast path without exposing values', () => {
  const procedure = sampleProcedure();
  const preview = formatPermissionPreview({ toolsUsed: ['page_input'], procedure });
  expect(preview).toContain('verified fast path repeats 2 semantic steps');
  expect(preview).toContain('https://app.example.com');
  expect(preview).toContain('stores no page text or input values');
  expect(preview).not.toContain('SECRET');
});
it('detects credential shapes but not ordinary words', () => {
  expect(containsWorkflowSecret('sk-test-1234567890abcdef')).toBe(true);
  expect(containsWorkflowSecret('Authorization: Bearer abcdef0123456789')).toBe(true);
  expect(containsWorkflowSecret('api_key = fixture-not-a-real-key')).toBe(true);
  expect(containsWorkflowSecret('Fill the password field and submit.')).toBe(false);
  expect(containsWorkflowSecret('Archive the failed builds.')).toBe(false);
});
it('redacts URLs and credentials from generated text', () => {
  const redacted = redactWorkflowSensitiveText(
    'sk-test-1234567890abcdef see https://example.com/x?token=1 and password: hunter2'
  );
  expect(redacted).not.toContain('sk-test-1234567890abcdef');
  for (const expected7 of ['example.com', 'hunter2']) expect(redacted).not.toContain(expected7);
  expect(redacted).toContain('[link]');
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
    eq(validateWorkflowSkillDraft({ ...draft, instructions: 'x'.repeat(20_001) }).valid, false);
    expect(validateWorkflowSkillDraft({ ...draft, name: 'Bad Name' }).valid).toBe(false);
    expect(validateWorkflowSkillDraft(draft).valid).toBe(true);
  });
  it('generates a canonical SKILL.md that parses back without private data', () => {
    const built = buildWorkflowSkillMarkdown(draft);
    expect([built.valid, built.name]).toEqual([true, 'archive-builds']);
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
  it('embeds a verified procedure and reads it back from the saved skill', () => {
    const procedure = sampleProcedure();
    const built = buildWorkflowSkillMarkdown(draft, { procedure });
    expect(built.valid).toBe(true);
    expect(built.skillMd).toContain('```promptpaul-procedure');
    expect(built.skillMd).not.toContain('Apply filter value');
    same(readWorkflowProcedure(parseSkillMarkdown(built.skillMd).instructions), procedure);
    expect(summarizeWorkflowProcedure(procedure)).toMatchObject({
      origin: 'https://app.example.com',
      stepCount: 2,
    });
  });
  it('replaces only the fenced procedure block inside an existing SKILL.md', () => {
    const initial = sampleProcedure();
    const built = buildWorkflowSkillMarkdown(draft, { procedure: initial });
    const replacement = compileActProcedure({
      actOutcome: { status: 'done', reason: null },
      origin: 'https://app.example.com/issues',
      now: '2026-01-03T03:04:05.000Z',
      receipts: [
        pageActionReceipt(
          'delivered_verified',
          { kind: 'state_change', matched: true },
          {
            tool: 'page_click',
            role: 'button',
            label: 'Apply filter now',
            riskClass: 'low',
          }
        ),
      ],
    }).procedure;
    const updated = replaceProcedureBlockInMarkdown(built.skillMd, replacement);
    expect(updated.valid).toBe(true);
    expect(updated.skillMd).toContain('Archive failed builds and summarize them.');
    expect(updated.skillMd).toContain('allowed-tools');
    same(readWorkflowProcedure(parseSkillMarkdown(updated.skillMd).instructions), replacement);
    expect(updated.skillMd.match(/```promptpaul-procedure/g)).toHaveLength(1);
  });
});
