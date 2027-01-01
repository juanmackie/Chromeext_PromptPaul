/**
 * @fileoverview Run-local Act loop guards and progress/scroll state updates.
 * @module ActLoopGuards
 */
import { pageStateHash } from '../utils/pageDom.js';
import { makeActSnapshotStateKey, shouldBlockActTarget } from './ActWorkingMemory.js';
import {
  hasObservedPageScrollMovement,
  pageScrollLocationKey,
  pageScrollPositionKey,
  pageScrollStateKey,
  pageScrollVisitKey,
} from './ActScrollState.js';
import { hasObservedPageChange } from './ActPageSignals.js';
import {
  actBlocked,
  actTargetLabel,
  emitActWarning,
  notDeliveredReceipt,
  trimMap,
} from './ActActionSupport.js';
const MAX_UNPRODUCTIVE_SCROLLS_PER_STATE = 3,
  MAX_UNOPENED_ACT_SEARCHES = 6;
const MAX_LOOP_RECOVERY_RESETS = 2;
const MAX_SCROLL_STALL_REPEATS = 3;
const NO_PROGRESS_MUTATION_LIMIT = 3;
export const normalizeActQueryKey = (actionName, args = {}) => {
  const bound = (raw) => String(raw).trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 160);
  if (actionName === 'page_find_text') return bound(args?.query ?? '');
  if (actionName === 'page_input' && typeof args?.text === 'string') return bound(args.text);
  if (actionName === 'page_wait' && args?.text) return bound(args.text);
  return '';
};
const SCALAR_TYPES = new Set(['range', 'number', 'date', 'time', 'color']);
const pageInputTargetKind = (target = {}) => {
  const tag = String(target?.tag || '').toLowerCase();
  const role = String(target?.role || '').toLowerCase();
  if (tag === 'select') return 'select';
  if (role === 'slider' || role === 'spinbutton') return 'scalar';
  if (tag === 'input' && SCALAR_TYPES.has(String(target?.type || '').toLowerCase()))
    return 'scalar';
  if (tag === 'input' || tag === 'textarea' || target?.editable === true) return '';
  return ['combobox', 'listbox'].includes(role) ? 'select' : '';
};
export const routePageInputAction = (actionName, args, target) => {
  if (actionName !== 'page_input' || !target || target.sensitive === true || args.submit === true)
    return actionName;
  const kind = pageInputTargetKind(target);
  if (kind !== 'select' && kind !== 'scalar') return actionName;
  args[kind === 'select' ? 'option' : 'value'] = args.text;
  delete args.text;
  delete args.mode;
  return kind === 'select' ? 'page_select' : 'page_set_value';
};
export const pageActionSignature = (run, actionName, args, target) => {
  const h = (value) => (value ? pageStateHash(value) : '');
  const a = JSON.stringify([actionName, args.index ?? null, args.option ?? null]);
  const b = JSON.stringify([args.key ?? null, args.count ?? null, args.submit === true]);
  const c = JSON.stringify([h(args.value), args.mode ?? null, h(args.text)]);
  const d = JSON.stringify([
    actTargetLabel(target) || '',
    target?.text || '',
    target?.checked ?? null,
  ]);
  const e = JSON.stringify([h(target?.value), run.pageActions.snapshot?.fingerprint || '']);
  return pageStateHash([a, b, c, d, e].join('\u0000'));
};
export const buildScrollGuardState = (run, actionName, args, targetKey) => {
  if (actionName !== 'page_scroll') return { scrollProgressKey: '', scrollObservationStateKey: '' };
  const snap = run.pageActions.snapshot;
  const onContainer = args.containerIndex != null;
  const container = onContainer
    ? snap?.scrollContainers?.find((entry) => entry.index === args.containerIndex)
    : null;
  const horizontal = ['left', 'right'].includes(args.direction);
  const target = onContainer
    ? `container:${container?.key ?? container?.index ?? args.containerIndex}`
    : args.index != null
      ? `element:${targetKey}`
      : 'viewport';
  const position = onContainer
    ? horizontal
      ? container?.left
      : container?.top
    : horizontal
      ? snap?.scroll?.x
      : snap?.scroll?.y;
  const base = JSON.stringify([snap?.fingerprint || '', snap?.routeId || '', args.direction]);
  const focus = JSON.stringify([
    snap?.focusedElement?.index ?? null,
    pageScrollPositionKey(snap),
    target,
  ]);
  return {
    scrollProgressKey: pageStateHash(`${base}${focus}${position ?? ''}`),
    scrollObservationStateKey: pageScrollStateKey(snap),
  };
};
export const clearScrollStall = (run) => {
  const pa = run.pageActions;
  pa.scrollStalled = false;
  pa.scrollStallLocationKey = '';
  pa.scrollStallRejectedCalls = 0;
  pa.noProgressScrollCount = 0;
  pa.scrollPositionVisits?.clear();
  pa.noProgressScrollKeys?.clear();
};
const MUTATION_RECOVERY_STRATEGIES = Object.freeze([
  'Call page_get_state for a fresh snapshot.',
  'Call page_keypress Enter or page_find_text to reach the content another way.',
  'Choose a different observed control or target index.',
  'Use look_at_page if available, or ask the user when no alternative remains.',
]);
const SCROLL_RECOVERY_STRATEGIES = Object.freeze([
  'Call page_find_text to locate the needed content without scrolling.',
  'Scroll a specific scroll containerIndex instead of the window.',
  'Follow an observed link or inspect with page_get_state.',
  'Call page_update_plan to re-route the remaining steps.',
]);
const recoveryHint = (kind, strategies) => Object.freeze({ kind, strategies });
const SCROLL_GUARDS = {
  stalled: {
    code: 'PAGE_SCROLL_STALLED',
    evidence: 'scroll_stall_blocked',
    message: 'Repeated scrolls did not advance the task; use page_find_text or a link.',
    recoveryHint: recoveryHint('scroll_stalled', SCROLL_RECOVERY_STRATEGIES),
  },
  repeated: {
    code: 'PAGE_SCROLL_NO_PROGRESS',
    evidence: 'repeated_no_progress_scroll',
    message: 'This scroll had no effect before; try another container or page_find_text.',
    recoveryHint: recoveryHint('scroll_no_progress', SCROLL_RECOVERY_STRATEGIES),
  },
  attempts: {
    code: 'PAGE_SCROLL_NO_PROGRESS',
    evidence: 'scroll_stall_blocked',
    message: 'Three scroll attempts showed no movement; use page_find_text or another page.',
    recoveryHint: recoveryHint('scroll_no_progress', SCROLL_RECOVERY_STRATEGIES),
  },
};
const GUARD_DEFS = {
  repeatedQuery: {
    code: 'PAGE_ACTION_REPEATED_QUERY',
    evidence: 'repeated_query_blocked',
    message: 'Query tried twice without progress; open a result or refine the query.',
  },
  searchWithoutOpen: {
    code: 'PAGE_ACTION_SEARCH_WITHOUT_OPEN',
    evidence: 'search_without_open_blocked',
    message: 'Six searches opened no result; open the best result or summarize instead.',
  },
  toggleLoop: {
    code: 'PAGE_ACTION_TOGGLE_LOOP',
    evidence: 'toggle_loop_blocked',
    snapshot: false,
    message: 'Control toggled back to its previous state; the repeat was blocked.',
    recoveryHint: recoveryHint('toggle_loop', MUTATION_RECOVERY_STRATEGIES),
  },
  repeatedAction: {
    code: 'PAGE_ACTION_LOOP_DETECTED',
    evidence: 'loop_blocked',
    handled: false,
    warning: 'Repeated mutation had no visible state change; inspect or ask the user.',
    message: 'Same mutation blocked after no visible change; call page_get_state or ask.',
    recoveryHint: recoveryHint('action_loop', MUTATION_RECOVERY_STRATEGIES),
    recoveryBudget: true,
  },
  noProgress: {
    code: 'PAGE_ACTION_NO_PROGRESS',
    evidence: 'no_progress_blocked',
    handled: false,
    warning: 'Three mutations had no visible effect; inspect the page or ask the user.',
    message: 'Three mutations had no effect; call page_get_state, try another control, or ask.',
    recoveryHint: recoveryHint('mutation_no_progress', MUTATION_RECOVERY_STRATEGIES),
    recoveryBudget: true,
  },
};
const recoveryResetsUsed = (run) => Number(run.pageActions.guardRecoveryResets || 0);
const recoveryHintFor = (run, hint, includeBudget = false, exhausted = false) => {
  if (!hint) return undefined;
  const used = recoveryResetsUsed(run);
  return {
    ...hint,
    ...(includeBudget
      ? {
          recoveryResetsUsed: used,
          recoveryResetsRemaining: Math.max(0, MAX_LOOP_RECOVERY_RESETS - used),
        }
      : {}),
    ...(exhausted ? { exhausted: true } : {}),
  };
};
const consumeRecoveryReset = (run) => {
  const pa = run.pageActions;
  const used = recoveryResetsUsed(run);
  if (used >= MAX_LOOP_RECOVERY_RESETS) {
    run.resilience.wrapUp = true;
    return false;
  }
  pa.guardRecoveryResets = used + 1;
  return true;
};
function guardBlock(run, def, emit, actionName, warn = false, extra = {}) {
  const { code, message, evidence, warning, snapshot = true, handled = true } = def;
  if (warn) {
    run.pageActions.loopWarnings = (run.pageActions.loopWarnings || 0) + 1;
    emitActWarning(run, emit, code, actionName, warning || message);
  }
  return actBlocked(code, message, {
    ...(handled ? { handled: true } : {}),
    ...(snapshot ? { snapshot: run.pageActions.snapshot } : {}),
    actionReceipt: notDeliveredReceipt(evidence),
    ...(def.recoveryHint
      ? {
          recoveryHint: recoveryHintFor(run, def.recoveryHint, def.recoveryBudget === true),
        }
      : {}),
    ...extra,
  });
}
export const evaluateScrollGuards = (
  run,
  actionName,
  scrollProgressKey,
  scrollObservationStateKey
) => {
  if (actionName !== 'page_scroll') return null;
  const pa = run.pageActions;
  if (pa.scrollStalled && pa.scrollStallLocationKey !== pageScrollLocationKey(run))
    clearScrollStall(run);
  if (pa.scrollStalled) {
    pa.scrollStallRejectedCalls += 1;
    const stubborn = pa.scrollStallRejectedCalls >= MAX_SCROLL_STALL_REPEATS;
    if (stubborn) run.resilience.wrapUp = true;
    return guardBlock(
      run,
      SCROLL_GUARDS.stalled,
      undefined,
      actionName,
      false,
      stubborn
        ? {
            message:
              'Repeated scrolls stayed stalled after recovery guidance; scrolling is unavailable and the run should wrap up.',
            recoveryHint: recoveryHintFor(run, SCROLL_GUARDS.stalled.recoveryHint, false, true),
          }
        : {}
    );
  }
  if (scrollObservationStateKey) {
    if (pa.noProgressScrollStateKey && pa.noProgressScrollStateKey !== scrollObservationStateKey) {
      pa.noProgressScrollKeys?.clear();
      pa.noProgressScrollCount = 0;
    }
    pa.noProgressScrollStateKey = scrollObservationStateKey;
  }
  if (scrollProgressKey && pa.noProgressScrollKeys?.get(scrollProgressKey))
    return guardBlock(run, SCROLL_GUARDS.repeated);
  if (pa.noProgressScrollCount >= MAX_UNPRODUCTIVE_SCROLLS_PER_STATE)
    return guardBlock(run, SCROLL_GUARDS.attempts);
  return null;
};
export const evaluateQueryGuards = (run, actionName, repeatedQueryKey, searchAction, emit) => {
  const pa = run.pageActions;
  if (repeatedQueryKey) {
    pa.repeatedQueryCounts ||= new Map();
    if ((pa.repeatedQueryCounts.get(repeatedQueryKey) || 0) >= 2)
      return guardBlock(run, GUARD_DEFS.repeatedQuery, emit, actionName, true);
  }
  if (searchAction && (pa.unopenedSearchCount || 0) >= MAX_UNOPENED_ACT_SEARCHES)
    return guardBlock(run, GUARD_DEFS.searchWithoutOpen, emit, actionName, true);
  return null;
};
export const evaluateMutationGuards = (
  run,
  actionName,
  isMutation,
  repeatsPreviousAction,
  stableTargetKey,
  emit
) => {
  if (!isMutation) return null;
  const pa = run.pageActions;
  if (shouldBlockActTarget(pa.memory, stableTargetKey))
    return guardBlock(run, GUARD_DEFS.toggleLoop, emit, actionName, true);
  if (pa.guardTriggered && !repeatsPreviousAction) {
    if (consumeRecoveryReset(run)) {
      Object.assign(pa, {
        guardTriggered: false,
        noProgressMutationCount: 0,
        repeatedActionCount: 0,
      });
      return null;
    }
    return guardBlock(run, GUARD_DEFS.noProgress, emit, actionName, true, {
      message:
        'Loop recovery limit reached; stop retrying mutations and summarize the blocked step.',
      recoveryHint: recoveryHintFor(run, GUARD_DEFS.noProgress.recoveryHint, true, true),
    });
  }
  const def =
    repeatsPreviousAction && pa.repeatedActionCount >= 2
      ? GUARD_DEFS.repeatedAction
      : (pa.noProgressMutationCount || 0) >= NO_PROGRESS_MUTATION_LIMIT
        ? GUARD_DEFS.noProgress
        : null;
  if (!def) return null;
  pa.guardTriggered = true;
  if (recoveryResetsUsed(run) >= MAX_LOOP_RECOVERY_RESETS) {
    run.resilience.wrapUp = true;
    return guardBlock(run, def, emit, actionName, true, {
      message: `${def.message} Loop recovery limit reached; inspect once and summarize the blocked step.`,
      recoveryHint: recoveryHintFor(run, def.recoveryHint, true, true),
    });
  }
  return guardBlock(run, def, emit, actionName, true);
};
export const updateQueryLoopState = (
  run,
  repeatedQueryKey,
  searchAction,
  receipt,
  navigationObserved,
  unexpectedNavigation
) => {
  const pa = run.pageActions;
  if (repeatedQueryKey) {
    const counts = (pa.repeatedQueryCounts ||= new Map());
    counts.set(repeatedQueryKey, (counts.get(repeatedQueryKey) || 0) + 1);
    trimMap(counts, 12);
  }
  if (
    receipt?.disposition === 'delivered_verified' &&
    (navigationObserved || unexpectedNavigation) &&
    !searchAction
  ) {
    pa.repeatedQueryCounts?.clear();
    pa.unopenedSearchCount = 0;
  }
  if (searchAction) pa.unopenedSearchCount = (pa.unopenedSearchCount || 0) + 1;
};
export const updateScrollLoopState = (
  run,
  actionName,
  receipt,
  previousSnapshot,
  normalizedSnapshot,
  scrollProgressKey,
  scrollObservationStateKey
) => {
  if (actionName !== 'page_scroll') return;
  const pa = run.pageActions;
  pa.noProgressScrollKeys ||= new Map();
  let stalled = false;
  if (receipt?.disposition === 'delivered_unverified' && scrollProgressKey) {
    if (pa.noProgressScrollStateKey !== scrollObservationStateKey) {
      pa.noProgressScrollStateKey = scrollObservationStateKey;
      pa.noProgressScrollCount = 0;
    }
    pa.noProgressScrollCount += 1;
    pa.noProgressScrollKeys.set(scrollProgressKey, Date.now());
    trimMap(pa.noProgressScrollKeys, 12);
  } else {
    const moved = hasObservedPageScrollMovement(previousSnapshot, normalizedSnapshot);
    if (receipt?.disposition === 'delivered_verified' || moved) {
      pa.noProgressScrollKeys.clear();
      pa.noProgressScrollCount = 0;
      pa.noProgressScrollStateKey = pageScrollStateKey(normalizedSnapshot);
      if (moved) {
        pa.scrollPositionVisits ||= new Map();
        const key = pageScrollVisitKey(normalizedSnapshot);
        const priorVisits = pa.scrollPositionVisits.get(key) || 0;
        pa.scrollPositionVisits.set(key, priorVisits + 1);
        trimMap(pa.scrollPositionVisits, 16);
        if (priorVisits > 0) stalled = true;
      }
    }
  }
  if (pa.noProgressScrollCount >= MAX_UNPRODUCTIVE_SCROLLS_PER_STATE) stalled = true;
  if (stalled) {
    pa.scrollStalled = true;
    pa.scrollStallLocationKey = pageScrollLocationKey(run);
    pa.scrollStallRejectedCalls = 0;
  }
};
export const updatePageActionLoopState = (run, params) => {
  const {
    actionName,
    isMutation,
    receipt,
    normalizedSnapshot,
    navigationObserved,
    actionHash,
    result,
    changeSignals,
  } = params;
  const pa = run.pageActions;
  const verified = receipt?.disposition === 'delivered_verified';
  if (isMutation) {
    pa.lastActionReceipt = receipt;
    pa.occludedTargetKey = '';
    pa.occludedRepeatCount = 0;
    pa.reverifiedAfterUnverified = false;
    // A skipped settle (hidden tab fast path) did not observe quiet, so its
    // returned snapshot cannot authorize the next mutation without inspection.
    const settleSkipped =
      result?.settle?.skipped === true || receipt?.evidence?.settleSkipped === true;
    const fresh =
      receipt?.disposition === 'delivered_unverified' &&
      normalizedSnapshot &&
      !navigationObserved &&
      !settleSkipped;
    pa.freshActionSnapshotAfterUnverified = Boolean(fresh);
    if (actionHash === pa.lastActionHash) pa.repeatedActionCount += 1;
    else Object.assign(pa, { lastActionHash: actionHash, repeatedActionCount: 1 });
    pa.identicalObservationStreak = 0;
    const madeProgress =
      Boolean(result?.pageChanged) || verified || hasObservedPageChange(changeSignals);
    if (madeProgress || navigationObserved)
      Object.assign(pa, {
        noProgressMutationCount: 0,
        repeatedActionCount: 0,
        guardTriggered: false,
      });
    else pa.noProgressMutationCount = (pa.noProgressMutationCount || 0) + 1;
    return;
  }
  if (actionName === 'page_get_state') pa.freshActionSnapshotAfterUnverified = false;
  const changed = hasObservedPageChange(changeSignals);
  if (changed || (actionName === 'page_get_state' && verified)) {
    const atGuardThreshold =
      (pa.noProgressMutationCount || 0) >= NO_PROGRESS_MUTATION_LIMIT ||
      (pa.repeatedActionCount || 0) >= 2;
    const normalReset = changed || (!pa.guardTriggered && !atGuardThreshold);
    if (normalReset || consumeRecoveryReset(run)) {
      pa.noProgressMutationCount = 0;
      if (changed || (pa.repeatedActionCount || 0) >= 2) {
        pa.repeatedActionCount = 0;
        pa.lastActionHash = '';
      }
      if (changed || !normalReset) pa.guardTriggered = false;
    }
  }
  const stateKey = makeActSnapshotStateKey(normalizedSnapshot);
  pa.identicalObservationStreak =
    stateKey && stateKey === pa.lastObservedFingerprint
      ? (pa.identicalObservationStreak || 0) + 1
      : 1;
  pa.lastObservedFingerprint = stateKey;
  if (actionName === 'page_get_state' && verified && result?.snapshot) {
    pa.reverifiedAfterUnverified = true;
    pa.recoveryCheckpoint = null;
    if (run.config?.evalDryRun === true && pa.evalDryRunMutationIntercepted) {
      pa.evalDryRunFinalInspectionComplete = true;
    }
  }
};
