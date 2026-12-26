/**
 * @fileoverview Act page-action execution: dispatch, postcondition receipts,
 * observation handling, and recovery branches.
 * @module ActPageExecution
 */
import {
  PAGE_ACTION_OCCLUSION_CODE as OCCLUSION_CODE,
  PAGE_ACTION_RISKS as RISKS,
  buildPageActionOcclusionFailure as buildOcclusionFailure,
  evaluatePageActionPolicy as evaluatePolicy,
  isPageActionPreDispatchFailure as isPreDispatchFailure,
  isPageActionReadOnly as isReadOnly,
  isPrivateDestinationBlocked as isPrivateDestination,
  normalizePageActionArgs as normalizeArgs,
} from '../utils/pageActionPolicy.js';
import {
  normalizePageSnapshot as normalizeSnapshot,
  sanitizePageActionUrl as sanitizeUrl,
} from '../utils/pageDom.js';
import {
  getPageActionSiteOrigin as siteOriginOf,
  isPageActionSensitiveOrigin as isSensitiveOrigin,
} from '../utils/pageActionSitePolicies.js';
import {
  buildIndexedPageRegions as buildRegions,
  diffPageActionSnapshots as diffSnapshots,
} from '../utils/pageActionScopeDiff.js';
import { recordDevDiagnostic as recordDiagnostic } from '../utils/devDiagnostics.js';
import { WEBMCP_PAGE_ACTION_CALL, WEBMCP_PAGE_ACTION_LIST } from './WebMcpTools.js';
import {
  createActWorkingMemory as createMemory,
  makeActSnapshotStateKey,
  makeActTargetKey as makeTargetKey,
  markActVisited as markVisited,
  recordActAction as recordAction,
} from './ActWorkingMemory.js';
import { pageScrollVisitKey as scrollVisitKey } from './ActScrollState.js';
import { hasReceiptConsistentProgress as hasConsistentProgress } from './ActPlanner.js';
import {
  actBlocked as blocked,
  actOk as ok,
  actTargetLabel as targetLabel,
  actTargetSummary as targetSummary,
  buildPageActionReceipt as buildReceipt,
  consumePageActionBudget as consumeBudget,
  emitActState as emitState,
  emitActWarning as emitWarning,
  isAlreadySatisfiedPageAction as alreadySatisfied,
  notDeliveredReceipt as notDelivered,
  refundPageActionBudget as refundBudget,
  unverifiedReceipt as unverified,
} from './ActActionSupport.js';
import { hasObservedPageChange, pageChangeSignals } from './ActPageSignals.js';
import {
  buildScrollGuardState as buildScrollState,
  clearScrollStall as clearScrollState,
  evaluateMutationGuards as evaluateMutation,
  evaluateQueryGuards as evaluateQuery,
  evaluateScrollGuards as evaluateScroll,
  normalizeActQueryKey as queryKeyFor,
  pageActionSignature as actionSignature,
  routePageInputAction as routeInput,
  updatePageActionLoopState as updateLoopState,
  updateQueryLoopState as updateQuery,
  updateScrollLoopState as updateScroll,
} from './ActLoopGuards.js';
const ACTIONABLE_HINT_TEXT = 'No interactive controls here; ask the user to open the target page.';
const ACTIONABLE_HINT_EMPTY = 'This page is empty; ask the user to open the page to work on.';
const NAVIGATION_NOTICE = 'Navigation completed. Call page_get_state before the next action.';
const SNAPSHOT_NOTICE =
  'Action completed and the page snapshot was refreshed; use this snapshot and its current indices for the next action.';
const UNRESPONSIVE_QUESTION =
  'The page stopped responding after the last action. It may show a browser dialog (alert, confirmation, or Leave site?). Answer it, then press Resume.';
const attachActionableHint = (snapshot) => {
  if (Array.isArray(snapshot.elements) && snapshot.elements.length > 0) return;
  snapshot.actionableHint =
    snapshot.header || snapshot.content || snapshot.footer
      ? ACTIONABLE_HINT_TEXT
      : ACTIONABLE_HINT_EMPTY;
};
const applyFinalVerification = (run, result) => {
  if (!result) return;
  const pa = run.pageActions;
  const planner = pa.planner;
  const consistent = !planner?.active || hasConsistentProgress(planner);
  if (result.actionReceipt?.disposition === 'delivered_verified' && consistent && result.snapshot) {
    pa.finalVerificationCompleted = true;
    if (planner?.active)
      planner.finalVerificationEvidence = {
        disposition: 'delivered_verified',
        evidenceKind: String(result.actionReceipt.evidence?.kind || '').slice(0, 64),
      };
  } else {
    result.finalVerification = {
      verified: false,
      reason: consistent
        ? 'A fresh verified snapshot is required before the final summary.'
        : 'Resolved sub-goals lack verified evidence; do not finalize.',
    };
  }
};
export class ActPageExecutionMethods {
  async _executePageAction(runId, requestedActionName, toolCall) {
    let actionName = requestedActionName;
    const startedAt = Date.now();
    const run = this.activeRuns.get(runId);
    const toolCallId = toolCall?.id;
    if (!run || !run.pageActions?.enabled)
      return blocked('PAGE_ACTIONS_DISABLED', 'Page actions are not enabled for this run.');
    if (actionName === WEBMCP_PAGE_ACTION_LIST || actionName === WEBMCP_PAGE_ACTION_CALL)
      return this._executeWebMcpPageAction(runId, actionName, toolCall);
    const pa = run.pageActions;
    const emit = this._emitEvent.bind(this);
    const tabId = this._currentPageActionTabId(run);
    const signal = run.abortController.signal;
    const executorOptions = { runId, signal };
    pa.currentActivityAction = actionName;
    if (actionName === 'page_get_state') pa.lastDeniedAction = null;
    if (pa.pendingManualIntervention)
      return blocked('PAGE_MANUAL_INTERVENTION_PENDING', 'Resume the manual step first.');
    const siteBlock = await this._guardedPageActionSite(run, tabId);
    if (siteBlock) return siteBlock;
    const targetUnavailable = pa.unavailableTabs?.has(tabId);
    if (!tabId || (targetUnavailable && actionName !== 'page_get_state'))
      return blocked(
        'PAGE_TASK_NO_HEALTHY_TABS',
        'No healthy owned tab is available for this action.',
        { handled: true, scope: 'tab', actionReceipt: notDelivered('no_healthy_tab') }
      );
    if (targetUnavailable && actionName === 'page_get_state') pa.unavailableTabs.delete(tabId);
    const normalized = normalizeArgs(
      actionName,
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalized.valid) return blocked('PAGE_ACTION_INVALID', normalized.error);
    const args = normalized.value;
    const readOnly = isReadOnly(actionName);
    const indexedObservation =
      actionName === 'page_hover' ||
      (actionName === 'page_mark' && args.clear !== true) ||
      (actionName === 'page_scroll' && args.index != null);
    if (actionName === 'page_keypress' && args.index == null) {
      args.snapshotId ||= pa.snapshot?.snapshotId;
      args.focused = true;
    }
    pa.currentActionTitle =
      typeof args?.title === 'string' && args.title.trim() ? String(args.title).slice(0, 80) : null;
    if ((!readOnly || indexedObservation) && args.snapshotId !== pa.snapshot?.snapshotId)
      return this._staleSnapshotRecovery(run, toolCall);
    const isMutation = !readOnly;
    let target = null;
    if (args.focused) target = pa.snapshot?.focusedElement;
    else if (!readOnly || indexedObservation)
      target = this._resolvePageActionElement(run, args.index);
    if (target?.elementKey) args.elementKey = target.elementKey;
    const routed = routeInput(actionName, args, target);
    if (routed !== actionName) {
      actionName = routed;
      pa.currentActivityAction = actionName;
    }
    pa.memory ||= createMemory();
    const targetKey = target ? makeTargetKey(target) : '';
    const { scrollProgressKey, scrollObservationStateKey } = buildScrollState(
      run,
      actionName,
      args,
      targetKey
    );
    const scrollBlock = evaluateScroll(
      run,
      actionName,
      scrollProgressKey,
      scrollObservationStateKey
    );
    if (scrollBlock) return scrollBlock;
    const repeatedQueryKey = queryKeyFor(actionName, args);
    const searchAction = actionName === 'page_input' && args.submit === true;
    const queryBlock = evaluateQuery(run, actionName, repeatedQueryKey, searchAction, emit);
    if (queryBlock) return queryBlock;
    const actionHash = actionSignature(run, actionName, args, target);
    const repeatsAction = isMutation && actionHash === pa.lastActionHash;
    const mutationBlock = evaluateMutation(
      run,
      actionName,
      isMutation,
      repeatsAction,
      targetKey,
      emit
    );
    if (mutationBlock) return mutationBlock;
    if (
      (!readOnly ||
        actionName === 'page_hover' ||
        (actionName === 'page_mark' && args.clear !== true)) &&
      !target
    )
      return this._staleSnapshotRecovery(run, toolCall);
    if (isMutation && this._needsFreshPageInspection(run))
      return this._pageActionInspectionRequiredResult();
    const actionOrigin = siteOriginOf(target?.frameOrigin || pa.snapshot?.url || pa.documentUrl);
    const documentOrigin = siteOriginOf(pa.snapshot?.url || pa.documentUrl);
    const sensitiveOrigin = isSensitiveOrigin(actionOrigin) || isSensitiveOrigin(documentOrigin);
    const sessionApproval = pa.sessionApproval && !sensitiveOrigin;
    const policy = evaluatePolicy({
      actionName,
      target,
      args,
      strictMode: pa.strictMode === true,
      origin: actionOrigin,
      documentOrigin,
      sitePolicies: pa.sitePolicies,
    });
    if (!policy.allowed)
      return blocked(policy.code || 'PAGE_ACTION_BLOCKED', policy.reason, { risk: policy.risk });
    const sourceUrl = await this._getPageActionSourceUrl(run, tabId);
    const liveTabUrl = await this._readPageActionTabUrl(tabId);
    if (liveTabUrl && isPrivateDestination(liveTabUrl, sourceUrl))
      return this._blockPageActionPrivateDestination(run);
    if (
      target?.href &&
      (actionName === 'page_click' || (actionName === 'page_keypress' && args.key === 'Enter'))
    ) {
      const destinationBlock = await this._guardedPageActionSite(run, tabId, target.href);
      if (destinationBlock) return destinationBlock;
    }
    const mayNavigate =
      actionName === 'page_click' ||
      (actionName === 'page_keypress' && args.key === 'Enter') ||
      (actionName === 'page_input' && args.submit === true);
    if (mayNavigate) {
      for (const destination of [target?.href, target?.formActionOrigin]) {
        if (destination && isPrivateDestination(destination, sourceUrl)) {
          return blocked(
            'PAGE_ACTION_PRIVATE_DESTINATION',
            'Act cannot navigate to a private or local address.'
          );
        }
      }
    }
    if (run.config?.evalDryRun === true && isMutation) {
      const dryRunResult = this._buildEvalDryRunResult(actionName, args, target, policy);
      pa.evalDryRunMutationIntercepted = true;
      pa.evalDryRunFinalInspectionComplete = false;
      pa.lastActionReceipt = dryRunResult.result.actionReceipt;
      emitState(run, emit, 'complete', actionName, {
        receipt: dryRunResult.result.actionReceipt,
        target: targetSummary(target, policy.risk),
      });
      return dryRunResult;
    }
    if (
      actionName === 'page_click' &&
      (args.newTab === true || String(target?.target || '').toLowerCase() === '_blank')
    ) {
      const linkCall = {
        ...toolCall,
        function: {
          ...toolCall.function,
          name: 'page_open_link',
          arguments: JSON.stringify({ snapshotId: args.snapshotId, index: args.index }),
        },
      };
      return this._executePageTabAction(runId, 'page_open_link', linkCall);
    }
    const blockPrivate = () =>
      this._blockPageActionPrivateDestination(run, { actionName, toolCall, actionHash });
    const documentGuard = await this._pageActionDocumentGuard(run, tabId, actionName, {
      throwUnavailable: true,
    });
    if (documentGuard) return documentGuard;
    if (isMutation && alreadySatisfied(actionName, args, target)) {
      let probe;
      try {
        probe = await this.pageActionExecutor(tabId, actionName, args, {
          ...executorOptions,
          expectNavigation: false,
          skipIfSatisfied: true,
        });
      } catch (error) {
        if (error?.code === 'PAGE_STATE_STALE') return this._staleSnapshotRecovery(run, toolCall);
        probe = null;
      }
      if (probe?.alreadySatisfied === true) {
        return ok({
          alreadySatisfied: true,
          pageChanged: false,
          actionReceipt: notDelivered('already_satisfied'),
          message: 'No action sent: the control already has the requested value.',
        });
      }
      if (probe) return this._staleSnapshotRecovery(run, toolCall);
    }
    let safeLinkNavigation = false;
    if (target?.href && policy.navigation === true) {
      try {
        safeLinkNavigation = ['http:', 'https:'].includes(new URL(target.href).protocol);
      } catch (_) {
        safeLinkNavigation = false;
      }
    }
    const requiresConfirmation =
      policy.risk === RISKS.HIGH ||
      (policy.requiresConfirmation &&
        (sensitiveOrigin || (!safeLinkNavigation && !sessionApproval)));
    const confirm = this._requestPageActionConfirmation.bind(this);
    if (requiresConfirmation) {
      const approved = await confirm(run, actionName, args, target, policy);
      if (!approved)
        return blocked('PAGE_ACTION_DENIED', 'The user denied this page action.', {
          risk: policy.risk,
        });
    }
    const budgetBucket = this._pageActionBudgetBucket(actionName, target, policy);
    const budget = consumeBudget(run, budgetBucket, actionName, emit);
    if (!budget.ok) return budget;
    if (isMutation) {
      await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
      this._assertPageActionRunActive(run);
    }
    emitState(run, emit, 'running', actionName, { target: targetSummary(target, policy.risk) });
    const expectedNavigation = policy.navigation === true;
    pa.navigationPending = expectedNavigation;
    let result;
    const prevSnapshot = pa.snapshot;
    const prevDocumentUrl = pa.documentUrl;
    try {
      result = await this.pageActionExecutor(tabId, actionName, args, {
        ...executorOptions,
        expectNavigation: expectedNavigation,
      });
      const landedUrl = sanitizeUrl(result?.navigationUrl || result?.snapshot?.url || '');
      if (landedUrl && isPrivateDestination(landedUrl, sourceUrl)) return blockPrivate();
      const landedBlock = await this._pageActionSiteGate(
        run,
        tabId,
        result?.navigationUrl || result?.snapshot?.url || ''
      );
      if (landedBlock) return landedBlock;
      const reportedUrl = sanitizeUrl(result?.navigationUrl || '');
      const nextSnapshot = result?.snapshot ? normalizeSnapshot(result.snapshot) : null;
      if (nextSnapshot?.url && isPrivateDestination(nextSnapshot.url, sourceUrl))
        return blockPrivate();
      const documentChanged = Boolean(
        nextSnapshot?.url && prevDocumentUrl && nextSnapshot.url !== prevDocumentUrl
      );
      const navObserved = Boolean(result?.navigated || documentChanged);
      const unexpectedNav = navObserved && !expectedNavigation && actionName !== 'page_get_state';
      if (navObserved) {
        const nextDocumentUrl = reportedUrl || nextSnapshot?.url || '';
        if (!nextDocumentUrl) {
          const err = new Error('Navigation ended without a readable destination.');
          err.code = 'PAGE_ACTION_NAVIGATION_FAILED';
          throw err;
        }
        if (isPrivateDestination(nextDocumentUrl, sourceUrl)) return blockPrivate();
        this._adoptPageActionDocument(run, nextDocumentUrl);
        if (unexpectedNav) {
          result.navigated = true;
          result.pageChanged = true;
          result.snapshot = undefined;
          result.notice = `${this._pageActionNavigationRecoveryMessage()} Call page_get_state before the next action.`;
        } else {
          const matches = Boolean(nextSnapshot?.url) && nextSnapshot.url === nextDocumentUrl;
          pa.snapshot = matches ? nextSnapshot : null;
          result.snapshot = matches ? nextSnapshot : undefined;
          if (matches) this._mergePageActionElements(run, nextSnapshot);
        }
      } else if (nextSnapshot) {
        pa.snapshot = nextSnapshot;
        this._mergePageActionElements(run, nextSnapshot);
        result.snapshot = nextSnapshot;
        this._capturePageTaskTarget(run, nextSnapshot);
        if (actionName === 'page_get_state') {
          pa.scrollPositionVisits ||= new Map();
          if (pa.scrollPositionVisits.size === 0)
            pa.scrollPositionVisits.set(scrollVisitKey(nextSnapshot), 1);
        }
        if (nextSnapshot.url) {
          if (!pa.documentUrl) pa.documentUrl = nextSnapshot.url;
          pa.trustedSourceUrl = nextSnapshot.url;
          try {
            pa.allowedOrigins.add(new URL(nextSnapshot.url).origin);
          } catch (_) {
            /* invalid URL ignored */
          }
        }
      }
      if (actionName === 'page_find_text' && result && typeof result === 'object')
        result.snapshotId = pa.snapshot?.snapshotId || null;
      const scopeDiff =
        isMutation && prevSnapshot && nextSnapshot
          ? { ...diffSnapshots(prevSnapshot, nextSnapshot), regions: buildRegions(nextSnapshot) }
          : null;
      if (scopeDiff) result.scopeDiff = scopeDiff;
      const signals =
        prevSnapshot && nextSnapshot
          ? pageChangeSignals(prevSnapshot, nextSnapshot, scopeDiff)
          : null;
      const receipt = buildReceipt(
        actionName,
        result,
        prevSnapshot,
        nextSnapshot,
        navObserved,
        unexpectedNav
      );
      result.actionReceipt = receipt;
      const verifiedProgress =
        (actionName === 'page_find_text' && result?.found === true) ||
        (navObserved && !unexpectedNav) ||
        (isMutation && receipt?.disposition === 'delivered_verified') ||
        (hasObservedPageChange(signals) && actionName !== 'page_scroll');
      if (verifiedProgress) clearScrollState(run);
      updateQuery(run, repeatedQueryKey, searchAction, receipt, navObserved, unexpectedNav);
      updateScroll(
        run,
        actionName,
        receipt,
        prevSnapshot,
        nextSnapshot,
        scrollProgressKey,
        scrollObservationStateKey
      );
      updateLoopState(run, {
        actionName,
        isMutation,
        receipt,
        normalizedSnapshot: nextSnapshot,
        navigationObserved: navObserved,
        actionHash,
        result,
        changeSignals: signals,
      });
      if (
        actionName === 'page_get_state' &&
        result?.snapshot &&
        (pa.identicalObservationStreak || 0) >= 3 &&
        !result.notice
      ) {
        const message =
          'You observed the same page state three times. Act on an observed control, adjust a prior action, or summarize verified work.';
        result.notice = message;
        result.message = `${result.message || ''} ${message}`.trim();
      }
      if (actionName === 'page_get_state' && nextSnapshot?.routeId)
        markVisited(pa.memory, 'route', nextSnapshot.routeId);
      if (isMutation && receipt?.disposition === 'delivered_verified' && target) {
        this._recordProcedureStep(run, {
          tool: actionName,
          target,
          riskClass: policy.risk,
          receipt,
          navigationObserved: navObserved,
        });
      }
      const memoryResult = recordAction(pa.memory, {
        action: actionName,
        target,
        targetKey,
        receipt,
        scopeDiff: result.scopeDiff,
        navigated: Boolean(result?.navigated || navObserved),
        routeChanged: nextSnapshot?.routeChanged === true,
        routeId: nextSnapshot?.routeId,
        beforeFingerprint: makeActSnapshotStateKey(prevSnapshot),
        afterFingerprint: makeActSnapshotStateKey(nextSnapshot),
      });
      if (memoryResult.toggleDetected) {
        const addedIndices = (result.scopeDiff?.changes || [])
          .filter((change) => change.kind === 'added')
          .map((change) => Number(change.index))
          .filter((index) => Number.isInteger(index) && index >= 0)
          .slice(0, 8);
        const message =
          'This control toggled back to its previous state. Do not activate it again; choose another control or ask for guidance.' +
          (addedIndices.length ? ` Newly visible controls: [${addedIndices.join('] [')}].` : '');
        pa.loopWarnings += 1;
        result.toggleDetected = true;
        result.notice = message;
        result.message = `${result.message || ''} ${message}`.trim();
        emitWarning(run, emit, 'PAGE_ACTION_TOGGLE_DETECTED', actionName, message);
      }
      if (
        actionName === 'page_get_state' &&
        (pa.planner?.completedAt || pa.finalVerificationRequested)
      )
        applyFinalVerification(run, result);
      if (actionName === 'page_get_state' && result?.snapshot && !result.snapshot.actionableHint)
        attachActionableHint(result.snapshot);
      if (actionName !== 'page_get_state' && !result?.notice) {
        if (result?.navigated) result.notice = NAVIGATION_NOTICE;
        else if (result?.snapshot) result.notice = SNAPSHOT_NOTICE;
      }
      if (result && typeof result === 'object') result.tabId = tabId;
      pa.navigationPending = false;
      await this._settlePageActionCheckpoint(
        run,
        actionName,
        toolCall,
        actionHash,
        result?.actionReceipt
      );
    } catch (error) {
      pa.navigationPending = false;
      const tabFailure = this._isPageActionTabFailure(error);
      const message = tabFailure
        ? `${this._pageActionConnectionErrorMessage()} This tab is unavailable for now.`
        : error.message || 'The page action failed.';
      recordDiagnostic('page_action_error', {
        runId,
        toolCallId,
        action: actionName,
        error,
        handled: tabFailure,
        durationMs: Date.now() - startedAt,
      });
      emitState(run, emit, 'error', actionName, { error: message });
      if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') return blockPrivate();
      if (error.code === 'PAGE_ACTION_UNRESPONSIVE' && isMutation)
        return this._recoverUnresponsiveAction(runId, run, toolCall, error);
      if (isMutation && isPreDispatchFailure(error)) {
        return this._handlePreDispatchFailure(run, {
          actionName,
          toolCall,
          error,
          target,
          stableTargetKey: targetKey,
          budgetBucket,
          emit,
        });
      }
      if (tabFailure) {
        return this._pageTabUnavailableResult(
          run,
          actionName,
          toolCall,
          actionHash,
          error,
          message,
          {
            actionReceipt: {
              disposition:
                actionName === 'page_get_state' ? 'not_delivered' : 'delivered_unverified',
              evidence: { kind: 'tab_unavailable', code: error.code || 'PAGE_TAB_UNAVAILABLE' },
            },
            warn: true,
          }
        );
      }
      throw error;
    }
    emitState(run, emit, 'complete', actionName, {
      receipt: result?.actionReceipt || null,
      target: targetSummary(target, policy.risk),
    });
    return ok(result);
  }
  async _recoverUnresponsiveAction(runId, run, toolCall, error) {
    const pause = await this._executePageManualIntervention(runId, {
      id: `unresponsive-${toolCall?.id || Date.now()}`,
      function: {
        name: 'page_pause_for_user',
        arguments: JSON.stringify({ question: UNRESPONSIVE_QUESTION }),
      },
    });
    const receipt = unverified('page_unresponsive');
    if (pause?.result?.error === 'PAGE_MANUAL_INTERVENTION_TIMEOUT') {
      const recovery = this._quarantinePageActionTab(run, error);
      return blocked('PAGE_ACTION_UNRESPONSIVE', 'Page did not resume; tab quarantined.', {
        tabId: recovery.tabId,
        actionReceipt: receipt,
      });
    }
    if (pause?.result?.resumed !== true) {
      const message = pause?.result?.message
        ? `${pause.result.message} The action was not replayed.`
        : 'Manual intervention stopped; the action was not replayed.';
      return blocked(pause?.result?.error || 'PAGE_ACTION_UNRESPONSIVE', message, {
        actionReceipt: receipt,
      });
    }
    const inspected = await this._executePageAction(runId, 'page_get_state', {
      id: `unresponsive-inspect-${toolCall?.id || Date.now()}`,
      function: { name: 'page_get_state', arguments: '{}' },
    });
    return {
      ...inspected,
      result: {
        ...inspected?.result,
        message: inspected?.result?.snapshot
          ? 'Resumed; use this fresh snapshot. The previous action was not replayed.'
          : 'Resumed, but inspection failed. Inspect again; the previous action was not replayed.',
        actionReceipt: receipt,
      },
    };
  }
  async _handlePreDispatchFailure(
    run,
    { actionName, toolCall, error, target, stableTargetKey, budgetBucket, emit }
  ) {
    const pa = run.pageActions;
    this._clearPageActionInFlight(run, actionName, toolCall);
    refundBudget(run, budgetBucket);
    if (error.code === 'PAGE_STATE_STALE') return this._staleSnapshotRecovery(run, toolCall);
    const label = targetLabel(target);
    const failure = buildOcclusionFailure({ occluder: error.occluder, targetLabel: label || '' });
    if (failure.code === OCCLUSION_CODE && stableTargetKey) {
      const key = `${stableTargetKey}|${pa.snapshot?.fingerprint || ''}`;
      pa.occludedRepeatCount = pa.occludedTargetKey === key ? (pa.occludedRepeatCount || 0) + 1 : 1;
      pa.occludedTargetKey = key;
      if (pa.occludedRepeatCount >= 3) {
        pa.loopWarnings += 1;
        const redirectMessage =
          `The target "${label || 'control'}" is still covered; the click was not dispatched. ` +
          'Use page_keypress Enter, page_find_text, or another control.';
        emitWarning(run, emit, 'PAGE_ACTION_OCCLUDED_REPEATED', actionName, redirectMessage, {
          occluder: failure.occluder,
        });
        return blocked('PAGE_ACTION_OCCLUDED_REPEATED', redirectMessage, {
          suggestion: 'Use page_keypress Enter, page_find_text, or another control.',
          occluder: failure.occluder,
          actionReceipt: notDelivered('occluded_target_repeated'),
        });
      }
    }
    const actionReceipt = notDelivered('pre_dispatch_blocked', { code: failure.code });
    emitWarning(run, emit, failure.code, actionName, failure.message, {
      occluder: failure.occluder,
    });
    return blocked(failure.code, failure.message, {
      suggestion: failure.suggestion,
      occluder: failure.occluder,
      actionReceipt,
    });
  }
}
