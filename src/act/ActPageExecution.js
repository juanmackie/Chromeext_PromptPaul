/**
 * @fileoverview Act page-action execution: dispatch, postcondition receipts,
 * observation handling, and recovery branches.
 * @module ActPageExecution
 */
import { ACT_ACTION_BUDGETS } from './ActLimits.js';
import {
  PAGE_ACTION_OCCLUSION_CODE,
  PAGE_ACTION_RISKS,
  buildPageActionOcclusionFailure,
  evaluatePageActionPolicy,
  isPageActionPreDispatchFailure,
  isPageActionReadOnly,
  isPrivateDestinationBlocked,
  normalizePageActionArgs,
} from '../utils/pageActionPolicy.js';
import { normalizePageSnapshot, sanitizePageActionUrl } from '../utils/pageDom.js';
// prettier-ignore
import { getPageActionSiteOrigin, isPageActionSensitiveOrigin } from '../utils/pageActionSitePolicies.js';
import { buildIndexedPageRegions, diffPageActionSnapshots } from '../utils/pageActionScopeDiff.js';
import { recordDevDiagnostic } from '../utils/devDiagnostics.js';
import { WEBMCP_PAGE_ACTION_CALL, WEBMCP_PAGE_ACTION_LIST } from './WebMcpTools.js';
// prettier-ignore
import { createActWorkingMemory, makeActTargetKey, markActVisited, recordActAction } from './ActWorkingMemory.js';
import { pageScrollVisitKey } from './ActScrollState.js';
import { hasReceiptConsistentProgress } from './ActPlanner.js';
import {
  actBlocked,
  actOk,
  actTargetLabel,
  actTargetSummary,
  buildPageActionReceipt,
  consumePageActionBudget,
  emitActState,
  emitActWarning,
  isAlreadySatisfiedPageAction,
  notDeliveredReceipt,
  refundPageActionBudget,
  unverifiedReceipt,
} from './ActActionSupport.js';
import { pageChangeSignals } from './ActPageSignals.js';
import {
  buildScrollGuardState,
  clearScrollStall,
  evaluateMutationGuards,
  evaluateQueryGuards,
  evaluateScrollGuards,
  normalizeActQueryKey,
  pageActionSignature,
  routePageInputAction,
  updatePageActionLoopState,
  updateQueryLoopState,
  updateScrollLoopState,
} from './ActLoopGuards.js';
const ACTIONABLE_HINT_TEXT =
  'This page exposes no interactive controls. You can read the content above, but you cannot click, type, or select here. If the task needs a form or app, ask the user to open the target page.';
// prettier-ignore
const ACTIONABLE_HINT_EMPTY = 'This page is empty: no content and no interactive controls, so there is nothing to act on. Ask the user to open the page they want you to work on.';
// prettier-ignore
const NAVIGATION_NOTICE = 'Navigation completed in the current tab. Call page_get_state before the next action to inspect the new page.';
const SNAPSHOT_NOTICE =
  'Action completed and the page snapshot was refreshed with a new snapshotId. Re-read the current snapshot before your next action and use the latest index numbers.';
function attachActionableHint(snapshot) {
  if (Array.isArray(snapshot.elements) && snapshot.elements.length > 0) return;
  const hasText = Boolean(snapshot.header || snapshot.content || snapshot.footer);
  snapshot.actionableHint = hasText ? ACTIONABLE_HINT_TEXT : ACTIONABLE_HINT_EMPTY;
}
// prettier-ignore
function applyFinalVerification(run, result) {
  const pa = run.pageActions;
  if (!result) return;
  const receipt = result.actionReceipt;
  const planner = pa.planner;
  const consistent = !planner?.active || hasReceiptConsistentProgress(planner);
  if (receipt?.disposition === 'delivered_verified' && consistent && result.snapshot) {
    pa.finalVerificationCompleted = true;
    if (planner?.active) {
      planner.finalVerificationEvidence = {
        disposition: 'delivered_verified',
        evidenceKind: String(receipt.evidence?.kind || '').slice(0, 64),
      };
    }
  } else {
    result.finalVerification = {
      verified: false,
      reason: consistent ? 'A fresh verified snapshot is required before the final summary.' : 'Resolved sub-goals lack verified completion evidence; do not finalize the task.',
    };
  }
}
// prettier-ignore
export class ActPageExecutionMethods {
  async _executePageAction(runId, requestedActionName, toolCall) {
    let actionName = requestedActionName;
    const actionStartedAt = Date.now();
    const run = this.activeRuns.get(runId);
    const toolCallId = toolCall?.id;
    const diag = (event, data, options) => recordDevDiagnostic(event, { runId, toolCallId, action: actionName, ...data }, options);
    diag('page_action_requested', {
      targetTabId: this._currentPageActionTabId(run),
      enabled: Boolean(run?.pageActions?.enabled),
    });
    if (!run || !run.pageActions?.enabled) {
      return actBlocked('PAGE_ACTIONS_DISABLED', 'Page actions are not enabled for this run.');
    }
    if (actionName === WEBMCP_PAGE_ACTION_LIST || actionName === WEBMCP_PAGE_ACTION_CALL) {
      return this._executeWebMcpPageAction(runId, actionName, toolCall);
    }
    const pa = run.pageActions;
    const emit = this._emitEvent.bind(this);
    const tabId = this._currentPageActionTabId(run);
    pa.currentActivityAction = actionName;
    if (actionName === 'page_get_state') pa.lastDeniedAction = null;
    if (pa.pendingManualIntervention) {
      return actBlocked('PAGE_MANUAL_INTERVENTION_PENDING', 'Resume the manual step before using page actions.');
    }
    const siteBlock = await this._pageActionSiteGate(run, tabId);
    this._assertPageActionRunActive(run);
    if (siteBlock) return siteBlock;
    const targetUnavailable = pa.unavailableTabs?.has(tabId);
    if (!tabId || (targetUnavailable && actionName !== 'page_get_state')) {
      return actBlocked('PAGE_TASK_NO_HEALTHY_TABS', 'No healthy owned tab is available for this page action. Continue with recorded findings or ask the user to restore a tab.', {
        handled: true,
        scope: 'tab',
        actionReceipt: notDeliveredReceipt('no_healthy_tab'),
      });
    }
    if (targetUnavailable && actionName === 'page_get_state') {
      pa.unavailableTabs.delete(tabId);
    }
    const normalized = normalizePageActionArgs(actionName, this._parseToolArguments(toolCall.function.arguments));
    if (!normalized.valid) return actBlocked('PAGE_ACTION_INVALID', normalized.error);
    const args = normalized.value;
    const readOnly = isPageActionReadOnly(actionName);
    const indexedObservation = actionName === 'page_hover' || (actionName === 'page_scroll' && args.index != null);
    if (actionName === 'page_keypress' && args.index == null) {
      args.snapshotId ||= pa.snapshot?.snapshotId;
      args.focused = true;
    }
    pa.currentActionTitle = typeof args?.title === 'string' && args.title.trim() ? String(args.title).slice(0, 80) : null;
    if ((!readOnly || indexedObservation) && args.snapshotId !== pa.snapshot?.snapshotId) {
      return this._staleSnapshotRecovery(run, toolCall);
    }
    const isMutation = !readOnly;
    let actionTarget = null;
    if (args.focused) actionTarget = pa.snapshot?.focusedElement;
    else if (!readOnly || indexedObservation) actionTarget = this._resolvePageActionElement(run, args.index);
    if (actionTarget?.elementKey) args.elementKey = actionTarget.elementKey;
    const routedAction = routePageInputAction(actionName, args, actionTarget);
    if (routedAction !== actionName) {
      actionName = routedAction;
      pa.currentActivityAction = actionName;
    }
    pa.memory ||= createActWorkingMemory();
    const stableTargetKey = actionTarget ? makeActTargetKey(actionTarget) : '';
    const { scrollProgressKey, scrollObservationStateKey } = buildScrollGuardState(run, actionName, args, stableTargetKey);
    // prettier-ignore
    const scrollBlock = evaluateScrollGuards(run, { actionName, scrollProgressKey, scrollObservationStateKey });
    if (scrollBlock) return scrollBlock;
    const repeatedQueryKey = normalizeActQueryKey(actionName, args);
    const searchAction = actionName === 'page_input' && args.submit === true;
    // prettier-ignore
    const queryBlock = evaluateQueryGuards(run, { actionName, repeatedQueryKey, searchAction }, emit);
    if (queryBlock) return queryBlock;
    const actionHash = pageActionSignature(run, actionName, args, actionTarget);
    const repeatsPreviousAction = isMutation && actionHash === pa.lastActionHash;
    // prettier-ignore
    const mutationBlock = evaluateMutationGuards(run, { actionName, isMutation, repeatsPreviousAction, stableTargetKey }, emit);
    if (mutationBlock) return mutationBlock;
    const target = actionTarget;
    if ((!readOnly || actionName === 'page_hover') && !target) {
      return actBlocked('PAGE_STATE_STALE', 'The target is not in the current page snapshot. Call page_get_state again.');
    }
    if (isMutation && this._needsFreshPageInspection(run)) return this._pageActionInspectionRequiredResult();
    const actionOrigin = getPageActionSiteOrigin(actionTarget?.frameOrigin || pa.snapshot?.url || pa.documentUrl);
    const documentOrigin = getPageActionSiteOrigin(pa.snapshot?.url || pa.documentUrl);
    const sensitiveOrigin = isPageActionSensitiveOrigin(actionOrigin) || isPageActionSensitiveOrigin(documentOrigin);
    const sessionApproval = pa.sessionApproval && !sensitiveOrigin;
    // prettier-ignore
    const policy = evaluatePageActionPolicy({ actionName, target, args, strictMode: pa.strictMode === true, origin: actionOrigin, documentOrigin, sitePolicies: pa.sitePolicies });
    // prettier-ignore
    const diagnosticTarget = target
      ? { index: args.index, tag: target.tag, role: target.role, sensitive: Boolean(target.sensitive), disabled: target.disabled === true, hasHref: Boolean(target.href), valuePresent: Boolean(target.valuePresent) }
      : null;
    // prettier-ignore
    diag('page_action_policy_detail', { tabId, args: target?.sensitive ? { ...args, text: '[REDACTED_SENSITIVE_CONTROL]' } : args, target: diagnosticTarget, policy }, { persist: false });
    diag('page_action_policy', { tabId, target: diagnosticTarget, policy });
    if (!policy.allowed) {
      return actBlocked(policy.code || 'PAGE_ACTION_BLOCKED', policy.reason, { risk: policy.risk });
    }
    const sourceUrlBeforeAction = await this._getPageActionSourceUrl(run, tabId);
    const liveTabUrl = await this._getLivePageActionTabUrl(tabId);
    if (liveTabUrl && isPrivateDestinationBlocked(liveTabUrl, sourceUrlBeforeAction)) {
      return this._blockPageActionPrivateDestination(run);
    }
    if (target?.href && (actionName === 'page_click' || (actionName === 'page_keypress' && args.key === 'Enter'))) {
      const destinationBlock = await this._pageActionSiteGate(run, tabId, target.href);
      this._assertPageActionRunActive(run);
      if (destinationBlock) return destinationBlock;
    }
    const mayNavigate = actionName === 'page_click' || (actionName === 'page_keypress' && args.key === 'Enter') || (actionName === 'page_input' && args.submit === true);
    if (mayNavigate) {
      for (const destination of [target?.href, target?.formActionOrigin]) {
        if (destination && isPrivateDestinationBlocked(destination, sourceUrlBeforeAction)) {
          return actBlocked(
            'PAGE_ACTION_PRIVATE_DESTINATION',
            'Act cannot navigate from this page to a private or local address. Use a public http(s) destination or open it yourself.'
          );
        }
      }
    }
    if (run.config?.evalDryRun === true && isMutation) {
      const dryRunResult = this._buildEvalDryRunResult(actionName, args, target, policy);
      pa.evalDryRunMutationIntercepted = true;
      pa.evalDryRunFinalInspectionComplete = false;
      pa.lastActionReceipt = dryRunResult.result.actionReceipt;
      emitActState(run, emit, 'complete', actionName, {
        receipt: dryRunResult.result.actionReceipt,
        target: actTargetSummary(target, policy.risk),
      });
      return dryRunResult;
    }
    if (actionName === 'page_click' && (args.newTab === true || String(target?.target || '').toLowerCase() === '_blank')) {
      return this._executePageTabAction(runId, 'page_open_link', {
        ...toolCall,
        function: {
          ...toolCall.function,
          name: 'page_open_link',
          arguments: JSON.stringify({ snapshotId: args.snapshotId, index: args.index }),
        },
      });
    }
    if (pa.documentUrl) {
      const documentStatus = await this._checkPageActionDocument(run);
      if (documentStatus.unavailable) {
        const error = new Error(this._pageActionConnectionErrorMessage());
        error.code = 'PAGE_ACTION_NO_CONTENT_SCRIPT';
        throw error;
      }
      if (documentStatus.changed) {
        if (isPrivateDestinationBlocked(documentStatus.url, sourceUrlBeforeAction)) {
          return this._blockPageActionPrivateDestination(run);
        }
        this._adoptPageActionDocument(run, documentStatus.url);
        if (!readOnly) {
          return this._pageActionDocumentChangedResult(run, actionName);
        }
      }
    }
    if (isMutation && isAlreadySatisfiedPageAction(actionName, args, target)) {
      let probe;
      try {
        // prettier-ignore
        probe = await this.pageActionExecutor(tabId, actionName, args, { runId, signal: run.abortController.signal, expectNavigation: false, skipIfSatisfied: true });
      } catch (error) {
        if (error?.code === 'PAGE_STATE_STALE') return this._staleSnapshotRecovery(run, toolCall);
        probe = null;
      }
      if (probe?.alreadySatisfied === true) {
        // prettier-ignore
        return actOk({ alreadySatisfied: true, pageChanged: false, actionReceipt: notDeliveredReceipt('already_satisfied'),
          message: 'The live control already has the requested value. No page action was dispatched and no approval was needed. Continue with the next step, or call page_get_state after other actions.' });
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
    const requiresConfirmation = policy.risk === PAGE_ACTION_RISKS.HIGH || (policy.requiresConfirmation && (sensitiveOrigin || (!safeLinkNavigation && !sessionApproval)));
    if (requiresConfirmation) {
      diag('page_action_approval_requested', { risk: policy.risk, reason: policy.reason });
      // prettier-ignore
      const approved = await this._requestPageActionConfirmation(run, actionName, args, target, policy);
      diag('page_action_approval_decision', { approved, risk: policy.risk });
      if (!approved) {
        return actBlocked('PAGE_ACTION_DENIED', 'The user denied this page action.', {
          risk: policy.risk,
        });
      }
    }
    const budgetBucket = this._pageActionBudgetBucket(actionName, target, policy);
    const budget = consumePageActionBudget(run, budgetBucket, actionName, emit);
    // prettier-ignore
    diag('page_action_budget', { bucket: budgetBucket, result: budget, used: pa.budgets?.[budgetBucket], limits: ACT_ACTION_BUDGETS });
    if (!budget.ok) return budget;
    if (isMutation) {
      await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
      this._assertPageActionRunActive(run);
    }
    emitActState(run, emit, 'running', actionName, {
      target: actTargetSummary(target, policy.risk),
    });
    const expectedNavigation = policy.navigation === true;
    pa.navigationPending = expectedNavigation;
    let result;
    const previousSnapshot = pa.snapshot;
    const previousDocumentUrl = pa.documentUrl;
    try {
      result = await this.pageActionExecutor(tabId, actionName, args, {
        runId,
        signal: run.abortController.signal,
        expectNavigation: expectedNavigation,
      });
      const landedUrl = sanitizePageActionUrl(result?.navigationUrl || result?.snapshot?.url || '');
      if (landedUrl && isPrivateDestinationBlocked(landedUrl, sourceUrlBeforeAction)) {
        return this._blockPageActionPrivateDestination(run, {
          actionName,
          toolCall,
          actionHash,
        });
      }
      const landedBlock = await this._pageActionSiteGate(run, tabId, result?.navigationUrl || result?.snapshot?.url || '');
      if (landedBlock) return landedBlock;
      const reportedNavigationUrl = sanitizePageActionUrl(result?.navigationUrl || '');
      const normalizedSnapshot = result?.snapshot ? normalizePageSnapshot(result.snapshot) : null;
      if (normalizedSnapshot?.url && isPrivateDestinationBlocked(normalizedSnapshot.url, sourceUrlBeforeAction)) {
        return this._blockPageActionPrivateDestination(run, {
          actionName,
          toolCall,
          actionHash,
        });
      }
      const snapshotChangedDocument = Boolean(normalizedSnapshot?.url && previousDocumentUrl && normalizedSnapshot.url !== previousDocumentUrl);
      const navigationObserved = Boolean(result?.navigated || snapshotChangedDocument);
      const unexpectedNavigation = navigationObserved && !expectedNavigation && actionName !== 'page_get_state';
      if (navigationObserved) {
        const nextDocumentUrl = reportedNavigationUrl || normalizedSnapshot?.url || '';
        if (!nextDocumentUrl) {
          const navigationError = new Error('The approved page navigation completed without a readable destination.');
          navigationError.code = 'PAGE_ACTION_NAVIGATION_FAILED';
          throw navigationError;
        }
        if (isPrivateDestinationBlocked(nextDocumentUrl, sourceUrlBeforeAction)) {
          return this._blockPageActionPrivateDestination(run, {
            actionName,
            toolCall,
            actionHash,
          });
        }
        if (unexpectedNavigation) {
          this._adoptPageActionDocument(run, nextDocumentUrl);
          result.navigated = true;
          result.pageChanged = true;
          result.snapshot = undefined;
          result.notice = `${this._pageActionNavigationRecoveryMessage()} Call page_get_state before the next action.`;
        } else {
          this._adoptPageActionDocument(run, nextDocumentUrl);
          const snapshotMatchesNavigation = Boolean(normalizedSnapshot?.url) && normalizedSnapshot.url === nextDocumentUrl;
          pa.snapshot = snapshotMatchesNavigation ? normalizedSnapshot : null;
          if (snapshotMatchesNavigation) {
            this._mergePageActionElements(run, normalizedSnapshot);
            result.snapshot = normalizedSnapshot;
          } else result.snapshot = undefined;
        }
      } else if (normalizedSnapshot) {
        pa.snapshot = normalizedSnapshot;
        this._mergePageActionElements(run, normalizedSnapshot);
        result.snapshot = normalizedSnapshot;
        this._capturePageTaskTarget(run, normalizedSnapshot);
        if (actionName === 'page_get_state') {
          pa.scrollPositionVisits ||= new Map();
          if (pa.scrollPositionVisits.size === 0) {
            pa.scrollPositionVisits.set(pageScrollVisitKey(normalizedSnapshot), 1);
          }
        }
        if (!pa.documentUrl && normalizedSnapshot.url) pa.documentUrl = normalizedSnapshot.url;
        if (normalizedSnapshot.url) {
          pa.trustedSourceUrl = normalizedSnapshot.url;
          try {
            pa.allowedOrigins.add(new URL(normalizedSnapshot.url).origin);
          } catch (_) { /* invalid URL ignored */ }
        }
      }
      if (actionName === 'page_find_text' && result && typeof result === 'object') {
        result.snapshotId = pa.snapshot?.snapshotId || null;
      }
      const receipt = buildPageActionReceipt(actionName, result, previousSnapshot, normalizedSnapshot, navigationObserved, unexpectedNavigation);
      result.actionReceipt = receipt;
      const verifiedActProgress =
        (actionName === 'page_find_text' && result?.found === true) ||
        (navigationObserved && !unexpectedNavigation) ||
        (isMutation && receipt?.disposition === 'delivered_verified');
      if (verifiedActProgress) clearScrollStall(run);
      // prettier-ignore
      updateQueryLoopState(run, { repeatedQueryKey, searchAction, receipt, navigationObserved, unexpectedNavigation });
      // prettier-ignore
      updateScrollLoopState(run, { actionName, receipt, previousSnapshot, normalizedSnapshot, scrollProgressKey, scrollObservationStateKey });
      const mutationScopeDiff =
        isMutation && previousSnapshot && normalizedSnapshot
          ? {
              ...diffPageActionSnapshots(previousSnapshot, normalizedSnapshot),
              regions: buildIndexedPageRegions(normalizedSnapshot),
            }
          : null;
      if (mutationScopeDiff) result.scopeDiff = mutationScopeDiff;
      const changeSignals = isMutation || actionName === 'page_get_state' ? pageChangeSignals(previousSnapshot, normalizedSnapshot, mutationScopeDiff) : null;
      // prettier-ignore
      updatePageActionLoopState(run, { actionName, isMutation, receipt, normalizedSnapshot, navigationObserved, unexpectedNavigation, repeatsPreviousAction, actionHash, result, changeSignals });
      if (actionName === 'page_get_state' && result?.snapshot && (pa.identicalObservationStreak || 0) >= 3 && !result.notice) {
        const message =
          'You observed the identical page state three times in a row. Do not observe again: act on an observed control, adjust a prior action, or finish with a summary of verified work.';
        result.notice = message;
        result.message = `${result.message || ''} ${message}`.trim();
      }
      if (actionName === 'page_get_state' && normalizedSnapshot?.routeId) {
        markActVisited(pa.memory, 'route', normalizedSnapshot.routeId);
      }
      if (isMutation && receipt?.disposition === 'delivered_verified' && actionTarget) {
        this._recordProcedureStep(run, {
          tool: actionName,
          target: actionTarget,
          riskClass: policy.risk,
          receipt,
          navigationObserved,
        });
      }
      const memoryResult = recordActAction(pa.memory, {
        action: actionName,
        target: actionTarget,
        targetKey: stableTargetKey,
        receipt,
        scopeDiff: result.scopeDiff,
        navigated: Boolean(result?.navigated || navigationObserved),
        routeChanged: normalizedSnapshot?.routeChanged === true,
        routeId: normalizedSnapshot?.routeId,
        beforeFingerprint: previousSnapshot?.fingerprint,
        afterFingerprint: normalizedSnapshot?.fingerprint,
      });
      if (memoryResult.toggleDetected) {
        const addedIndices = (result.scopeDiff?.changes || [])
          .filter((change) => change.kind === 'added')
          .map((change) => Number(change.index))
          .filter((index) => Number.isInteger(index) && index >= 0)
          .slice(0, 8);
        const message =
          'This control toggles its state and has now restored the earlier page state. Do not activate it again; choose one of the newly visible controls or ask for guidance.' +
          (addedIndices.length ? ` Newly visible controls: [${addedIndices.join('] [')}].` : '');
        pa.loopWarnings += 1;
        result.toggleDetected = true;
        result.notice = message;
        result.message = `${result.message || ''} ${message}`.trim();
        emitActWarning(run, emit, 'PAGE_ACTION_TOGGLE_DETECTED', actionName, message);
      }
      if (actionName === 'page_get_state' && (pa.planner?.completedAt || pa.finalVerificationRequested)) {
        applyFinalVerification(run, result);
      }
      if (actionName === 'page_get_state' && result?.snapshot && !result.snapshot.actionableHint) {
        attachActionableHint(result.snapshot);
      }
      if (actionName !== 'page_get_state' && !result?.notice) {
        if (result?.navigated) result.notice = NAVIGATION_NOTICE;
        else if (result?.snapshot) result.notice = SNAPSHOT_NOTICE;
      }
      if (result && typeof result === 'object') result.tabId = tabId;
      pa.navigationPending = false;
      await this._settlePageActionCheckpoint(run, actionName, toolCall, actionHash, result?.actionReceipt);
      // prettier-ignore
      diag('page_action_result_detail', { result }, { persist: false });
      // prettier-ignore
      diag('page_action_result', {
        tabId, navigated: Boolean(result?.navigated), pageChanged: Boolean(result?.pageChanged), receipt: result?.actionReceipt || null, scopeDiff: result?.scopeDiff || null, durationMs: Date.now() - actionStartedAt,
        snapshot: result?.snapshot ? { snapshotId: result.snapshot.snapshotId, fingerprint: result.snapshot.fingerprint, url: result.snapshot.url, elementCount: Array.isArray(result.snapshot.elements) ? result.snapshot.elements.length : 0, contentChars: String(result.snapshot.content || '').length } : null,
      });
    } catch (error) {
      pa.navigationPending = false;
      const tabFailure = this._isPageActionTabFailure(error);
      const message = tabFailure
        ? `${this._pageActionConnectionErrorMessage()} This tab is unavailable for the moment; continuing with any other tabs in the task.`
        : error.message || 'The page action failed.';
      // prettier-ignore
      recordDevDiagnostic('page_action_error', { runId, toolCallId, action: actionName, error, handled: tabFailure, durationMs: Date.now() - actionStartedAt });
      emitActState(run, emit, 'error', actionName, { error: message });
      if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
        return this._blockPageActionPrivateDestination(run, {
          actionName,
          toolCall,
          actionHash,
        });
      }
      if (error.code === 'PAGE_ACTION_UNRESPONSIVE' && isMutation) {
        return this._recoverUnresponsiveAction(runId, run, toolCall, error);
      }
      if (isMutation && isPageActionPreDispatchFailure(error)) {
        return this._handlePreDispatchFailure(run, {
          actionName,
          toolCall,
          error,
          target,
          stableTargetKey,
          budgetBucket,
          emit,
        });
      }
      if (tabFailure) {
        const recovery = this._quarantinePageActionTab(run, error);
        const actionReceipt = {
          disposition: actionName === 'page_get_state' ? 'not_delivered' : 'delivered_unverified',
          evidence: { kind: 'tab_unavailable', code: error.code || 'PAGE_TAB_UNAVAILABLE' },
        };
        emitActWarning(
          run,
          emit,
          'PAGE_ACTION_TAB_UNAVAILABLE',
          actionName,
          recovery.available
            ? 'This tab was skipped and the run moved to another owned tab.'
            : 'No other healthy owned tab is available; the run can still summarize partial progress.',
          { tabId: recovery.tabId, nextTargetTabId: recovery.nextTargetTabId }
        );
        return actBlocked('PAGE_TAB_UNAVAILABLE', message, {
          code: error.code || 'PAGE_ACTION_TAB_UNAVAILABLE',
          handled: true,
          scope: 'tab',
          tabId: recovery.tabId,
          nextTargetTabId: recovery.nextTargetTabId,
          actionReceipt,
        });
      }
      throw error;
    }
    emitActState(run, emit, 'complete', actionName, {
      receipt: result?.actionReceipt || null,
      target: actTargetSummary(target, policy.risk),
    });
    return actOk(result);
  }
  async _recoverUnresponsiveAction(runId, run, toolCall, error) {
    const pause = await this._executePageManualIntervention(runId, {
      id: `unresponsive-${toolCall?.id || Date.now()}`,
      function: {
        name: 'page_pause_for_user',
        arguments: JSON.stringify({
          question:
            'The page stopped responding after the last action. It may be showing a browser dialog (alert, confirmation, or Leave site?). Switch to the tab, answer it, then press Resume.',
        }),
      },
    });
    const unresponsiveReceipt = unverifiedReceipt('page_unresponsive');
    if (pause?.result?.error === 'PAGE_MANUAL_INTERVENTION_TIMEOUT') {
      const recovery = this._quarantinePageActionTab(run, error);
      return actBlocked('PAGE_ACTION_UNRESPONSIVE', 'The page did not resume before the manual-intervention timeout; the tab was quarantined.', {
        tabId: recovery.tabId,
        actionReceipt: unresponsiveReceipt,
      });
    }
    if (pause?.result?.resumed !== true) {
      return actBlocked(
        pause?.result?.error || 'PAGE_ACTION_UNRESPONSIVE',
        pause?.result?.message
          ? `Manual intervention did not resume: ${pause.result.message} The previous action was not replayed and remains unverified.`
          : 'Manual intervention did not resume. The previous action was not replayed and remains unverified.',
        { actionReceipt: unresponsiveReceipt }
      );
    }
    const inspected = await this._executePageAction(runId, 'page_get_state', {
      id: `unresponsive-inspect-${toolCall?.id || Date.now()}`,
      function: { name: 'page_get_state', arguments: '{}' },
    });
    const hasFreshSnapshot = Boolean(inspected?.result?.snapshot);
    return {
      ...inspected,
      result: {
        ...inspected?.result,
        message: hasFreshSnapshot
          ? 'The user resumed. Use this fresh snapshot; the previous action was not replayed.'
          : 'The user resumed, but fresh inspection failed. Inspect the page again before acting; the previous action was not replayed.',
        actionReceipt: unresponsiveReceipt,
      },
    };
  }
  async _handlePreDispatchFailure(run, { actionName, toolCall, error, target, stableTargetKey, budgetBucket, emit }) {
    const pa = run.pageActions;
    this._clearPageActionInFlight(run, actionName, toolCall);
    refundPageActionBudget(run, budgetBucket);
    if (error.code === 'PAGE_STATE_STALE') return this._staleSnapshotRecovery(run, toolCall);
    const label = actTargetLabel(target);
    const failure = buildPageActionOcclusionFailure({
      occluder: error.occluder,
      targetLabel: label || '',
    });
    if (failure.code === PAGE_ACTION_OCCLUSION_CODE && stableTargetKey) {
      const occludedKey = `${stableTargetKey}|${pa.snapshot?.fingerprint || ''}`;
      if (pa.occludedTargetKey === occludedKey) {
        pa.occludedRepeatCount = (pa.occludedRepeatCount || 0) + 1;
      } else {
        pa.occludedTargetKey = occludedKey;
        pa.occludedRepeatCount = 1;
      }
      if (pa.occludedRepeatCount >= 3) {
        pa.loopWarnings += 1;
        const redirectMessage =
          `The target "${label || 'control'}" is still ` +
          'covered after repeated attempts, so this click was not dispatched again. Do not click ' +
          'it again on this page state: use page_keypress Enter on the focused input, search with ' +
          'page_find_text, or choose a different observed control. Call page_get_state if the page changed.';
        emitActWarning(run, emit, 'PAGE_ACTION_OCCLUDED_REPEATED', actionName, redirectMessage, {
          occluder: failure.occluder,
        });
        return actBlocked('PAGE_ACTION_OCCLUDED_REPEATED', redirectMessage, {
          suggestion: 'Use page_keypress Enter on the focused input, page_find_text, or a different observed control.',
          occluder: failure.occluder,
          actionReceipt: notDeliveredReceipt('occluded_target_repeated'),
        });
      }
    }
    const actionReceipt = notDeliveredReceipt('pre_dispatch_blocked', { code: failure.code });
    emitActWarning(run, emit, failure.code, actionName, failure.message, {
      occluder: failure.occluder,
    });
    return actBlocked(failure.code, failure.message, {
      suggestion: failure.suggestion,
      occluder: failure.occluder,
      actionReceipt,
    });
  }
}
