/**
 * @fileoverview Run-scoped Act budget accounting, action receipts, and approval cards.
 * @module actActionSupport
 */
import { MAX_APPROVAL_WAIT_EXTENSION_MS as MAX_WAIT } from '../utils/runResilience.js';
import {
  getPageActionSiteOrigin,
  isPageActionSensitiveOrigin,
} from '../utils/pageActionSitePolicies.js';
import { randomId } from '../utils/ids.js';
import { sanitizePageActionUrl } from '../utils/pageDom.js';
import {
  ACT_ACTION_BUDGETS,
  PAGE_ACTION_RECEIPT_DISPOSITIONS as DISPOSITIONS,
} from './ActLimits.js';
import { hasObservedPageScrollMovement } from './ActScrollState.js';
const ACT_ACTION_BUDGET_WARNING_RATIO = 0.75;
const MAX_VALUE_CHARS = 160;
const boundedText = (value, max) =>
  String(value ?? '')
    .trim()
    .slice(0, max);
export const actOk = (result) => ({ success: true, result }),
  actBlocked = (error, message, extra = {}) => actOk({ error, message, ...extra }),
  actionReceipt = (disposition, kind, extra = {}) => ({
    disposition,
    evidence: { kind, ...extra },
  }),
  notDeliveredReceipt = (kind, extra) => actionReceipt('not_delivered', kind, extra),
  unverifiedReceipt = (kind, extra) => actionReceipt('delivered_unverified', kind, extra),
  verifiedReceipt = (kind, extra) => actionReceipt('delivered_verified', kind, extra),
  actTargetLabel = (target) => target?.label || target?.name || target?.tag,
  actTargetSummary = (target, risk) => (target ? { label: actTargetLabel(target), risk } : null),
  emitActWarning = (run, emit, code, action, message, extra = {}) =>
    emit(run.id, { type: 'page_action_warning', code, action, message, ...extra }),
  emitActState = (run, emit, state, action, extra = {}) =>
    emit(run.id, { type: 'page_action_state', state, action, ...extra });
const approvalLabel = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .slice(0, 120);
export const pageActionHighRiskApprovalKey = (actionName, target, origin) => {
  const label = approvalLabel(target?.label || target?.name || target?.text || target?.tag || '');
  if (!actionName || !origin || !label) return '';
  return `${origin}|${actionName}|${label}`.slice(0, 320);
};
export function trimMap(map, max) {
  while (map.size > max) map.delete(map.keys().next().value);
}
const comparableValue = (actionName, args) => {
  if (actionName === 'page_input') return typeof args?.text === 'string' ? args.text : '';
  const raw =
    actionName === 'page_select'
      ? args?.option
      : actionName === 'page_set_value'
        ? args?.value
        : null;
  return raw == null ? '' : String(raw).trim().toLowerCase();
};
export const isAlreadySatisfiedPageAction = (actionName, args = {}, target = null) => {
  if (!target || target.sensitive === true || typeof target.value !== 'string') return false;
  const value = comparableValue(actionName, args);
  if (!value || value.length > MAX_VALUE_CHARS) return false;
  if (actionName === 'page_input')
    return (
      args?.submit !== true &&
      String(args?.mode || 'replace') !== 'append' &&
      target.value === value
    );
  if (actionName === 'page_select' && target.value.length > MAX_VALUE_CHARS) return false;
  return target.value.trim().toLowerCase() === value;
};
export const consumePageActionBudget = (run, bucket, actionName, emit) => {
  const pa = run.pageActions;
  const count = Number(pa.budgets?.[bucket] || 0);
  const limit = ACT_ACTION_BUDGETS[bucket];
  if (count >= limit) {
    const result = { error: 'PAGE_ACTION_LIMIT', budget: bucket, message: 'Budget reached.' };
    return { ok: false, result };
  }
  const next = count + 1;
  pa.budgets[bucket] = next;
  pa.actions += 1;
  const warningAt = Math.ceil(limit * ACT_ACTION_BUDGET_WARNING_RATIO);
  if (next >= warningAt && !pa.budgetWarnings.has(bucket)) {
    pa.budgetWarnings.add(bucket);
    emitActWarning(
      run,
      emit,
      'PAGE_ACTION_BUDGET_WARNING',
      actionName,
      `${bucket} budget nearly exhausted.`,
      { budget: bucket, actions: next, limit }
    );
  }
  return { ok: true };
};
export const refundPageActionBudget = (run, bucket) => {
  const pa = run?.pageActions;
  const count = Number(pa?.budgets?.[bucket] || 0);
  if (count <= 0) return;
  pa.budgets[bucket] = count - 1;
  pa.actions = Math.max(0, Number(pa.actions || 0) - 1);
};
export function buildPageActionReceipt(
  actionName,
  result,
  previousSnapshot,
  nextSnapshot,
  navigationObserved,
  unexpectedNavigation = false
) {
  if (unexpectedNavigation)
    return unverifiedReceipt('page_changed_during_action', { changed: true });
  const supplied = result?.actionReceipt;
  const disposition = String(supplied?.disposition || '');
  if (supplied && typeof supplied === 'object' && DISPOSITIONS.has(disposition)) {
    const source = supplied.evidence || {};
    const evidence = { kind: String(source.kind || 'executor_observation').slice(0, 64) };
    for (const key of ['matched', 'changed', 'pageEffectObserved']) {
      if (typeof source[key] === 'boolean') evidence[key] = source[key];
    }
    if (source.scope) evidence.scope = String(source.scope).slice(0, 32);
    if (result?.settle?.skipped === true) evidence.settleSkipped = true;
    return { disposition, evidence };
  }
  if (actionName === 'page_scroll') {
    const changed = hasObservedPageScrollMovement(previousSnapshot, nextSnapshot);
    return actionReceipt(
      changed ? 'delivered_verified' : 'delivered_unverified',
      'scroll_position',
      { changed }
    );
  }
  if (actionName === 'page_get_state')
    return verifiedReceipt('snapshot_captured', { snapshotId: nextSnapshot?.snapshotId || '' });
  if (actionName === 'page_wait' || actionName === 'page_batch')
    return verifiedReceipt('read_only_observation', { changed: Boolean(nextSnapshot) });
  if (navigationObserved)
    return verifiedReceipt('navigation_observed', { url: nextSnapshot?.url || '' });
  if (
    actionName === 'page_click' &&
    result?.success === true &&
    previousSnapshot?.routeId &&
    nextSnapshot?.routeId &&
    previousSnapshot.routeId !== nextSnapshot.routeId
  )
    return verifiedReceipt('route_changed');
  const prev = previousSnapshot?.fingerprint;
  const next = nextSnapshot?.fingerprint;
  return unverifiedReceipt(
    result?.success === true ? 'executor_success_without_postcondition' : 'not_delivered',
    { changed: Boolean(prev && next && prev !== next) }
  );
}
const EMPTY_DEST = { destination: '', destinationOrigin: '', destinationHasQueryOrFragment: false };
const destinationOf = (target) => {
  if (!target?.href) return EMPTY_DEST;
  try {
    const url = new URL(target.href);
    return {
      destination: sanitizePageActionUrl(url.href).slice(0, 240),
      destinationOrigin: url.hostname.slice(0, 120),
      destinationHasQueryOrFragment:
        target.linkHasQueryOrFragment === true || Boolean(url.search || url.hash),
    };
  } catch (_) {
    return EMPTY_DEST;
  }
};
export function requestPageActionConfirmation(deps, run, actionName, args, target, policy) {
  const { assertActive, emitEvent, extendDeadline } = deps;
  const pa = run.pageActions;
  const signal = run.abortController.signal;
  assertActive(run);
  if (pa.pendingConfirmation)
    throw Object.assign(new Error('Approval pending.'), {
      code: 'PAGE_ACTION_CONFIRMATION_PENDING',
    });
  const id = `confirm-${randomId()}`;
  const label = boundedText(
    target?.label || target?.name || target?.text || target?.tag || 'page control',
    120
  );
  const summary = `${actionName.replace(/^page_/, '')} ${label}`.trim();
  const snapshot = pa.snapshot;
  let origin = '';
  try {
    origin = new URL(target?.frameOrigin || snapshot?.url || '').hostname;
  } catch (_) {
    origin = '';
  }
  const siteOrigin = getPageActionSiteOrigin(target?.frameOrigin || snapshot?.url);
  const documentOrigin = getPageActionSiteOrigin(snapshot?.url || pa.documentUrl);
  const highRiskApprovalKey =
    policy.risk === 'high' ? pageActionHighRiskApprovalKey(actionName, target, siteOrigin) : '';
  const { destination, destinationOrigin, destinationHasQueryOrFragment } = destinationOf(target);
  return new Promise((resolve, reject) => {
    const timeoutMs = Math.min(
      MAX_WAIT,
      Math.max(1_000, Number(run.config.pageActionConfirmationTimeoutMs) || MAX_WAIT)
    );
    const timer = setTimeout(() => {
      const pending = pa.pendingConfirmation;
      if (!pending || pending.id !== id) return;
      emitEvent(run.id, {
        type: 'page_action_decision',
        confirmationId: id,
        approved: false,
        approveAll: false,
        timedOut: true,
        action: actionName,
      });
      pending.resolve(false, true);
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      if (pa.pendingConfirmation?.id !== id) return;
      pa.pendingConfirmation = null;
      reject(new DOMException('The run was aborted.', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pa.pendingConfirmation = {
      id,
      action: actionName,
      siteOrigin,
      documentOrigin,
      highRiskApprovalKey,
      resolve: (approved, timedOut = false) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        pa.pendingConfirmation = null;
        extendDeadline(run);
        pa.parkedForUser = timedOut === true;
        pa.confirmationTimedOut = timedOut;
        pa.lastDecisionOutcome = approved ? null : timedOut ? 'needs_confirmation' : 'declined';
        if (approved) pa.lastDeniedAction = null;
        else if (!timedOut)
          pa.lastDeniedAction = { action: String(actionName).slice(0, 64), at: Date.now() };
        resolve(Boolean(approved));
      },
      reject: onAbort,
    };
    run.resilience.approvalWaitStartedAt = Date.now();
    emitEvent(run.id, {
      type: 'page_action_confirmation',
      confirmationId: id,
      action: actionName,
      args: { ...args, text: undefined },
      summary,
      origin: origin.slice(0, 120),
      siteOrigin,
      siteTrustAllowed:
        !isPageActionSensitiveOrigin(siteOrigin) && !isPageActionSensitiveOrigin(documentOrigin),
      destination,
      destinationOrigin,
      destinationHasQueryOrFragment,
      inputPreview:
        actionName === 'page_input' && target?.sensitive !== true && typeof args.text === 'string'
          ? args.text.slice(0, 280)
          : undefined,
      title: boundedText(snapshot?.title, 120),
      target: { label, tag: target?.tag || '', risk: policy.risk },
      risk: policy.risk,
      reason: policy.reason,
    });
  });
}
