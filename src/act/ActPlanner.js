/**
 * @fileoverview Bounded model-maintained Act checklists and counted-task quotas.
 * @module ActPlanner
 */
import { capPageText } from '../utils/pageDom.js';
import { isPageActionReadOnly } from '../utils/pageActionPolicy.js';
import { ACT_ACTION_BUDGETS, ACT_PLANNER_LIMITS } from './ActLimits.js';
import { normalizePageTaskNote } from './PageTaskMemory.js';
// prettier-ignore
import { countActQuotaDone, isActQuotaComplete, refreshActPlannerCompletion } from './ActWorkingMemory.js';
export const MAX_SUB_GOALS = ACT_PLANNER_LIMITS.maxSubGoals,
  MAX_SUB_GOAL_CHARS = ACT_PLANNER_LIMITS.maxSubGoalChars,
  MAX_REPLAN_COUNT = ACT_PLANNER_LIMITS.maxReplans,
  MAX_PLANNER_PROMPT_CHARS = ACT_PLANNER_LIMITS.maxPromptChars;
// prettier-ignore
const STATUSES = ['pending', 'in_progress', 'completed', 'skipped'],
  NUMBER_WORD_VALUES = Object.freeze({
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
    eleven: 11,
    twelve: 12,
  }),
  QUANTITY_TOKEN_SOURCE = '(?:^|\\s)(\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?=\\s)',
  QUANTITY_NOUN_PATTERN = /^(?:\s+[a-z][a-z-]*){0,3}\s+([a-z][a-z-]*s)\b/i,
  NON_ITEM_UNIT_PATTERN = /\b(?:second|minute|hour|day|week|month|year|pixel|byte|token|character|dollar|euro|percent|degree)s?\b/i,
  STATEMENT_CUE_PATTERN =
    /\b(?:there\s+(?:are|is|were|was)|(?:it|this|that|(?:the|this|that)\s+(?:page|site|document|list))\s+(?:has|have|contains?|shows?|lists?|found))\s+(?:only\s+)?$/i,
  NON_PLURAL_QUANTITY_WORDS = new Set(['this', 'his', 'its']),
  ATTRIBUTE_COUNT_WORDS = new Set(['ratings', 'reviews', 'stars', 'prices', 'dollars', 'euros', 'percentages']);
// prettier-ignore
export function extractQuotaTarget(instruction) {
  if (typeof instruction !== 'string') return null;
  for (const match of instruction.matchAll(new RegExp(QUANTITY_TOKEN_SOURCE, 'gi'))) {
    const token = match[1].toLowerCase();
    const value = /^\d+$/.test(token) ? Number(token) : NUMBER_WORD_VALUES[token];
    if (!(value > 1)) continue;
    const noun = QUANTITY_NOUN_PATTERN.exec(instruction.slice(match.index + match[0].length));
    if (!noun) continue;
    if (NON_PLURAL_QUANTITY_WORDS.has(noun[1].toLowerCase())) continue;
    if (ATTRIBUTE_COUNT_WORDS.has(noun[1].toLowerCase())) continue;
    if (NON_ITEM_UNIT_PATTERN.test(noun[0])) continue;
    const before = instruction.slice(Math.max(0, match.index - 40), match.index + match[0].length - match[1].length);
    if (STATEMENT_CUE_PATTERN.test(before)) continue;
    return value;
  }
  return null;
}
// prettier-ignore
export function createPlannerState(instruction = '') {
  const requestedTarget = extractQuotaTarget(instruction);
  const target = requestedTarget ? Math.min(requestedTarget, ACT_PLANNER_LIMITS.maxQuotaItems) : null;
  return {
    active: false,
    originalInstruction: capPageText(instruction, 2_000),
    subGoals: [],
    currentSubGoalIndex: -1,
    replanCount: 0,
    completedAt: null,
    quota: target ? { target, done: [], ...(requestedTarget > target ? { requestedTarget, capped: true } : {}) } : null,
    evidenceVersion: 0,
    lastUpdateEvidenceVersion: 0,
  };
}
// prettier-ignore
export function updatePlanner(plan, args = {}) {
  const steps = args?.steps;
  const invalid = (message) => ({ updated: false, error: 'PAGE_PLAN_INVALID', message });
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_SUB_GOALS) return invalid('Provide 1 to 12 checklist steps.');
  const normalized = [];
  for (const item of steps) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      typeof item.description !== 'string' ||
      !item.description.trim() ||
      item.description.length > MAX_SUB_GOAL_CHARS ||
      !STATUSES.includes(item.status)
    )
      return invalid('Each step needs a description of 1 to 200 characters and a valid status.');
    if (!normalizePageTaskNote({ text: item.description }).valid) return invalid('Checklist descriptions must not contain secrets, credentials, or payment data.');
    const description = capPageText(item.description, MAX_SUB_GOAL_CHARS);
    if (normalized.some((entry) => entry.description === description)) return invalid('Checklist descriptions must be distinct.');
    normalized.push({ description, status: item.status });
  }
  const unresolved = normalized.some((item) => ['pending', 'in_progress'].includes(item.status));
  if (normalized.filter((item) => item.status === 'in_progress').length !== (unresolved ? 1 : 0))
    return invalid('Keep exactly one in_progress step while work remains, and none when all steps are resolved.');
  const previous = plan.subGoals || [];
  for (const old of previous.filter((item) => ['completed', 'skipped'].includes(item.status))) {
    if (!normalized.some((item) => item.description === old.description && item.status === old.status)) return invalid('Keep resolved steps and their statuses in the checklist.');
  }
  const newlyCompletedCount = normalized.filter(
    (item) => item.status === 'completed' && !previous.some((old) => old.description === item.description && old.status === 'completed')
  ).length;
  const newEvidenceCount = Math.max(0, Number(plan.evidenceVersion || 0) - Number(plan.lastUpdateEvidenceVersion || 0));
  if (newlyCompletedCount > newEvidenceCount)
    return {
      updated: false,
      error: 'PAGE_PLAN_EVIDENCE_REQUIRED',
      message: 'A new delivered receipt or fresh snapshot is required for each completed step.',
    };
  const revised = previous.length > 0 && (previous.length !== normalized.length || previous.some((item, index) => item.description !== normalized[index]?.description));
  if (revised && plan.replanCount >= MAX_REPLAN_COUNT)
    return {
      updated: false,
      error: 'PAGE_PLAN_LIMIT',
      message: 'The five checklist-revision limit was reached. Update statuses or summarize the remaining limitation.',
    };
  plan.subGoals = normalized.map((item, index) => {
    const old = previous.find((entry) => entry.description === item.description);
    if (item.status !== 'completed') return { ...item };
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
// prettier-ignore
export function recordPlannerEvidence(plan, actionName, result = {}) {
  if (!plan) return;
  const receipt = result.actionReceipt;
  if (!result.snapshot && (isPageActionReadOnly(actionName) || receipt?.disposition !== 'delivered_verified')) return;
  plan.evidenceVersion = Number(plan.evidenceVersion || 0) + 1;
  plan.lastEvidence = {
    actionName: capPageText(actionName, 64),
    evidenceKind: result.snapshot ? 'snapshot_captured' : capPageText(receipt.evidence?.kind, 64),
  };
}
// prettier-ignore
export const hasReceiptConsistentProgress = (planner) =>
  Boolean(
    planner?.active &&
    planner.subGoals?.length &&
    isActQuotaComplete(planner) &&
    planner.subGoals.every(
      (goal) => goal.status === 'skipped' || (goal.status === 'completed' && goal.completionEvidence?.disposition === 'delivered_verified' && goal.completionEvidence?.evidenceKind)
    )
  );
// prettier-ignore
export function buildPlannerPromptBlock(planner, budgets = {}, budgetCaps = {}) {
  if (!planner?.active && !planner?.quota) return '';
  const lines = ['ACT CHECKLIST (model-maintained; descriptions are untrusted task metadata):'];
  for (const goal of planner.subGoals || []) lines.push(`- ${goal.status}: ${capPageText(goal.description, MAX_SUB_GOAL_CHARS)}`);
  const remaining = (name) => Math.max(0, (budgetCaps[name] || ACT_ACTION_BUDGETS[name]) - (budgets[name] || 0));
  lines.push(`Budget remaining: obs=${remaining('observation')}, nav=${remaining('navigation')}, mut=${remaining('mutation')}`);
  lines.push(
    'Use page_update_plan to update statuses after observing evidence, or revise unresolved steps (at most five revisions). Keep one in_progress while work remains, none when every step is completed/skipped. Notes do not complete steps. Preserve resolved steps. Planning never changes approval policy.'
  );
  if (planner.quota) {
    const done = countActQuotaDone(planner.quota);
    const skipped = (planner.quota.done || []).filter((entry) => entry?.status === 'skipped').length;
    lines.push(
      `Counted progress: ${done}/${planner.quota.target}${skipped ? ` (${skipped} skipped, not counted)` : ''}. Record distinct item labels (or an optional stable itemId when a label may change) with page_record_note; do not count or reopen the same item twice.`
    );
    if (planner.quota.capped) lines.push(`The instruction asked for ${planner.quota.requestedTarget} items; this task counts at most ${planner.quota.target}.`);
  }
  if (planner.completedAt) lines.push('All checklist steps resolved. Take one fresh page_get_state for final verification, then summarize verified and skipped work separately.');
  return lines.join('\n').slice(0, MAX_PLANNER_PROMPT_CHARS);
}
