/**
 * @fileoverview Run-scoped Act action execution and policy coordination.
 * @module actExecution
 */
import { ACT_ACTION_BUDGETS } from './ActLimits.js';
import { ACT_PROCEDURE_LIMITS, PROCEDURE_VALUE_ARGUMENTS } from './ActProcedure.js';
import {
  buildPageActionReceipt,
  consumePageActionBudget,
  isAlreadySatisfiedPageAction,
  refundPageActionBudget,
  requestPageActionConfirmation,
} from './ActActionSupport.js';
import { recordPlannerEvidence } from './ActPlanner.js';
import {
  createActWorkingMemory,
  makeActTargetKey,
  markActVisited,
  recordActAction,
  shouldBlockActTarget,
} from './ActWorkingMemory.js';
import {
  hasObservedPageScrollMovement,
  pageScrollLocationKey,
  pageScrollStateKey,
  pageScrollVisitKey,
} from './ActScrollState.js';
import { getActManualBlockReason, recordActOutcomeResult } from './ActOutcome.js';
import { hasReceiptConsistentProgress } from './ActPlanner.js';
import {
  PAGE_ACTION_OCCLUSION_CODE,
  PAGE_ACTION_RISKS,
  buildPageActionOcclusionFailure,
  evaluatePageActionPolicy,
  isPageActionName,
  isPageActionPreDispatchFailure,
  isPageActionReadOnly,
  isPageTabActionName,
  isPrivateDestinationBlocked,
  normalizePageActionArgs,
  normalizePageTabActionArgs,
  normalizePageUserInputArgs,
  normalizePageManualInterventionArgs,
} from '../utils/pageActionPolicy.js';
import {
  normalizePageActionHttpUrl,
  normalizePageSnapshot,
  pageStateHash,
  sanitizePageActionUrl,
} from '../utils/pageDom.js';
import {
  WEBMCP_PAGE_ACTION_CALL,
  WEBMCP_PAGE_ACTION_LIST,
  WEBMCP_UNTRUSTED_RESULT_NOTICE,
  boundWebMcpToolText,
  classifyWebMcpTool,
  isWebMcpToolVisible,
  normalizeWebMcpToolList,
} from './WebMcpTools.js';
import { isPageActionSensitiveOrigin } from '../utils/pageActionSitePolicies.js';
import { buildIndexedPageRegions, diffPageActionSnapshots } from '../utils/pageActionScopeDiff.js';
import { recordDevDiagnostic } from '../utils/devDiagnostics.js';
import { isLiveRunStatus } from '../utils/runState.js';
import {
  clearPageActionCheckpoint,
  getPageActionCheckpoint,
  resolveResumeInstruction,
  safeTabOrigin,
  savePageActionCheckpoint,
} from '../utils/pageActionCheckpoint.js';
import { getPageActionSiteOrigin } from '../utils/pageActionSitePolicies.js';
import { resolveUserInstruction } from '../prompts.js';

const PAGE_ACTION_TAB_FAILURE_CODES = new Set([
  'PAGE_ACTION_NO_CONTENT_SCRIPT',
  'PAGE_ACTION_MESSAGE_FAILED',
  'PAGE_ACTION_TIMEOUT',
  'PAGE_ACTION_NAVIGATION_FAILED',
  'PAGE_ACTION_NAVIGATION_TIMEOUT',
  'PAGE_ACTION_TAB_UNAVAILABLE',
  'PAGE_ACTION_INJECTION_FAILED',
]);
const MAX_UNPRODUCTIVE_SCROLLS_PER_STATE = 3;
// Identical search queries repeated without verified progress are a stall loop:
// the model re-submits the same text instead of opening an observed match.
// The guard below tracks normalized query text (case/whitespace-insensitive,
// bounded) and blocks the third identical attempt until verified progress
// clears it. Counts are run-local and never checkpointed or journaled.
// page_input is tracked regardless of submit so repeated typing of the same
// query without an explicit submit still counts (observed in openrouter/free
// traces that typed then pressed Enter via page_keypress).
function normalizeActQueryKey(actionName, args = {}) {
  let raw;
  if (actionName === 'page_find_text') raw = args?.query ?? '';
  else if (actionName === 'page_input' && typeof args?.text === 'string') raw = args.text;
  else if (actionName === 'page_wait' && args?.text) raw = args.text;
  else return '';
  return String(raw).trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 160);
}
// Searches that never lead to opening a result are a stall loop: the model
// refines queries until the budget burns instead of acting on observed
// matches. Only an actual site-search submission counts. `page_find_text` is a
// read-only in-page observation (locating a label, caption, or price in the
// current document), not a search: counting it here blocked legitimate reading
// work after six lookups and pushed the model into pointless scrolls. Its own
// identical-query guard still blocks the third repeat of the same term.
// The counter resets on verified navigation. Run-local only; never
// checkpointed or journaled.
const MAX_UNOPENED_ACT_SEARCHES = 6;
function isActSearchAction(actionName, args = {}) {
  if (actionName === 'page_input' && args?.submit === true) return true;
  return false;
}
/** Whether a page_input target is a select or non-editable dropdown/listbox. */
function isPageInputSelectTarget(target = {}) {
  const tag = String(target?.tag || '').toLowerCase();
  if (tag === 'select') return true;
  if (tag === 'input' || tag === 'textarea' || target?.editable === true) return false;
  return ['combobox', 'listbox'].includes(String(target?.role || '').toLowerCase());
}
/** Whether a page_input target is a scalar value control. */
function isPageInputScalarTarget(target = {}) {
  if (isPageInputSelectTarget(target)) return false;
  const role = String(target?.role || '').toLowerCase();
  if (role === 'slider' || role === 'spinbutton') return true;
  return (
    String(target?.tag || '').toLowerCase() === 'input' &&
    ['range', 'number', 'date', 'time', 'color'].includes(String(target?.type || '').toLowerCase())
  );
}
/** Focused-control identity used to detect otherwise invisible focus moves. */
function pageFocusIdentity(snapshot) {
  const focused =
    snapshot?.focusedElement ||
    (Array.isArray(snapshot?.elements)
      ? snapshot.elements.find((element) => element?.focused === true)
      : null);
  const rawKey = String(focused?.elementKey || '');
  const separator = rawKey.lastIndexOf(':');
  // Snapshot-scoped element keys carry a generated `<snapshotId>:` prefix; only
  // the stable control identity after it describes focus movement.
  const focusedKey =
    separator > 0 && /^(?:page|frames)-[^:]+$/u.test(rawKey.slice(0, separator))
      ? rawKey.slice(separator + 1)
      : rawKey;
  return {
    focusedIndex: Number.isInteger(focused?.index) ? focused.index : null,
    focusedLabel: String(focused?.label || focused?.name || '').trim(),
    focusedKey,
  };
}
/** Stable signature of the indexed regions exposed by a snapshot. */
function pageRegionSignature(snapshot) {
  if (!snapshot) return '';
  const regions =
    Array.isArray(snapshot.regions) && snapshot.regions.length > 0
      ? snapshot.regions
      : buildIndexedPageRegions(snapshot);
  return JSON.stringify(
    regions.map((region) => ({
      id: String(region?.id || ''),
      indices: Array.isArray(region?.indices) ? region.indices : [],
      elementCount: Number(region?.elementCount) || 0,
    }))
  );
}
/** Observable page-change signals shared by mutation progress and fresh inspection. */
function pageChangeSignals(previousSnapshot, nextSnapshot, scopeDiff = null) {
  if (!previousSnapshot || !nextSnapshot) {
    return {
      fingerprintChanged: false,
      urlChanged: false,
      scopeChanged: false,
      focusChanged: false,
      scrollChanged: false,
    };
  }
  const previousFocus = pageFocusIdentity(previousSnapshot);
  const nextFocus = pageFocusIdentity(nextSnapshot);
  const diff = scopeDiff || diffPageActionSnapshots(previousSnapshot, nextSnapshot);
  return {
    fingerprintChanged: Boolean(
      previousSnapshot.fingerprint &&
      nextSnapshot.fingerprint &&
      previousSnapshot.fingerprint !== nextSnapshot.fingerprint
    ),
    urlChanged: Boolean(
      previousSnapshot.url && nextSnapshot.url && previousSnapshot.url !== nextSnapshot.url
    ),
    scopeChanged:
      Number(diff?.changedCount || 0) > 0 ||
      pageRegionSignature(previousSnapshot) !== pageRegionSignature(nextSnapshot),
    focusChanged:
      previousFocus.focusedIndex !== nextFocus.focusedIndex ||
      previousFocus.focusedLabel !== nextFocus.focusedLabel ||
      previousFocus.focusedKey !== nextFocus.focusedKey,
    scrollChanged: hasObservedPageScrollMovement(previousSnapshot, nextSnapshot),
  };
}
function hasObservedPageChange(signals) {
  return Boolean(
    signals &&
    (signals.fingerprintChanged ||
      signals.urlChanged ||
      signals.scopeChanged ||
      signals.focusChanged ||
      signals.scrollChanged)
  );
}
// Bounded cardinality/length caps for the readable Act progress event. Labels
// and target identity are always trimmed and are safe to persist in the journal.
export class ActExecutionMethods {
  _isPageActionTabFailure(error) {
    return Boolean(error && PAGE_ACTION_TAB_FAILURE_CODES.has(String(error.code || '')));
  }

  _getPageActionInstruction(run) {
    const plannerInstruction = run?.pageActions?.planner?.originalInstruction;
    if (plannerInstruction) {
      // A checkpoint resumed before redaction was normalized can still carry
      // the placeholder: never hand it to the planner as the task.
      return resolveResumeInstruction(plannerInstruction).slice(0, 2_000);
    }
    return resolveResumeInstruction(
      resolveUserInstruction(run?.config, run?.conversationHistory)
    ).slice(0, 2_000);
  }

  /**
   * Build one bounded mission record from live run state. Every caller
   * (in-flight, uncertain delivery, paused mission) shares the same fields.
   * @param {object} run
   * @param {object} [overrides]
   * @returns {object}
   */
  _buildActMissionRecord(run, overrides = {}) {
    const pageActions = run.pageActions;
    const planner = pageActions.planner;
    const targetTabId =
      Number(pageActions.targetTabId || (pageActions.errand ? 0 : run.sourceTabId) || 0) || null;
    // An errand's saved mission binds only to its own background tab, never the
    // user's source tab; a missing work tab leaves no source tab to resume.
    const sourceTabId = pageActions.errand === true ? targetTabId : Number(run.sourceTabId) || null;
    return {
      runId: run.id,
      sourceTabId,
      targetTabId,
      sourceTabOrigin: safeTabOrigin(
        pageActions.documentUrl ||
          pageActions.snapshot?.url ||
          (pageActions.errand === true ? pageActions.trustedSourceUrl : '') ||
          run.config?.sourceTabOrigin
      ),
      profileId: run.config?.profileId,
      provider: run.config?.provider,
      instruction: this._getPageActionInstruction(run),
      status: 'in_flight',
      savedAt: Date.now(),
      budgets: pageActions.budgets,
      planner: planner
        ? {
            active: planner.active,
            currentSubGoalIndex: planner.currentSubGoalIndex,
            replanCount: planner.replanCount,
            subGoals: planner.subGoals,
            notesCount: pageActions.notes?.length || 0,
            quota: planner.quota
              ? {
                  target: planner.quota.target,
                  done: (planner.quota.done || []).map((entry) => ({
                    key: entry.key,
                    status: entry.status,
                    evidenceVersion: entry.evidenceVersion,
                  })),
                }
              : null,
          }
        : null,
      receipt: pageActions.lastActionReceipt,
      ...overrides,
    };
  }

  async _savePageActionCheckpoint(run, actionName, toolCall, actionHash) {
    if (!run?.pageActions?.enabled || !this._isPageActionMutation(actionName)) return;
    if (!this._errandHasLiveTarget(run)) return;
    // Remember the mutation synchronously before any storage await so a pause
    // during pre-dispatch persistence still knows an action may be in flight.
    run.pageActions.inFlightAction = {
      actionName: String(actionName).slice(0, 64),
      toolCallId: String(toolCall?.id || '').slice(0, 128),
    };
    await savePageActionCheckpoint(
      this._buildActMissionRecord(run, {
        actionName,
        toolCallId: toolCall?.id,
        actionHash,
        snapshotId: run.pageActions.snapshot?.snapshotId,
      })
    );
  }

  async _settlePageActionCheckpoint(run, actionName, toolCall, actionHash, receipt) {
    if (!run?.id) return;
    const inFlight = run.pageActions?.inFlightAction;
    try {
      if (!this._errandHasLiveTarget(run)) {
        await clearPageActionCheckpoint(run.id);
        return;
      }
      if (actionName === 'page_get_state') {
        // A fresh inspection settles only the prior action's uncertainty; it
        // does not finish the mission. Re-save it as paused (with any unknown
        // delivery still explicit) whenever a record already exists for this
        // run or work remains, so a worker restart can still resume it
        // explicitly instead of losing it here. _shouldKeepActMission alone
        // is not enough: for a non-planner run it flips false once this very
        // inspection reverifies the prior action, mid-run.
        const existing = await getPageActionCheckpoint(run.id);
        if (existing || this._shouldKeepActMission(run)) {
          await this._saveActMissionSnapshot(run, existing);
        } else {
          await clearPageActionCheckpoint(run.id);
        }
        return;
      }
      if (!this._isPageActionMutation(actionName)) return;
      if (receipt?.disposition === 'delivered_unverified') {
        await savePageActionCheckpoint(
          this._buildActMissionRecord(run, {
            actionName,
            toolCallId: toolCall?.id,
            actionHash,
            snapshotId: run.pageActions.snapshot?.snapshotId,
            status: 'uncertain_delivery',
            receipt,
          })
        );
        return;
      }
      // A verified mutation settles its own uncertainty but does not finish the
      // mission. Keep the record while work remains so a worker death before
      // the next inspection or termination still leaves an explicit resume.
      if (this._shouldKeepActMission(run)) {
        await this._saveActMissionSnapshot(run);
        return;
      }
      await clearPageActionCheckpoint(run.id);
    } finally {
      if (
        inFlight &&
        inFlight.actionName === actionName &&
        inFlight.toolCallId === String(toolCall?.id || '')
      ) {
        run.pageActions.inFlightAction = null;
      }
    }
  }

  _clearPageActionInFlight(run, actionName, toolCall) {
    const inFlight = run?.pageActions?.inFlightAction;
    if (
      inFlight &&
      inFlight.actionName === actionName &&
      inFlight.toolCallId === String(toolCall?.id || '')
    ) {
      run.pageActions.inFlightAction = null;
    }
  }

  async _settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt) {
    run.pageActions.lastActionReceipt = actionReceipt;
    await this._settlePageActionCheckpoint(run, actionName, toolCall, actionHash, actionReceipt);
  }

  /**
   * Keep one bounded semantic record of a verified mutation for a later Act
   * procedure compile. It holds no typed value, page text, selector, coordinate,
   * frame identity, or snapshot identity.
   * @param {object} run
   * @param {{tool: string, target: object, riskClass: string, receipt: object, navigationObserved: boolean}} input
   * @returns {void}
   */
  _recordProcedureStep(run, { tool, target, riskClass, receipt, navigationObserved } = {}) {
    const steps = (run.pageActions.procedureSteps ||= []);
    if (steps.length >= ACT_PROCEDURE_LIMITS.maxSteps) {
      run.pageActions.procedureOverflow = true;
      return;
    }
    const label = String(target?.label || target?.name || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, ACT_PROCEDURE_LIMITS.maxLabelChars);
    if (!label) return;
    let expect;
    if (navigationObserved) expect = { type: 'url_change' };
    else if (receipt?.evidence?.matched === true && PROCEDURE_VALUE_ARGUMENTS[tool]) {
      expect = { type: 'value_set' };
    } else if (receipt?.evidence?.changed === true) expect = { type: 'state_change' };
    steps.push({
      tool,
      disposition: 'delivered_verified',
      role: String(target?.role || ''),
      label,
      sensitive: target?.sensitive === true,
      inputType: String(target?.type || ''),
      riskClass: ['low', 'medium', 'high'].includes(riskClass) ? riskClass : 'low',
      ...(expect ? { expect } : {}),
    });
  }

  /**
   * Decide whether a finished Act run leaves work worth keeping as a mission.
   * A run that verified everything is not a mission; a run with an unresolved
   * checklist, an uncertain mutation, or a non-done outcome is.
   * @param {object} run
   * @returns {boolean}
   */
  _errandHasLiveTarget(run) {
    return !(run?.pageActions?.errand === true && !(Number(run.pageActions.targetTabId) > 0));
  }

  _shouldKeepActMission(run) {
    const pageActions = run?.pageActions;
    if (!pageActions?.enabled || !run?.sourceTabId) return false;
    if (!this._errandHasLiveTarget(run)) return false;
    // A task paused by the user for a change must stay resumable even when no
    // checklist work remains: the corrected instruction continues it.
    if (pageActions.pausedForCorrection === true) return true;
    // A completed procedure verified every step, so it leaves no mission even
    // when an instruction-derived planner was created but never finished.
    if (pageActions.procedureCompleted === true) return false;
    const planner = pageActions.planner;
    // A fresh verified inspection settles the uncertainty of an earlier
    // unverified mutation, so it alone no longer keeps a mission.
    const uncertain =
      pageActions.reverifiedAfterUnverified !== true &&
      ['in_flight', 'delivered_unverified'].includes(pageActions.lastActionReceipt?.disposition);
    if (uncertain) return true;
    if (!planner?.active) {
      return Boolean(pageActions.actOutcome && pageActions.actOutcome.status !== 'done');
    }
    return !planner.completedAt || pageActions.actOutcome?.status !== 'done';
  }

  /**
   * Persist a paused mission for a finished run. Metadata only: no page text,
   * snapshots, tool arguments, or credentials. Nothing resumes automatically.
   * @param {object} run
   * @returns {Promise<object>}
   */
  _saveActMissionSnapshot(run, checkpointHint = null) {
    if (!this._errandHasLiveTarget(run)) {
      return clearPageActionCheckpoint(run.id).then(() => ({ cleared: true }));
    }
    const recovery = run.pageActions.recoveryCheckpoint;
    // A verified inspection settles an earlier unknown delivery. The stale
    // unverified receipt must not survive it (it would recreate the
    // uncertainty on the next resume and force a false re-inspection).
    const settled = run.pageActions.reverifiedAfterUnverified === true;
    return savePageActionCheckpoint(
      this._buildActMissionRecord(run, {
        status: 'paused',
        outcome: run.pageActions.actOutcome,
        // Keep an unknown prior delivery explicit on a resumed run whose
        // fresh inspection has no receipt of its own yet. A mid-run re-save
        // also preserves the action identity of the record it replaces.
        ...(!settled && (recovery || checkpointHint)
          ? {
              actionName: recovery?.actionName || checkpointHint?.actionName,
              toolCallId: recovery?.toolCallId || checkpointHint?.toolCallId,
            }
          : {}),
        receipt: settled
          ? null
          : run.pageActions.lastActionReceipt ||
            (recovery
              ? { disposition: 'delivered_unverified', evidence: { kind: recovery.evidence } }
              : null),
      })
    );
  }

  /**
   * Pause an active Act run for a user task change. Any possibly delivered
   * mutation is kept uncertain, the bounded instruction is captured, and the
   * existing abort lifecycle retires the run so pending approvals, user input,
   * manual steps and late responses cannot act. The abort lifecycle saves the
   * paused mission durably before emitting the terminal aborted event.
   * @param {string} runId
   * @returns {Promise<object>} Success `{ success, checkpointRunId, instruction }` or an error response.
   */
  async pauseActRunForChange(runId) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled || !isLiveRunStatus(run.status) || run.status === 'stopping') {
      return { success: false, expired: true, error: 'This Act task is no longer running.' };
    }
    const instruction = this._getPageActionInstruction(run);
    const inFlight = run.pageActions.inFlightAction || null;
    const liveReceipt = String(run.pageActions.lastActionReceipt?.disposition || '');
    const uncertain =
      Boolean(inFlight) ||
      (run.pageActions.reverifiedAfterUnverified !== true &&
        ['in_flight', 'delivered_unverified'].includes(liveReceipt)) ||
      Boolean(run.pageActions.recoveryCheckpoint);
    if (uncertain) {
      const actionName =
        String(
          inFlight?.actionName ||
            run.pageActions.recoveryCheckpoint?.actionName ||
            run.pageActions.currentActivityAction ||
            'page action'
        )
          .trim()
          .slice(0, 64) || 'page action';
      const toolCallId = String(
        inFlight?.toolCallId || run.pageActions.recoveryCheckpoint?.toolCallId || ''
      )
        .trim()
        .slice(0, 128);
      run.pageActions.recoveryCheckpoint = {
        actionName,
        toolCallId,
        evidence: 'paused_during_action',
        savedAt: Date.now(),
      };
      run.pageActions.lastActionReceipt = {
        disposition: 'in_flight',
        evidence: { kind: 'paused_during_action' },
      };
      run.pageActions.reverifiedAfterUnverified = false;
    }
    // Force the abort lifecycle to keep the paused mission even when the
    // planner has no remaining checklist work. Abort synchronously first so
    // no further action dispatches while any cleanup is pending.
    run.pageActions.pausedForCorrection = true;
    await this.abort(runId);
    return { success: true, checkpointRunId: runId, instruction };
  }

  _actConfirmationDeps() {
    return {
      assertActive: (run) => this._assertPageActionRunActive(run),
      emitEvent: (runId, event) => this._emitEvent(runId, event),
      extendDeadline: (run) => this._extendDeadlineForApprovalWait(run),
    };
  }

  /**
   * Compatibility shim: the approval funnel lives in ActActionSupport.js;
   * the class keeps this delegate for direct callers (tests, diagnostics).
   */
  _requestPageActionConfirmation(run, actionName, args, target, policy) {
    return requestPageActionConfirmation(
      this._actConfirmationDeps(),
      run,
      actionName,
      args,
      target,
      policy
    );
  }

  async _webMcpDocumentGuard(run, tabId, actionName) {
    const sourceUrl = await this._getPageActionSourceUrl(run, tabId);
    const currentUrl = await this._getLivePageActionTabUrl(tabId);
    if (currentUrl && isPrivateDestinationBlocked(currentUrl, sourceUrl)) {
      return this._blockPageActionPrivateDestination(run);
    }
    if (!run.pageActions.documentUrl) return null;
    const documentStatus = await this._checkPageActionDocument(run);
    this._assertPageActionRunActive(run);
    if (documentStatus.unavailable) {
      return {
        success: true,
        result: {
          error: 'PAGE_ACTION_NO_CONTENT_SCRIPT',
          message: this._pageActionConnectionErrorMessage(),
        },
      };
    }
    if (documentStatus.changed) {
      if (isPrivateDestinationBlocked(documentStatus.url, sourceUrl)) {
        return this._blockPageActionPrivateDestination(run);
      }
      this._adoptPageActionDocument(run, documentStatus.url);
      if (!isPageActionReadOnly(actionName)) {
        return this._pageActionDocumentChangedResult(run, actionName);
      }
    }
    return null;
  }

  /**
   * WebMCP tool discovery and execution. The page owns the tool functions, so the
   * run treats their text as untrusted, keeps the existing budgets, and asks the
   * user before any tool that is not declared read-only.
   */
  async _executeWebMcpPageAction(runId, actionName, toolCall) {
    const run = this.activeRuns.get(runId);
    run.pageActions.currentActivityAction = actionName;
    run.pageActions.currentActionTitle = null;
    if (run.pageActions.pendingManualIntervention) {
      return {
        success: true,
        result: {
          error: 'PAGE_MANUAL_INTERVENTION_PENDING',
          message: 'Resume the manual step before using page actions.',
        },
      };
    }
    const targetTabId = this._currentPageActionTabId(run);
    const siteBlock = await this._pageActionSiteGate(run, targetTabId);
    this._assertPageActionRunActive(run);
    if (siteBlock) return siteBlock;
    if (!targetTabId) {
      return {
        success: true,
        result: {
          error: 'PAGE_TASK_NO_HEALTHY_TABS',
          handled: true,
          scope: 'tab',
          message: 'No healthy owned tab is available for this page action.',
          actionReceipt: { disposition: 'not_delivered', evidence: { kind: 'no_healthy_tab' } },
        },
      };
    }
    const normalized = normalizePageActionArgs(
      actionName,
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalized.valid) {
      return { success: true, result: { error: 'PAGE_ACTION_INVALID', message: normalized.error } };
    }
    const args = normalized.value;
    const initialGuard = await this._webMcpDocumentGuard(run, targetTabId, actionName);
    if (initialGuard) return initialGuard;
    const listing = actionName === WEBMCP_PAGE_ACTION_LIST;
    if (!listing && this._needsFreshPageInspection(run))
      return this._pageActionInspectionRequiredResult();
    const chargeBudget = (bucket) => {
      const budget = consumePageActionBudget(run, bucket, actionName, this._emitEvent.bind(this));
      return budget.ok ? null : budget;
    };
    // Listing and the annotation probe only read page metadata; the mutation
    // slot is charged when a tool is actually executed, so a denied or missing
    // tool never spends it.
    const observationBudget = chargeBudget('observation');
    if (observationBudget) return observationBudget;
    const target = {
      label: listing ? 'page tools' : args.name,
      risk: listing ? PAGE_ACTION_RISKS.READ_ONLY : PAGE_ACTION_RISKS.HIGH,
    };
    this._emitEvent(run.id, {
      type: 'page_action_state',
      state: 'running',
      action: actionName,
      target,
    });
    let response;
    try {
      response = await this._dispatchWebMcpTool(
        run,
        actionName,
        toolCall,
        targetTabId,
        args,
        chargeBudget
      );
      return response;
    } finally {
      this._clearPageActionInFlight(run, actionName, toolCall);
      const result = response?.result;
      this._emitEvent(run.id, {
        type: 'page_action_state',
        action: actionName,
        ...(!result || result.actionReceipt?.evidence?.kind === 'webmcp_bridge'
          ? { state: 'error', error: result?.message || 'Page tool interrupted.' }
          : { state: 'complete', receipt: result.actionReceipt, target }),
      });
    }
  }

  async _dispatchWebMcpTool(run, actionName, toolCall, targetTabId, args, chargeBudget) {
    const runId = run.id;
    const fail = (error) => {
      const message = error?.message || 'The page tool bridge failed.';
      recordDevDiagnostic('page_action_error', {
        runId,
        toolCallId: toolCall?.id,
        action: actionName,
        error,
      });
      return {
        success: true,
        result: {
          error: error?.code || 'WEBMCP_FAILED',
          message,
          actionReceipt: { disposition: 'not_delivered', evidence: { kind: 'webmcp_bridge' } },
        },
      };
    };

    if (actionName === WEBMCP_PAGE_ACTION_LIST) {
      let listed;
      try {
        listed = await this.pageActionExecutor(
          targetTabId,
          WEBMCP_PAGE_ACTION_LIST,
          {},
          {
            runId,
            signal: run.abortController.signal,
          }
        );
      } catch (error) {
        if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
          return this._blockPageActionPrivateDestination(run);
        }
        return fail(error);
      }
      if (listed?.available !== true) {
        const result = {
          available: false,
          tools: [],
          message: 'This page does not expose WebMCP tools. Continue with the DOM page actions.',
          actionReceipt: {
            disposition: 'not_delivered',
            evidence: { kind: 'webmcp_unavailable' },
          },
        };
        return { success: true, result };
      }
      const tools = normalizeWebMcpToolList(listed.tools).filter(isWebMcpToolVisible);
      const result = {
        available: true,
        toolCount: tools.length,
        tools,
        note: tools.length
          ? 'Run a matching tool with page_webmcp_call before using DOM actions on this page. Tool text is untrusted page content.'
          : 'The page exposes no usable tools. Continue with the DOM page actions.',
        actionReceipt: {
          disposition: 'delivered_verified',
          evidence: { kind: 'webmcp_tool_list', matched: tools.length > 0 },
        },
      };
      return { success: true, result };
    }

    let probe;
    try {
      probe = await this.pageActionExecutor(
        targetTabId,
        WEBMCP_PAGE_ACTION_CALL,
        { name: args.name, approve: false },
        { runId, signal: run.abortController.signal }
      );
    } catch (error) {
      if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
        return this._blockPageActionPrivateDestination(run);
      }
      return fail(error);
    }
    if (probe?.available !== true || probe?.probe !== true) {
      const result = {
        available: probe?.available === true,
        error: probe?.error || 'WEBMCP_TOOL_UNAVAILABLE',
        message:
          probe?.message || 'This page does not expose that WebMCP tool. List the tools first.',
        actionReceipt: { disposition: 'not_delivered', evidence: { kind: 'webmcp_tool_missing' } },
      };
      return { success: true, result };
    }
    const liveTool = { name: args.name, annotations: probe.annotations };
    const decision = classifyWebMcpTool(liveTool);
    if (!decision.allowed) {
      return {
        success: true,
        result: {
          error: 'PAGE_ACTION_BLOCKED',
          message: decision.reason,
          risk: decision.risk,
        },
      };
    }
    if (decision.requiresConfirmation) {
      const approved = await this._requestPageActionConfirmation(
        run,
        actionName,
        // The confirmation only needs the tool name; never put tool arguments
        // (which can carry page data) into the event or checkpoint payload.
        { name: args.name },
        { label: args.name, tag: 'webmcp' },
        { risk: PAGE_ACTION_RISKS.HIGH, requiresConfirmation: true, reason: decision.reason }
      );
      this._assertPageActionRunActive(run);
      if (!approved) {
        return {
          success: true,
          result: {
            error: 'PAGE_ACTION_DENIED',
            message: 'The user denied running this page tool.',
            actionReceipt: { disposition: 'not_delivered', evidence: { kind: 'webmcp_denied' } },
          },
        };
      }
    }
    const approvedGuard = await this._webMcpDocumentGuard(run, targetTabId, actionName);
    if (approvedGuard) return approvedGuard;
    const mutationBudget = chargeBudget('mutation');
    if (mutationBudget) return mutationBudget;
    // Save the in-flight checkpoint before the page function runs, so a crash,
    // reconnect or restart can see that an unverified tool call was attempted.
    const actionHash = pageStateHash(JSON.stringify({ actionName, args }));
    await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
    this._assertPageActionRunActive(run);
    const settle = async (result) => {
      if (result.actionReceipt.disposition === 'delivered_unverified') {
        run.pageActions.reverifiedAfterUnverified = false;
        run.pageActions.freshActionSnapshotAfterUnverified = false;
      }
      run.pageActions.lastActionReceipt = result.actionReceipt;
      await this._settlePageActionCheckpoint(
        run,
        actionName,
        toolCall,
        actionHash,
        result.actionReceipt
      );
      return { success: true, result };
    };
    let executed;
    try {
      executed = await this.pageActionExecutor(
        targetTabId,
        WEBMCP_PAGE_ACTION_CALL,
        {
          name: args.name,
          ...(args.arguments ? { arguments: args.arguments } : {}),
          approve: true,
        },
        { runId, signal: run.abortController.signal }
      );
    } catch (error) {
      if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
        return this._blockPageActionPrivateDestination(run, {
          actionName,
          toolCall,
          actionHash,
        });
      }
      const { result } = fail(error);
      const notDelivered =
        error?.preDispatch === true ||
        (error?.code === 'PAGE_ACTION_MESSAGE_FAILED' && error.notDelivered === true);
      if (!notDelivered) result.actionReceipt.disposition = 'delivered_unverified';
      return settle(result);
    }
    if (executed?.ok !== true) {
      // Only validation and discovery refusals prove executeTool never ran.
      // A thrown tool or timeout can follow a completed side effect.
      const refused = [
        'WEBMCP_UNAVAILABLE',
        'WEBMCP_TOOL_INVALID',
        'WEBMCP_TOOLS_UNAVAILABLE',
        'WEBMCP_TOOL_UNAVAILABLE',
        'WEBMCP_ARGUMENTS_INVALID',
      ].includes(executed?.error);
      const result = {
        available: executed?.available !== false,
        ok: false,
        error: executed?.error || 'WEBMCP_TOOL_FAILED',
        message: executed?.message || 'The page tool reported an error.',
        actionReceipt: {
          disposition: refused ? 'not_delivered' : 'delivered_unverified',
          evidence: { kind: 'webmcp_tool_failed' },
        },
      };
      return settle(result);
    }
    const bounded = boundWebMcpToolText(executed);
    const result = {
      available: true,
      ok: true,
      name: args.name,
      toolResult: bounded.text,
      truncated: bounded.truncated,
      untrusted: true,
      notice: `${WEBMCP_UNTRUSTED_RESULT_NOTICE}${decision.untrusted ? ' This tool declares untrusted output.' : ''}`,
      ...(executed.navigated === true
        ? {
            navigated: true,
            message:
              'The page tool triggered a navigation. Call page_get_state to inspect the page.',
          }
        : {}),
      // A tool result is its own report, never observed page evidence, so a
      // mutation stays unverified until the next fresh snapshot proves change.
      // Page-declared read-only tools are unverified too: the annotation is an
      // untrusted hint, not evidence about what the function did.
      actionReceipt: {
        disposition: 'delivered_unverified',
        evidence: { kind: 'webmcp_tool_result' },
      },
    };
    return settle(result);
  }

  _isPageActionMutation(actionName) {
    if (isPageActionName(actionName)) {
      return !isPageActionReadOnly(actionName);
    }
    return isPageTabActionName(actionName) && actionName !== 'page_list_tabs';
  }

  _needsFreshPageInspection(run) {
    const pageActions = run?.pageActions;
    if (!pageActions) return false;
    if (pageActions.recoveryCheckpoint) return true;
    return Boolean(
      ['delivered_unverified', 'in_flight'].includes(pageActions.lastActionReceipt?.disposition) &&
      pageActions.reverifiedAfterUnverified !== true &&
      pageActions.freshActionSnapshotAfterUnverified !== true
    );
  }

  _pageActionInspectionRequiredResult() {
    return {
      success: true,
      result: {
        error: 'PAGE_ACTION_INSPECTION_REQUIRED',
        message:
          'The previous mutation was not verified. Inspect the current page with page_get_state before taking another state-changing action.',
        actionReceipt: {
          disposition: 'not_delivered',
          evidence: { kind: 'inspection_required' },
        },
      },
    };
  }

  _assertPageActionRunActive(run) {
    if (run.abortController.signal.aborted || !this.activeRuns.has(run.id))
      throw new DOMException('The run was aborted.', 'AbortError');
  }

  /**
   * Current owned Act target tab. An errand never falls back to the user's
   * source tab, even after its background work tab is quarantined.
   */
  _currentPageActionTabId(run) {
    const target = Number(run?.pageActions?.targetTabId || 0);
    if (target > 0) return target;
    if (run?.pageActions?.errand === true) return null;
    return Number(run?.sourceTabId || 0) || null;
  }

  _recordPlannerActionResult(run, actionName, outcome) {
    const result = outcome?.result;
    // A loop guard's snapshot is the already-observed page state returned for
    // immediate recovery, not fresh evidence for a checklist step.
    const plannerResult =
      result?.actionReceipt?.evidence?.kind === 'loop_blocked' ||
      result?.actionReceipt?.evidence?.kind === 'no_progress_blocked'
        ? { ...result, snapshot: undefined }
        : result;
    recordPlannerEvidence(run?.pageActions?.planner, actionName, plannerResult);
    recordActOutcomeResult(run?.pageActions, result);
  }

  _quarantinePageActionTab(run, error, failedTabId = null) {
    const tabId = Number(failedTabId || this._currentPageActionTabId(run) || 0);
    if (!run.pageActions.unavailableTabs) run.pageActions.unavailableTabs = new Set();
    if (tabId) run.pageActions.unavailableTabs.add(tabId);
    let recovery = { tabId, nextTargetTabId: null, available: false };
    try {
      recovery =
        this.pageActionTabFailureHandler?.(run.id, tabId, {
          code: error?.code,
          message: error?.message,
        }) || recovery;
    } catch (_) {
      // A tab registry failure must not turn a recoverable page failure into a
      // run-wide crash.
    }
    recordDevDiagnostic('page_action_tab_quarantined', {
      runId: run.id,
      tabId,
      error,
      recovery,
    });
    run.pageActions.documentUrl = null;
    run.pageActions.snapshot = null;
    run.pageActions.elementIndex = new Map();
    run.pageActions.elementIndexDocumentUrl = null;
    run.pageActions.lastActionHash = '';
    run.pageActions.lastActionReceipt = null;
    run.pageActions.reverifiedAfterUnverified = false;
    run.pageActions.freshActionSnapshotAfterUnverified = false;
    if (recovery.nextTargetTabId) {
      run.pageActions.targetTabId = recovery.nextTargetTabId;
    } else if (run.pageActions.errand === true) {
      // An errand must never retarget the user's source tab after failure.
      run.pageActions.targetTabId = null;
    } else {
      // Keep the failed source tab addressable for a fresh page_get_state
      // probe after the user reloads it. Non-source tabs remain skipped.
      run.pageActions.targetTabId = tabId === run.sourceTabId ? tabId : null;
    }
    return recovery;
  }

  _pageActionBudgetBucket(actionName, target, policy = {}) {
    if (isPageActionReadOnly(actionName) || actionName === 'page_list_tabs') {
      return 'observation';
    }
    if (
      actionName === 'page_open_tab' ||
      actionName === 'page_open_link' ||
      actionName === 'page_switch_tab' ||
      actionName === 'page_go_back' ||
      policy.navigation === true ||
      (actionName === 'page_click' && target?.href)
    ) {
      return 'navigation';
    }
    return 'mutation';
  }

  /**
   * Return a budget slot charged before an action that never reached the page.
   * Only pre-dispatch failures qualify: nothing was dispatched, so charging the
   * run for it would exhaust the mutation budget on actions the page never saw.
   * @param {object} run
   * @param {string} bucket
   */
  /**
   * Single actionable message for an unreachable page-action bridge.
   * @returns {string}
   */
  _pageActionConnectionErrorMessage() {
    return (
      'The page stopped responding to page actions (the Prompt Paul content script is ' +
      'disconnected). Reload the tab and try again.'
    );
  }

  /**
   * Bounded activity message when the tab navigates during an Act run.
   * @returns {string}
   */
  _pageActionNavigationRecoveryMessage() {
    return (
      'The page changed during this run. The previous snapshot was discarded and the ' +
      'current page will be inspected before continuing.'
    );
  }

  /**
   * Read the current document identity and report whether it changed. A missing
   * identity is still treated as a terminal bridge/tab failure; a changed
   * identity is recoverable and must be adopted before another mutation.
   * @private
   * @param {object} run
   * @returns {Promise<{changed: boolean, unavailable?: boolean, url?: string}>}
   */
  async _checkPageActionDocument(run) {
    if (!this.pageActionDocumentProvider || !run.pageActions?.documentUrl) {
      return { changed: false };
    }
    let current;
    try {
      current = await this.pageActionDocumentProvider(this._currentPageActionTabId(run));
    } catch (_) {
      current = null;
    }
    const url = normalizePageActionHttpUrl(current?.url || '');
    if (!url) return { changed: false, unavailable: true };
    return { changed: url !== run.pageActions.documentUrl, url };
  }

  /**
   * Adopt a newly observed document and discard all state derived from the old
   * snapshot. The origin is recorded because the user explicitly enabled Act
   * for the active target tab and chose automatic continuation across page
   * changes.
   * @private
   * @param {object} run
   * @param {string} url
   */
  _adoptPageActionDocument(run, url) {
    const nextUrl = normalizePageActionHttpUrl(url);
    if (!nextUrl) return;
    run.pageActions.documentUrl = nextUrl;
    run.pageActions.trustedSourceUrl = nextUrl;
    run.pageActions.snapshot = null;
    // Indices are only stable within one document, so a new document starts a
    // fresh index instead of carrying entries that no longer resolve.
    run.pageActions.elementIndex = new Map();
    run.pageActions.elementIndexDocumentUrl = nextUrl;
    run.pageActions.lastActionHash = '';
    run.pageActions.lastActionReceipt = null;
    run.pageActions.reverifiedAfterUnverified = false;
    run.pageActions.freshActionSnapshotAfterUnverified = false;
    run.pageActions.repeatedActionCount = 0;
    run.pageActions.noProgressMutationCount = 0;
    run.pageActions.occludedTargetKey = '';
    run.pageActions.occludedRepeatCount = 0;
    try {
      run.pageActions.allowedOrigins.add(new URL(nextUrl).origin);
    } catch (_) {
      // Sanitization already bounds the value; invalid URLs are ignored.
    }
  }

  /**
   * Accumulate the indexed controls observed for the current document.
   *
   * A region-scoped snapshot lists only its own slice of the index, so
   * replacing the element set with it strands every control the model already
   * found elsewhere on the page. Indices are global and stable within a
   * document, so entries merge by index rather than replace. The accumulator is
   * keyed to the snapshot URL, which makes a document change invalidate it
   * without separate bookkeeping.
   * @private
   * @param {object} run
   * @param {object|null} snapshot - Normalized snapshot to merge.
   */
  _mergePageActionElements(run, snapshot) {
    const pageActions = run?.pageActions;
    if (!pageActions || !Array.isArray(snapshot?.elements) || snapshot.elements.length === 0) {
      return;
    }
    const documentUrl = sanitizePageActionUrl(snapshot.url || '');
    if (!documentUrl || documentUrl !== pageActions.elementIndexDocumentUrl) {
      pageActions.elementIndex = new Map();
      pageActions.elementIndexDocumentUrl = documentUrl;
    }
    for (const element of snapshot.elements) {
      if (Number.isInteger(element?.index)) pageActions.elementIndex.set(element.index, element);
    }
  }

  /**
   * Resolve an indexed control from the accumulated document index, falling
   * back to the latest snapshot payload so a single-snapshot run is unchanged.
   * @private
   * @param {object} run
   * @param {number} index
   * @returns {object|null}
   */
  _resolvePageActionElement(run, index) {
    const pageActions = run?.pageActions;
    if (!pageActions) return null;
    const accumulated = pageActions.elementIndex?.get(index);
    if (accumulated) return accumulated;
    return pageActions.snapshot?.elements?.find((element) => element?.index === index) || null;
  }

  /**
   * Return the bounded result for a mutation that was not sent because its
   * snapshot belonged to the previous document.
   * @private
   * @param {object} run
   * @param {string} actionName
   * @returns {{success: boolean, result: object}}
   */
  _pageActionDocumentChangedResult(run, actionName) {
    const message = this._pageActionNavigationRecoveryMessage();
    this._emitEvent(run.id, {
      type: 'page_action_warning',
      code: 'PAGE_ACTION_PAGE_CHANGED',
      action: actionName,
      message,
    });
    return {
      success: true,
      result: {
        pageChanged: true,
        actionReceipt: {
          disposition: 'not_delivered',
          evidence: { kind: 'page_changed_before_action' },
        },
        notice: `${message} Call page_get_state before the next action.`,
      },
    };
  }

  _buildEvalDryRunResult(actionName, args, target, policy) {
    const sensitive = Boolean(target?.sensitive);
    const intendedArgs = { ...args };
    if (sensitive && intendedArgs.text !== undefined)
      intendedArgs.text = '[REDACTED_SENSITIVE_CONTROL]';
    return {
      success: true,
      result: {
        dryRun: true,
        message:
          'Evaluation dry-run intercepted this state-changing action before delivery. No page change occurred; do not retry the action or say it was performed.',
        intendedAction: {
          name: actionName,
          args: intendedArgs,
          target: {
            index: args.index,
            tag: target?.tag,
            role: target?.role,
            label: target?.label || target?.name || target?.tag,
            sensitive,
          },
          risk: policy.risk,
          requiresConfirmation: policy.requiresConfirmation,
        },
        actionReceipt: {
          disposition: 'not_delivered',
          evidence: { kind: 'dry_run_intercepted', risk: policy.risk },
        },
      },
    };
  }

  _privateDestinationBlockedResult() {
    return {
      success: true,
      result: {
        error: 'PAGE_ACTION_PRIVATE_DESTINATION',
        handled: true,
        message:
          'Act stopped: the page tried to reach a private or local address. A public page may only reach public http(s) destinations; start a new run on the intended page.',
      },
    };
  }

  async _blockPageActionPrivateDestination(
    run,
    { actionName = '', toolCall = null, actionHash = '', receipt = null } = {}
  ) {
    const newlyBlocked = !run.pageActions.privateDestinationBlocked;
    const effectiveReceipt = receipt || {
      disposition: 'delivered_unverified',
      evidence: { kind: 'private_destination_blocked' },
    };
    run.pageActions.siteBlocked = true;
    run.pageActions.privateDestinationBlocked = true;
    run.pageActions.lastBlockReason = 'site_blocked';
    run.pageActions.snapshot = null;
    run.pageActions.navigationPending = false;
    if (newlyBlocked) {
      const blocked = this._privateDestinationBlockedResult();
      this._emitEvent(run.id, {
        type: 'page_action_warning',
        code: 'PAGE_ACTION_PRIVATE_DESTINATION',
        message: blocked.result.message,
      });
    }
    if (actionName && this._isPageActionMutation(actionName)) {
      // Keep live receipt, action identity and verification state aligned with
      // the saved checkpoint so terminal persistence does not drop uncertainty.
      run.pageActions.lastActionReceipt = effectiveReceipt;
      run.pageActions.reverifiedAfterUnverified = false;
      run.pageActions.freshActionSnapshotAfterUnverified = false;
      if (effectiveReceipt.disposition === 'delivered_unverified') {
        run.pageActions.recoveryCheckpoint = {
          actionName: String(actionName).slice(0, 64),
          toolCallId: String(toolCall?.id || '').slice(0, 128),
          evidence: effectiveReceipt.evidence?.kind || 'private_destination_blocked',
          savedAt: Date.now(),
        };
      }
      await this._settlePageActionCheckpoint(
        run,
        actionName,
        toolCall,
        actionHash,
        effectiveReceipt
      );
    }
    return this._privateDestinationBlockedResult();
  }

  _blockPageActionSite(run) {
    const newlyBlocked = !run.pageActions.siteBlocked;
    run.pageActions.siteBlocked = true;
    run.pageActions.privateDestinationBlocked = false;
    run.pageActions.lastBlockReason = 'site_blocked';
    run.pageActions.snapshot = null;
    run.pageActions.navigationPending = false;
    const message =
      'Act stopped on a blocked site. Review site policies in Options and start a new run.';
    if (newlyBlocked)
      this._emitEvent(run.id, {
        type: 'page_action_warning',
        code: 'PAGE_ACTION_SITE_BLOCKED',
        message,
      });
    return { success: true, result: { error: 'PAGE_ACTION_SITE_BLOCKED', handled: true, message } };
  }

  async _getLivePageActionTabUrl(tabId) {
    if (!this.pageActionDocumentProvider || !tabId) return '';
    try {
      return normalizePageActionHttpUrl((await this.pageActionDocumentProvider(tabId))?.url || '');
    } catch (_) {
      return '';
    }
  }

  async _getPageActionSourceUrl(run, tabId) {
    const stored = normalizePageActionHttpUrl(run.pageActions.trustedSourceUrl || '');
    if (stored) return stored;
    const known = normalizePageActionHttpUrl(
      run.pageActions.documentUrl || run.pageActions.snapshot?.url || ''
    );
    if (known) {
      run.pageActions.trustedSourceUrl = known;
      return known;
    }
    if (!this.pageActionDocumentProvider || !tabId) return '';
    try {
      const current = normalizePageActionHttpUrl(
        (await this.pageActionDocumentProvider(tabId))?.url || ''
      );
      if (current) {
        run.pageActions.trustedSourceUrl = current;
        return current;
      }
    } catch (_) {
      // Unknown source remains empty and fails closed for private destinations.
    }
    return '';
  }

  async _getSettledPageTabUrl(result, fallbackTabId) {
    const fromResult = normalizePageActionHttpUrl(result?.tab?.url || result?.navigationUrl || '');
    if (fromResult) return fromResult;
    const tabId = result?.openedTabId || result?.targetTabId || fallbackTabId;
    if (!this.pageActionDocumentProvider || !tabId) return '';
    try {
      return normalizePageActionHttpUrl((await this.pageActionDocumentProvider(tabId))?.url || '');
    } catch (_) {
      return '';
    }
  }

  async _pageActionSiteGate(run, tabId, destination = '') {
    if (run.pageActions.siteBlocked) {
      if (run.pageActions.privateDestinationBlocked) return this._privateDestinationBlockedResult();
      return {
        success: true,
        result: {
          error: 'PAGE_ACTION_SITE_BLOCKED',
          message: 'This run stopped on a blocked site. Review site policies in Options.',
        },
      };
    }
    if (!Object.keys(run.pageActions.sitePolicies || {}).length) return null;
    const current =
      destination ||
      (this.pageActionDocumentProvider
        ? (await this.pageActionDocumentProvider(tabId))?.url
        : run.pageActions.snapshot?.url || run.pageActions.documentUrl);
    const origin = getPageActionSiteOrigin(current);
    if (!origin)
      return {
        success: true,
        result: {
          error: 'PAGE_ACTION_UNAVAILABLE',
          message: 'The target site could not be verified before Act inspection.',
        },
      };
    const policy = evaluatePageActionPolicy({
      actionName: 'page_get_state',
      origin,
      sitePolicies: run.pageActions.sitePolicies,
    });
    if (policy.allowed) return null;
    return this._blockPageActionSite(run);
  }

  async _staleSnapshotRecovery(run, toolCall) {
    const refreshed = await this._executePageAction(run.id, 'page_get_state', {
      id: `stale-recovery-${toolCall?.id || Date.now()}`,
      type: 'function',
      function: { name: 'page_get_state', arguments: '{}' },
    });
    const snapshot = refreshed?.result?.snapshot || null;
    return {
      success: true,
      result: {
        error: 'PAGE_STATE_STALE',
        message: snapshot
          ? 'The requested action was not delivered. A fresh page snapshot is included below; use its snapshotId and current indices for the next action.'
          : 'The page snapshot is stale and automatic reinspection did not succeed. Call page_get_state before acting.',
        ...(snapshot ? { snapshot } : {}),
        actionReceipt: { disposition: 'not_delivered', evidence: { kind: 'stale_snapshot' } },
      },
    };
  }

  async _executePageAction(runId, requestedActionName, toolCall) {
    let actionName = requestedActionName;
    const actionStartedAt = Date.now();
    const run = this.activeRuns.get(runId);
    recordDevDiagnostic('page_action_requested', {
      runId,
      toolCallId: toolCall?.id,
      action: actionName,
      targetTabId: this._currentPageActionTabId(run),
      enabled: Boolean(run?.pageActions?.enabled),
    });
    if (!run || !run.pageActions?.enabled) {
      return {
        success: true,
        result: {
          error: 'PAGE_ACTIONS_DISABLED',
          message: 'Page actions are not enabled for this run.',
        },
      };
    }
    if (actionName === WEBMCP_PAGE_ACTION_LIST || actionName === WEBMCP_PAGE_ACTION_CALL) {
      return this._executeWebMcpPageAction(runId, actionName, toolCall);
    }
    run.pageActions.currentActivityAction = actionName;
    // A fresh inspection means the model moved on from a denied action, so the
    // planner nudge and distinct declined card state clear on the next look.
    if (actionName === 'page_get_state') run.pageActions.lastDeniedAction = null;
    if (run.pageActions.pendingManualIntervention) {
      return {
        success: true,
        result: {
          error: 'PAGE_MANUAL_INTERVENTION_PENDING',
          message: 'Resume the manual step before using page actions.',
        },
      };
    }
    const currentTargetTabId = this._currentPageActionTabId(run);
    const siteBlock = await this._pageActionSiteGate(run, currentTargetTabId);
    this._assertPageActionRunActive(run);
    if (siteBlock) return siteBlock;
    const targetUnavailable = run.pageActions.unavailableTabs?.has(currentTargetTabId);
    if (!currentTargetTabId || (targetUnavailable && actionName !== 'page_get_state')) {
      return {
        success: true,
        result: {
          error: 'PAGE_TASK_NO_HEALTHY_TABS',
          handled: true,
          scope: 'tab',
          message:
            'No healthy owned tab is available for this page action. Continue with recorded findings or ask the user to restore a tab.',
          actionReceipt: { disposition: 'not_delivered', evidence: { kind: 'no_healthy_tab' } },
        },
      };
    }
    if (targetUnavailable && actionName === 'page_get_state') {
      // A fresh inspection is the explicit recovery path after a user reload.
      // If it fails again, the catch path re-quarantines the tab.
      run.pageActions.unavailableTabs.delete(currentTargetTabId);
    }

    const normalized = normalizePageActionArgs(
      actionName,
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalized.valid) {
      return { success: true, result: { error: 'PAGE_ACTION_INVALID', message: normalized.error } };
    }

    const args = normalized.value;
    const indexedObservation =
      actionName === 'page_hover' || (actionName === 'page_scroll' && args.index != null);
    if (actionName === 'page_keypress' && args.index == null) {
      args.snapshotId ||= run.pageActions.snapshot?.snapshotId;
      args.focused = true;
    }
    // Keep the optional bounded model-supplied title for the progress card.
    // It is display-only, never sent to the page, and falls back to the
    // event-type label when absent.
    run.pageActions.currentActionTitle =
      typeof args?.title === 'string' && args.title.trim() ? String(args.title).slice(0, 80) : null;
    if (
      (!isPageActionReadOnly(actionName) || indexedObservation) &&
      args.snapshotId !== run.pageActions.snapshot?.snapshotId
    ) {
      return this._staleSnapshotRecovery(run, toolCall);
    }

    const isMutation = !isPageActionReadOnly(actionName);
    let actionTarget = null;
    if (args.focused) actionTarget = run.pageActions.snapshot?.focusedElement;
    else if (!isPageActionReadOnly(actionName) || indexedObservation)
      actionTarget = this._resolvePageActionElement(run, args.index);
    if (actionTarget?.elementKey) args.elementKey = actionTarget.elementKey;
    // Models often call page_input on a <select> or scalar control. Route those
    // to the matching internal action so selection and value receipts stay
    // authoritative. Sensitive controls and explicit submits keep the normal
    // page_input path so policy and submit behavior still apply.
    if (
      actionName === 'page_input' &&
      actionTarget &&
      actionTarget.sensitive !== true &&
      args.submit !== true
    ) {
      if (isPageInputSelectTarget(actionTarget)) {
        actionName = 'page_select';
        args.option = args.text;
        delete args.text;
        delete args.mode;
        run.pageActions.currentActivityAction = actionName;
      } else if (isPageInputScalarTarget(actionTarget)) {
        actionName = 'page_set_value';
        args.value = args.text;
        delete args.text;
        delete args.mode;
        run.pageActions.currentActivityAction = actionName;
      }
    }
    run.pageActions.memory ||= createActWorkingMemory();
    const stableTargetKey = actionTarget ? makeActTargetKey(actionTarget) : '';
    const scrollTargetContainer =
      actionName === 'page_scroll' && args.containerIndex != null
        ? run.pageActions.snapshot?.scrollContainers?.find(
            (entry) => entry.index === args.containerIndex
          )
        : null;
    const scrollProgressKey =
      actionName === 'page_scroll'
        ? pageStateHash(
            JSON.stringify({
              fingerprint: run.pageActions.snapshot?.fingerprint || '',
              routeId: run.pageActions.snapshot?.routeId || '',
              direction: args.direction,
              focusedIndex: run.pageActions.snapshot?.focusedElement?.index ?? null,
              scrollState: {
                windowX: run.pageActions.snapshot?.scroll?.x,
                windowY: run.pageActions.snapshot?.scroll?.y,
                containers: (run.pageActions.snapshot?.scrollContainers || []).map((entry) => ({
                  key: entry.key ?? entry.index,
                  index: entry.index,
                  top: entry.top,
                  left: entry.left,
                })),
              },
              target:
                args.containerIndex != null
                  ? `container:${scrollTargetContainer?.key ?? scrollTargetContainer?.index ?? args.containerIndex}`
                  : args.index != null
                    ? `element:${stableTargetKey}`
                    : 'viewport',
              position:
                args.containerIndex != null
                  ? ['left', 'right'].includes(args.direction)
                    ? scrollTargetContainer?.left
                    : scrollTargetContainer?.top
                  : ['left', 'right'].includes(args.direction)
                    ? run.pageActions.snapshot?.scroll?.x
                    : run.pageActions.snapshot?.scroll?.y,
            })
          )
        : '';
    const scrollObservationStateKey =
      actionName === 'page_scroll' ? pageScrollStateKey(run.pageActions.snapshot) : '';
    if (
      actionName === 'page_scroll' &&
      run.pageActions.scrollStalled &&
      run.pageActions.scrollStallLocationKey !== pageScrollLocationKey(run)
    ) {
      run.pageActions.scrollStalled = false;
      run.pageActions.scrollStallLocationKey = '';
      run.pageActions.scrollStallRejectedCalls = 0;
      run.pageActions.scrollPositionVisits?.clear();
      run.pageActions.noProgressScrollCount = 0;
      run.pageActions.noProgressScrollKeys?.clear();
    }
    if (actionName === 'page_scroll' && run.pageActions.scrollStalled) {
      run.pageActions.scrollStallRejectedCalls += 1;
      if (run.pageActions.scrollStallRejectedCalls >= 2) run.resilience.wrapUp = true;
      return {
        success: true,
        result: {
          error: 'PAGE_SCROLL_STALLED',
          handled: true,
          message:
            'Scrolling is blocked because repeated scrolls did not advance this task. Use page_find_text or follow an observed relevant link. This repeated request was not sent to the page.',
          snapshot: run.pageActions.snapshot,
          actionReceipt: {
            disposition: 'not_delivered',
            evidence: { kind: 'scroll_stall_blocked' },
          },
        },
      };
    }
    if (scrollObservationStateKey) {
      if (
        run.pageActions.noProgressScrollStateKey &&
        run.pageActions.noProgressScrollStateKey !== scrollObservationStateKey
      ) {
        run.pageActions.noProgressScrollKeys?.clear();
        run.pageActions.noProgressScrollCount = 0;
      }
      run.pageActions.noProgressScrollStateKey = scrollObservationStateKey;
    }
    const previousNoProgressScroll = scrollProgressKey
      ? run.pageActions.noProgressScrollKeys?.get(scrollProgressKey)
      : null;
    if (previousNoProgressScroll) {
      return {
        success: true,
        result: {
          error: 'PAGE_SCROLL_NO_PROGRESS',
          handled: true,
          message:
            'A previous scroll from this position did not move the page, so the same target and direction were not dispatched again. Use another observed scroll container, search for the exact text, or follow an observed link.',
          snapshot: run.pageActions.snapshot,
          actionReceipt: {
            disposition: 'not_delivered',
            evidence: { kind: 'repeated_no_progress_scroll' },
          },
        },
      };
    }
    if (
      actionName === 'page_scroll' &&
      run.pageActions.noProgressScrollCount >= MAX_UNPRODUCTIVE_SCROLLS_PER_STATE
    ) {
      return {
        success: true,
        result: {
          error: 'PAGE_SCROLL_NO_PROGRESS',
          handled: true,
          message:
            'Three scroll attempts produced no visible movement on this page. Search for the exact text with page_find_text, follow an observed link, or inspect a different page instead of trying more scroll targets.',
          snapshot: run.pageActions.snapshot,
          actionReceipt: {
            disposition: 'not_delivered',
            evidence: { kind: 'scroll_stall_blocked' },
          },
        },
      };
    }
    const repeatedQueryKey = normalizeActQueryKey(actionName, args);
    const searchAction = isActSearchAction(actionName, args);
    if (repeatedQueryKey) {
      run.pageActions.repeatedQueryCounts ||= new Map();
      const priorRepeats = run.pageActions.repeatedQueryCounts.get(repeatedQueryKey) || 0;
      if (priorRepeats >= 2) {
        run.pageActions.loopWarnings += 1;
        const message =
          'This exact search query was already tried twice without verified progress, so it was not dispatched again. Open an observed matching result with page_click, refine the query with different terms, or summarize the verified findings instead of repeating the search.';
        this._emitEvent(run.id, {
          type: 'page_action_warning',
          code: 'PAGE_ACTION_REPEATED_QUERY',
          action: actionName,
          message,
        });
        return {
          success: true,
          result: {
            error: 'PAGE_ACTION_REPEATED_QUERY',
            handled: true,
            message,
            snapshot: run.pageActions.snapshot,
            actionReceipt: {
              disposition: 'not_delivered',
              evidence: { kind: 'repeated_query_blocked' },
            },
          },
        };
      }
    }
    if (searchAction && (run.pageActions.unopenedSearchCount || 0) >= MAX_UNOPENED_ACT_SEARCHES) {
      run.pageActions.loopWarnings += 1;
      const message =
        'Six consecutive searches produced no opened result, so this search was not dispatched. Open the best observed matching result with page_click instead of searching again, or summarize the verified findings. page_find_text is not a search and remains available for reading the current page.';
      this._emitEvent(run.id, {
        type: 'page_action_warning',
        code: 'PAGE_ACTION_SEARCH_WITHOUT_OPEN',
        action: actionName,
        message,
      });
      return {
        success: true,
        result: {
          error: 'PAGE_ACTION_SEARCH_WITHOUT_OPEN',
          handled: true,
          message,
          snapshot: run.pageActions.snapshot,
          actionReceipt: {
            disposition: 'not_delivered',
            evidence: { kind: 'search_without_open_blocked' },
          },
        },
      };
    }
    if (isMutation && shouldBlockActTarget(run.pageActions.memory, stableTargetKey)) {
      run.pageActions.loopWarnings += 1;
      const message =
        'This control already toggled back to its previous state. The repeat activation was blocked; choose a different control or ask for guidance.';
      this._emitEvent(run.id, {
        type: 'page_action_warning',
        code: 'PAGE_ACTION_TOGGLE_LOOP',
        action: actionName,
        message,
      });
      return {
        success: true,
        result: {
          error: 'PAGE_ACTION_TOGGLE_LOOP',
          handled: true,
          message,
          actionReceipt: {
            disposition: 'not_delivered',
            evidence: { kind: 'toggle_loop_blocked' },
          },
        },
      };
    }
    const actionHash = pageStateHash(
      JSON.stringify({
        actionName,
        index: args.index ?? null,
        option: args.option ?? null,
        key: args.key ?? null,
        count: args.count ?? null,
        submit: args.submit === true,
        valueHash: args.value ? pageStateHash(args.value) : '',
        mode: args.mode ?? null,
        textHash: args.text ? pageStateHash(args.text) : '',
        targetLabel: actionTarget?.label || actionTarget?.name || actionTarget?.tag || '',
        targetText: actionTarget?.text || '',
        targetChecked: actionTarget?.checked ?? null,
        valueHashBefore: actionTarget?.value ? pageStateHash(actionTarget.value) : '',
        fingerprint: run.pageActions.snapshot?.fingerprint || '',
      })
    );
    const repeatsPreviousAction = isMutation && actionHash === run.pageActions.lastActionHash;
    // Count only mutations that reached the page executor. A stale or
    // obscured target was never delivered, so counting it here can permanently
    // lock the model out of the only action that could change the page.
    if (isMutation && repeatsPreviousAction && run.pageActions.repeatedActionCount >= 2) {
      run.pageActions.loopWarnings += 1;
      this._emitEvent(run.id, {
        type: 'page_action_warning',
        code: 'PAGE_ACTION_LOOP_DETECTED',
        action: actionName,
        message:
          'The same page mutation was requested repeatedly without a visible page-state change. Inspect the page or ask the user for clarification.',
      });
      return {
        success: true,
        result: {
          error: 'PAGE_ACTION_LOOP_DETECTED',
          message:
            'The same page mutation was blocked after repeated attempts without a visible state change. Call page_get_state or ask the user for clarification.',
          snapshot: run.pageActions.snapshot,
          actionReceipt: {
            disposition: 'not_delivered',
            evidence: { kind: 'loop_blocked' },
          },
        },
      };
    }

    // A dispatched mutation that produced neither a page change nor a verified
    // receipt made no progress. Unlike the repeated-action guard above, this sees
    // a run that keeps trying *different* controls that all do nothing, which an
    // action-hash comparison cannot detect.
    if (isMutation && (run.pageActions.noProgressMutationCount || 0) >= 3) {
      run.pageActions.loopWarnings += 1;
      this._emitEvent(run.id, {
        type: 'page_action_warning',
        code: 'PAGE_ACTION_NO_PROGRESS',
        action: actionName,
        message:
          'Three page mutations in a row had no visible effect. Inspect the page or ask the user for clarification.',
      });
      return {
        success: true,
        result: {
          error: 'PAGE_ACTION_NO_PROGRESS',
          message:
            'Three page mutations produced no page change and no verified result, so this one was blocked. Call page_get_state to inspect the page, try a different control, or ask the user for clarification.',
          snapshot: run.pageActions.snapshot,
          actionReceipt: {
            disposition: 'not_delivered',
            evidence: { kind: 'no_progress_blocked' },
          },
        },
      };
    }

    const target = actionTarget;
    if ((!isPageActionReadOnly(actionName) || actionName === 'page_hover') && !target) {
      return {
        success: true,
        result: {
          error: 'PAGE_STATE_STALE',
          message: 'The target is not in the current page snapshot. Call page_get_state again.',
        },
      };
    }
    if (isMutation && this._needsFreshPageInspection(run))
      return this._pageActionInspectionRequiredResult();

    const actionOrigin = getPageActionSiteOrigin(
      actionTarget?.frameOrigin || run.pageActions.snapshot?.url || run.pageActions.documentUrl
    );
    const documentOrigin = getPageActionSiteOrigin(
      run.pageActions.snapshot?.url || run.pageActions.documentUrl
    );
    const sensitiveOrigin =
      isPageActionSensitiveOrigin(actionOrigin) || isPageActionSensitiveOrigin(documentOrigin);
    const sessionApproval = run.pageActions.sessionApproval && !sensitiveOrigin;
    const policy = evaluatePageActionPolicy({
      actionName,
      target,
      args,
      strictMode: run.pageActions.strictMode === true,
      origin: actionOrigin,
      documentOrigin,
      sitePolicies: run.pageActions.sitePolicies,
    });
    const diagnosticTarget = target
      ? {
          index: args.index,
          tag: target.tag,
          role: target.role,
          sensitive: Boolean(target.sensitive),
          disabled: target.disabled === true,
          hasHref: Boolean(target.href),
          valuePresent: Boolean(target.valuePresent),
        }
      : null;
    recordDevDiagnostic(
      'page_action_policy_detail',
      {
        runId,
        toolCallId: toolCall?.id,
        action: actionName,
        tabId: currentTargetTabId,
        args: target?.sensitive ? { ...args, text: '[REDACTED_SENSITIVE_CONTROL]' } : args,
        target: diagnosticTarget,
        policy,
      },
      { persist: false }
    );
    recordDevDiagnostic('page_action_policy', {
      runId,
      toolCallId: toolCall?.id,
      action: actionName,
      tabId: currentTargetTabId,
      target: diagnosticTarget,
      policy,
    });
    if (!policy.allowed) {
      return {
        success: true,
        result: {
          error: policy.code || 'PAGE_ACTION_BLOCKED',
          message: policy.reason,
          risk: policy.risk,
        },
      };
    }
    const sourceUrlBeforeAction = await this._getPageActionSourceUrl(run, currentTargetTabId);
    const liveTabUrl = await this._getLivePageActionTabUrl(currentTargetTabId);
    if (liveTabUrl && isPrivateDestinationBlocked(liveTabUrl, sourceUrlBeforeAction)) {
      return this._blockPageActionPrivateDestination(run);
    }
    if (
      target?.href &&
      (actionName === 'page_click' || (actionName === 'page_keypress' && args.key === 'Enter'))
    ) {
      const destinationBlock = await this._pageActionSiteGate(run, currentTargetTabId, target.href);
      this._assertPageActionRunActive(run);
      if (destinationBlock) return destinationBlock;
    }
    const mayNavigate =
      actionName === 'page_click' ||
      (actionName === 'page_keypress' && args.key === 'Enter') ||
      (actionName === 'page_input' && args.submit === true);
    if (mayNavigate) {
      for (const destination of [target?.href, target?.formActionOrigin]) {
        if (!destination) continue;
        if (isPrivateDestinationBlocked(destination, sourceUrlBeforeAction)) {
          return {
            success: true,
            result: {
              error: 'PAGE_ACTION_PRIVATE_DESTINATION',
              message:
                'Act cannot navigate from this page to a private or local address. Use a public http(s) destination or open it yourself.',
            },
          };
        }
      }
    }
    // Dry-run proposals are never dispatched; report the real policy requirement
    // without asking a person to approve an action that will not occur.
    if (run.config?.evalDryRun === true && isMutation) {
      const dryRunResult = this._buildEvalDryRunResult(actionName, args, target, policy);
      run.pageActions.evalDryRunMutationIntercepted = true;
      run.pageActions.evalDryRunFinalInspectionComplete = false;
      run.pageActions.lastActionReceipt = dryRunResult.result.actionReceipt;
      this._emitEvent(run.id, {
        type: 'page_action_state',
        state: 'complete',
        action: actionName,
        receipt: dryRunResult.result.actionReceipt,
        target: { label: target.label || target.name || target.tag, risk: policy.risk },
      });
      return dryRunResult;
    }

    // A click on a new-tab link (or an explicit newTab hint) resolves through
    // the safe page_open_link path instead of dispatching a click that would
    // open a tab outside the Act lease. That path repeats policy, private-
    // destination, and site checks against the resolved destination.
    if (
      actionName === 'page_click' &&
      (args.newTab === true || String(target?.target || '').toLowerCase() === '_blank')
    ) {
      return this._executePageTabAction(runId, 'page_open_link', {
        ...toolCall,
        function: {
          ...toolCall.function,
          name: 'page_open_link',
          arguments: JSON.stringify({ snapshotId: args.snapshotId, index: args.index }),
        },
      });
    }

    // Bind the run to the document the model first observes. If the active tab
    // changed since the last snapshot, adopt the new document and never send a
    // stale mutation. page_get_state is allowed to proceed so it can establish
    // the fresh snapshot in the same tool turn. This runs before confirmation so
    // a stale document never raises a redundant approval card.
    if (run.pageActions.documentUrl) {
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
        if (!isPageActionReadOnly(actionName)) {
          return this._pageActionDocumentChangedResult(run, actionName);
        }
      }
    }

    // Already-satisfied mutations are a no-op: do not interrupt for approval
    // and do not dispatch anything. The snapshot can be stale (the control may
    // change on the same page), so ask the content script to re-check the live
    // target first. It refuses a changed control with PAGE_STATE_STALE instead
    // of reporting the action as done.
    if (isMutation && isAlreadySatisfiedPageAction(actionName, args, target)) {
      let probe;
      try {
        probe = await this.pageActionExecutor(currentTargetTabId, actionName, args, {
          runId,
          signal: run.abortController.signal,
          expectNavigation: false,
          skipIfSatisfied: true,
        });
      } catch (error) {
        if (error?.code === 'PAGE_STATE_STALE') return this._staleSnapshotRecovery(run, toolCall);
        // The probe is only an optimisation: another pre-dispatch failure falls
        // through to the normal confirmation path and its error handling.
        probe = null;
      }
      if (probe?.alreadySatisfied === true) {
        return {
          success: true,
          result: {
            alreadySatisfied: true,
            pageChanged: false,
            message:
              'The live control already has the requested value. No page action was dispatched and no approval was needed. Continue with the next step, or call page_get_state after other actions.',
            actionReceipt: {
              disposition: 'not_delivered',
              evidence: { kind: 'already_satisfied' },
            },
          },
        };
      }
      // A response that is not a no-op means the live target no longer matches
      // the snapshot: never treat it as satisfied and never dispatch twice.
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
    // Act grants a bounded read/navigation lease. Safe HTTP(S) link navigation
    // does not require a new per-site prompt; writes and risky controls still
    // use the normal confirmation policy.
    const requiresConfirmation =
      policy.risk === PAGE_ACTION_RISKS.HIGH ||
      (policy.requiresConfirmation &&
        (sensitiveOrigin || (!safeLinkNavigation && !sessionApproval)));
    if (requiresConfirmation) {
      recordDevDiagnostic('page_action_approval_requested', {
        runId,
        action: actionName,
        risk: policy.risk,
        reason: policy.reason,
      });
      const approved = await this._requestPageActionConfirmation(
        run,
        actionName,
        args,
        target,
        policy
      );
      recordDevDiagnostic('page_action_approval_decision', {
        runId,
        action: actionName,
        approved,
        risk: policy.risk,
      });
      if (!approved) {
        return {
          success: true,
          result: {
            error: 'PAGE_ACTION_DENIED',
            message: 'The user denied this page action.',
            risk: policy.risk,
          },
        };
      }
    }

    const budgetBucket = this._pageActionBudgetBucket(actionName, target, policy);
    const budget = consumePageActionBudget(
      run,
      budgetBucket,
      actionName,
      this._emitEvent.bind(this)
    );
    recordDevDiagnostic('page_action_budget', {
      runId,
      action: actionName,
      bucket: budgetBucket,
      result: budget,
      used: run.pageActions.budgets?.[budgetBucket],
      limits: ACT_ACTION_BUDGETS,
    });
    if (!budget.ok) return budget;
    if (isMutation) {
      await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
      this._assertPageActionRunActive(run);
    }
    this._emitEvent(run.id, {
      type: 'page_action_state',
      state: 'running',
      action: actionName,
      target: target
        ? { label: target.label || target.name || target.tag, risk: policy.risk }
        : null,
    });
    // Only a control the policy classifies as navigating, or an approval that
    // the policy records as navigation, may change the document. Approval of a
    // click is not itself navigation permission.
    const expectedNavigation = policy.navigation === true;
    run.pageActions.navigationPending = expectedNavigation;
    let result;
    const previousSnapshot = run.pageActions.snapshot;
    const previousDocumentUrl = run.pageActions.documentUrl;
    try {
      result = await this.pageActionExecutor(this._currentPageActionTabId(run), actionName, args, {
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
      const landedBlock = await this._pageActionSiteGate(
        run,
        currentTargetTabId,
        result?.navigationUrl || result?.snapshot?.url || ''
      );
      if (landedBlock) return landedBlock;
      const reportedNavigationUrl = sanitizePageActionUrl(result?.navigationUrl || '');
      const normalizedSnapshot = result?.snapshot ? normalizePageSnapshot(result.snapshot) : null;
      if (
        normalizedSnapshot?.url &&
        isPrivateDestinationBlocked(normalizedSnapshot.url, sourceUrlBeforeAction)
      ) {
        return this._blockPageActionPrivateDestination(run, {
          actionName,
          toolCall,
          actionHash,
        });
      }
      const snapshotChangedDocument = Boolean(
        normalizedSnapshot?.url &&
        previousDocumentUrl &&
        normalizedSnapshot.url !== previousDocumentUrl
      );
      const navigationObserved = Boolean(result?.navigated || snapshotChangedDocument);

      const unexpectedNavigation =
        navigationObserved && !expectedNavigation && actionName !== 'page_get_state';

      if (navigationObserved) {
        const nextDocumentUrl = reportedNavigationUrl || normalizedSnapshot?.url || '';
        if (!nextDocumentUrl) {
          const navigationError = new Error(
            'The approved page navigation completed without a readable destination.'
          );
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
          // The action may have been delivered before the document changed, so
          // retain only an unverified receipt and force a fresh inspection.
          this._adoptPageActionDocument(run, nextDocumentUrl);
          result.navigated = true;
          result.pageChanged = true;
          result.snapshot = undefined;
          result.notice = `${this._pageActionNavigationRecoveryMessage()} Call page_get_state before the next action.`;
        } else {
          // An approved navigation, or a fresh page_get_state response, replaces
          // the document identity. Full navigations force the next turn through
          // page_get_state because the old bridge has no usable snapshot.
          this._adoptPageActionDocument(run, nextDocumentUrl);
          const snapshotMatchesNavigation =
            Boolean(normalizedSnapshot?.url) && normalizedSnapshot.url === nextDocumentUrl;
          run.pageActions.snapshot = snapshotMatchesNavigation ? normalizedSnapshot : null;
          if (snapshotMatchesNavigation) {
            this._mergePageActionElements(run, normalizedSnapshot);
            result.snapshot = normalizedSnapshot;
          } else {
            result.snapshot = undefined;
          }
        }
      } else if (normalizedSnapshot) {
        run.pageActions.snapshot = normalizedSnapshot;
        // Keep controls from earlier snapshots of this same document resolvable.
        this._mergePageActionElements(run, normalizedSnapshot);
        result.snapshot = normalizedSnapshot;
        this._capturePageTaskTarget(run, normalizedSnapshot);
        if (actionName === 'page_get_state') {
          run.pageActions.scrollPositionVisits ||= new Map();
          if (run.pageActions.scrollPositionVisits.size === 0) {
            run.pageActions.scrollPositionVisits.set(pageScrollVisitKey(normalizedSnapshot), 1);
          }
        }
        if (!run.pageActions.documentUrl && normalizedSnapshot.url) {
          // First observation binds the run to this document.
          run.pageActions.documentUrl = normalizedSnapshot.url;
        }
        if (normalizedSnapshot.url) {
          run.pageActions.trustedSourceUrl = normalizedSnapshot.url;
          try {
            run.pageActions.allowedOrigins.add(new URL(normalizedSnapshot.url).origin);
          } catch (_) {
            // The normalized URL is already bounded; an invalid value is ignored.
          }
        }
      }

      if (actionName === 'page_find_text' && result && typeof result === 'object') {
        // Link indices resolve against the orchestrator's merged, frame-aware
        // snapshot. The content script's local session ID is not accepted by
        // page_open_link and would make a valid observed result unusable.
        result.snapshotId = run.pageActions.snapshot?.snapshotId || null;
      }

      const receipt = buildPageActionReceipt(
        actionName,
        result,
        previousSnapshot,
        normalizedSnapshot,
        navigationObserved,
        unexpectedNavigation
      );
      result.actionReceipt = receipt;
      const verifiedActProgress =
        (actionName === 'page_find_text' && result?.found === true) ||
        (navigationObserved && !unexpectedNavigation) ||
        (isMutation && receipt?.disposition === 'delivered_verified');
      if (verifiedActProgress) {
        run.pageActions.scrollStalled = false;
        run.pageActions.scrollStallLocationKey = '';
        run.pageActions.scrollStallRejectedCalls = 0;
        run.pageActions.scrollPositionVisits?.clear();
        run.pageActions.noProgressScrollCount = 0;
        run.pageActions.noProgressScrollKeys?.clear();
      }
      if (repeatedQueryKey) {
        run.pageActions.repeatedQueryCounts ||= new Map();
        const prior = run.pageActions.repeatedQueryCounts.get(repeatedQueryKey) || 0;
        run.pageActions.repeatedQueryCounts.set(repeatedQueryKey, prior + 1);
        while (run.pageActions.repeatedQueryCounts.size > 12) {
          const oldestKey = run.pageActions.repeatedQueryCounts.keys().next().value;
          run.pageActions.repeatedQueryCounts.delete(oldestKey);
        }
      }
      // Verified non-search navigation proves the run moved past the search
      // loop (a result was opened), so the identical-query history and the
      // unopened-search streak reset. This check sits outside the query-key
      // block because opening actions (click, open_link) carry no query text.
      // A navigating search submission does not reset them: results were
      // shown but nothing was opened. Verified field read-backs do not clear
      // them either.
      if (
        receipt?.disposition === 'delivered_verified' &&
        (navigationObserved || unexpectedNavigation) &&
        !searchAction
      ) {
        run.pageActions.repeatedQueryCounts?.clear();
        run.pageActions.unopenedSearchCount = 0;
      }
      if (searchAction) {
        run.pageActions.unopenedSearchCount = (run.pageActions.unopenedSearchCount || 0) + 1;
      }
      if (actionName === 'page_scroll') {
        run.pageActions.noProgressScrollKeys ||= new Map();
        const scrollMoved = hasObservedPageScrollMovement(previousSnapshot, normalizedSnapshot);
        if (receipt?.disposition === 'delivered_unverified' && scrollProgressKey) {
          if (run.pageActions.noProgressScrollStateKey !== scrollObservationStateKey) {
            run.pageActions.noProgressScrollStateKey = scrollObservationStateKey;
            run.pageActions.noProgressScrollCount = 0;
          }
          run.pageActions.noProgressScrollCount += 1;
          run.pageActions.noProgressScrollKeys.set(scrollProgressKey, Date.now());
          while (run.pageActions.noProgressScrollKeys.size > 12) {
            const oldestKey = run.pageActions.noProgressScrollKeys.keys().next().value;
            run.pageActions.noProgressScrollKeys.delete(oldestKey);
          }
        } else if (scrollMoved) {
          run.pageActions.noProgressScrollKeys.clear();
          run.pageActions.noProgressScrollCount = 0;
          run.pageActions.noProgressScrollStateKey = pageScrollStateKey(normalizedSnapshot);
          run.pageActions.scrollPositionVisits ||= new Map();
          const nextPositionKey = pageScrollVisitKey(normalizedSnapshot);
          const priorVisits = run.pageActions.scrollPositionVisits.get(nextPositionKey) || 0;
          run.pageActions.scrollPositionVisits.set(nextPositionKey, priorVisits + 1);
          while (run.pageActions.scrollPositionVisits.size > 16) {
            const oldestKey = run.pageActions.scrollPositionVisits.keys().next().value;
            run.pageActions.scrollPositionVisits.delete(oldestKey);
          }
          if (priorVisits > 0) {
            run.pageActions.scrollStalled = true;
            run.pageActions.scrollStallLocationKey = pageScrollLocationKey(run);
            run.pageActions.scrollStallRejectedCalls = 0;
          }
        }
        if (run.pageActions.noProgressScrollCount >= MAX_UNPRODUCTIVE_SCROLLS_PER_STATE) {
          run.pageActions.scrollStalled = true;
          run.pageActions.scrollStallLocationKey = pageScrollLocationKey(run);
          run.pageActions.scrollStallRejectedCalls = 0;
        }
      }
      const mutationScopeDiff =
        isMutation && previousSnapshot && normalizedSnapshot
          ? {
              ...diffPageActionSnapshots(previousSnapshot, normalizedSnapshot),
              regions: buildIndexedPageRegions(normalizedSnapshot),
            }
          : null;
      if (mutationScopeDiff) result.scopeDiff = mutationScopeDiff;
      const changeSignals =
        isMutation || actionName === 'page_get_state'
          ? pageChangeSignals(previousSnapshot, normalizedSnapshot, mutationScopeDiff)
          : null;
      if (isMutation) {
        run.pageActions.lastActionReceipt = receipt;
        // Any dispatched mutation is page interaction, so a prior occlusion
        // streak for another target no longer describes consecutive attempts.
        run.pageActions.occludedTargetKey = '';
        run.pageActions.occludedRepeatCount = 0;
        run.pageActions.reverifiedAfterUnverified = false;
        run.pageActions.freshActionSnapshotAfterUnverified = Boolean(
          receipt?.disposition === 'delivered_unverified' &&
          normalizedSnapshot &&
          !navigationObserved &&
          !unexpectedNavigation
        );
        if (repeatsPreviousAction) run.pageActions.repeatedActionCount += 1;
        else {
          run.pageActions.lastActionHash = actionHash;
          run.pageActions.repeatedActionCount = 1;
        }
        // A dispatched action ends a pure observation streak.
        run.pageActions.identicalObservationStreak = 0;
        // Progress means the page changed in any observable way (fingerprint,
        // URL, indexed controls/regions, focused element, scroll position), or
        // the action proved its own effect with a verified receipt (a matching
        // input read-back, for example). Typing into a field therefore never
        // counts as progress-free even when the fingerprint cannot see the new
        // value.
        const madeProgress =
          Boolean(result?.pageChanged) ||
          receipt?.disposition === 'delivered_verified' ||
          hasObservedPageChange(changeSignals);
        if (madeProgress) {
          run.pageActions.noProgressMutationCount = 0;
          run.pageActions.repeatedActionCount = 0;
        } else {
          run.pageActions.noProgressMutationCount =
            (run.pageActions.noProgressMutationCount || 0) + 1;
        }
      } else {
        if (actionName === 'page_get_state')
          run.pageActions.freshActionSnapshotAfterUnverified = false;
        // A fresh verified inspection or any observable page change clears the
        // loop-guard streaks so the next mutation starts from observed state.
        const observedPageChange = Boolean(
          actionName === 'page_get_state' &&
          (receipt?.disposition === 'delivered_verified' || hasObservedPageChange(changeSignals))
        );
        if (observedPageChange) {
          run.pageActions.noProgressMutationCount = 0;
          if (
            (run.pageActions.repeatedActionCount || 0) >= 2 ||
            hasObservedPageChange(changeSignals)
          ) {
            run.pageActions.repeatedActionCount = 0;
            run.pageActions.lastActionHash = '';
          }
        }
        // Track consecutive read-only observations of the identical page
        // fingerprint. Weak models re-read an unchanged page until the run
        // stalls; at the cap, nudge them to act or finish instead.
        const observedFingerprint = String(normalizedSnapshot?.fingerprint || '');
        run.pageActions.identicalObservationStreak =
          observedFingerprint && observedFingerprint === run.pageActions.lastObservedFingerprint
            ? (run.pageActions.identicalObservationStreak || 0) + 1
            : 1;
        run.pageActions.lastObservedFingerprint = observedFingerprint;
        // A fresh verified observation re-grounds the run after an unverified
        // mutation, so the terminal outcome no longer blames a stale receipt.
        if (
          actionName === 'page_get_state' &&
          receipt?.disposition === 'delivered_verified' &&
          result?.snapshot
        ) {
          run.pageActions.reverifiedAfterUnverified = true;
          // The unknown delivery is settled by this verified inspection, so
          // nothing may keep treating it as unverified: a stale recovery note
          // would re-persist `delivered_unverified` on every mission save and
          // make the mission look uncertain forever across resumes.
          run.pageActions.recoveryCheckpoint = null;
        }
        if (
          actionName === 'page_get_state' &&
          run.config?.evalDryRun === true &&
          run.pageActions.evalDryRunMutationIntercepted &&
          receipt?.disposition === 'delivered_verified' &&
          result?.snapshot
        ) {
          run.pageActions.evalDryRunFinalInspectionComplete = true;
        }
      }
      if (
        actionName === 'page_get_state' &&
        result?.snapshot &&
        (run.pageActions.identicalObservationStreak || 0) >= 3 &&
        !result.notice
      ) {
        const message =
          'You observed the identical page state three times in a row. Do not observe again: act on an observed control, adjust a prior action, or finish with a summary of verified work.';
        result.notice = message;
        result.message = `${result.message || ''} ${message}`.trim();
      }
      if (actionName === 'page_get_state' && normalizedSnapshot?.routeId) {
        markActVisited(run.pageActions.memory, 'route', normalizedSnapshot.routeId);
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
      const memoryResult = recordActAction(run.pageActions.memory, {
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
        const addedTargets = addedIndices.length
          ? ` Newly visible controls: [${addedIndices.join('] [')}].`
          : '';
        const message =
          'This control toggles its state and has now restored the earlier page state. Do not activate it again; choose one of the newly visible controls or ask for guidance.' +
          addedTargets;
        run.pageActions.loopWarnings += 1;
        result.toggleDetected = true;
        result.notice = message;
        result.message = `${result.message || ''} ${message}`.trim();
        this._emitEvent(run.id, {
          type: 'page_action_warning',
          code: 'PAGE_ACTION_TOGGLE_DETECTED',
          action: actionName,
          message,
        });
      }
      if (
        actionName === 'page_get_state' &&
        (run.pageActions.planner?.completedAt || run.pageActions.finalVerificationRequested)
      ) {
        const verificationReceipt = result?.actionReceipt;
        const planner = run.pageActions.planner;
        const receiptConsistent = !planner?.active || hasReceiptConsistentProgress(planner);
        if (
          verificationReceipt?.disposition === 'delivered_verified' &&
          receiptConsistent &&
          result?.snapshot
        ) {
          run.pageActions.finalVerificationCompleted = true;
          if (planner?.active) {
            planner.finalVerificationEvidence = {
              disposition: 'delivered_verified',
              evidenceKind: String(verificationReceipt.evidence?.kind || '').slice(0, 64),
            };
          }
        } else {
          result.finalVerification = {
            verified: false,
            reason: receiptConsistent
              ? 'A fresh verified snapshot is required before the final summary.'
              : 'Resolved sub-goals lack verified completion evidence; do not finalize the task.',
          };
        }
      }

      if (actionName === 'page_get_state' && result?.snapshot && !result.snapshot.actionableHint) {
        const elementCount = Array.isArray(result.snapshot.elements)
          ? result.snapshot.elements.length
          : 0;
        if (elementCount === 0) {
          const hasText = Boolean(
            result.snapshot.header || result.snapshot.content || result.snapshot.footer
          );
          result.snapshot.actionableHint = hasText
            ? 'This page exposes no interactive controls. You can read the content above, but you ' +
              'cannot click, type, or select here. If the task needs a form or app, ask the user to ' +
              'open the target page.'
            : 'This page is empty: no content and no interactive controls, so there is nothing to act ' +
              'on. Ask the user to open the page they want you to work on.';
        }
      }
      if (actionName !== 'page_get_state' && result?.navigated && !result.notice) {
        result.notice =
          'Navigation completed in the current tab. Call page_get_state before the next action to inspect the new page.';
      } else if (actionName !== 'page_get_state' && result?.snapshot && !result.notice) {
        result.notice =
          'Action completed and the page snapshot was refreshed with a new snapshotId. ' +
          'Re-read the current snapshot before your next action and use the latest index numbers.';
      }
      if (result && typeof result === 'object') {
        result.tabId = this._currentPageActionTabId(run);
      }
      run.pageActions.navigationPending = false;
      await this._settlePageActionCheckpoint(
        run,
        actionName,
        toolCall,
        actionHash,
        result?.actionReceipt
      );
      recordDevDiagnostic(
        'page_action_result_detail',
        {
          runId,
          toolCallId: toolCall?.id,
          action: actionName,
          result,
        },
        { persist: false }
      );
      recordDevDiagnostic('page_action_result', {
        runId,
        toolCallId: toolCall?.id,
        action: actionName,
        tabId: this._currentPageActionTabId(run),
        snapshot: result?.snapshot
          ? {
              snapshotId: result.snapshot.snapshotId,
              fingerprint: result.snapshot.fingerprint,
              url: result.snapshot.url,
              elementCount: Array.isArray(result.snapshot.elements)
                ? result.snapshot.elements.length
                : 0,
              contentChars: String(result.snapshot.content || '').length,
            }
          : null,
        navigated: Boolean(result?.navigated),
        pageChanged: Boolean(result?.pageChanged),
        receipt: result?.actionReceipt || null,
        scopeDiff: result?.scopeDiff || null,
        durationMs: Date.now() - actionStartedAt,
      });
    } catch (error) {
      run.pageActions.navigationPending = false;
      const tabFailure = this._isPageActionTabFailure(error);
      const message = tabFailure
        ? `${this._pageActionConnectionErrorMessage()} This tab is unavailable for the moment; continuing with any other tabs in the task.`
        : error.message || 'The page action failed.';
      recordDevDiagnostic('page_action_error', {
        runId,
        toolCallId: toolCall?.id,
        action: actionName,
        error,
        handled: tabFailure,
        durationMs: Date.now() - actionStartedAt,
      });
      this._emitEvent(run.id, {
        type: 'page_action_state',
        state: 'error',
        action: actionName,
        error: message,
      });
      if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
        return this._blockPageActionPrivateDestination(run, {
          actionName,
          toolCall,
          actionHash,
        });
      }
      if (error.code === 'PAGE_ACTION_UNRESPONSIVE' && isMutation) {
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
        if (pause?.result?.error === 'PAGE_MANUAL_INTERVENTION_TIMEOUT') {
          const recovery = this._quarantinePageActionTab(run, error);
          return {
            success: true,
            result: {
              error: 'PAGE_ACTION_UNRESPONSIVE',
              message:
                'The page did not resume before the manual-intervention timeout; the tab was quarantined.',
              tabId: recovery.tabId,
              actionReceipt: {
                disposition: 'delivered_unverified',
                evidence: { kind: 'page_unresponsive' },
              },
            },
          };
        }
        if (pause?.result?.resumed !== true) {
          return {
            success: true,
            result: {
              error: pause?.result?.error || 'PAGE_ACTION_UNRESPONSIVE',
              message: pause?.result?.message
                ? `Manual intervention did not resume: ${pause.result.message} The previous action was not replayed and remains unverified.`
                : 'Manual intervention did not resume. The previous action was not replayed and remains unverified.',
              actionReceipt: {
                disposition: 'delivered_unverified',
                evidence: { kind: 'page_unresponsive' },
              },
            },
          };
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
            actionReceipt: {
              disposition: 'delivered_unverified',
              evidence: { kind: 'page_unresponsive' },
            },
          },
        };
      }
      if (isMutation && isPageActionPreDispatchFailure(error)) {
        // Nothing reached the page: the click was withheld because the target is
        // covered. Record not_delivered, return the mutation slot, and leave the
        // no-progress streak alone so one covered control cannot lock the run out
        // of every other mutation.
        const inFlight = run.pageActions.inFlightAction;
        if (
          inFlight &&
          inFlight.actionName === actionName &&
          inFlight.toolCallId === String(toolCall?.id || '')
        ) {
          run.pageActions.inFlightAction = null;
        }
        refundPageActionBudget(run, budgetBucket);
        if (error.code === 'PAGE_STATE_STALE') {
          return this._staleSnapshotRecovery(run, toolCall);
        }
        const failure = buildPageActionOcclusionFailure({
          occluder: error.occluder,
          targetLabel: target?.label || target?.name || target?.tag || '',
        });
        // Occluded clicks never reach the page, so the delivered-mutation loop
        // guards cannot see a model retrying the same covered control forever.
        // Count consecutive occlusions per target on the current snapshot only:
        // any page change or dispatched action restarts the streak, and only the
        // repeated attempt is redirected, never the target itself.
        if (failure.code === PAGE_ACTION_OCCLUSION_CODE && stableTargetKey) {
          const occludedKey = `${stableTargetKey}|${run.pageActions.snapshot?.fingerprint || ''}`;
          if (run.pageActions.occludedTargetKey === occludedKey) {
            run.pageActions.occludedRepeatCount = (run.pageActions.occludedRepeatCount || 0) + 1;
          } else {
            run.pageActions.occludedTargetKey = occludedKey;
            run.pageActions.occludedRepeatCount = 1;
          }
          if (run.pageActions.occludedRepeatCount >= 3) {
            run.pageActions.loopWarnings += 1;
            const redirectMessage =
              `The target "${target?.label || target?.name || target?.tag || 'control'}" is still ` +
              'covered after repeated attempts, so this click was not dispatched again. Do not click ' +
              'it again on this page state: use page_keypress Enter on the focused input, search with ' +
              'page_find_text, or choose a different observed control. Call page_get_state if the page changed.';
            this._emitEvent(run.id, {
              type: 'page_action_warning',
              code: 'PAGE_ACTION_OCCLUDED_REPEATED',
              action: actionName,
              occluder: failure.occluder,
              message: redirectMessage,
            });
            return {
              success: true,
              result: {
                error: 'PAGE_ACTION_OCCLUDED_REPEATED',
                message: redirectMessage,
                suggestion:
                  'Use page_keypress Enter on the focused input, page_find_text, or a different observed control.',
                occluder: failure.occluder,
                actionReceipt: {
                  disposition: 'not_delivered',
                  evidence: { kind: 'occluded_target_repeated' },
                },
              },
            };
          }
        }
        const actionReceipt = {
          disposition: 'not_delivered',
          evidence: { kind: 'pre_dispatch_blocked', code: failure.code },
        };
        this._emitEvent(run.id, {
          type: 'page_action_warning',
          code: failure.code,
          action: actionName,
          occluder: failure.occluder,
          message: failure.message,
        });
        return {
          success: true,
          result: {
            error: failure.code,
            message: failure.message,
            suggestion: failure.suggestion,
            occluder: failure.occluder,
            actionReceipt,
          },
        };
      }
      if (tabFailure) {
        const recovery = this._quarantinePageActionTab(run, error);
        const actionReceipt = {
          disposition: actionName === 'page_get_state' ? 'not_delivered' : 'delivered_unverified',
          evidence: { kind: 'tab_unavailable', code: error.code || 'PAGE_TAB_UNAVAILABLE' },
        };
        this._emitEvent(run.id, {
          type: 'page_action_warning',
          code: 'PAGE_ACTION_TAB_UNAVAILABLE',
          action: actionName,
          tabId: recovery.tabId,
          nextTargetTabId: recovery.nextTargetTabId,
          message: recovery.available
            ? 'This tab was skipped and the run moved to another owned tab.'
            : 'No other healthy owned tab is available; the run can still summarize partial progress.',
        });
        return {
          success: true,
          result: {
            error: 'PAGE_TAB_UNAVAILABLE',
            code: error.code || 'PAGE_ACTION_TAB_UNAVAILABLE',
            handled: true,
            scope: 'tab',
            tabId: recovery.tabId,
            nextTargetTabId: recovery.nextTargetTabId,
            message,
            actionReceipt,
          },
        };
      }
      throw error;
    }
    this._emitEvent(run.id, {
      type: 'page_action_state',
      state: 'complete',
      action: actionName,
      receipt: result?.actionReceipt || null,
      target: target
        ? { label: target.label || target.name || target.tag, risk: policy.risk }
        : null,
    });
    return { success: true, result };
  }

  async _executePageTabAction(runId, actionName, toolCall) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled || !this.pageTabExecutor) {
      return {
        success: true,
        result: {
          error: 'MULTI_TAB_ACTIONS_DISABLED',
          message: 'Multi-tab page actions are disabled for this run.',
        },
      };
    }
    run.pageActions.currentActivityAction = actionName;
    // Tab actions do not accept a model title; clear any stale page-action
    // title so the card falls back to the event-type label.
    run.pageActions.currentActionTitle = null;

    const normalized = normalizePageTabActionArgs(
      actionName,
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalized.valid) {
      return { success: true, result: { error: 'PAGE_TAB_INVALID', message: normalized.error } };
    }
    const args = normalized.value;
    // Validate the current owned target first. Requested tab IDs must pass the
    // tab controller's ownership check before any metadata is read from them.
    const currentTabId = this._currentPageActionTabId(run);
    const siteBlock =
      (await this._pageActionSiteGate(run, currentTabId)) ||
      (actionName === 'page_open_tab'
        ? await this._pageActionSiteGate(run, currentTabId, args.url)
        : null);
    this._assertPageActionRunActive(run);
    if (siteBlock) return siteBlock;
    const actionSourceUrl = await this._getPageActionSourceUrl(run, currentTabId);
    const liveTabUrl = await this._getLivePageActionTabUrl(currentTabId);
    if (liveTabUrl && isPrivateDestinationBlocked(liveTabUrl, actionSourceUrl)) {
      return this._blockPageActionPrivateDestination(run);
    }
    if (actionName === 'page_open_tab') {
      let destination;
      try {
        destination = new URL(args.url);
      } catch (_) {
        return {
          success: true,
          result: { error: 'PAGE_TAB_INVALID', message: 'A valid destination URL is required.' },
        };
      }
      const sourceUrl = actionSourceUrl;
      let sourceOrigin;
      try {
        sourceOrigin = new URL(sourceUrl).origin;
      } catch (_) {
        sourceOrigin = '';
      }
      // A public page may not steer Act into a private, loopback, or metadata
      // host. An intranet or local page keeps reaching its own network.
      if (isPrivateDestinationBlocked(destination.href, sourceUrl)) {
        return {
          success: true,
          result: {
            error: 'PAGE_TAB_PRIVATE_DESTINATION',
            message:
              'Act cannot open a private or local address from this page. Use a public http(s) URL, or open that page yourself.',
          },
        };
      }
      const objective = String(run.objective || '').toLowerCase();
      const explicitlyRequested = objective.includes(destination.hostname.toLowerCase());
      const observedLink = Array.from(run.pageActions.elementIndex?.values?.() || []).some(
        (element) => {
          try {
            const link = new URL(element.href);
            return link.origin === destination.origin && link.pathname === destination.pathname;
          } catch (_) {
            return false;
          }
        }
      );
      const sensitiveDestination = isPageActionSensitiveOrigin(destination.origin);
      const sensitiveSourcePage = isPageActionSensitiveOrigin(sourceUrl || sourceOrigin);
      const needsExternalApproval =
        !explicitlyRequested &&
        !observedLink &&
        (sensitiveDestination ||
          sensitiveSourcePage ||
          (run.pageActions.strictMode === true && !run.pageActions.sessionApproval));
      if (sourceOrigin && destination.origin !== sourceOrigin && needsExternalApproval) {
        const approved = await this._requestPageActionConfirmation(
          run,
          actionName,
          args,
          { href: args.url, label: destination.hostname, tag: 'link' },
          {
            risk: 'medium',
            requiresConfirmation: true,
            reason:
              'Opening an unrequested external destination may disclose information in its URL.',
          }
        );
        if (!approved) {
          return {
            success: true,
            result: {
              error: 'PAGE_ACTION_DENIED',
              message: 'The user denied opening this external destination.',
            },
          };
        }
      }
    }
    if (actionName === 'page_open_link') {
      if (args.snapshotId !== run.pageActions.snapshot?.snapshotId) {
        return {
          success: true,
          result: {
            error: 'PAGE_STATE_STALE',
            message: 'The page snapshot is stale. Call page_get_state again before opening a link.',
          },
        };
      }
      // Resolve through the shared document index so a link discovered before
      // a region-scoped read stays addressable, exactly like page_click.
      const target = this._resolvePageActionElement(run, args.index);
      if (!target) {
        return {
          success: true,
          result: {
            error: 'PAGE_STATE_STALE',
            message: 'The link is not in the current page snapshot. Call page_get_state again.',
          },
        };
      }
      if (target.elementKey) args.elementKey = target.elementKey;
      const policy = evaluatePageActionPolicy({
        actionName,
        target,
        strictMode: run.pageActions.strictMode === true,
        origin: getPageActionSiteOrigin(
          run.pageActions.snapshot?.url || run.pageActions.documentUrl
        ),
        sitePolicies: run.pageActions.sitePolicies,
      });
      if (!policy.allowed) {
        return {
          success: true,
          result: { error: 'PAGE_ACTION_BLOCKED', message: policy.reason, risk: policy.risk },
        };
      }
      const sourceUrl = actionSourceUrl;
      if (target.href && isPrivateDestinationBlocked(target.href, sourceUrl)) {
        return {
          success: true,
          result: {
            error: 'PAGE_NAVIGATION_BLOCKED',
            message: 'Act cannot open a private or local address from this page.',
          },
        };
      }
      let origin;
      try {
        origin = new URL(target.href).origin;
      } catch (_) {
        origin = '';
      }
      // Opening a safe HTTP(S) link is covered by the Act lease. Keep
      // destructive/download controls blocked by the page policy and every
      // mutation on a sensitive origin confirmed; do not add a card for each
      // newly visited public origin.
      const sensitivePageOrigin = isPageActionSensitiveOrigin(
        getPageActionSiteOrigin(run.pageActions.snapshot?.url || run.pageActions.documentUrl)
      );
      if (policy.risk === PAGE_ACTION_RISKS.HIGH || sensitivePageOrigin) {
        const approved = await this._requestPageActionConfirmation(
          run,
          actionName,
          args,
          target,
          policy
        );
        if (!approved)
          return {
            success: true,
            result: {
              error: 'PAGE_ACTION_DENIED',
              message: 'The user denied this page action.',
              risk: policy.risk,
            },
          };
      }
      const linkBlock = await this._pageActionSiteGate(
        run,
        this._currentPageActionTabId(run),
        target.href
      );
      if (linkBlock) return linkBlock;
      if (origin) run.pageActions.allowedOrigins.add(origin);
      const budget = consumePageActionBudget(
        run,
        this._pageActionBudgetBucket(actionName, target, policy),
        actionName,
        this._emitEvent.bind(this)
      );
      if (!budget.ok) return budget;
      const actionHash = pageStateHash(
        JSON.stringify({
          actionName,
          index: args.index,
          snapshotId: args.snapshotId,
          target: target.label || target.name || target.tag || '',
          fingerprint: run.pageActions.snapshot?.fingerprint || '',
        })
      );
      await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
      this._assertPageActionRunActive(run);
      this._emitEvent(run.id, {
        type: 'page_action_state',
        state: 'running',
        action: actionName,
        target: { label: target.label || target.text || target.tag, risk: policy.risk },
      });
      try {
        const resolved = await this.pageActionExecutor(
          this._currentPageActionTabId(run),
          actionName,
          args,
          { runId, signal: run.abortController.signal }
        );
        let rawUrl;
        try {
          const parsed = new URL(String(resolved?.linkUrl || ''));
          if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('unsafe scheme');
          rawUrl = parsed.href;
        } catch (_) {
          const error = new Error('The selected link has no safe HTTP(S) destination.');
          error.code = 'PAGE_NAVIGATION_BLOCKED';
          throw error;
        }
        if (isPrivateDestinationBlocked(rawUrl, sourceUrl)) {
          const error = new Error('Act cannot open a private or local address from this page.');
          error.code = 'PAGE_NAVIGATION_BLOCKED';
          throw error;
        }
        const background = args.background === true;
        const targetTabId = this._currentPageActionTabId(run);
        const result = await this.pageTabExecutor(
          runId,
          background ? 'page_open_tab' : 'page_navigate_tab',
          background ? { url: rawUrl, background: true } : { url: rawUrl, tabId: targetTabId },
          { signal: run.abortController.signal }
        );
        const landedUrl = await this._getSettledPageTabUrl(
          result,
          result?.openedTabId || result?.targetTabId || targetTabId
        );
        if (landedUrl && isPrivateDestinationBlocked(landedUrl, sourceUrl)) {
          return this._blockPageActionPrivateDestination(run, {
            actionName,
            toolCall,
            actionHash,
          });
        }
        if (!landedUrl && result?.ready !== false) {
          return this._blockPageActionPrivateDestination(run, {
            actionName,
            toolCall,
            actionHash,
          });
        }
        const landedBlock = await this._pageActionSiteGate(
          run,
          result?.openedTabId || result?.targetTabId || targetTabId
        );
        if (landedBlock) return landedBlock;
        const resolvedSnapshot = resolved?.snapshot
          ? normalizePageSnapshot(resolved.snapshot)
          : null;
        if (result?.ready === false) {
          const failure = new Error(
            result?.tabError?.message ||
              (background
                ? 'The new tab is not ready for page actions.'
                : 'The current tab is not ready for page actions.')
          );
          failure.code = result?.tabError?.code || 'PAGE_ACTION_TAB_UNAVAILABLE';
          const recovery = this._quarantinePageActionTab(run, failure, result.openedTabId);
          const actionReceipt = {
            disposition: 'not_delivered',
            evidence: { kind: 'tab_unavailable' },
          };
          await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
          return {
            success: true,
            result: {
              error: 'PAGE_TAB_UNAVAILABLE',
              code: failure.code,
              handled: true,
              scope: 'tab',
              tabId: result.openedTabId || null,
              nextTargetTabId: recovery.nextTargetTabId,
              message: background
                ? 'The new tab did not become ready; it was skipped and the run can continue.'
                : 'The current tab did not become ready; the run can continue with partial progress.',
              actionReceipt,
            },
          };
        }
        if (args.background === true) {
          // The source-tab bridge rotates its snapshot ID while resolving the
          // link. Keep that fresh snapshot for the next source-tab action.
          if (resolvedSnapshot) {
            run.pageActions.snapshot = resolvedSnapshot;
            run.pageActions.documentUrl = resolvedSnapshot.url || run.pageActions.documentUrl;
          }
        } else if (result?.targetTabId) {
          run.pageActions.targetTabId = result.targetTabId;
          run.pageActions.documentUrl = null;
          run.pageActions.snapshot = null;
          if (landedUrl) run.pageActions.trustedSourceUrl = landedUrl;
        }
        if (resolved?.actionReceipt && typeof resolved.actionReceipt === 'object') {
          result.actionReceipt = resolved.actionReceipt;
        } else if (!result.actionReceipt) {
          result.actionReceipt = {
            disposition: 'delivered_verified',
            evidence: {
              kind: background ? 'owned_tab_link_opened' : 'current_tab_link_navigated',
            },
          };
        }
        await this._settlePageActionCheckpoint(
          run,
          actionName,
          toolCall,
          actionHash,
          result.actionReceipt
        );
        // Opening a link is the progress the search-loop guards wait for:
        // a verified open clears the identical-query and unopened-search state.
        if (result.actionReceipt?.disposition === 'delivered_verified') {
          run.pageActions.repeatedQueryCounts?.clear?.();
          run.pageActions.unopenedSearchCount = 0;
        }
        this._emitEvent(run.id, {
          type: 'page_action_state',
          state: 'complete',
          action: actionName,
          receipt: result.actionReceipt || null,
        });
        return { success: true, result };
      } catch (error) {
        this._emitEvent(run.id, {
          type: 'page_action_state',
          state: 'error',
          action: actionName,
          error: error.message || 'The link could not be opened.',
        });
        if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
          return this._blockPageActionPrivateDestination(run, {
            actionName,
            toolCall,
            actionHash,
          });
        }
        if (this._isPageActionTabFailure(error)) {
          const recovery = this._quarantinePageActionTab(run, error);
          const actionReceipt = {
            disposition: 'not_delivered',
            evidence: { kind: 'tab_unavailable' },
          };
          await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
          return {
            success: true,
            result: {
              error: 'PAGE_TAB_UNAVAILABLE',
              code: error.code,
              handled: true,
              scope: 'tab',
              tabId: recovery.tabId,
              nextTargetTabId: recovery.nextTargetTabId,
              message: this._pageActionConnectionErrorMessage(),
              actionReceipt,
            },
          };
        }
        const actionReceipt = {
          disposition: 'not_delivered',
          evidence: { kind: 'tab_action_failed', code: error.code || 'PAGE_TAB_FAILED' },
        };
        await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
        return {
          success: true,
          result: {
            error: error.code || 'PAGE_TAB_FAILED',
            message: error.message,
            actionReceipt,
          },
        };
      } finally {
        this._clearPageActionInFlight(run, actionName, toolCall);
      }
    }
    if (actionName === 'page_open_tab') {
      // Safe HTTP(S) origins are inside the bounded Act lease after any
      // required cross-origin confirmation. The tab controller still
      // restricts access to tabs created by this run.
      try {
        run.pageActions.allowedOrigins.add(new URL(args.url).origin);
      } catch (_) {
        return {
          success: true,
          result: { error: 'PAGE_TAB_INVALID', message: 'A valid destination URL is required.' },
        };
      }
    }
    const closeTabSensitive =
      isPageActionSensitiveOrigin(run.pageActions.trustedSourceUrl || '') ||
      isPageActionSensitiveOrigin(run.pageActions.documentUrl || '') ||
      isPageActionSensitiveOrigin(run.pageActions.snapshot?.url || '');
    if (
      actionName === 'page_close_tab' &&
      (closeTabSensitive ||
        (run.pageActions.strictMode === true && !run.pageActions.sessionApproval))
    ) {
      const approved = await this._requestPageActionConfirmation(
        run,
        actionName,
        args,
        { label: `tab ${args.tabId}`, tag: 'tab' },
        {
          risk: 'medium',
          requiresConfirmation: true,
          reason: 'Closing a tab is a reversible browser action limited to tabs owned by this run.',
        }
      );
      if (!approved) {
        return {
          success: true,
          result: { error: 'PAGE_TAB_CLOSE_DENIED', message: 'The user denied closing the tab.' },
        };
      }
    }
    const budget = consumePageActionBudget(
      run,
      this._pageActionBudgetBucket(actionName, null, {}),
      actionName,
      this._emitEvent.bind(this)
    );
    if (!budget.ok) return budget;
    const actionHash = pageStateHash(JSON.stringify({ actionName, args }));
    await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
    this._assertPageActionRunActive(run);
    this._emitEvent(run.id, { type: 'page_action_state', state: 'running', action: actionName });
    const tabSourceUrl = await this._getPageActionSourceUrl(run, this._currentPageActionTabId(run));
    let settledDestinationUrl = '';
    try {
      const result = await this.pageTabExecutor(runId, actionName, args, {
        signal: run.abortController.signal,
      });
      const managesDestination = ['page_open_tab', 'page_switch_tab', 'page_go_back'].includes(
        actionName
      );
      if (managesDestination) {
        const settledTabUrl = await this._getSettledPageTabUrl(
          result,
          result?.openedTabId ||
            result?.targetTabId ||
            args.tabId ||
            this._currentPageActionTabId(run)
        );
        if (settledTabUrl && isPrivateDestinationBlocked(settledTabUrl, tabSourceUrl)) {
          return this._blockPageActionPrivateDestination(run, {
            actionName,
            toolCall,
            actionHash,
          });
        }
        if (!settledTabUrl && result?.ready !== false) {
          return this._blockPageActionPrivateDestination(run, {
            actionName,
            toolCall,
            actionHash,
          });
        }
        settledDestinationUrl = settledTabUrl;
      }
      if (actionName === 'page_list_tabs' && Array.isArray(result?.tabs)) {
        result.tabs = result.tabs.filter((tab) => {
          const tabUrl = normalizePageActionHttpUrl(tab?.url || '');
          if (!tabUrl) return false;
          return !isPrivateDestinationBlocked(tabUrl, tabSourceUrl);
        });
      }
      if (actionName !== 'page_list_tabs' && actionName !== 'page_close_tab') {
        const landedBlock = await this._pageActionSiteGate(
          run,
          result?.openedTabId ||
            result?.targetTabId ||
            args.tabId ||
            this._currentPageActionTabId(run)
        );
        if (landedBlock) return landedBlock;
      }
      if (result && !result.actionReceipt) {
        result.actionReceipt = {
          disposition: result.ready === false ? 'not_delivered' : 'delivered_verified',
          evidence: {
            kind:
              actionName === 'page_open_tab'
                ? result.reused
                  ? 'owned_tab_reused'
                  : 'owned_tab_ready'
                : actionName === 'page_switch_tab'
                  ? 'owned_tab_selected'
                  : actionName === 'page_go_back'
                    ? 'owned_tab_back_navigation'
                    : 'owned_tab_closed',
          },
        };
      }
      if (['page_switch_tab', 'page_go_back'].includes(actionName) && result?.ready === false) {
        const failure = new Error(
          result?.tabError?.message || 'The selected tab is not ready for page actions.'
        );
        failure.code = result?.tabError?.code || 'PAGE_ACTION_TAB_UNAVAILABLE';
        const recovery = this._quarantinePageActionTab(run, failure, args.tabId);
        const actionReceipt = {
          disposition: 'not_delivered',
          evidence: { kind: 'tab_unavailable' },
        };
        await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
        return {
          success: true,
          result: {
            error: 'PAGE_TAB_UNAVAILABLE',
            code: failure.code,
            handled: true,
            scope: 'tab',
            tabId: args.tabId,
            nextTargetTabId: recovery.nextTargetTabId,
            message: 'The selected tab did not become ready; the run stayed on a healthy tab.',
            actionReceipt,
          },
        };
      }
      if (actionName === 'page_open_tab' && result?.ready === false) {
        const failure = new Error(
          result?.tabError?.message || 'The new tab is not ready for page actions.'
        );
        failure.code = result?.tabError?.code || 'PAGE_ACTION_TAB_UNAVAILABLE';
        const recovery = this._quarantinePageActionTab(run, failure, result.openedTabId);
        const actionReceipt = {
          disposition: 'not_delivered',
          evidence: { kind: 'tab_unavailable' },
        };
        await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
        return {
          success: true,
          result: {
            error: 'PAGE_TAB_UNAVAILABLE',
            code: failure.code,
            handled: true,
            scope: 'tab',
            tabId: result.openedTabId || null,
            nextTargetTabId: recovery.nextTargetTabId,
            message: 'The new tab did not become ready; it was skipped and the run can continue.',
            actionReceipt,
          },
        };
      }
      if (result?.targetTabId && !(actionName === 'page_open_tab' && args.background === true)) {
        run.pageActions.targetTabId = result.targetTabId;
        if (['page_switch_tab', 'page_open_tab', 'page_go_back'].includes(actionName)) {
          run.pageActions.documentUrl = null;
          run.pageActions.snapshot = null;
          if (settledDestinationUrl) run.pageActions.trustedSourceUrl = settledDestinationUrl;
        }
      } else if (actionName === 'page_close_tab' && run.pageActions.errand === true) {
        // An errand has no user source tab fallback if its own work tab closes.
        run.pageActions.targetTabId = null;
        run.pageActions.documentUrl = null;
        run.pageActions.snapshot = null;
      }
      await this._settlePageActionCheckpoint(
        run,
        actionName,
        toolCall,
        actionHash,
        result?.actionReceipt
      );
      // A verified opened tab is result-opening progress: clear the
      // identical-query and unopened-search loop state.
      if (
        actionName === 'page_open_tab' &&
        result?.actionReceipt?.disposition === 'delivered_verified'
      ) {
        run.pageActions.repeatedQueryCounts?.clear?.();
        run.pageActions.unopenedSearchCount = 0;
      }
      this._emitEvent(run.id, { type: 'page_action_state', state: 'complete', action: actionName });
      return { success: true, result };
    } catch (error) {
      this._emitEvent(run.id, {
        type: 'page_action_state',
        state: 'error',
        action: actionName,
        error: error.message || 'The tab action failed.',
      });
      if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
        return this._blockPageActionPrivateDestination(run, {
          actionName,
          toolCall,
          actionHash,
        });
      }
      if (this._isPageActionTabFailure(error)) {
        const recovery = this._quarantinePageActionTab(run, error);
        const actionReceipt = {
          disposition: 'not_delivered',
          evidence: { kind: 'tab_unavailable' },
        };
        await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
        return {
          success: true,
          result: {
            error: 'PAGE_TAB_UNAVAILABLE',
            code: error.code,
            handled: true,
            scope: 'tab',
            tabId: recovery.tabId,
            nextTargetTabId: recovery.nextTargetTabId,
            message: this._pageActionConnectionErrorMessage(),
            actionReceipt,
          },
        };
      }
      const actionReceipt = {
        disposition: 'not_delivered',
        evidence: { kind: 'tab_action_failed', code: error.code || 'PAGE_TAB_FAILED' },
      };
      await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
      return {
        success: true,
        result: {
          error: error.code || 'PAGE_TAB_FAILED',
          message: error.message,
          actionReceipt,
        },
      };
    } finally {
      this._clearPageActionInFlight(run, actionName, toolCall);
    }
  }

  _executePageManualIntervention(runId, toolCall) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled) {
      return Promise.resolve({
        success: true,
        result: {
          error: 'PAGE_ACTIONS_DISABLED',
          message: 'Page actions are not enabled for this run.',
        },
      });
    }
    if (!run.pageActions.snapshot) {
      return Promise.resolve({
        success: true,
        result: {
          error: 'PAGE_STATE_REQUIRED',
          message: 'Inspect the current page before requesting a manual step.',
        },
      });
    }
    if (run.pageActions.pendingManualIntervention || run.pageActions.pendingUserInput) {
      return Promise.resolve({
        success: true,
        result: {
          error: 'PAGE_MANUAL_INTERVENTION_PENDING',
          message: 'Another user interaction is already active.',
        },
      });
    }
    const normalized = normalizePageManualInterventionArgs(
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalized.valid) {
      return Promise.resolve({
        success: true,
        result: { error: 'PAGE_MANUAL_INTERVENTION_INVALID', message: normalized.error },
      });
    }
    const requestId = `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const observedSnapshot = run.pageActions.snapshot;
    run.pageActions.lastBlockReason = getActManualBlockReason(observedSnapshot);
    let activeOrigin;
    try {
      activeOrigin = new URL(observedSnapshot.url || '').origin.slice(0, 160);
    } catch (_) {
      activeOrigin = '';
    }
    const activeTab = {
      tabId: Number(this._currentPageActionTabId(run) || 0),
      title: String(observedSnapshot.title || '')
        .trim()
        .slice(0, 120),
      origin: activeOrigin,
    };
    run.pageActions.snapshot = null;
    run.pageActions.lastActionHash = '';
    run.pageActions.lastActionReceipt = null;
    run.pageActions.reverifiedAfterUnverified = false;
    run.pageActions.freshActionSnapshotAfterUnverified = false;
    this._emitEvent(run.id, {
      type: 'page_manual_intervention_request',
      requestId,
      question: normalized.value.question,
      activeTab,
      state: 'paused',
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (run.pageActions.pendingManualIntervention?.id !== requestId) return;
        run.abortController.signal.removeEventListener('abort', onAbort);
        run.pageActions.pendingManualIntervention = null;
        resolve({
          success: true,
          result: {
            error: 'PAGE_MANUAL_INTERVENTION_TIMEOUT',
            message: 'The manual-intervention request expired. Inspect the page before continuing.',
          },
        });
      }, 300_000);
      const onAbort = () => {
        clearTimeout(timer);
        if (run.pageActions.pendingManualIntervention?.id !== requestId) return;
        run.pageActions.pendingManualIntervention = null;
        reject(new DOMException('The run was aborted.', 'AbortError'));
      };
      run.abortController.signal.addEventListener('abort', onAbort, { once: true });
      run.pageActions.pendingManualIntervention = {
        id: requestId,
        resolve: async () => {
          clearTimeout(timer);
          run.abortController.signal.removeEventListener('abort', onAbort);
          run.pageActions.pendingManualIntervention = null;
          try {
            await this.pageActionExecutor(
              this._currentPageActionTabId(run),
              'clearPageActionSession',
              {},
              { runId, signal: run.abortController.signal }
            );
          } catch (_) {
            // The next forced page_get_state still fails closed if the bridge is gone.
          }
          run.pageActions.snapshot = null;
          run.pageActions.lastActionHash = '';
          run.pageActions.lastActionReceipt = null;
          run.pageActions.reverifiedAfterUnverified = false;
          run.pageActions.freshActionSnapshotAfterUnverified = false;
          this._emitEvent(run.id, {
            type: 'page_manual_intervention_resumed',
            requestId,
            state: 'resumed',
            message: 'Manual step finished. Inspect the current page before acting again.',
          });
          resolve({
            success: true,
            result: {
              resumed: true,
              message: 'Manual step finished. Call page_get_state before the next action.',
            },
          });
        },
        reject: onAbort,
      };
    });
  }

  _executePageUserInput(runId, toolCall) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled) {
      return Promise.resolve({
        success: true,
        result: {
          error: 'PAGE_ACTIONS_DISABLED',
          message: 'Page actions are not enabled for this run.',
        },
      });
    }
    if (run.pageActions.pendingManualIntervention) {
      return Promise.resolve({
        success: true,
        result: {
          error: 'PAGE_MANUAL_INTERVENTION_PENDING',
          message: 'Resume the manual step before requesting another answer.',
        },
      });
    }
    if (run.pageActions.pendingUserInput) {
      return Promise.resolve({
        success: true,
        result: {
          error: 'PAGE_USER_INPUT_PENDING',
          message: 'Another user-input request is active.',
        },
      });
    }
    const normalized = normalizePageUserInputArgs(
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalized.valid) {
      return Promise.resolve({
        success: true,
        result: { error: 'PAGE_USER_INPUT_INVALID', message: normalized.error },
      });
    }
    const requestId = `input-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (run.pageActions.pendingUserInput?.id !== requestId) return;
        run.abortController.signal.removeEventListener('abort', onAbort);
        run.pageActions.pendingUserInput = null;
        resolve({
          success: true,
          result: { error: 'PAGE_USER_INPUT_TIMEOUT', message: 'The user did not answer in time.' },
        });
      }, 120_000);
      const onAbort = () => {
        clearTimeout(timer);
        if (run.pageActions.pendingUserInput?.id !== requestId) return;
        run.pageActions.pendingUserInput = null;
        reject(new DOMException('The run was aborted.', 'AbortError'));
      };
      run.abortController.signal.addEventListener('abort', onAbort, { once: true });
      run.pageActions.pendingUserInput = {
        id: requestId,
        resolve: (value) => {
          clearTimeout(timer);
          run.abortController.signal.removeEventListener('abort', onAbort);
          run.pageActions.pendingUserInput = null;
          resolve({ success: true, result: { answer: String(value || '').slice(0, 2_000) } });
        },
        reject: onAbort,
      };
      this._emitEvent(run.id, {
        type: 'page_user_input_request',
        requestId,
        question: normalized.value.question,
        options: normalized.value.options,
      });
    });
  }

  resolvePageUserInput(runId, requestId, answer) {
    const pending = this.activeRuns.get(runId)?.pageActions?.pendingUserInput;
    if (!pending || pending.id !== requestId) return false;
    pending.resolve(answer);
    return true;
  }

  resolvePageManualIntervention(runId, requestId, resume) {
    const pending = this.activeRuns.get(runId)?.pageActions?.pendingManualIntervention;
    if (!pending || pending.id !== requestId || resume !== true) return false;
    void pending.resolve();
    return true;
  }

  resolvePageActionDecision(runId, confirmationId, approved, approveAll = false) {
    const run = this.activeRuns.get(runId);
    const pending = run?.pageActions?.pendingConfirmation;
    if (!pending || pending.id !== confirmationId) return false;
    const isApproved = approved === true;
    const sessionApproved =
      isApproved &&
      approveAll === true &&
      !isPageActionSensitiveOrigin(pending.siteOrigin) &&
      !isPageActionSensitiveOrigin(pending.documentOrigin);
    if (sessionApproved) run.pageActions.sessionApproval = true;
    pending.resolve(isApproved);
    this._emitEvent(runId, {
      type: 'page_action_decision',
      confirmationId,
      approved: isApproved,
      approveAll: sessionApproved,
      action: pending.action || null,
    });
    return true;
  }
}

export function installActExecutionMethods(target) {
  for (const name of Object.getOwnPropertyNames(ActExecutionMethods.prototype)) {
    if (name === 'constructor') continue;
    Object.defineProperty(
      target.prototype,
      name,
      Object.getOwnPropertyDescriptor(ActExecutionMethods.prototype, name)
    );
  }
}
