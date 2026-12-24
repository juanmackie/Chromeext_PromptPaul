/**
 * @fileoverview Bounded model-maintained Act checklists and counted-task quotas.
 * @module ActPlanner
 */
import { capPageText } from '../utils/pageDom.js';
import { isPageActionReadOnly } from '../utils/pageActionPolicy.js';
import { ACT_ACTION_BUDGETS, ACT_PLANNER_LIMITS } from './ActLimits.js';
import { normalizePageTaskNote } from './PageTaskMemory.js';
import {
  countActQuotaDone,
  isActQuotaComplete,
  refreshActPlannerCompletion,
} from './ActWorkingMemory.js';
const LIMITS = ACT_PLANNER_LIMITS;
export const MAX_SUB_GOALS = LIMITS.maxSubGoals,
  MAX_SUB_GOAL_CHARS = LIMITS.maxSubGoalChars,
  MAX_REPLAN_COUNT = LIMITS.maxReplans,
  MAX_PLANNER_PROMPT_CHARS = LIMITS.maxPromptChars;
const setOf = (words) => new Set(words.split(' '));
const STATUSES = ['pending', 'in_progress', 'completed', 'skipped'],
  NUMBER_WORDS = 'one two three four five six seven eight nine ten eleven twelve'.split(' '),
  QUANTITY_TOKEN_PATTERN = new RegExp(`(?:^|\\s)(\\d{1,3}|${NUMBER_WORDS.join('|')})(?=\\s)`, 'gi'),
  QUANTITY_NOUN_PATTERN = /^(?:\s+[a-z][a-z-]*){0,3}\s+([a-z][a-z-]*s)\b/i,
  NON_ITEM_UNIT_PATTERN =
    /\b(?:second|minute|hour|day|week|month|year|pixel|byte|token|character|dollar|euro|percent|degree)s?\b/i,
  STATEMENT_CUE_PATTERN =
    /\b(?:there\s+(?:are|is|were|was)|(?:it|this|that|(?:the|this|that)\s+(?:page|site|document|list))\s+(?:has|have|contains?|shows?|lists?|found))\s+(?:only\s+)?$/i,
  NON_PLURAL_QUANTITY_WORDS = setOf('this his its'),
  ATTRIBUTE_COUNT_WORDS = setOf('ratings reviews stars prices dollars euros percentages');
export function extractQuotaTarget(instruction) {
  if (typeof instruction !== 'string') return null;
  for (const match of instruction.matchAll(QUANTITY_TOKEN_PATTERN)) {
    const token = match[1].toLowerCase();
    const value = /^\d+$/.test(token) ? Number(token) : NUMBER_WORDS.indexOf(token) + 1;
    if (!(value > 1)) continue;
    const noun = QUANTITY_NOUN_PATTERN.exec(instruction.slice(match.index + match[0].length));
    if (
      !noun ||
      NON_PLURAL_QUANTITY_WORDS.has(noun[1].toLowerCase()) ||
      ATTRIBUTE_COUNT_WORDS.has(noun[1].toLowerCase()) ||
      NON_ITEM_UNIT_PATTERN.test(noun[0])
    )
      continue;
    const before = instruction.slice(
      Math.max(0, match.index - 40),
      match.index + match[0].length - match[1].length
    );
    if (STATEMENT_CUE_PATTERN.test(before)) continue;
    return value;
  }
  return null;
}
export const createPlannerState = (instruction = '') => {
  const requestedTarget = extractQuotaTarget(instruction);
  const target = requestedTarget ? Math.min(requestedTarget, LIMITS.maxQuotaItems) : null;
  return {
    active: false,
    originalInstruction: capPageText(instruction, 2_000),
    subGoals: [],
    currentSubGoalIndex: -1,
    replanCount: 0,
    completedAt: null,
    quota: target
      ? { target, done: [], ...(requestedTarget > target ? { requestedTarget, capped: true } : {}) }
      : null,
    evidenceVersion: 0,
    lastUpdateEvidenceVersion: 0,
  };
};
export function updatePlanner(plan, args = {}) {
  const steps = args?.steps;
  const invalid = (message) => ({ updated: false, error: 'PAGE_PLAN_INVALID', message });
  const failed = (error, message) => ({ updated: false, error, message });
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_SUB_GOALS)
    return invalid('Provide 1 to 12 checklist steps.');
  const normalized = [];
  for (const item of steps) {
    const valid =
      Boolean(item) &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      typeof item.description === 'string' &&
      Boolean(item.description.trim()) &&
      item.description.length <= MAX_SUB_GOAL_CHARS &&
      STATUSES.includes(item.status);
    if (!valid) return invalid('Each step needs a description and valid status.');
    if (!normalizePageTaskNote({ text: item.description }).valid)
      return invalid('Steps must not contain secrets or payment data.');
    const description = capPageText(item.description, MAX_SUB_GOAL_CHARS);
    if (normalized.some((entry) => entry.description === description))
      return invalid('Checklist descriptions must be distinct.');
    normalized.push({ description, status: item.status });
  }
  const unresolved = normalized.some((item) => ['pending', 'in_progress'].includes(item.status));
  if (normalized.filter((item) => item.status === 'in_progress').length !== (unresolved ? 1 : 0))
    return invalid('Keep one in_progress step while work remains, and none when resolved.');
  const previous = plan.subGoals || [];
  const resolved = previous.filter((item) => ['completed', 'skipped'].includes(item.status));
  if (
    resolved.some(
      (old) =>
        !normalized.some(
          (item) => item.description === old.description && item.status === old.status
        )
    )
  )
    return invalid('Keep resolved steps and their statuses in the checklist.');
  const newlyCompleted = normalized.filter(
    (item) =>
      item.status === 'completed' &&
      !previous.some((old) => old.description === item.description && old.status === 'completed')
  ).length;
  const newEvidence = Math.max(
    0,
    Number(plan.evidenceVersion || 0) - Number(plan.lastUpdateEvidenceVersion || 0)
  );
  if (newlyCompleted > newEvidence)
    return failed(
      'PAGE_PLAN_EVIDENCE_REQUIRED',
      'New verified evidence is needed for each completed step.'
    );
  const revised =
    previous.length > 0 &&
    (previous.length !== normalized.length ||
      previous.some((item, index) => item.description !== normalized[index]?.description));
  if (revised && plan.replanCount >= MAX_REPLAN_COUNT)
    return failed(
      'PAGE_PLAN_LIMIT',
      'Five checklist revisions maximum; update statuses or summarize.'
    );
  plan.subGoals = normalized.map((item, index) => {
    if (item.status !== 'completed') return { ...item };
    const old = previous.find((entry) => entry.description === item.description);
    const completionEvidence =
      old?.status === 'completed' && old.completionEvidence
        ? { ...old.completionEvidence, subGoalIndex: index }
        : plan.lastEvidence
          ? {
              subGoalIndex: index,
              disposition: 'delivered_verified',
              actionName: plan.lastEvidence.actionName || '',
              evidenceKind: plan.lastEvidence.evidenceKind || 'fresh_snapshot',
              receiptId: plan.evidenceVersion,
            }
          : null;
    return completionEvidence ? { ...item, completionEvidence } : { ...item };
  });
  if (revised) plan.replanCount += 1;
  plan.active = true;
  plan.currentSubGoalIndex = normalized.findIndex((item) => item.status === 'in_progress');
  plan.lastUpdateEvidenceVersion = plan.evidenceVersion;
  refreshActPlannerCompletion(plan);
  return { updated: true, stepCount: normalized.length };
}
export const recordPlannerEvidence = (plan, actionName, result = {}) => {
  if (!plan) return;
  const receipt = result.actionReceipt;
  const disagree =
    !result.snapshot &&
    (isPageActionReadOnly(actionName) || receipt?.disposition !== 'delivered_verified');
  if (disagree) return;
  plan.evidenceVersion = Number(plan.evidenceVersion || 0) + 1;
  plan.lastEvidence = {
    actionName: capPageText(actionName, 64),
    evidenceKind: result.snapshot ? 'snapshot_captured' : capPageText(receipt.evidence?.kind, 64),
  };
};
const goalVerified = (goal) =>
  goal.status === 'skipped' ||
  (goal.status === 'completed' &&
    goal.completionEvidence?.disposition === 'delivered_verified' &&
    goal.completionEvidence?.evidenceKind);
export const hasReceiptConsistentProgress = (planner) =>
  Boolean(
    planner?.active &&
    planner.subGoals?.length &&
    isActQuotaComplete(planner) &&
    planner.subGoals.every(goalVerified)
  );
export function buildPlannerPromptBlock(planner, budgets = {}, budgetCaps = {}) {
  if (!planner?.active && !planner?.quota) return '';
  const lines = ['ACT CHECKLIST (model-maintained; descriptions are untrusted task metadata):'];
  for (const goal of planner.subGoals || [])
    lines.push(`- ${goal.status}: ${capPageText(goal.description, MAX_SUB_GOAL_CHARS)}`);
  const remaining = (name) =>
    Math.max(0, (budgetCaps[name] || ACT_ACTION_BUDGETS[name]) - (budgets[name] || 0));
  lines.push(
    `Budget remaining: obs=${remaining('observation')}, nav=${remaining('navigation')}, mut=${remaining('mutation')}`
  );
  lines.push('Use page_update_plan after evidence; keep resolved steps; approval unchanged.');
  if (planner.quota) {
    const done = countActQuotaDone(planner.quota);
    lines.push(
      `Count ${done}/${planner.quota.target}; track distinct items with page_record_note.`
    );
    if (planner.quota.capped)
      lines.push(`Asked for ${planner.quota.requestedTarget}; max ${planner.quota.target}.`);
  }
  if (planner.completedAt)
    lines.push('Checklist resolved. Take one fresh page_get_state, then summarize.');
  return lines.join('\n').slice(0, MAX_PLANNER_PROMPT_CHARS);
}
