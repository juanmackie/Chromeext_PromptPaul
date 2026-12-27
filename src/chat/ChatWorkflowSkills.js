/** @fileoverview Turns one successful chat or Act instruction into a reusable */
/** @module ChatWorkflowSkills */
import {
  generateSkillMarkdown,
  parseSkillMarkdown,
  validateMetadata,
} from '../utils/skillParser.js';
import {
  ACT_PROCEDURE_FENCE,
  buildReplayPreview,
  parseActProcedureFromMarkdown,
  serializeActProcedureBlock,
} from '../act/index.js';
export const MAX_WORKFLOW_INSTRUCTION_CHARS = 20_000;
const MAX_WORKFLOW_TOOLS = 20;
export const MAX_WORKFLOW_NAME_CHARS = 64;
export const MAX_WORKFLOW_DESCRIPTION_CHARS = 1024;
const MAX_TOOL_NAME_CHARS = 80;
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{16,}\b/,
  /\bAIza[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|password|passwd|secret|token)\s*[:=]\s*["']?[^\s"',;]{4,}/i,
];
const REDACTIONS = [
  [URL_PATTERN, '[link]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]'],
  [/\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{16,}\b/g, '[redacted]'],
  [/\bAIza[A-Za-z0-9_-]{20,}\b/g, '[redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[redacted]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted]'],
  [
    /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|password|passwd|secret|token)\s*[:=]\s*["']?)[^\s"',;]{4,}/gi,
    '$1[redacted]',
  ],
];
export function containsWorkflowSecret(text) {
  const value = String(text || '');
  return SECRET_PATTERNS.some((pattern) => pattern.test(value));
}
export const redactWorkflowSensitiveText = (text) =>
  REDACTIONS.reduce(
    (out, [pattern, replacement]) => out.replace(pattern, replacement),
    String(text || '')
  );
export function suggestWorkflowSkillName(instruction) {
  const slug = String(instruction || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_WORKFLOW_NAME_CHARS)
    .replace(/-+$/g, '');
  return slug || 'saved-workflow';
}
export function normalizeWorkflowTools(tools) {
  const out = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    const name = String(tool || '')
      .trim()
      .slice(0, MAX_TOOL_NAME_CHARS);
    if (!/^[a-z][a-z0-9_-]*$/i.test(name) || out.includes(name)) continue;
    out.push(name);
    if (out.length >= MAX_WORKFLOW_TOOLS) break;
  }
  return out;
}
export function buildWorkflowSkillDraft({ instruction, toolsUsed = [], name, description } = {}) {
  const instructions = String(instruction || '')
    .trim()
    .slice(0, MAX_WORKFLOW_INSTRUCTION_CHARS);
  const tools = normalizeWorkflowTools(toolsUsed);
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
export function formatPermissionPreview({ toolsUsed, procedure } = {}) {
  const tools = normalizeWorkflowTools(toolsUsed);
  const toolsLine =
    tools.length > 0
      ? `Tools this workflow used: ${tools.join(', ')}.`
      : 'This workflow used no page, search, or code tools.';
  const steps = procedure?.steps?.length || 0;
  const procedureLine = procedure
    ? `The verified fast path repeats ${steps} semantic step${steps === 1 ? '' : 's'} on ${procedure.origin}; it stores no page text or input values, and every step keeps its own policy checks.`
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
export function readWorkflowProcedure(instructions) {
  const parsed = parseActProcedureFromMarkdown(instructions);
  return parsed?.ok ? parsed.procedure : null;
}
const PROCEDURE_BLOCK_REPLACE_RE = new RegExp(
  `^[ \\t]*\`\`\`${ACT_PROCEDURE_FENCE}[ \\t]*\\r?\\n[\\s\\S]*?\\r?\\n[ \\t]*\`\`\`[ \\t]*$`,
  'm'
);
export function replaceProcedureBlockInMarkdown(skillMd, procedure) {
  const parsed = parseSkillMarkdown(skillMd);
  if (!parsed.valid) return { valid: false, error: parsed.error };
  let block;
  try {
    block = serializeActProcedureBlock(procedure);
  } catch (error) {
    return { valid: false, error: error.message };
  }
  const updated = PROCEDURE_BLOCK_REPLACE_RE.test(skillMd)
    ? skillMd.replace(PROCEDURE_BLOCK_REPLACE_RE, () => block)
    : `${skillMd.trimEnd()}\n\n${block}\n`;
  const rechecked = parseSkillMarkdown(updated);
  if (!rechecked.valid) return { valid: false, error: rechecked.error };
  return { valid: true, skillMd: updated, name: rechecked.metadata.name };
}
export const summarizeWorkflowProcedure = (procedure) => buildReplayPreview(procedure);
export const formatStepCount = (count) => `${count} step${count === 1 ? '' : 's'}`;
export const formatProcedureStep = (step) =>
  `${step.tool} - ${step.label} (${step.riskClass} risk)${step.valueSlot ? ` - uses "${step.valueSlot.label}"` : ''}`;
export function validateWorkflowSkillDraft(draft) {
  const name = String(draft?.name || '').trim();
  const description = String(draft?.description || '').trim();
  const instructions = String(draft?.instructions || '').trim();
  const tools = normalizeWorkflowTools(draft?.tools);
  if (!name) return { valid: false, error: 'A skill name is required.' };
  if (!description) return { valid: false, error: 'A description is required.' };
  if (!instructions) return { valid: false, error: 'Instructions are required.' };
  if (instructions.length > MAX_WORKFLOW_INSTRUCTION_CHARS)
    return { valid: false, error: 'Instructions are too long.' };
  if (containsWorkflowSecret(`${name}\n${description}\n${instructions}`))
    return {
      valid: false,
      error:
        'Remove the credential or secret from the name, description, or instruction before saving.',
    };
  return validateMetadata({
    name,
    description,
    ...(tools.length > 0 ? { 'allowed-tools': tools.join(' ') } : {}),
    'user-invocable': true,
  });
}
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
  const options = {
    ...(tools.length > 0 ? { 'allowed-tools': tools.join(' ') } : {}),
    userInvocable: true,
  };
  const skillMd = generateSkillMarkdown({
    name: String(draft.name).trim(),
    description: String(draft.description).trim(),
    instructions,
    options,
  });
  const parsed = parseSkillMarkdown(skillMd);
  if (!parsed.valid) return { valid: false, error: parsed.error };
  return { valid: true, skillMd, name: parsed.metadata.name };
}
