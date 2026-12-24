/**
 * @fileoverview Bounded, run-scoped memory of page actions and route visits.
 * @module ActWorkingMemory
 */
import { capPageText, pageStateHash, sanitizePageActionUrl } from '../utils/pageDom.js';
import { ACT_PLANNER_LIMITS, ACT_WORKING_MEMORY_CAPS } from './ActLimits.js';
export { ACT_WORKING_MEMORY_CAPS } from './ActLimits.js';
// prettier-ignore
const RECEIPTS = new Set(['delivered_verified', 'delivered_unverified', 'not_delivered']),
  QUOTA_ENTRY_STATUSES = new Set(['done', 'skipped']),
  RESOLVED_STEP_STATUSES = new Set(['completed', 'skipped']),
  MUTATING_ACTIONS = new Set(['page_click', 'page_select', 'page_input', 'page_keypress', 'page_set_value']);
export const createActWorkingMemory = () => ({
  ledger: [],
  visited: [],
  nextStep: 1,
  toggleBlockedTargetKey: '',
});
// prettier-ignore
export function makeActTargetKey(target = {}) {
  const label = capPageText(target.label || target.name || target.tag, 120);
  const href = target.href ? sanitizePageActionUrl(target.href) : '';
  const role = capPageText(target.role, 48).toLowerCase();
  const tag = capPageText(target.tag, 32).toLowerCase();
  const type = capPageText(target.type, 32).toLowerCase();
  const normalizeHint = (value) => capPageText(value, 96).toLowerCase().replace(/\s+/gu, ' ').trim();
  const domId = normalizeHint(target.domId);
  const name = normalizeHint(target.name);
  const labelIdentity = label.toLowerCase().replace(/\s+/gu, ' ').trim();
  const nameIsShared = ['radio', 'checkbox', 'option'].includes(role) || ['radio', 'checkbox'].includes(type);
  return pageStateHash(
    JSON.stringify([capPageText(target.frameOrigin, 96).toLowerCase(), role, tag, href, ...(domId ? [domId] : [name, name && !nameIsShared ? '' : labelIdentity])])
  );
}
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
export function markActVisited(memory, kind, identity) {
  if (!memory || typeof memory !== 'object') return false;
  if (!Array.isArray(memory.visited)) memory.visited = [];
  const value = `${kind}:${String(identity || '').slice(0, 32)}`;
  if (value.length <= kind.length + 1 || memory.visited.includes(value)) return false;
  memory.visited.push(value);
  memory.visited = memory.visited.slice(-ACT_WORKING_MEMORY_CAPS.maxVisited);
  return true;
}
// prettier-ignore
export const shouldBlockActTarget = (memory, targetKey) => Boolean(targetKey && memory?.toggleBlockedTargetKey === targetKey);
// prettier-ignore
const delivered = (entry) => entry.receipt === 'delivered_verified' || entry.receipt === 'delivered_unverified';
// prettier-ignore
export function recordActAction(memory, input = {}) {
  if (!memory || typeof memory !== 'object') return { entry: null, toggleDetected: false, activationCount: 0 };
  if (!Array.isArray(memory.ledger)) memory.ledger = [];
  if (!Array.isArray(memory.visited)) memory.visited = [];
  const target = input.target && typeof input.target === 'object' ? input.target : {};
  const targetKey = String(input.targetKey || (target.tag || target.role || target.label ? makeActTargetKey(target) : ''));
  const receipt = RECEIPTS.has(input.receipt?.disposition) ? input.receipt.disposition : RECEIPTS.has(input.receipt) ? input.receipt : 'not_delivered';
  const scopeChanges = Array.isArray(input.scopeDiff?.changes) ? input.scopeDiff.changes : [];
  const entry = {
    step: Number.isInteger(input.step) && input.step > 0 ? input.step : Number(memory.nextStep) || 1,
    action: capPageText(input.action, 40),
    targetKey,
    label: capPageText(target.label || target.name || target.tag, ACT_WORKING_MEMORY_CAPS.maxLabelChars),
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
  const priorClicks = memory.ledger.slice(-5).filter((item) => item.targetKey === targetKey && item.action === 'page_click' && delivered(item));
  const previousActivations = priorClicks.filter((item) => item.effect !== 'none');
  const mutatingActivation = MUTATING_ACTIONS.has(entry.action) && targetKey && delivered(entry) && entry.effect !== 'none';
  const activationCount = mutatingActivation ? previousActivations.length + 1 : previousActivations.length;
  const lastClick = priorClicks.at(-1);
  const deliveredClick = entry.action === 'page_click' && Boolean(targetKey) && delivered(entry) && Boolean(entry.beforeFingerprint) && Boolean(entry.afterFingerprint);
  const returnedToPriorState =
    deliveredClick && Boolean(lastClick) && lastClick.beforeFingerprint === entry.afterFingerprint && lastClick.afterFingerprint !== entry.afterFingerprint;
  const repeatedToggle =
    deliveredClick && priorClicks.filter((item) => item.beforeFingerprint === entry.beforeFingerprint && item.afterFingerprint === entry.afterFingerprint).length >= 2;
  const toggleDetected = Boolean(returnedToPriorState || repeatedToggle);
  memory.ledger.push(entry);
  memory.ledger = memory.ledger.slice(-ACT_WORKING_MEMORY_CAPS.maxEntries);
  if (targetKey && delivered(entry)) {
    if (MUTATING_ACTIONS.has(entry.action) && memory.toggleBlockedTargetKey && memory.toggleBlockedTargetKey !== targetKey) {
      memory.toggleBlockedTargetKey = '';
    }
    markActVisited(memory, 'target', targetKey);
  }
  if (entry.routeId && delivered(entry) && (entry.effect === 'route_changed' || entry.effect === 'navigated')) {
    markActVisited(memory, 'route', entry.routeId);
  }
  if (toggleDetected) memory.toggleBlockedTargetKey = targetKey;
  return { entry, toggleDetected, activationCount };
}
// prettier-ignore
export function buildActWorkingMemoryPrompt(memory) {
  const ledger = Array.isArray(memory?.ledger) ? memory.ledger.slice(-ACT_WORKING_MEMORY_CAPS.maxEntries) : [];
  if (!ledger.length) return '';
  const counts = new Map();
  for (const entry of ledger) {
    if (entry.targetKey && MUTATING_ACTIONS.has(entry.action)) {
      counts.set(entry.targetKey, (counts.get(entry.targetKey) || 0) + 1);
    }
  }
  const ordinal = (count) => {
    const suffix = count % 100 >= 11 && count % 100 <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[count % 10] || 'th';
    return `${count}${suffix}`;
  };
  const lines = ledger.map((entry) => {
    const label = capPageText(entry.label || entry.action, ACT_WORKING_MEMORY_CAPS.maxLabelChars);
    const count = counts.get(entry.targetKey) || 0;
    const effect = entry.effect === 'opened' ? `opened ${entry.added} controls` : entry.effect === 'closed' ? `closed ${entry.removed} controls` : entry.effect.replace('_', ' ');
    const actionName = String(entry.action || '')
      .replace(/^page_/u, '')
      .replace(/_/gu, ' ');
    return `${entry.step}. ${actionName} "${label}"${entry.role ? ` (${entry.role})` : ''} → ${effect}${count > 1 ? ` · ${ordinal(count)} activation of this control` : ''}`;
  });
  return `RECENT PAGE ACTIONS (automatic, untrusted, this run only):\n${lines.join('\n')}`.slice(0, ACT_WORKING_MEMORY_CAPS.maxPromptChars);
}
// prettier-ignore
export const countActQuotaDone = (quota) => (Array.isArray(quota?.done) ? quota.done : []).filter((entry) => entry?.status === 'done').length;
// prettier-ignore
export const isActPlanResolved = (planner) =>
  Array.isArray(planner?.subGoals) && planner.subGoals.length > 0 && planner.subGoals.every((goal) => RESOLVED_STEP_STATUSES.has(goal?.status));
export function refreshActPlannerCompletion(planner) {
  if (!planner || typeof planner !== 'object') return false;
  if (isActPlanResolved(planner) && isActQuotaComplete(planner)) planner.completedAt ||= Date.now();
  else planner.completedAt = null;
  return Boolean(planner.completedAt);
}
// prettier-ignore
export function addActQuotaItem(planner, item, status = 'done', itemId = '') {
  const quota = planner?.quota;
  const count = countActQuotaDone(quota);
  if (!quota || !Array.isArray(quota.done) || !QUOTA_ENTRY_STATUSES.has(status)) {
    return { added: false, count };
  }
  const label = capPageText(item, ACT_WORKING_MEMORY_CAPS.maxLabelChars);
  const identity = capPageText(itemId, ACT_WORKING_MEMORY_CAPS.maxLabelChars);
  const key = pageStateHash((identity ? `id:${identity}` : label).toLowerCase().replace(/\s+/gu, ' ').trim());
  if (!label || !key || quota.done.some((entry) => entry.key === key)) {
    return { added: false, count, error: 'PAGE_QUOTA_ITEM_DUPLICATE' };
  }
  const target = Math.max(0, Math.min(ACT_PLANNER_LIMITS.maxQuotaItems, Number(quota.target) || 0));
  if (count >= target) return { added: false, count, error: 'PAGE_QUOTA_LIMIT' };
  if (status === 'skipped' && quota.done.filter((entry) => entry.status === 'skipped').length >= ACT_PLANNER_LIMITS.maxSubGoals) {
    return { added: false, count, error: 'PAGE_QUOTA_LIMIT' };
  }
  const evidenceVersion = Math.max(0, Math.floor(Number(planner.evidenceVersion) || 0));
  const previous = quota.done.at(-1);
  if (evidenceVersion < 1 || (previous && evidenceVersion <= Number(previous.evidenceVersion || 0))) {
    return { added: false, count, error: 'PAGE_QUOTA_EVIDENCE_REQUIRED' };
  }
  quota.done.push({ key, label, status, evidenceVersion });
  refreshActPlannerCompletion(planner);
  return { added: true, count: countActQuotaDone(quota) };
}
export function isActQuotaComplete(planner) {
  const quota = planner?.quota;
  if (!quota) return true;
  const target = Math.floor(Number(quota.target) || 0);
  return target > 0 && Array.isArray(quota.done) && countActQuotaDone(quota) >= target;
}
