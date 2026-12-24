/**
 * @fileoverview Run-local Act loop guards and progress/scroll state updates.
 * @module ActLoopGuards
 */
import { pageStateHash } from '../utils/pageDom.js';
import { shouldBlockActTarget } from './ActWorkingMemory.js';
// prettier-ignore
import { hasObservedPageScrollMovement, pageScrollLocationKey, pageScrollPositionKey, pageScrollStateKey, pageScrollVisitKey } from './ActScrollState.js';
import { hasObservedPageChange } from './ActPageSignals.js';
// prettier-ignore
import { actBlocked, actTargetLabel, emitActWarning, notDeliveredReceipt, trimMap } from './ActActionSupport.js';
export const MAX_UNPRODUCTIVE_SCROLLS_PER_STATE = 3,
  MAX_UNOPENED_ACT_SEARCHES = 6;
export const normalizeActQueryKey = (actionName, args = {}) => {
  const bound = (raw) => String(raw).trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 160);
  if (actionName === 'page_find_text') return bound(args?.query ?? '');
  if (actionName === 'page_input' && typeof args?.text === 'string') return bound(args.text);
  if (actionName === 'page_wait' && args?.text) return bound(args.text);
  return '';
};
// prettier-ignore
const pageInputTargetKind = (target = {}) => {
  const tag = String(target?.tag || '').toLowerCase();
  if (tag === 'select') return 'select';
  const role = String(target?.role || '').toLowerCase();
  if (role === 'slider' || role === 'spinbutton') return 'scalar';
  if (tag === 'input' && ['range', 'number', 'date', 'time', 'color'].includes(String(target?.type || '').toLowerCase())) return 'scalar';
  if (tag === 'input' || tag === 'textarea' || target?.editable === true) return '';
  return ['combobox', 'listbox'].includes(role) ? 'select' : '';
};
// prettier-ignore
export function routePageInputAction(actionName, args, target) {
  if (actionName !== 'page_input' || !target || target.sensitive === true || args.submit === true) return actionName;
  const kind = pageInputTargetKind(target);
  if (kind !== 'select' && kind !== 'scalar') return actionName;
  if (kind === 'select') args.option = args.text;
  else args.value = args.text;
  delete args.text;
  delete args.mode;
  return kind === 'select' ? 'page_select' : 'page_set_value';
}
// prettier-ignore
export function pageActionSignature(run, actionName, args, target) {
  const hv = (value) => (value ? pageStateHash(value) : '');
  const values = [actionName, args.index ?? null, args.option ?? null, args.key ?? null, args.count ?? null, args.submit === true, hv(args.value), args.mode ?? null, hv(args.text), actTargetLabel(target) || '', target?.text || '', target?.checked ?? null, hv(target?.value), run.pageActions.snapshot?.fingerprint || ''];
  return pageStateHash(JSON.stringify(values));
}
// prettier-ignore
export function buildScrollGuardState(run, actionName, args, targetKey) {
  if (actionName !== 'page_scroll') return { scrollProgressKey: '', scrollObservationStateKey: '' };
  const snap = run.pageActions.snapshot;
  const container = args.containerIndex != null ? snap?.scrollContainers?.find((entry) => entry.index === args.containerIndex) : null;
  const horizontal = ['left', 'right'].includes(args.direction);
  const target = args.containerIndex != null ? `container:${container?.key ?? container?.index ?? args.containerIndex}` : args.index != null ? `element:${targetKey}` : 'viewport';
  const position = args.containerIndex != null ? (horizontal ? container?.left : container?.top) : horizontal ? snap?.scroll?.x : snap?.scroll?.y;
  return { scrollProgressKey: pageStateHash(JSON.stringify([snap?.fingerprint || '', snap?.routeId || '', args.direction, snap?.focusedElement?.index ?? null, pageScrollPositionKey(snap), target, position])), scrollObservationStateKey: pageScrollStateKey(snap) };
}
export function clearScrollStall(run) {
  Object.assign(run.pageActions, {
    scrollStalled: false,
    scrollStallLocationKey: '',
    scrollStallRejectedCalls: 0,
    noProgressScrollCount: 0,
  });
  run.pageActions.scrollPositionVisits?.clear();
  run.pageActions.noProgressScrollKeys?.clear();
}
// prettier-ignore
const SCROLL_GUARDS = {
  stalled: { error: 'PAGE_SCROLL_STALLED', evidence: 'scroll_stall_blocked',
    message: 'Scrolling is blocked because repeated scrolls did not advance this task. Use page_find_text or follow an observed relevant link. This repeated request was not sent to the page.' },
  repeated: { error: 'PAGE_SCROLL_NO_PROGRESS', evidence: 'repeated_no_progress_scroll',
    message: 'A previous scroll from this position did not move the page, so the same target and direction were not dispatched again. Use another observed scroll container, search for the exact text, or follow an observed link.' },
  attempts: { error: 'PAGE_SCROLL_NO_PROGRESS', evidence: 'scroll_stall_blocked',
    message: 'Three scroll attempts produced no visible movement on this page. Search for the exact text with page_find_text, follow an observed link, or inspect a different page instead of trying more scroll targets.' },
};
const scrollBlock = (run, def) =>
  actBlocked(def.error, def.message, {
    handled: true,
    snapshot: run.pageActions.snapshot,
    actionReceipt: notDeliveredReceipt(def.evidence),
  });
// prettier-ignore
export function evaluateScrollGuards(run, { actionName, scrollProgressKey, scrollObservationStateKey }) {
  if (actionName !== 'page_scroll') return null;
  const pa = run.pageActions;
  if (pa.scrollStalled && pa.scrollStallLocationKey !== pageScrollLocationKey(run)) {
    clearScrollStall(run);
  }
  if (pa.scrollStalled) {
    pa.scrollStallRejectedCalls += 1;
    if (pa.scrollStallRejectedCalls >= 2) run.resilience.wrapUp = true;
    return scrollBlock(run, SCROLL_GUARDS.stalled);
  }
  if (scrollObservationStateKey) {
    if (pa.noProgressScrollStateKey && pa.noProgressScrollStateKey !== scrollObservationStateKey) {
      pa.noProgressScrollKeys?.clear();
      pa.noProgressScrollCount = 0;
    }
    pa.noProgressScrollStateKey = scrollObservationStateKey;
  }
  if (scrollProgressKey && pa.noProgressScrollKeys?.get(scrollProgressKey)) {
    return scrollBlock(run, SCROLL_GUARDS.repeated);
  }
  if (pa.noProgressScrollCount >= MAX_UNPRODUCTIVE_SCROLLS_PER_STATE) {
    return scrollBlock(run, SCROLL_GUARDS.attempts);
  }
  return null;
}
// prettier-ignore
const GUARD_DEFS = {
  repeatedQuery: { code: 'PAGE_ACTION_REPEATED_QUERY', evidence: 'repeated_query_blocked',
    message: 'This exact search query was already tried twice without verified progress, so it was not dispatched again. Open an observed matching result with page_click, refine the query with different terms, or summarize the verified findings instead of repeating the search.' },
  searchWithoutOpen: { code: 'PAGE_ACTION_SEARCH_WITHOUT_OPEN', evidence: 'search_without_open_blocked',
    message: 'Six consecutive searches produced no opened result, so this search was not dispatched. Open the best observed matching result with page_click instead of searching again, or summarize the verified findings. page_find_text is not a search and remains available for reading the current page.' },
  toggleLoop: { code: 'PAGE_ACTION_TOGGLE_LOOP', evidence: 'toggle_loop_blocked', snapshot: false, message: 'This control already toggled back to its previous state. The repeat activation was blocked; choose a different control or ask for guidance.' },
  repeatedAction: { code: 'PAGE_ACTION_LOOP_DETECTED', evidence: 'loop_blocked', handled: false,
    warning: 'The same page mutation was requested repeatedly without a visible page-state change. Inspect the page or ask the user for clarification.',
    message: 'The same page mutation was blocked after repeated attempts without a visible state change. Call page_get_state or ask the user for clarification.' },
  noProgress: { code: 'PAGE_ACTION_NO_PROGRESS', evidence: 'no_progress_blocked', handled: false,
    warning: 'Three page mutations in a row had no visible effect. Inspect the page or ask the user for clarification.',
    message: 'Three page mutations produced no page change and no verified result, so this one was blocked. Call page_get_state to inspect the page, try a different control, or ask the user for clarification.' },
};
function guardBlock(run, emit, actionName, def) {
  const { code, message, evidence, warning = message, snapshot = true, handled = true } = def;
  run.pageActions.loopWarnings += 1;
  emitActWarning(run, emit, code, actionName, warning);
  return actBlocked(code, message, {
    ...(handled ? { handled: true } : {}),
    ...(snapshot ? { snapshot: run.pageActions.snapshot } : {}),
    actionReceipt: notDeliveredReceipt(evidence),
  });
}
// prettier-ignore
export function evaluateQueryGuards(run, { actionName, repeatedQueryKey, searchAction }, emit) {
  const pa = run.pageActions;
  if (repeatedQueryKey) {
    pa.repeatedQueryCounts ||= new Map();
    if ((pa.repeatedQueryCounts.get(repeatedQueryKey) || 0) >= 2) return guardBlock(run, emit, actionName, GUARD_DEFS.repeatedQuery);
  }
  if (searchAction && (pa.unopenedSearchCount || 0) >= MAX_UNOPENED_ACT_SEARCHES) {
    return guardBlock(run, emit, actionName, GUARD_DEFS.searchWithoutOpen);
  }
  return null;
}
// prettier-ignore
export function evaluateMutationGuards(run, { actionName, isMutation, repeatsPreviousAction, stableTargetKey }, emit) {
  const pa = run.pageActions;
  if (isMutation && shouldBlockActTarget(pa.memory, stableTargetKey)) return guardBlock(run, emit, actionName, GUARD_DEFS.toggleLoop);
  if (isMutation && repeatsPreviousAction && pa.repeatedActionCount >= 2) return guardBlock(run, emit, actionName, GUARD_DEFS.repeatedAction);
  if (isMutation && (pa.noProgressMutationCount || 0) >= 3) return guardBlock(run, emit, actionName, GUARD_DEFS.noProgress);
  return null;
}
// prettier-ignore
export function updateQueryLoopState(run, { repeatedQueryKey, searchAction, receipt, navigationObserved, unexpectedNavigation }) {
  const pa = run.pageActions;
  if (repeatedQueryKey) {
    pa.repeatedQueryCounts ||= new Map();
    pa.repeatedQueryCounts.set(repeatedQueryKey, (pa.repeatedQueryCounts.get(repeatedQueryKey) || 0) + 1);
    trimMap(pa.repeatedQueryCounts, 12);
  }
  if (receipt?.disposition === 'delivered_verified' && (navigationObserved || unexpectedNavigation) && !searchAction) {
    pa.repeatedQueryCounts?.clear();
    pa.unopenedSearchCount = 0;
  }
  if (searchAction) pa.unopenedSearchCount = (pa.unopenedSearchCount || 0) + 1;
}
// prettier-ignore
export function updateScrollLoopState(run, { actionName, receipt, previousSnapshot, normalizedSnapshot, scrollProgressKey, scrollObservationStateKey }) {
  if (actionName !== 'page_scroll') return;
  const pa = run.pageActions;
  pa.noProgressScrollKeys ||= new Map();
  if (receipt?.disposition === 'delivered_unverified' && scrollProgressKey) {
    if (pa.noProgressScrollStateKey !== scrollObservationStateKey) {
      pa.noProgressScrollStateKey = scrollObservationStateKey;
      pa.noProgressScrollCount = 0;
    }
    pa.noProgressScrollCount += 1;
    pa.noProgressScrollKeys.set(scrollProgressKey, Date.now());
    trimMap(pa.noProgressScrollKeys, 12);
  } else if (hasObservedPageScrollMovement(previousSnapshot, normalizedSnapshot)) {
    pa.noProgressScrollKeys.clear();
    pa.noProgressScrollCount = 0;
    pa.noProgressScrollStateKey = pageScrollStateKey(normalizedSnapshot);
    pa.scrollPositionVisits ||= new Map();
    const key = pageScrollVisitKey(normalizedSnapshot);
    const priorVisits = pa.scrollPositionVisits.get(key) || 0;
    pa.scrollPositionVisits.set(key, priorVisits + 1);
    trimMap(pa.scrollPositionVisits, 16);
    if (priorVisits > 0) {
      pa.scrollStalled = true;
      pa.scrollStallLocationKey = pageScrollLocationKey(run);
      pa.scrollStallRejectedCalls = 0;
    }
  }
  if (pa.noProgressScrollCount >= MAX_UNPRODUCTIVE_SCROLLS_PER_STATE) {
    pa.scrollStalled = true;
    pa.scrollStallLocationKey = pageScrollLocationKey(run);
    pa.scrollStallRejectedCalls = 0;
  }
}
// prettier-ignore
export function updatePageActionLoopState(run, params) {
  const { actionName, isMutation, receipt, normalizedSnapshot, navigationObserved, unexpectedNavigation, repeatsPreviousAction, actionHash, result, changeSignals } = params;
  const pa = run.pageActions;
  if (isMutation) {
    pa.lastActionReceipt = receipt;
    pa.occludedTargetKey = '';
    pa.occludedRepeatCount = 0;
    pa.reverifiedAfterUnverified = false;
    pa.freshActionSnapshotAfterUnverified = Boolean(receipt?.disposition === 'delivered_unverified' && normalizedSnapshot && !navigationObserved && !unexpectedNavigation);
    if (repeatsPreviousAction) pa.repeatedActionCount += 1;
    else Object.assign(pa, { lastActionHash: actionHash, repeatedActionCount: 1 });
    pa.identicalObservationStreak = 0;
    const madeProgress = Boolean(result?.pageChanged) || receipt?.disposition === 'delivered_verified' || hasObservedPageChange(changeSignals);
    if (madeProgress) Object.assign(pa, { noProgressMutationCount: 0, repeatedActionCount: 0 });
    else pa.noProgressMutationCount = (pa.noProgressMutationCount || 0) + 1;
    return;
  }
  if (actionName === 'page_get_state') pa.freshActionSnapshotAfterUnverified = false;
  const changed = hasObservedPageChange(changeSignals);
  if (actionName === 'page_get_state' && (receipt?.disposition === 'delivered_verified' || changed)) {
    pa.noProgressMutationCount = 0;
    if ((pa.repeatedActionCount || 0) >= 2 || changed) {
      pa.repeatedActionCount = 0;
      pa.lastActionHash = '';
    }
  }
  const fingerprint = String(normalizedSnapshot?.fingerprint || '');
  pa.identicalObservationStreak = fingerprint && fingerprint === pa.lastObservedFingerprint ? (pa.identicalObservationStreak || 0) + 1 : 1;
  pa.lastObservedFingerprint = fingerprint;
  if (actionName === 'page_get_state' && receipt?.disposition === 'delivered_verified' && result?.snapshot) {
    pa.reverifiedAfterUnverified = true;
    pa.recoveryCheckpoint = null;
    if (run.config?.evalDryRun === true && pa.evalDryRunMutationIntercepted) {
      pa.evalDryRunFinalInspectionComplete = true;
    }
  }
}
