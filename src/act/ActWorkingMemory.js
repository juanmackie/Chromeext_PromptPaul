/**
 * @fileoverview Bounded, run-scoped memory of page actions and route visits.
 * @module ActWorkingMemory
 */

import { capPageText, pageStateHash, sanitizePageActionUrl } from '../utils/pageDom.js';
import { ACT_PLANNER_LIMITS, ACT_WORKING_MEMORY_CAPS } from './ActLimits.js';

export { ACT_WORKING_MEMORY_CAPS } from './ActLimits.js';

const RECEIPTS = new Set(['delivered_verified', 'delivered_unverified', 'not_delivered']);
const QUOTA_ENTRY_STATUSES = new Set(['done', 'skipped']);
const RESOLVED_STEP_STATUSES = new Set(['completed', 'skipped']);
const MUTATING_ACTIONS = new Set([
  'page_click',
  'page_select',
  'page_input',
  'page_keypress',
  'page_set_value',
]);

/** Create fresh memory for one live Act run. Never serialize this object. */
export function createActWorkingMemory() {
  return { ledger: [], visited: [], nextStep: 1, toggleBlockedTargetKey: '' };
}

/**
 * Hash safe target identity independent of snapshot indices/fingerprints.
 * @param {object} target
 * @returns {string}
 */
export function makeActTargetKey(target = {}) {
  const label = capPageText(target.label || target.name || target.tag, 120);
  const href = target.href ? sanitizePageActionUrl(target.href) : '';
  const role = capPageText(target.role, 48).toLowerCase();
  const tag = capPageText(target.tag, 32).toLowerCase();
  const type = capPageText(target.type, 32).toLowerCase();
  const normalizeHint = (value) =>
    capPageText(value, 96).toLowerCase().replace(/\s+/gu, ' ').trim();
  const domId = normalizeHint(target.domId);
  const name = normalizeHint(target.name);
  const labelIdentity = label.toLowerCase().replace(/\s+/gu, ' ').trim();
  // A stable element id distinguishes a relabeled control. Without an id,
  // name alone is not unique for radio/checkbox groups, so include the label.
  const nameIsShared =
    ['radio', 'checkbox', 'option'].includes(role) || ['radio', 'checkbox'].includes(type);
  return pageStateHash(
    JSON.stringify({
      frameOrigin: capPageText(target.frameOrigin, 96).toLowerCase(),
      role,
      tag,
      href,
      ...(domId ? { domId } : { name, ...(name && !nameIsShared ? {} : { label: labelIdentity }) }),
    })
  );
}

/** Derive a short effect category from safe action result metadata. */
export function deriveActActionEffect(input = {}) {
  if (input.navigated === true) return 'navigated';
  if (input.routeChanged === true || input.actionReceipt?.evidence?.kind === 'route_changed') {
    return 'route_changed';
  }
  const changes = Array.isArray(input.scopeDiff?.changes) ? input.scopeDiff.changes : [];
  if (changes.some((change) => change?.kind === 'added')) return 'opened';
  if (changes.some((change) => change?.kind === 'removed')) return 'closed';
  if (changes.length || input.scopeDiff?.fingerprintChanged === true) return 'changed';
  return 'none';
}

/** Add an opaque visited identity, preserving insertion order and the fixed cap. */
export function markActVisited(memory, kind, identity) {
  if (!memory || typeof memory !== 'object') return false;
  if (!Array.isArray(memory.visited)) memory.visited = [];
  const value = `${kind}:${String(identity || '').slice(0, 32)}`;
  if (value.length <= kind.length + 1 || memory.visited.includes(value)) return false;
  memory.visited.push(value);
  memory.visited = memory.visited.slice(-ACT_WORKING_MEMORY_CAPS.maxVisited);
  return true;
}

/** Whether the loop guard has armed a block for this exact stable target. */
export function shouldBlockActTarget(memory, targetKey) {
  return Boolean(targetKey && memory?.toggleBlockedTargetKey === targetKey);
}

function delivered(entry) {
  return entry.receipt === 'delivered_verified' || entry.receipt === 'delivered_unverified';
}

/**
 * Record a bounded action and detect toggle oscillation after the action was delivered.
 * @returns {{entry: object, toggleDetected: boolean, activationCount: number}}
 */
export function recordActAction(memory, input = {}) {
  if (!memory || typeof memory !== 'object')
    return { entry: null, toggleDetected: false, activationCount: 0 };
  if (!Array.isArray(memory.ledger)) memory.ledger = [];
  if (!Array.isArray(memory.visited)) memory.visited = [];
  const target = input.target && typeof input.target === 'object' ? input.target : {};
  const targetKey = String(
    input.targetKey || (target.tag || target.role || target.label ? makeActTargetKey(target) : '')
  );
  const receipt = RECEIPTS.has(input.receipt?.disposition)
    ? input.receipt.disposition
    : RECEIPTS.has(input.receipt)
      ? input.receipt
      : 'not_delivered';
  const scopeChanges = Array.isArray(input.scopeDiff?.changes) ? input.scopeDiff.changes : [];
  const entry = {
    step:
      Number.isInteger(input.step) && input.step > 0 ? input.step : Number(memory.nextStep) || 1,
    action: capPageText(input.action, 40),
    targetKey,
    label: capPageText(
      target.label || target.name || target.tag,
      ACT_WORKING_MEMORY_CAPS.maxLabelChars
    ),
    role: capPageText(target.role || target.tag, 48),
    index: Number.isInteger(target.index) && target.index >= 0 ? target.index : null,
    receipt,
    effect: deriveActActionEffect(input),
    added: scopeChanges.filter((change) => change?.kind === 'added').length,
    removed: scopeChanges.filter((change) => change?.kind === 'removed').length,
    routeId: capPageText(input.routeId, 12),
    beforeFingerprint: capPageText(input.beforeFingerprint, 16),
    afterFingerprint: capPageText(input.afterFingerprint, 16),
  };
  memory.nextStep = entry.step + 1;
  const previousActivations = memory.ledger
    .slice(-5)
    .filter(
      (item) =>
        item.targetKey === targetKey &&
        item.action === 'page_click' &&
        delivered(item) &&
        item.effect !== 'none'
    );
  const mutatingActivation =
    MUTATING_ACTIONS.has(entry.action) && targetKey && delivered(entry) && entry.effect !== 'none';
  const activationCount = mutatingActivation
    ? previousActivations.length + 1
    : previousActivations.length;
  // Toggle blocking needs a return to the prior state or the same before→after
  // pair repeated. Generic opened/changed effects (a toast, a counter) stay
  // display labels and never block a target on their own.
  const priorClicks = memory.ledger
    .slice(-5)
    .filter(
      (item) => item.targetKey === targetKey && item.action === 'page_click' && delivered(item)
    );
  const lastClick = priorClicks.at(-1);
  const deliveredClick =
    entry.action === 'page_click' &&
    Boolean(targetKey) &&
    delivered(entry) &&
    Boolean(entry.beforeFingerprint) &&
    Boolean(entry.afterFingerprint);
  const returnedToPriorState =
    deliveredClick &&
    Boolean(lastClick) &&
    lastClick.beforeFingerprint === entry.afterFingerprint &&
    lastClick.afterFingerprint !== entry.afterFingerprint;
  const repeatedToggle =
    deliveredClick &&
    priorClicks.filter(
      (item) =>
        item.beforeFingerprint === entry.beforeFingerprint &&
        item.afterFingerprint === entry.afterFingerprint
    ).length >= 2;
  const toggleDetected = Boolean(returnedToPriorState || repeatedToggle);

  memory.ledger.push(entry);
  memory.ledger = memory.ledger.slice(-ACT_WORKING_MEMORY_CAPS.maxEntries);
  if (targetKey && delivered(entry)) {
    if (
      MUTATING_ACTIONS.has(entry.action) &&
      memory.toggleBlockedTargetKey &&
      memory.toggleBlockedTargetKey !== targetKey
    ) {
      memory.toggleBlockedTargetKey = '';
    }
    markActVisited(memory, 'target', targetKey);
  }
  if (
    entry.routeId &&
    delivered(entry) &&
    (entry.effect === 'route_changed' || entry.effect === 'navigated')
  ) {
    markActVisited(memory, 'route', entry.routeId);
  }
  if (toggleDetected) memory.toggleBlockedTargetKey = targetKey;
  return { entry, toggleDetected, activationCount };
}

/** Render only bounded ledger metadata into the system prompt. */
export function buildActWorkingMemoryPrompt(memory) {
  const ledger = Array.isArray(memory?.ledger)
    ? memory.ledger.slice(-ACT_WORKING_MEMORY_CAPS.maxEntries)
    : [];
  if (!ledger.length) return '';
  const lines = ledger.map((entry) => {
    const label = capPageText(entry.label || entry.action, ACT_WORKING_MEMORY_CAPS.maxLabelChars);
    const targetCount = ledger.filter(
      (candidate) =>
        candidate.targetKey &&
        candidate.targetKey === entry.targetKey &&
        MUTATING_ACTIONS.has(candidate.action)
    ).length;
    const effect =
      entry.effect === 'opened'
        ? `opened ${entry.added} controls`
        : entry.effect === 'closed'
          ? `closed ${entry.removed} controls`
          : entry.effect.replace('_', ' ');
    const actionName = String(entry.action || '')
      .replace(/^page_/u, '')
      .replace(/_/gu, ' ');
    const suffix =
      targetCount % 100 >= 11 && targetCount % 100 <= 13
        ? 'th'
        : { 1: 'st', 2: 'nd', 3: 'rd' }[targetCount % 10] || 'th';
    return `${entry.step}. ${actionName} "${label}"${entry.role ? ` (${entry.role})` : ''} → ${effect}${targetCount > 1 ? ` · ${targetCount}${suffix} activation of this control` : ''}`;
  });
  return `RECENT PAGE ACTIONS (automatic, untrusted, this run only):\n${lines.join('\n')}`.slice(
    0,
    ACT_WORKING_MEMORY_CAPS.maxPromptChars
  );
}

/** Count quota entries that count as done; skipped entries never count. */
export function countActQuotaDone(quota) {
  return (Array.isArray(quota?.done) ? quota.done : []).filter((entry) => entry?.status === 'done')
    .length;
}

/** Resolve the checklist over the live planner status vocabulary. */
export function isActPlanResolved(planner) {
  return (
    Array.isArray(planner?.subGoals) &&
    planner.subGoals.length > 0 &&
    planner.subGoals.every((goal) => RESOLVED_STEP_STATUSES.has(goal?.status))
  );
}

/** Recompute the terminal timestamp from the same predicates everywhere. */
export function refreshActPlannerCompletion(planner) {
  if (!planner || typeof planner !== 'object') return false;
  if (isActPlanResolved(planner) && isActQuotaComplete(planner)) planner.completedAt ||= Date.now();
  else planner.completedAt = null;
  return Boolean(planner.completedAt);
}

/**
 * Count an item only once in an active bounded quota.
 * @param {object} planner
 * @param {string} item
 * @param {'done'|'skipped'} [status]
 * @param {string} [itemId] Stable item identity; falls back to the label.
 * @returns {{added: boolean, count: number, error?: string}}
 */
export function addActQuotaItem(planner, item, status = 'done', itemId = '') {
  const quota = planner?.quota;
  const count = countActQuotaDone(quota);
  if (!quota || !Array.isArray(quota.done) || !QUOTA_ENTRY_STATUSES.has(status)) {
    return { added: false, count };
  }
  const label = capPageText(item, ACT_WORKING_MEMORY_CAPS.maxLabelChars);
  const identity = capPageText(itemId, ACT_WORKING_MEMORY_CAPS.maxLabelChars);
  const key = pageStateHash(
    (identity ? `id:${identity}` : label).toLowerCase().replace(/\s+/gu, ' ').trim()
  );
  if (!label || !key || quota.done.some((entry) => entry.key === key)) {
    return { added: false, count, error: 'PAGE_QUOTA_ITEM_DUPLICATE' };
  }
  const target = Math.max(0, Math.min(ACT_PLANNER_LIMITS.maxQuotaItems, Number(quota.target) || 0));
  if (count >= target) return { added: false, count, error: 'PAGE_QUOTA_LIMIT' };
  // Skipped items are display-only; bound them so they cannot grow the quota.
  if (
    status === 'skipped' &&
    quota.done.filter((entry) => entry.status === 'skipped').length >=
      ACT_PLANNER_LIMITS.maxSubGoals
  ) {
    return { added: false, count, error: 'PAGE_QUOTA_LIMIT' };
  }
  const evidenceVersion = Math.max(0, Math.floor(Number(planner.evidenceVersion) || 0));
  const previous = quota.done.at(-1);
  if (
    evidenceVersion < 1 ||
    (previous && evidenceVersion <= Number(previous.evidenceVersion || 0))
  ) {
    return { added: false, count, error: 'PAGE_QUOTA_EVIDENCE_REQUIRED' };
  }
  quota.done.push({ key, label, status, evidenceVersion });
  refreshActPlannerCompletion(planner);
  return { added: true, count: countActQuotaDone(quota) };
}

/** Testable quota completion predicate shared by planner and orchestrator. */
export function isActQuotaComplete(planner) {
  const quota = planner?.quota;
  if (!quota) return true;
  const target = Math.floor(Number(quota.target) || 0);
  return target > 0 && Array.isArray(quota.done) && countActQuotaDone(quota) >= target;
}
