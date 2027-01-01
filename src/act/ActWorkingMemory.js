/**
 * @fileoverview Bounded, run-scoped memory of page actions and route visits.
 * @module ActWorkingMemory
 */
import { capPageText, pageStateHash, sanitizePageActionUrl } from '../utils/pageDom.js';
import {
  ACT_PLANNER_LIMITS,
  ACT_WORKING_MEMORY_CAPS,
  PAGE_ACTION_RECEIPT_DISPOSITIONS as RECEIPTS,
} from './ActLimits.js';
const LIMITS = ACT_PLANNER_LIMITS;
const CAPS = ACT_WORKING_MEMORY_CAPS;
export const QUOTA_STATUSES = new Set(['done', 'skipped']);
const RESOLVED_STATUSES = new Set(['completed', 'skipped']);
export const MUTATING_ACTIONS = new Set(
  'page_click page_select page_input page_keypress page_set_value'.split(' ')
);
const hintText = (value, max) => capPageText(value, max).toLowerCase().replace(/\s+/gu, ' ').trim();
const receiptOf = (receipt) =>
  RECEIPTS.has(receipt?.disposition) ? receipt.disposition : 'not_delivered';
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
const deriveActActionEffect = (input = {}) => {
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
const snapshotStateKeyCache = new WeakMap();
// The mutation variant ignores focus and scroll exactly like ActPageSignals' targeted-mutation
// state view; its serialized signature is therefore constant.
const EMPTY_SCROLL_STATE_SIGNATURE = '{"x":null,"y":null,"containers":[]}';
const matchesSnapshotStateSignature = (cached, snapshot) =>
  Boolean(cached) &&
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
const matchesSnapshotMutationStateSignature = (cached, snapshot) =>
  Boolean(cached) &&
  cached.fingerprint === snapshot.fingerprint &&
  cached.routeId === snapshot.routeId &&
  cached.url === snapshot.url &&
  cached.elements === snapshot.elements &&
  cached.elementsLength === snapshot.elements?.length &&
  cached.formNotices === snapshot.formNotices &&
  cached.formNoticesLength === snapshot.formNotices?.length;
/**
 * Serializes the bounded element fields as the row array the state fingerprint hashes.
 * @param {Array} elements
 * @returns {string}
 */
function serializeSnapshotStateElements(elements) {
  const rows = new Array(elements.length);
  for (let index = 0; index < elements.length; index += 1) {
    if (!(index in elements)) continue;
    const element = elements[index];
    rows[index] = [
      element?.index ?? null,
      element?.tag ?? null,
      element?.role ?? null,
      element?.label ?? null,
      element?.name ?? null,
      element?.title ?? null,
      element?.placeholder ?? null,
      element?.text ?? null,
      element?.href ?? null,
      element?.target ?? null,
      element?.frameOrigin ?? null,
      element?.disabled ?? null,
      element?.checked ?? null,
      element?.expanded ?? null,
      element?.haspopup ?? null,
      element?.selected ?? null,
      element?.pressed ?? null,
      element?.current ?? null,
      element?.editable ?? null,
      element?.invalid ?? null,
      element?.sensitive ?? null,
      element?.value ?? null,
    ];
  }
  return JSON.stringify(rows);
}
function ensureSnapshotStateSerialization(entry, snapshot) {
  if (matchesSnapshotMutationStateSignature(entry, snapshot)) return entry;
  const elements = Array.isArray(snapshot.elements) ? snapshot.elements : [];
  const target = entry || {};
  target.key = undefined;
  target.scrollContainers = undefined;
  target.focusedElement = undefined;
  target.scrollX = undefined;
  target.scrollY = undefined;
  target.fingerprint = snapshot.fingerprint;
  target.routeId = snapshot.routeId;
  target.url = snapshot.url;
  target.elements = snapshot.elements;
  target.elementsLength = snapshot.elements?.length;
  target.formNotices = snapshot.formNotices;
  target.formNoticesLength = snapshot.formNotices?.length;
  target.elementsJson = serializeSnapshotStateElements(elements);
  target.formNoticesJson = JSON.stringify(snapshot.formNotices || []);
  if (!entry) snapshotStateKeyCache.set(snapshot, target);
  return target;
}
function buildSnapshotStateJson(snapshot, scrollSignature, focusSignature, entry) {
  const formNoticesPart =
    entry.formNoticesJson === undefined ? '' : `,"formNotices":${entry.formNoticesJson}`;
  return (
    `{"fingerprint":${JSON.stringify(String(snapshot.fingerprint || ''))}` +
    `,"url":${JSON.stringify(String(snapshot.url || ''))}` +
    `,"routeId":${JSON.stringify(String(snapshot.routeId || ''))}` +
    `,"scroll":${JSON.stringify(scrollSignature)}` +
    `,"focus":${JSON.stringify(focusSignature)}` +
    `,"elements":${entry.elementsJson}` +
    `${formNoticesPart}}`
  );
}
function recomputeSnapshotStateKey(snapshot, entry) {
  const serialized = ensureSnapshotStateSerialization(entry, snapshot);
  const key = pageStateHash(
    buildSnapshotStateJson(
      snapshot,
      snapshotScrollSignature(snapshot),
      snapshotFocusSignature(snapshot),
      serialized
    )
  );
  serialized.key = key;
  serialized.scrollContainers = snapshot.scrollContainers;
  serialized.focusedElement = snapshot.focusedElement;
  serialized.scrollX = snapshot.scroll?.x;
  serialized.scrollY = snapshot.scroll?.y;
  return key;
}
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
  if (cached && cached.key !== undefined && matchesSnapshotStateSignature(cached, snapshot))
    return cached.key;
  return recomputeSnapshotStateKey(snapshot, cached);
}
/**
 * State key with focusedElement, scroll, and scrollContainers ignored, matching the
 * targeted-mutation page view. Recomputed from current element content on every call so
 * in-place snapshot mutation is reflected.
 * @param {object|null} snapshot
 * @returns {string}
 */
export function makeActSnapshotMutationStateKey(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  // Recompute from current element content every call so in-place mutation of a stored
  // snapshot stays observable, matching the previous ActPageSignals behavior that built a
  // fresh targeted view on each step. Caching here would return a stale key because the
  // shared serialization is keyed by element-array identity and length only.
  const elements = Array.isArray(snapshot.elements) ? snapshot.elements : [];
  const entry = {
    elementsJson: serializeSnapshotStateElements(elements),
    formNoticesJson: JSON.stringify(snapshot.formNotices || []),
  };
  return pageStateHash(buildSnapshotStateJson(snapshot, EMPTY_SCROLL_STATE_SIGNATURE, '', entry));
}
export const markActVisited = (memory, kind, identity) => {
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
const isActPlanResolved = (planner) =>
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
