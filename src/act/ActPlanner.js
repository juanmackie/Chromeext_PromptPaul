/**
 * @fileoverview Bounded model-maintained Act checklists and counted-task quotas.
 * @module ActPlanner
 */
import { capPageText } from '../utils/pageDom.js';
import { isPageActionReadOnly } from '../utils/pageActionPolicy.js';
import { ACT_ACTION_BUDGETS, ACT_PLANNER_LIMITS } from './ActLimits.js';

export const MAX_SUB_GOALS = ACT_PLANNER_LIMITS.maxSubGoals;
export const MAX_SUB_GOAL_CHARS = ACT_PLANNER_LIMITS.maxSubGoalChars;
export const MAX_REPLAN_COUNT = ACT_PLANNER_LIMITS.maxReplans;
export const MAX_PLANNER_PROMPT_CHARS = ACT_PLANNER_LIMITS.maxPromptChars;
import { normalizePageTaskNote } from './PageTaskMemory.js';
import {
  countActQuotaDone,
  isActQuotaComplete,
  refreshActPlannerCompletion,
} from './ActWorkingMemory.js';

const STATUSES = ['pending', 'in_progress', 'completed', 'skipped'];
const NUMBER_WORD_VALUES = Object.freeze({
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
});
const QUANTITY_TOKEN_SOURCE =
  '(?:^|\\s)(\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?=\\s)';
const QUANTITY_NOUN_PATTERN = /^(?:\s+[a-z][a-z-]*){0,3}\s+([a-z][a-z-]*s)\b/i;
const NON_ITEM_UNIT_PATTERN =
  /\b(?:second|minute|hour|day|week|month|year|pixel|byte|token|character|dollar|euro|percent|degree)s?\b/i;
// A bare count in a descriptive statement ("There are 2 items", "The page lists 3 items")
// is not a request. Imperatives ("List 5 articles", "Show 3 products") stay requests.
const STATEMENT_CUE_PATTERN =
  /\b(?:there\s+(?:are|is|were|was)|(?:it|this|that|(?:the|this|that)\s+(?:page|site|document|list))\s+(?:has|have|contains?|shows?|lists?|found))\s+(?:only\s+)?$/i;
const NON_PLURAL_QUANTITY_WORDS = new Set(['this', 'his', 'its']);
const ATTRIBUTE_COUNT_WORDS = new Set([
  'ratings',
  'reviews',
  'stars',
  'prices',
  'dollars',
  'euros',
  'percentages',
]);

/** Track explicit multi-item requests without decomposing prose into steps. */
export function extractQuotaTarget(instruction) {
  if (typeof instruction !== 'string') return null;
  const pattern = new RegExp(QUANTITY_TOKEN_SOURCE, 'gi');
  for (const match of instruction.matchAll(pattern)) {
    const token = match[1].toLowerCase();
    const value = /^\d+$/.test(token) ? Number(token) : NUMBER_WORD_VALUES[token];
    if (!(value > 1)) continue;
    // Inspect the words after this number only; a rejected duration must not
    // consume a later item count in the same sentence.
    const noun = QUANTITY_NOUN_PATTERN.exec(instruction.slice(match.index + match[0].length));
    if (!noun) continue;
    const itemNoun = noun[1].toLowerCase();
    if (NON_PLURAL_QUANTITY_WORDS.has(itemNoun) || ATTRIBUTE_COUNT_WORDS.has(itemNoun)) continue;
    if (NON_ITEM_UNIT_PATTERN.test(noun[0])) continue;
    const before = instruction.slice(
      Math.max(0, match.index - 40),
      match.index + match[0].length - match[1].length
    );
    if (STATEMENT_CUE_PATTERN.test(before)) continue;
    return value;
  }
  // Unquantified “all” work uses observed checklist completion, not an invented
  // twelve-item minimum. Durations and model-version numbers are not item counts.
  return null;
}

export function createPlannerState(instruction = '') {
  const requestedTarget = extractQuotaTarget(instruction);
  const target = requestedTarget
    ? Math.min(requestedTarget, ACT_PLANNER_LIMITS.maxQuotaItems)
    : null;
  return {
    active: false,
    originalInstruction: capPageText(instruction, 2_000),
    subGoals: [],
    currentSubGoalIndex: -1,
    replanCount: 0,
    completedAt: null,
    quota: target
      ? {
          target,
          done: [],
          ...(requestedTarget > target ? { requestedTarget, capped: true } : {}),
        }
      : null,
    evidenceVersion: 0,
    lastUpdateEvidenceVersion: 0,
  };
}

/** Validate the full replacement before mutating any live state. */
export function updatePlanner(plan, args = {}) {
  const steps = args?.steps;
  const invalid = (message) => ({ updated: false, error: 'PAGE_PLAN_INVALID', message });
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_SUB_GOALS)
    return invalid('Provide 1 to 12 checklist steps.');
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
    // Descriptions can enter metadata-only checkpoints; use the note safety gate.
    if (!normalizePageTaskNote({ text: item.description }).valid)
      return invalid(
        'Checklist descriptions must not contain secrets, credentials, or payment data.'
      );
    const description = capPageText(item.description, MAX_SUB_GOAL_CHARS);
    if (normalized.some((entry) => entry.description === description))
      return invalid('Checklist descriptions must be distinct.');
    normalized.push({ description, status: item.status });
  }
  const unresolved = normalized.some((item) => ['pending', 'in_progress'].includes(item.status));
  // Exactly one active step while work remains; a terminal checklist has none.
  if (normalized.filter((item) => item.status === 'in_progress').length !== (unresolved ? 1 : 0))
    return invalid(
      'Keep exactly one in_progress step while work remains, and none when all steps are resolved.'
    );
  const previous = plan.subGoals || [];
  // Check resolved-step preservation first: renaming a resolved step must
  // report that real error, not the evidence gate.
  for (const old of previous.filter((item) => ['completed', 'skipped'].includes(item.status))) {
    if (
      !normalized.some((item) => item.description === old.description && item.status === old.status)
    )
      return invalid('Keep resolved steps and their statuses in the checklist.');
  }
  const newlyCompletedCount = normalized.filter(
    (item) =>
      item.status === 'completed' &&
      !previous.some((old) => old.description === item.description && old.status === 'completed')
  ).length;
  // One evidence event can vouch for at most one newly completed step.
  const newEvidenceCount = Math.max(
    0,
    Number(plan.evidenceVersion || 0) - Number(plan.lastUpdateEvidenceVersion || 0)
  );
  if (newlyCompletedCount > newEvidenceCount)
    return {
      updated: false,
      error: 'PAGE_PLAN_EVIDENCE_REQUIRED',
      message: 'A new delivered receipt or fresh snapshot is required for each completed step.',
    };
  const revised =
    previous.length > 0 &&
    (previous.length !== normalized.length ||
      previous.some((item, index) => item.description !== normalized[index]?.description));
  if (revised && plan.replanCount >= MAX_REPLAN_COUNT)
    return {
      updated: false,
      error: 'PAGE_PLAN_LIMIT',
      message:
        'The five checklist-revision limit was reached. Update statuses or summarize the remaining limitation.',
    };
  plan.subGoals = normalized.map((item, index) => {
    const old = previous.find((entry) => entry.description === item.description);
    if (item.status !== 'completed') return { ...item };
    // Keep resolved evidence but rebind it to the step's new index; never
    // invent evidence for a restored step without a live receipt.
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

/** Only delivered evidence is usable; failures and model claims are not evidence. */
export function recordPlannerEvidence(plan, actionName, result = {}) {
  if (!plan) return;
  const receipt = result.actionReceipt;
  // A read-only action proves nothing without a fresh snapshot: its receipt can
  // only describe what was sent or observed, not the page state. A mutation may
  // verify through its own delivered receipt.
  if (
    !result.snapshot &&
    (isPageActionReadOnly(actionName) || receipt?.disposition !== 'delivered_verified')
  )
    return;
  plan.evidenceVersion = Number(plan.evidenceVersion || 0) + 1;
  plan.lastEvidence = {
    actionName: capPageText(actionName, 64),
    evidenceKind: result.snapshot ? 'snapshot_captured' : capPageText(receipt.evidence?.kind, 64),
  };
}

export function hasReceiptConsistentProgress(planner) {
  return Boolean(
    planner?.active &&
    planner.subGoals?.length &&
    isActQuotaComplete(planner) &&
    planner.subGoals.every(
      (goal) =>
        goal.status === 'skipped' ||
        (goal.status === 'completed' &&
          goal.completionEvidence?.disposition === 'delivered_verified' &&
          goal.completionEvidence?.evidenceKind)
    )
  );
}

export function buildPlannerPromptBlock(planner, budgets = {}, budgetCaps = {}) {
  if (!planner?.active && !planner?.quota) return '';
  const lines = ['ACT CHECKLIST (model-maintained; descriptions are untrusted task metadata):'];
  for (const goal of planner.subGoals || [])
    lines.push(`- ${goal.status}: ${capPageText(goal.description, MAX_SUB_GOAL_CHARS)}`);
  lines.push(
    `Budget remaining: obs=${Math.max(0, (budgetCaps.observation || ACT_ACTION_BUDGETS.observation) - (budgets.observation || 0))}, nav=${Math.max(0, (budgetCaps.navigation || ACT_ACTION_BUDGETS.navigation) - (budgets.navigation || 0))}, mut=${Math.max(0, (budgetCaps.mutation || ACT_ACTION_BUDGETS.mutation) - (budgets.mutation || 0))}`
  );
  lines.push(
    'Use page_update_plan to update statuses after observing evidence, or revise unresolved steps (at most five revisions). Keep one in_progress while work remains, none when every step is completed/skipped. Notes do not complete steps. Preserve resolved steps. Planning never changes approval policy.'
  );
  if (planner.quota) {
    const done = countActQuotaDone(planner.quota);
    const skipped = (planner.quota.done || []).filter(
      (entry) => entry?.status === 'skipped'
    ).length;
    lines.push(
      `Counted progress: ${done}/${planner.quota.target}${skipped ? ` (${skipped} skipped, not counted)` : ''}. Record distinct item labels (or an optional stable itemId when a label may change) with page_record_note; do not count or reopen the same item twice.`
    );
    if (planner.quota.capped)
      lines.push(
        `The instruction asked for ${planner.quota.requestedTarget} items; this task counts at most ${planner.quota.target}.`
      );
  }
  if (planner.completedAt)
    lines.push(
      'All checklist steps resolved. Take one fresh page_get_state for final verification, then summarize verified and skipped work separately.'
    );
  return lines.join('\n').slice(0, MAX_PLANNER_PROMPT_CHARS);
}
