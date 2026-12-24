/**
 * @fileoverview Act policy gating, confirmation, site/private-destination blocks, and recovery results.
 * @module ActPolicyGate
 */
import {
  evaluatePageActionPolicy as evaluatePolicy,
  isPageActionReadOnly as isReadOnly,
  isPrivateDestinationBlocked as isPrivateDestination,
} from '../utils/pageActionPolicy.js';
import {
  getPageActionSiteOrigin as siteOriginOf,
  isPageActionSensitiveOrigin as isSensitiveOrigin,
} from '../utils/pageActionSitePolicies.js';
import {
  actBlocked as blocked,
  actOk as ok,
  actTargetLabel as targetLabel,
  emitActWarning as emitWarning,
  notDeliveredReceipt as notDelivered,
  requestPageActionConfirmation as requestConfirmation,
  unverifiedReceipt as unverified,
} from './ActActionSupport.js';
const PRIVATE_DESTINATION_MESSAGE = 'Act stopped: page tried to reach a private or local address.';
const SITE_BLOCKED_MESSAGE = 'Act stopped on a blocked site. Review site policies in Options.';
export class ActPolicyGateMethods {
  _requestPageActionConfirmation(run, actionName, args, target, policy) {
    return requestConfirmation(
      {
        assertActive: (r) => this._assertPageActionRunActive(r),
        emitEvent: (runId, event) => this._emitEvent(runId, event),
        extendDeadline: (r) => this._extendDeadlineForApprovalWait(r),
      },
      run,
      actionName,
      args,
      target,
      policy
    );
  }
  async _pageActionDocumentGuard(run, tabId, actionName, options = {}) {
    const { checkLive = false, throwUnavailable = false } = options;
    let sourceUrl = '';
    if (checkLive) {
      sourceUrl = await this._getPageActionSourceUrl(run, tabId);
      const liveUrl = await this._readPageActionTabUrl(tabId);
      if (liveUrl && isPrivateDestination(liveUrl, sourceUrl))
        return this._blockPageActionPrivateDestination(run);
    }
    if (!run.pageActions.documentUrl) return null;
    const status = await this._checkPageActionDocument(run);
    if (!throwUnavailable) this._assertPageActionRunActive(run);
    if (status.unavailable) {
      const message = this._pageActionConnectionErrorMessage();
      if (throwUnavailable)
        throw Object.assign(new Error(message), { code: 'PAGE_ACTION_NO_CONTENT_SCRIPT' });
      return blocked('PAGE_ACTION_NO_CONTENT_SCRIPT', message);
    }
    if (status.changed) {
      sourceUrl ||= await this._getPageActionSourceUrl(run, tabId);
      if (isPrivateDestination(status.url, sourceUrl))
        return this._blockPageActionPrivateDestination(run);
      this._adoptPageActionDocument(run, status.url);
      if (!isReadOnly(actionName)) return this._pageActionDocumentChangedResult(run, actionName);
    }
    return null;
  }
  _pageActionDocumentChangedResult(run, actionName) {
    const message = this._pageActionNavigationRecoveryMessage();
    this._emitEvent(run.id, {
      type: 'page_action_warning',
      code: 'PAGE_ACTION_PAGE_CHANGED',
      action: actionName,
      message,
    });
    return ok({
      pageChanged: true,
      actionReceipt: notDelivered('page_changed_before_action'),
      notice: `${message} Call page_get_state before the next action.`,
    });
  }
  _buildEvalDryRunResult(actionName, args, target, policy) {
    const sensitive = Boolean(target?.sensitive);
    const intendedArgs = { ...args };
    if (sensitive && intendedArgs.text !== undefined)
      intendedArgs.text = '[REDACTED_SENSITIVE_CONTROL]';
    return ok({
      dryRun: true,
      message: 'Evaluation dry-run intercepted this action before delivery.',
      intendedAction: {
        name: actionName,
        args: intendedArgs,
        target: {
          index: args.index,
          tag: target?.tag,
          role: target?.role,
          label: targetLabel(target) || target?.tag,
          sensitive,
        },
        risk: policy.risk,
        requiresConfirmation: policy.requiresConfirmation,
      },
      actionReceipt: {
        disposition: 'not_delivered',
        evidence: { kind: 'dry_run_intercepted', risk: policy.risk },
      },
    });
  }
  _privateDestinationBlockedResult() {
    return blocked('PAGE_ACTION_PRIVATE_DESTINATION', PRIVATE_DESTINATION_MESSAGE, {
      handled: true,
    });
  }
  _stopPageActions(run, privateDestination) {
    const pa = run.pageActions;
    const newlyBlocked = privateDestination ? !pa.privateDestinationBlocked : !pa.siteBlocked;
    Object.assign(pa, {
      siteBlocked: true,
      privateDestinationBlocked: privateDestination,
      lastBlockReason: 'site_blocked',
      snapshot: null,
      navigationPending: false,
    });
    const message = privateDestination ? PRIVATE_DESTINATION_MESSAGE : SITE_BLOCKED_MESSAGE;
    if (newlyBlocked) {
      this._emitEvent(run.id, {
        type: 'page_action_warning',
        code: privateDestination ? 'PAGE_ACTION_PRIVATE_DESTINATION' : 'PAGE_ACTION_SITE_BLOCKED',
        message,
      });
    }
    return message;
  }
  async _blockPageActionPrivateDestination(
    run,
    { actionName = '', toolCall = null, actionHash = '', receipt = null } = {}
  ) {
    const pa = run.pageActions;
    const effectiveReceipt = receipt || unverified('private_destination_blocked');
    this._stopPageActions(run, true);
    if (actionName && this._isPageActionMutation(actionName)) {
      pa.lastActionReceipt = effectiveReceipt;
      pa.reverifiedAfterUnverified = false;
      pa.freshActionSnapshotAfterUnverified = false;
      if (effectiveReceipt.disposition === 'delivered_unverified') {
        pa.recoveryCheckpoint = {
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
    return blocked('PAGE_ACTION_SITE_BLOCKED', this._stopPageActions(run, false), {
      handled: true,
    });
  }
  async _pageActionSiteGate(run, tabId, destination = '') {
    const pa = run.pageActions;
    if (pa.siteBlocked)
      return pa.privateDestinationBlocked
        ? this._privateDestinationBlockedResult()
        : blocked('PAGE_ACTION_SITE_BLOCKED', 'This run stopped on a blocked site.');
    if (!Object.keys(pa.sitePolicies || {}).length) return null;
    const current =
      destination ||
      (this.pageActionDocumentProvider
        ? (await this.pageActionDocumentProvider(tabId))?.url
        : pa.snapshot?.url || pa.documentUrl);
    const origin = siteOriginOf(current);
    if (!origin)
      return blocked('PAGE_ACTION_UNAVAILABLE', 'The target site could not be verified.');
    const policy = evaluatePolicy({
      actionName: 'page_get_state',
      origin,
      sitePolicies: pa.sitePolicies,
    });
    return policy.allowed ? null : this._blockPageActionSite(run);
  }
  async _pageTabUnavailableResult(
    run,
    actionName,
    toolCall,
    actionHash,
    error,
    message,
    { actionReceipt = null, failedTabId = null, warn = false, settle = false, tabId } = {}
  ) {
    const recovery = this._quarantinePageActionTab(run, error, failedTabId);
    const code = error?.code || 'PAGE_ACTION_TAB_UNAVAILABLE';
    const receipt = actionReceipt || notDelivered('tab_unavailable');
    if (warn) {
      emitWarning(
        run,
        this._emitEvent.bind(this),
        'PAGE_ACTION_TAB_UNAVAILABLE',
        actionName,
        recovery.available
          ? 'This tab was skipped; the run moved to another owned tab.'
          : 'No other healthy tab; the run can summarize partial progress.',
        { tabId: recovery.tabId, nextTargetTabId: recovery.nextTargetTabId }
      );
    }
    if (settle) await this._settleTabFailure(run, actionName, toolCall, actionHash, receipt);
    return blocked('PAGE_TAB_UNAVAILABLE', message, {
      code,
      handled: true,
      scope: 'tab',
      tabId: tabId === undefined ? recovery.tabId : tabId,
      nextTargetTabId: recovery.nextTargetTabId,
      actionReceipt: receipt,
    });
  }
  async _staleSnapshotRecovery(run, toolCall) {
    const refreshed = await this._executePageAction(run.id, 'page_get_state', {
      id: `stale-recovery-${toolCall?.id || Date.now()}`,
      type: 'function',
      function: { name: 'page_get_state', arguments: '{}' },
    });
    const snapshot = refreshed?.result?.snapshot || null;
    return blocked(
      'PAGE_STATE_STALE',
      snapshot
        ? 'The action was not delivered. A fresh page snapshot is included below; use its snapshotId and indices.'
        : 'The snapshot is stale and reinspection failed. Call page_get_state before acting.',
      { ...(snapshot ? { snapshot } : {}), actionReceipt: notDelivered('stale_snapshot') }
    );
  }
  resolvePageActionDecision(runId, confirmationId, approved, approveAll = false) {
    const run = this.activeRuns.get(runId);
    const pending = run?.pageActions?.pendingConfirmation;
    if (!pending || pending.id !== confirmationId) return false;
    const isApproved = approved === true;
    const sessionApproved =
      isApproved &&
      approveAll === true &&
      !isSensitiveOrigin(pending.siteOrigin) &&
      !isSensitiveOrigin(pending.documentOrigin);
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
