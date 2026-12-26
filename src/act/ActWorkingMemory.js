/**
 * @fileoverview Bounded, run-scoped memory of page actions and route visits.
 * @module ActWorkingMemory
 */
import { capPageText, pageStateHash, sanitizePageActionUrl } from '../utils/pageDom.js';
import { ACT_PLANNER_LIMITS, ACT_WORKING_MEMORY_CAPS } from './ActLimits.js';
export { ACT_WORKING_MEMORY_CAPS } from './ActLimits.js';
const LIMITS = ACT_PLANNER_LIMITS;
const CAPS = ACT_WORKING_MEMORY_CAPS;
const RECEIPTS = new Set('delivered_verified delivered_unverified not_delivered'.split(' ')),
  QUOTA_STATUSES = new Set(['done', 'skipped']),
  RESOLVED_STATUSES = new Set(['completed', 'skipped']),
  MUTATING_ACTIONS = new Set(
    'page_click page_select page_input page_keypress page_set_value'.split(' ')
  );
const hintText = (value, max) => capPageText(value, max).toLowerCase().replace(/\s+/gu, ' ').trim();
const receiptOf = (receipt) =>
  RECEIPTS.has(receipt?.disposition)
    ? receipt.disposition
    : RECEIPTS.has(receipt)
      ? receipt
      : 'not_delivered';
export const createActWorkingMemory = () => ({
  ledger: [],
  visited: [],
  nextStep: 1,
  toggleBlockedTargetKey: '',
});
export const makeActTargetKey = (target = {}) => {
  const label = capPageText(target.label || target.name || target.tag, 120);
  const role = capPageText(target.role, 48).toLowerCase();
  const tag = capPageText(target.tag, 32).toLowerCase();
  const type = capPageText(target.type, 32).toLowerCase();
  const domId = hintText(target.domId, 96);
  const name = hintText(target.name, 96);
  const labelIdentity = label.toLowerCase().replace(/\s+/gu, ' ').trim();
  const sharedName =
    ['radio', 'checkbox', 'option'].includes(role) || ['radio', 'checkbox'].includes(type);
  return pageStateHash(
    JSON.stringify([
      capPageText(target.frameOrigin, 96).toLowerCase(),
      role,
      tag,
      target.href ? sanitizePageActionUrl(target.href) : '',
      ...(domId ? [domId] : [name, name && !sharedName ? '' : labelIdentity]),
    ])
  );
};
export const deriveActActionEffect = (input = {}) => {
  if (input.navigated === true) return 'navigated';
  if (input.routeChanged === true || input.actionReceipt?.evidence?.kind === 'route_changed')
    return 'route_changed';
  const changes = Array.isArray(input.scopeDiff?.changes) ? input.scopeDiff.changes : [];
  if (changes.some((change) => change?.kind === 'added')) return 'opened';
  if (changes.some((change) => change?.kind === 'removed')) return 'closed';
  if (changes.length || input.scopeDiff?.fingerprintChanged === true) return 'changed';
  return 'none';
};
const snapshotScrollSignature = (snapshot) =>
  JSON.stringify({
    x: snapshot?.scroll?.x ?? null,
    y: snapshot?.scroll?.y ?? null,
    containers: (snapshot?.scrollContainers || []).map((entry) => [
      entry?.key ?? entry?.index ?? null,
      entry?.index ?? null,
      entry?.top ?? null,
      entry?.left ?? null,
    ]),
  });
const snapshotFocusSignature = (snapshot) => {
  const focused = snapshot?.focusedElement;
  if (!focused) return '';
  return JSON.stringify([
    focused.index ?? null,
    focused.frameOrigin || '',
    focused.tag || '',
    focused.role || '',
    focused.label || focused.name || '',
    focused.type || '',
  ]);
};
const SNAPSHOT_STATE_ELEMENT_KEYS = Object.freeze([
  'index',
  'tag',
  'role',
  'label',
  'name',
  'title',
  'placeholder',
  'text',
  'href',
  'target',
  'frameOrigin',
  'disabled',
  'checked',
  'expanded',
  'haspopup',
  'selected',
  'pressed',
  'current',
  'editable',
  'invalid',
  'sensitive',
  'value',
]);
const snapshotStateKeyCache = new WeakMap();
const matchesSnapshotStateSignature = (cached, snapshot) =>
  cached.fingerprint === snapshot.fingerprint &&
  cached.routeId === snapshot.routeId &&
  cached.url === snapshot.url &&
  cached.elements === snapshot.elements &&
  cached.elementsLength === snapshot.elements?.length &&
  cached.formNotices === snapshot.formNotices &&
  cached.formNoticesLength === snapshot.formNotices?.length &&
  cached.scrollContainers === snapshot.scrollContainers &&
  cached.focusedElement === snapshot.focusedElement &&
  Object.is(cached.scrollX, snapshot.scroll?.x) &&
  Object.is(cached.scrollY, snapshot.scroll?.y);
/**
 * Stable bounded identity for the complete semantic page state, including
 * controls merged from frames. A constant top-frame fingerprint cannot hide
 * frame, shadow, or nested-scroll changes from loop and toggle detection.
 * @param {object|null} snapshot
 * @returns {string}
 */
export function makeActSnapshotStateKey(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const cached = snapshotStateKeyCache.get(snapshot);
  if (cached && matchesSnapshotStateSignature(cached, snapshot)) return cached.key;
  const key = pageStateHash(
    JSON.stringify({
      fingerprint: String(snapshot.fingerprint || ''),
      url: String(snapshot.url || ''),
      routeId: String(snapshot.routeId || ''),
      scroll: snapshotScrollSignature(snapshot),
      focus: snapshotFocusSignature(snapshot),
      elements: (Array.isArray(snapshot.elements) ? snapshot.elements : []).map((element) =>
        SNAPSHOT_STATE_ELEMENT_KEYS.map((key) => element?.[key] ?? null)
      ),
      formNotices: snapshot.formNotices || [],
    })
  );
  snapshotStateKeyCache.set(snapshot, {
    key,
    fingerprint: snapshot.fingerprint,
    routeId: snapshot.routeId,
    url: snapshot.url,
    elements: snapshot.elements,
    elementsLength: snapshot.elements?.length,
    formNotices: snapshot.formNotices,
    formNoticesLength: snapshot.formNotices?.length,
    scrollContainers: snapshot.scrollContainers,
    focusedElement: snapshot.focusedElement,
    scrollX: snapshot.scroll?.x,
    scrollY: snapshot.scroll?.y,
  });
  return key;
}
export const markActVisited = (memory, kind, identity) => {
  if (!memory || typeof memory !== 'object') return false;
  if (!Array.isArray(memory.visited)) memory.visited = [];
  const value = `${kind}:${String(identity || '').slice(0, 32)}`;
  if (value.length <= kind.length + 1 || memory.visited.includes(value)) return false;
  memory.visited.push(value);
  memory.visited = memory.visited.slice(-CAPS.maxVisited);
  return true;
};
export const shouldBlockActTarget = (memory, targetKey) =>
  Boolean(targetKey && memory?.toggleBlockedTargetKey === targetKey);
const delivered = (entry) =>
  entry.receipt === 'delivered_verified' || entry.receipt === 'delivered_unverified';
export const recordActAction = (memory, input = {}) => {
  if (!memory || typeof memory !== 'object')
    return { entry: null, toggleDetected: false, activationCount: 0 };
  if (!Array.isArray(memory.ledger)) memory.ledger = [];
  if (!Array.isArray(memory.visited)) memory.visited = [];
  const target = input.target && typeof input.target === 'object' ? input.target : {};
  const targetKey = String(
    input.targetKey || (target.tag || target.role || target.label ? makeActTargetKey(target) : '')
  );
  const scopeChanges = Array.isArray(input.scopeDiff?.changes) ? input.scopeDiff.changes : [];
  const routeId = capPageText(input.routeId, 12);
  const entry = {
    step:
      Number.isInteger(input.step) && input.step > 0 ? input.step : Number(memory.nextStep) || 1,
    action: capPageText(input.action, 40),
    targetKey,
    label: capPageText(target.label || target.name || target.tag, CAPS.maxLabelChars),
    role: capPageText(target.role || target.tag, 48),
    receipt: receiptOf(input.receipt),
    effect: deriveActActionEffect(input),
    added: scopeChanges.filter((change) => change?.kind === 'added').length,
    removed: scopeChanges.filter((change) => change?.kind === 'removed').length,
    beforeFingerprint: capPageText(input.beforeFingerprint, 16),
    afterFingerprint: capPageText(input.afterFingerprint, 16),
  };
  memory.nextStep = entry.step + 1;
  const priorClicks = memory.ledger
    .slice(-5)
    .filter(
      (item) => item.targetKey === targetKey && item.action === 'page_click' && delivered(item)
    );
  const previousActivations = priorClicks.filter((item) => item.effect !== 'none').length;
  const activationCount =
    previousActivations +
    (MUTATING_ACTIONS.has(entry.action) && targetKey && delivered(entry) && entry.effect !== 'none'
      ? 1
      : 0);
  const lastClick = priorClicks.at(-1);
  const deliveredClick =
    entry.action === 'page_click' &&
    Boolean(targetKey) &&
    delivered(entry) &&
    Boolean(entry.beforeFingerprint) &&
    Boolean(entry.afterFingerprint);
  const priorPairs = priorClicks.filter(
    (item) =>
      item.beforeFingerprint === entry.beforeFingerprint &&
      item.afterFingerprint === entry.afterFingerprint
  ).length;
  const returned =
    Boolean(lastClick) &&
    lastClick.beforeFingerprint === entry.afterFingerprint &&
    lastClick.afterFingerprint !== entry.afterFingerprint;
  const toggleDetected = deliveredClick && Boolean(returned || priorPairs >= 2);
  memory.ledger.push(entry);
  memory.ledger = memory.ledger.slice(-CAPS.maxEntries);
  if (targetKey && delivered(entry)) {
    if (
      MUTATING_ACTIONS.has(entry.action) &&
      memory.toggleBlockedTargetKey &&
      memory.toggleBlockedTargetKey !== targetKey
    )
      memory.toggleBlockedTargetKey = '';
    markActVisited(memory, 'target', targetKey);
  }
  if (routeId && delivered(entry) && ['route_changed', 'navigated'].includes(entry.effect))
    markActVisited(memory, 'route', routeId);
  if (toggleDetected) memory.toggleBlockedTargetKey = targetKey;
  return { entry, toggleDetected, activationCount };
};
export function buildActWorkingMemoryPrompt(memory) {
  const ledger = Array.isArray(memory?.ledger) ? memory.ledger.slice(-CAPS.maxEntries) : [];
  if (!ledger.length) return '';
  const counts = new Map();
  for (const entry of ledger) {
    if (entry.targetKey && MUTATING_ACTIONS.has(entry.action))
      counts.set(entry.targetKey, (counts.get(entry.targetKey) || 0) + 1);
  }
  const suffixes = ['th', 'st', 'nd', 'rd'];
  const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : suffixes[n % 10] || 'th'}`;
  const lines = ledger.map((entry) => {
    const label = capPageText(entry.label || entry.action, CAPS.maxLabelChars);
    const count = counts.get(entry.targetKey) || 0;
    const effect =
      entry.effect === 'opened'
        ? `opened ${entry.added} controls`
        : entry.effect === 'closed'
          ? `closed ${entry.removed} controls`
          : entry.effect.replace('_', ' ');
    const actionName = String(entry.action || '')
      .replace(/^page_|_/gu, ' ')
      .trim();
    return `${entry.step}. ${actionName} "${label}"${entry.role ? ` (${entry.role})` : ''} → ${effect}${count > 1 ? ` · ${ordinal(count)} activation of this control` : ''}`;
  });
  return `RECENT PAGE ACTIONS (automatic, untrusted, this run only):\n${lines.join('\n')}`.slice(
    0,
    CAPS.maxPromptChars
  );
}
export const countActQuotaDone = (quota) =>
  (Array.isArray(quota?.done) ? quota.done : []).filter((entry) => entry?.status === 'done').length;
export const isActPlanResolved = (planner) =>
  Array.isArray(planner?.subGoals) &&
  planner.subGoals.length > 0 &&
  planner.subGoals.every((goal) => RESOLVED_STATUSES.has(goal?.status));
export const refreshActPlannerCompletion = (planner) => {
  if (!planner || typeof planner !== 'object') return false;
  if (isActPlanResolved(planner) && isActQuotaComplete(planner)) planner.completedAt ||= Date.now();
  else planner.completedAt = null;
  return Boolean(planner.completedAt);
};
export function addActQuotaItem(planner, item, status = 'done', itemId = '') {
  const quota = planner?.quota;
  const count = countActQuotaDone(quota);
  const denied = (error) => ({ added: false, count, error });
  if (!quota || !Array.isArray(quota.done) || !QUOTA_STATUSES.has(status))
    return { added: false, count };
  const label = capPageText(item, CAPS.maxLabelChars);
  const identity = capPageText(itemId, CAPS.maxLabelChars);
  const key = pageStateHash(
    (identity ? `id:${identity}` : label).toLowerCase().replace(/\s+/gu, ' ').trim()
  );
  if (!label || !key || quota.done.some((entry) => entry.key === key))
    return denied('PAGE_QUOTA_ITEM_DUPLICATE');
  const target = Math.max(0, Math.min(LIMITS.maxQuotaItems, Number(quota.target) || 0));
  if (count >= target) return denied('PAGE_QUOTA_LIMIT');
  if (
    status === 'skipped' &&
    quota.done.filter((entry) => entry.status === 'skipped').length >= LIMITS.maxSubGoals
  )
    return denied('PAGE_QUOTA_LIMIT');
  const evidenceVersion = Math.max(0, Math.floor(Number(planner.evidenceVersion) || 0));
  const previous = quota.done.at(-1);
  if (evidenceVersion < 1 || (previous && evidenceVersion <= Number(previous.evidenceVersion || 0)))
    return denied('PAGE_QUOTA_EVIDENCE_REQUIRED');
  quota.done.push({ key, label, status, evidenceVersion });
  refreshActPlannerCompletion(planner);
  return { added: true, count: countActQuotaDone(quota) };
}
export const isActQuotaComplete = (planner) => {
  const quota = planner?.quota;
  if (!quota) return true;
  const target = Math.floor(Number(quota.target) || 0);
  return target > 0 && Array.isArray(quota.done) && countActQuotaDone(quota) >= target;
};
