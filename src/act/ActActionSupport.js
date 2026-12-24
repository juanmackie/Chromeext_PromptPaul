/**
 * @fileoverview Run-scoped Act budget accounting, action receipts, and approval cards.
 * @module actActionSupport
 */
import { MAX_APPROVAL_WAIT_EXTENSION_MS } from '../utils/runResilience.js';
// prettier-ignore
import { getPageActionSiteOrigin, isPageActionSensitiveOrigin } from '../utils/pageActionSitePolicies.js';
import { sanitizePageActionUrl } from '../utils/pageDom.js';
import { ACT_ACTION_BUDGETS, PAGE_ACTION_RECEIPT_DISPOSITIONS } from './ActLimits.js';
import { hasObservedPageScrollMovement } from './ActScrollState.js';
export const ACT_ACTION_BUDGET_WARNING_RATIO = 0.75;
const MAX_COMPARABLE_VALUE_CHARS = 160;
// prettier-ignore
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
  emitActWarning = (run, emit, code, action, message, extra = {}) => emit(run.id, { type: 'page_action_warning', code, action, message, ...extra }),
  emitActState = (run, emit, state, action, extra = {}) => emit(run.id, { type: 'page_action_state', state, action, ...extra });
export function trimMap(map, max) {
  while (map.size > max) map.delete(map.keys().next().value);
}
// prettier-ignore
export const isAlreadySatisfiedPageAction = (actionName, args = {}, target = null) => {
  if (!target || target.sensitive === true || typeof target.value !== 'string') return false;
  const low = (value) =>
    String(value ?? '')
      .trim()
      .toLowerCase();
  if (actionName === 'page_input') {
    if (args?.submit === true || String(args?.mode || 'replace') === 'append') return false;
    const text = typeof args?.text === 'string' ? args.text : '';
    return Boolean(text) && text.length <= MAX_COMPARABLE_VALUE_CHARS && target.value === text;
  }
  if (actionName === 'page_select') {
    const option = low(args?.option);
    return Boolean(option) && option.length <= MAX_COMPARABLE_VALUE_CHARS && target.value.trim().toLowerCase() === option && target.value.length <= MAX_COMPARABLE_VALUE_CHARS;
  }
  if (actionName === 'page_set_value') {
    const value = low(args?.value);
    return Boolean(value) && value.length <= MAX_COMPARABLE_VALUE_CHARS && target.value.trim().toLowerCase() === value;
  }
  return false;
};
// prettier-ignore
export function consumePageActionBudget(run, bucket, actionName, emit) {
  const pa = run.pageActions;
  const count = Number(pa.budgets?.[bucket] || 0);
  const limit = ACT_ACTION_BUDGETS[bucket];
  if (count >= limit) {
    return {
      ok: false,
      result: {
        error: 'PAGE_ACTION_LIMIT',
        budget: bucket,
        message: `The ${bucket} page-action budget was reached for this run (${limit}).`,
      },
    };
  }
  pa.budgets[bucket] = count + 1;
  pa.actions += 1;
  const warningAt = Math.ceil(limit * ACT_ACTION_BUDGET_WARNING_RATIO);
  if (count + 1 >= warningAt && !pa.budgetWarnings.has(bucket)) {
    pa.budgetWarnings.add(bucket);
    emitActWarning(run, emit, 'PAGE_ACTION_BUDGET_WARNING', actionName, `The ${bucket} page-action budget is nearly exhausted. Finish or summarize this part of the task soon.`, {
      budget: bucket,
      actions: count + 1,
      limit,
    });
  }
  return { ok: true };
}
export function refundPageActionBudget(run, bucket) {
  const count = Number(run?.pageActions?.budgets?.[bucket] || 0);
  if (count <= 0) return;
  run.pageActions.budgets[bucket] = count - 1;
  run.pageActions.actions = Math.max(0, Number(run.pageActions.actions || 0) - 1);
}
// prettier-ignore
export function buildPageActionReceipt(actionName, result, previousSnapshot, nextSnapshot, navigationObserved, unexpectedNavigation = false) {
  if (actionName === 'page_scroll') {
    const changed = hasObservedPageScrollMovement(previousSnapshot, nextSnapshot);
    return actionReceipt(changed ? 'delivered_verified' : 'delivered_unverified', 'scroll_position', { changed });
  }
  if (unexpectedNavigation) {
    return unverifiedReceipt('page_changed_during_action', { changed: true });
  }
  const supplied = result?.actionReceipt;
  const disposition = String(supplied?.disposition || '');
  if (supplied && typeof supplied === 'object' && PAGE_ACTION_RECEIPT_DISPOSITIONS.has(disposition)) {
    const source = supplied.evidence || {};
    const evidence = { kind: String(source.kind || 'executor_observation').slice(0, 64) };
    for (const key of ['matched', 'changed', 'pageEffectObserved']) {
      if (typeof source[key] === 'boolean') evidence[key] = source[key];
    }
    if (source.scope) evidence.scope = String(source.scope).slice(0, 32);
    return { disposition, evidence };
  }
  if (actionName === 'page_get_state') {
    return verifiedReceipt('snapshot_captured', { snapshotId: nextSnapshot?.snapshotId || '' });
  }
  if (actionName === 'page_wait' || actionName === 'page_batch') {
    return verifiedReceipt('read_only_observation', { changed: Boolean(nextSnapshot) });
  }
  if (navigationObserved) {
    return verifiedReceipt('navigation_observed', { url: nextSnapshot?.url || '' });
  }
  if (actionName === 'page_click' && result?.success === true && previousSnapshot?.routeId && nextSnapshot?.routeId && previousSnapshot.routeId !== nextSnapshot.routeId) {
    return verifiedReceipt('route_changed');
  }
  return unverifiedReceipt(result?.success === true ? 'executor_success_without_postcondition' : 'not_delivered', {
    changed: Boolean(previousSnapshot?.fingerprint) && Boolean(nextSnapshot?.fingerprint) && previousSnapshot.fingerprint !== nextSnapshot.fingerprint,
  });
}
// prettier-ignore
export function requestPageActionConfirmation(deps, run, actionName, args, target, policy) {
  const { assertActive, emitEvent, extendDeadline } = deps;
  assertActive(run);
  if (run.pageActions.pendingConfirmation) {
    const error = new Error('Another page action is already waiting for approval.');
    error.code = 'PAGE_ACTION_CONFIRMATION_PENDING';
    throw error;
  }
  const confirmationId = `confirm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const label = String(target?.label || target?.name || target?.text || target?.tag || 'page control')
    .trim()
    .slice(0, 120);
  const summary = `${actionName.replace(/^page_/, '')} ${label}`.trim();
  const snapshot = run.pageActions.snapshot;
  let origin = '';
  try {
    origin = new URL(target?.frameOrigin || snapshot?.url || '').hostname;
  } catch (_) {
    origin = '';
  }
  const contextTitle = String(snapshot?.title || '')
    .trim()
    .slice(0, 120);
  let destination = '';
  let destinationOrigin = '';
  let destinationHasQueryOrFragment = false;
  try {
    if (target?.href) {
      const targetUrl = new URL(target.href);
      destination = sanitizePageActionUrl(targetUrl.href).slice(0, 240);
      destinationOrigin = targetUrl.hostname.slice(0, 120);
      destinationHasQueryOrFragment = target?.linkHasQueryOrFragment === true || Boolean(targetUrl.search || targetUrl.hash);
    }
  } catch (_) {
    destination = '';
    destinationOrigin = '';
  }
  const siteOrigin = getPageActionSiteOrigin(target?.frameOrigin || snapshot?.url);
  const documentOrigin = getPageActionSiteOrigin(snapshot?.url || run.pageActions.documentUrl);
  return new Promise((resolve, reject) => {
    const timeoutMs = Math.min(MAX_APPROVAL_WAIT_EXTENSION_MS, Math.max(1_000, Number(run.config.pageActionConfirmationTimeoutMs) || MAX_APPROVAL_WAIT_EXTENSION_MS));
    const timer = setTimeout(() => {
      const pending = run.pageActions.pendingConfirmation;
      if (!pending || pending.id !== confirmationId) return;
      emitEvent(run.id, {
        type: 'page_action_decision',
        confirmationId,
        approved: false,
        approveAll: false,
        timedOut: true,
        action: actionName,
      });
      pending.resolve(false, true);
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      if (run.pageActions.pendingConfirmation?.id !== confirmationId) return;
      run.pageActions.pendingConfirmation = null;
      reject(new DOMException('The run was aborted.', 'AbortError'));
    };
    run.abortController.signal.addEventListener('abort', onAbort, { once: true });
    run.pageActions.pendingConfirmation = {
      id: confirmationId,
      action: actionName,
      siteOrigin,
      documentOrigin,
      resolve: (approved, timedOut = false) => {
        clearTimeout(timer);
        run.abortController.signal.removeEventListener('abort', onAbort);
        run.pageActions.pendingConfirmation = null;
        extendDeadline(run);
        run.pageActions.confirmationTimedOut = timedOut;
        run.pageActions.lastDecisionOutcome = approved ? null : timedOut ? 'needs_confirmation' : 'declined';
        if (approved) run.pageActions.lastDeniedAction = null;
        else if (!timedOut) {
          run.pageActions.lastDeniedAction = {
            action: String(actionName).slice(0, 64),
            at: Date.now(),
          };
        }
        resolve(Boolean(approved));
      },
      reject: onAbort,
    };
    run.resilience.approvalWaitStartedAt = Date.now();
    emitEvent(run.id, {
      type: 'page_action_confirmation',
      confirmationId,
      action: actionName,
      args: { ...args, text: undefined },
      summary,
      origin: origin.slice(0, 120),
      siteOrigin,
      siteTrustAllowed: !isPageActionSensitiveOrigin(siteOrigin) && !isPageActionSensitiveOrigin(documentOrigin),
      destination,
      destinationOrigin,
      destinationHasQueryOrFragment,
      inputPreview: actionName === 'page_input' && target?.sensitive !== true && typeof args.text === 'string' ? args.text.slice(0, 280) : undefined,
      title: contextTitle,
      target: { label, tag: target?.tag || '', risk: policy.risk },
      risk: policy.risk,
      reason: policy.reason,
    });
  });
}
