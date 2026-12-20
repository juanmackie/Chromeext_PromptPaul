/**
 * @fileoverview Turns one successful chat or Act instruction into a reusable
 * custom skill draft. The draft captures only what the user wrote and the
 * names of the tools the run used: never page text, selections, documents,
 * URLs, credentials, approvals, or provider output. Permission text is a
 * preview, not a grant; the skill carries no approvals.
 * @module ChatWorkflowSkills
 */

import {
  generateSkillMarkdown,
  parseSkillMarkdown,
  validateMetadata,
} from '../utils/skillParser.js';

export const MAX_WORKFLOW_INSTRUCTION_CHARS = 20_000;
export const MAX_WORKFLOW_TOOLS = 20;
export const MAX_WORKFLOW_NAME_CHARS = 64;
export const MAX_WORKFLOW_DESCRIPTION_CHARS = 1024;
const MAX_TOOL_NAME_CHARS = 80;

/**
 * Valid, lowercase skill name derived from the instruction's first words.
 * @param {unknown} instruction
 * @returns {string}
 */
export function suggestWorkflowSkillName(instruction) {
  const slug = String(instruction || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_WORKFLOW_NAME_CHARS)
    .replace(/-+$/g, '');
  return slug || 'saved-workflow';
}

/**
 * Bounded, unique tool names in the order they were first used.
 * @param {unknown} tools
 * @returns {string[]}
 */
export function normalizeWorkflowTools(tools) {
  const out = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = String(tool || '')
      .trim()
      .slice(0, MAX_TOOL_NAME_CHARS);
    if (!/^[a-z][a-z0-9_-]*$/i.test(name)) continue;
    if (out.includes(name)) continue;
    out.push(name);
    if (out.length >= MAX_WORKFLOW_TOOLS) break;
  }
  return out;
}

/**
 * Build the editable draft. Extra properties on the input (context, page text,
 * api keys, approvals) are ignored by construction.
 * @param {object} input
 * @param {string} [input.instruction] The user's instruction.
 * @param {Array<string>} [input.toolsUsed] Tool names observed in the run.
 * @param {string} [input.name] Optional user-provided name.
 * @param {string} [input.description] Optional user-provided description.
 * @returns {{name:string,description:string,instructions:string,tools:string[]}}
 */
export function buildWorkflowSkillDraft({ instruction, toolsUsed = [], name, description } = {}) {
  const instructions = String(instruction || '')
    .trim()
    .slice(0, MAX_WORKFLOW_INSTRUCTION_CHARS);
  const tools = normalizeWorkflowTools(toolsUsed);
  const firstLine = instructions.split(/\r?\n/)[0] || '';
  return {
    name:
      String(name || '')
        .trim()
        .slice(0, MAX_WORKFLOW_NAME_CHARS) || suggestWorkflowSkillName(instructions),
    description:
      String(description || '')
        .trim()
        .slice(0, MAX_WORKFLOW_DESCRIPTION_CHARS) ||
      firstLine.slice(0, 200) ||
      'A saved Prompt Paul workflow.',
    instructions,
    tools,
  };
}

/**
 * Human-readable permission preview for the save dialog. It lists what the
 * workflow used and states plainly what the skill does not carry.
 * @param {{toolsUsed?: Array<string>}} [input]
 * @returns {string}
 */
export function formatPermissionPreview({ toolsUsed } = {}) {
  const tools = normalizeWorkflowTools(toolsUsed);
  const toolsLine =
    tools.length > 0
      ? `Tools this workflow used: ${tools.join(', ')}.`
      : 'This workflow used no page, search, or code tools.';
  return [
    toolsLine,
    'Saving grants no approvals and carries no page content, selected text, documents, URLs, credentials, or session permission.',
    'Each run still asks for its own confirmations, and a high-risk action always asks.',
  ].join(' ');
}

/**
 * Validate the editable fields with the same metadata rules the Options editor
 * uses.
 * @param {{name?:string,description?:string,instructions?:string,tools?:Array<string>}} draft
 * @returns {{valid:boolean,error?:string,metadata?:object}}
 */
export function validateWorkflowSkillDraft(draft) {
  const name = String(draft?.name || '').trim();
  const description = String(draft?.description || '').trim();
  const instructions = String(draft?.instructions || '').trim();
  const tools = normalizeWorkflowTools(draft?.tools);
  if (!name) return { valid: false, error: 'A skill name is required.' };
  if (!description) return { valid: false, error: 'A description is required.' };
  if (!instructions) return { valid: false, error: 'Instructions are required.' };
  if (instructions.length > MAX_WORKFLOW_INSTRUCTION_CHARS) {
    return { valid: false, error: 'Instructions are too long.' };
  }
  return validateMetadata({
    name,
    description,
    ...(tools.length > 0 ? { 'allowed-tools': tools.join(' ') } : {}),
    'user-invocable': true,
  });
}

/**
 * Generate the canonical SKILL.md for a draft and prove it parses back.
 * @param {object} draft
 * @returns {{valid:boolean,error?:string,skillMd?:string,name?:string}}
 */
export function buildWorkflowSkillMarkdown(draft) {
  const validation = validateWorkflowSkillDraft(draft);
  if (!validation.valid) return { valid: false, error: validation.error };
  const tools = normalizeWorkflowTools(draft.tools);
  const skillMd = generateSkillMarkdown({
    name: String(draft.name).trim(),
    description: String(draft.description).trim(),
    instructions: String(draft.instructions).trim(),
    options: {
      ...(tools.length > 0 ? { 'allowed-tools': tools.join(' ') } : {}),
      userInvocable: true,
    },
  });
  const parsed = parseSkillMarkdown(skillMd);
  if (!parsed.valid) return { valid: false, error: parsed.error };
  return { valid: true, skillMd, name: parsed.metadata.name };
}
