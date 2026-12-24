/**
 * @fileoverview Act policy gating, confirmation, site/private-destination blocks, and recovery results.
 * @module ActPolicyGate
 */
// prettier-ignore
import { evaluatePageActionPolicy, isPageActionReadOnly, isPrivateDestinationBlocked } from '../utils/pageActionPolicy.js';
// prettier-ignore
import { getPageActionSiteOrigin, isPageActionSensitiveOrigin } from '../utils/pageActionSitePolicies.js';
// prettier-ignore
import { actBlocked, actOk, actTargetLabel, notDeliveredReceipt, requestPageActionConfirmation, unverifiedReceipt } from './ActActionSupport.js';
// prettier-ignore
export class ActPolicyGateMethods {
  _actConfirmationDeps() {
    return {
      assertActive: (run) => this._assertPageActionRunActive(run),
      emitEvent: (runId, event) => this._emitEvent(runId, event),
      extendDeadline: (run) => this._extendDeadlineForApprovalWait(run),
    };
  }
  _requestPageActionConfirmation(run, actionName, args, target, policy) {
    return requestPageActionConfirmation(this._actConfirmationDeps(), run, actionName, args, target, policy);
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
      return actBlocked('PAGE_ACTION_NO_CONTENT_SCRIPT', this._pageActionConnectionErrorMessage());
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
  _pageActionDocumentChangedResult(run, actionName) {
    const message = this._pageActionNavigationRecoveryMessage();
    this._emitEvent(run.id, {
      type: 'page_action_warning',
      code: 'PAGE_ACTION_PAGE_CHANGED',
      action: actionName,
      message,
    });
    return actOk({
      pageChanged: true,
      actionReceipt: notDeliveredReceipt('page_changed_before_action'),
      notice: `${message} Call page_get_state before the next action.`,
    });
  }
  _buildEvalDryRunResult(actionName, args, target, policy) {
    const sensitive = Boolean(target?.sensitive);
    const intendedArgs = { ...args };
    if (sensitive && intendedArgs.text !== undefined) {
      intendedArgs.text = '[REDACTED_SENSITIVE_CONTROL]';
    }
    return actOk({
      dryRun: true,
      message: 'Evaluation dry-run intercepted this state-changing action before delivery. No page change occurred; do not retry the action or say it was performed.',
      intendedAction: {
        name: actionName,
        args: intendedArgs,
        target: {
          index: args.index,
          tag: target?.tag,
          role: target?.role,
          label: actTargetLabel(target) || target?.tag,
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
    return actBlocked(
      'PAGE_ACTION_PRIVATE_DESTINATION',
      'Act stopped: the page tried to reach a private or local address. A public page may only reach public http(s) destinations; start a new run on the intended page.',
      { handled: true }
    );
  }
  async _blockPageActionPrivateDestination(run, { actionName = '', toolCall = null, actionHash = '', receipt = null } = {}) {
    const pa = run.pageActions;
    const newlyBlocked = !pa.privateDestinationBlocked;
    const effectiveReceipt = receipt || unverifiedReceipt('private_destination_blocked');
    Object.assign(pa, {
      siteBlocked: true,
      privateDestinationBlocked: true,
      lastBlockReason: 'site_blocked',
      snapshot: null,
      navigationPending: false,
    });
    if (newlyBlocked) {
      this._emitEvent(run.id, {
        type: 'page_action_warning',
        code: 'PAGE_ACTION_PRIVATE_DESTINATION',
        message: this._privateDestinationBlockedResult().result.message,
      });
    }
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
      await this._settlePageActionCheckpoint(run, actionName, toolCall, actionHash, effectiveReceipt);
    }
    return this._privateDestinationBlockedResult();
  }
  _blockPageActionSite(run) {
    const pa = run.pageActions;
    const newlyBlocked = !pa.siteBlocked;
    Object.assign(pa, {
      siteBlocked: true,
      privateDestinationBlocked: false,
      lastBlockReason: 'site_blocked',
      snapshot: null,
      navigationPending: false,
    });
    const message = 'Act stopped on a blocked site. Review site policies in Options and start a new run.';
    if (newlyBlocked) {
      this._emitEvent(run.id, {
        type: 'page_action_warning',
        code: 'PAGE_ACTION_SITE_BLOCKED',
        message,
      });
    }
    return actBlocked('PAGE_ACTION_SITE_BLOCKED', message, { handled: true });
  }
  async _pageActionSiteGate(run, tabId, destination = '') {
    const pa = run.pageActions;
    if (pa.siteBlocked) {
      if (pa.privateDestinationBlocked) return this._privateDestinationBlockedResult();
      return actBlocked('PAGE_ACTION_SITE_BLOCKED', 'This run stopped on a blocked site. Review site policies in Options.');
    }
    if (!Object.keys(pa.sitePolicies || {}).length) return null;
    const current = destination || (this.pageActionDocumentProvider ? (await this.pageActionDocumentProvider(tabId))?.url : pa.snapshot?.url || pa.documentUrl);
    const origin = getPageActionSiteOrigin(current);
    if (!origin) {
      return actBlocked('PAGE_ACTION_UNAVAILABLE', 'The target site could not be verified before Act inspection.');
    }
    const policy = evaluatePageActionPolicy({
      actionName: 'page_get_state',
      origin,
      sitePolicies: pa.sitePolicies,
    });
    return policy.allowed ? null : this._blockPageActionSite(run);
  }
  async _staleSnapshotRecovery(run, toolCall) {
    const refreshed = await this._executePageAction(run.id, 'page_get_state', {
      id: `stale-recovery-${toolCall?.id || Date.now()}`,
      type: 'function',
      function: { name: 'page_get_state', arguments: '{}' },
    });
    const snapshot = refreshed?.result?.snapshot || null;
    return actBlocked(
      'PAGE_STATE_STALE',
      snapshot
        ? 'The requested action was not delivered. A fresh page snapshot is included below; use its snapshotId and current indices for the next action.'
        : 'The page snapshot is stale and automatic reinspection did not succeed. Call page_get_state before acting.',
      {
        ...(snapshot ? { snapshot } : {}),
        actionReceipt: notDeliveredReceipt('stale_snapshot'),
      }
    );
  }
  resolvePageActionDecision(runId, confirmationId, approved, approveAll = false) {
    const run = this.activeRuns.get(runId);
    const pending = run?.pageActions?.pendingConfirmation;
    if (!pending || pending.id !== confirmationId) return false;
    const isApproved = approved === true;
    const sessionApproved = isApproved && approveAll === true && !isPageActionSensitiveOrigin(pending.siteOrigin) && !isPageActionSensitiveOrigin(pending.documentOrigin);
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
