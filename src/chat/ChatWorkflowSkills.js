/**
 * @fileoverview Turns one successful chat or Act instruction into a reusable
 * custom skill draft. The draft captures only what the user wrote and the
 * names of the tools the run used: never page text, selections, documents,
 * approvals, or provider output. Generated name and description fields have
 * URLs and credential-shaped values removed, and a credential in any saved
 * field is refused. Permission text is a preview, not a grant; the skill
 * carries no approvals.
 * @module ChatWorkflowSkills
 */

import {
  generateSkillMarkdown,
  parseSkillMarkdown,
  validateMetadata,
} from '../utils/skillParser.js';
import {
  buildReplayPreview,
  parseActProcedureFromMarkdown,
  serializeActProcedureBlock,
} from '../act/index.js';

export const MAX_WORKFLOW_INSTRUCTION_CHARS = 20_000;
export const MAX_WORKFLOW_TOOLS = 20;
export const MAX_WORKFLOW_NAME_CHARS = 64;
export const MAX_WORKFLOW_DESCRIPTION_CHARS = 1024;
const MAX_TOOL_NAME_CHARS = 80;
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
// Credential-shaped values only: a known key prefix, a bearer header, or an
// explicit "key = value" assignment. Plain words such as "password field" do
// not match, so ordinary instructions are not refused.
const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|password|passwd|secret|token)\s*[:=]\s*["']?[^\s"',;]{4,}/i,
];

/**
 * Whether text contains a credential-shaped value that must never be saved in
 * a skill.
 * @param {unknown} text
 * @returns {boolean}
 */
export function containsWorkflowSecret(text) {
  const value = String(text || '');
  return SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * Remove URLs and credential-shaped values from text used to generate a field.
 * This is for generated name/description text only; instruction text stays as
 * the user wrote it and is refused at save time when it contains a secret.
 * @param {unknown} text
 * @returns {string}
 */
export function redactWorkflowSensitiveText(text) {
  return String(text || '')
    .replace(URL_PATTERN, '[link]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{16,}\b/g, '[redacted]')
    .replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, '[redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[redacted]')
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted]')
    .replace(
      /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|password|passwd|secret|token)\s*[:=]\s*["']?)[^\s"',;]{4,}/gi,
      '$1[redacted]'
    );
}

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
  // Generated fields never inherit a URL or credential from the instruction.
  const generatedSource = redactWorkflowSensitiveText(instructions);
  const firstLine = generatedSource.split(/\r?\n/)[0] || '';
  return {
    name:
      String(name || '')
        .trim()
        .slice(0, MAX_WORKFLOW_NAME_CHARS) || suggestWorkflowSkillName(generatedSource),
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
 * @param {{toolsUsed?: Array<string>, procedure?: object|null}} [input]
 * @returns {string}
 */
export function formatPermissionPreview({ toolsUsed, procedure } = {}) {
  const tools = normalizeWorkflowTools(toolsUsed);
  const toolsLine =
    tools.length > 0
      ? `Tools this workflow used: ${tools.join(', ')}.`
      : 'This workflow used no page, search, or code tools.';
  const procedureLine = procedure
    ? `The verified fast path repeats ${procedure.steps.length} semantic step${procedure.steps.length === 1 ? '' : 's'} on ${procedure.origin}; it stores no page text or input values, and every step keeps its own policy checks.`
    : '';
  return [
    toolsLine,
    procedureLine,
    'Saving grants no approvals and carries no page content, selected text, documents, or session permission.',
    'Low and medium-risk steps run autonomously unless strict page actions are enabled; a high-risk action always asks, and sensitive origins always confirm.',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Read the first valid Act procedure block from skill instructions.
 * @param {unknown} instructions
 * @returns {object|null}
 */
export function readWorkflowProcedure(instructions) {
  const parsed = parseActProcedureFromMarkdown(instructions);
  return parsed?.ok ? parsed.procedure : null;
}

/**
 * Plain, value-free summary for the save dialog and the run preview.
 * @param {object} procedure
 * @returns {object}
 */
export function summarizeWorkflowProcedure(procedure) {
  return buildReplayPreview(procedure);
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
  if (containsWorkflowSecret(`${name}\n${description}\n${instructions}`)) {
    return {
      valid: false,
      error:
        'Remove the credential or secret from the name, description, or instruction before saving.',
    };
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
 * @param {{procedure?: object|null}} [options] Verified procedure to embed.
 * @returns {{valid:boolean,error?:string,skillMd?:string,name?:string}}
 */
export function buildWorkflowSkillMarkdown(draft, { procedure = null } = {}) {
  const validation = validateWorkflowSkillDraft(draft);
  if (!validation.valid) return { valid: false, error: validation.error };
  const tools = normalizeWorkflowTools(draft.tools);
  let instructions = String(draft.instructions).trim();
  if (procedure) {
    try {
      instructions = `${instructions}\n\n${serializeActProcedureBlock(procedure)}`;
    } catch (error) {
      return { valid: false, error: error.message };
    }
  }
  const skillMd = generateSkillMarkdown({
    name: String(draft.name).trim(),
    description: String(draft.description).trim(),
    instructions,
    options: {
      ...(tools.length > 0 ? { 'allowed-tools': tools.join(' ') } : {}),
      userInvocable: true,
    },
  });
  const parsed = parseSkillMarkdown(skillMd);
  if (!parsed.valid) return { valid: false, error: parsed.error };
  return { valid: true, skillMd, name: parsed.metadata.name };
}
