/**
 * @fileoverview Owned-tab Act actions: opening, switching, history, listing, closing, and link navigation.
 * @module ActTabExecution
 */
import {
  PAGE_ACTION_RISKS as RISKS,
  evaluatePageActionPolicy as evaluatePolicy,
  isPrivateDestinationBlocked as isPrivateDestination,
  normalizePageTabActionArgs as normalizeTabArgs,
} from '../utils/pageActionPolicy.js';
import {
  normalizePageActionHttpUrl as normalizeHttpUrl,
  normalizePageSnapshot as normalizeSnapshot,
  pageStateHash as stateHash,
} from '../utils/pageDom.js';
import {
  getPageActionSiteOrigin as siteOriginOf,
  isPageActionSensitiveOrigin as isSensitiveOrigin,
} from '../utils/pageActionSitePolicies.js';
import {
  actBlocked as blocked,
  actOk as ok,
  actTargetLabel as targetLabel,
  consumePageActionBudget as consumeBudget,
  emitActState as emitState,
  notDeliveredReceipt as notDelivered,
  pageActionHighRiskApprovalKey as highRiskApprovalKey,
} from './ActActionSupport.js';
const NEW_DOC_ACTIONS = new Set(['page_open_tab', 'page_switch_tab', 'page_go_back']);
const TAB_EVIDENCE = {
  page_switch_tab: 'owned_tab_selected',
  page_go_back: 'owned_tab_back_navigation',
  page_close_tab: 'owned_tab_closed',
  page_list_tabs: 'owned_tabs_listed',
};
const defaultTabEvidence = (actionName, result) =>
  actionName === 'page_open_tab'
    ? result.reused
      ? 'owned_tab_reused'
      : 'owned_tab_ready'
    : TAB_EVIDENCE[actionName] || null;
export class ActTabExecutionMethods {
  async _executePageTabAction(runId, actionName, toolCall) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled || !this.pageTabExecutor)
      return blocked('MULTI_TAB_ACTIONS_DISABLED', 'Multi-tab actions are disabled for this run.');
    const pa = run.pageActions;
    const emit = this._emitEvent.bind(this);
    const signal = run.abortController.signal;
    pa.currentActivityAction = actionName;
    pa.currentActionTitle = null;
    const normalized = normalizeTabArgs(
      actionName,
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalized.valid) return blocked('PAGE_TAB_INVALID', normalized.error);
    const args = normalized.value;
    const tabId = this._currentPageActionTabId(run);
    const siteBlock =
      (await this._guardedPageActionSite(run, tabId)) ||
      (actionName === 'page_open_tab'
        ? await this._guardedPageActionSite(run, tabId, args.url)
        : null);
    if (siteBlock) return siteBlock;
    const sourceUrl = await this._getPageActionSourceUrl(run, tabId);
    const liveTabUrl = await this._readPageActionTabUrl(tabId);
    if (liveTabUrl && isPrivateDestination(liveTabUrl, sourceUrl))
      return this._blockPageActionPrivateDestination(run);
    if (actionName === 'page_open_tab') {
      const openBlock = await this._checkExternalTabOpen(run, args, sourceUrl);
      if (openBlock) return openBlock;
    }
    if (actionName === 'page_open_link')
      return this._executePageOpenLink(run, runId, actionName, toolCall, args, sourceUrl);
    const strictTabConfirmation = pa.strictMode === true && !pa.sessionApproval;
    const closeSensitive = [pa.trustedSourceUrl, pa.documentUrl, pa.snapshot?.url].some((url) =>
      isSensitiveOrigin(url || '')
    );
    if (actionName === 'page_close_tab' && (closeSensitive || strictTabConfirmation)) {
      const approved = await this._requestPageActionConfirmation(
        run,
        actionName,
        args,
        { label: `tab ${args.tabId}`, tag: 'tab' },
        {
          risk: 'medium',
          requiresConfirmation: true,
          reason: 'Closing a tab is reversible and limited to owned tabs.',
        }
      );
      if (!approved) return blocked('PAGE_TAB_CLOSE_DENIED', 'The user denied closing the tab.');
    }
    const budget = consumeBudget(
      run,
      this._pageActionBudgetBucket(actionName, null, {}),
      actionName,
      emit
    );
    if (!budget.ok) return budget;
    const actionHash = stateHash(JSON.stringify({ actionName, args }));
    await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
    this._assertPageActionRunActive(run);
    emitState(run, emit, 'running', actionName);
    let settledUrl = '';
    try {
      const result = await this.pageTabExecutor(runId, actionName, args, { signal });
      const isNewDoc = NEW_DOC_ACTIONS.has(actionName);
      const resultTabId =
        result?.openedTabId ||
        result?.targetTabId ||
        args.tabId ||
        this._currentPageActionTabId(run);
      if (isNewDoc) {
        const settledTabUrl = await this._getSettledPageTabUrl(result, resultTabId);
        if (
          (settledTabUrl && isPrivateDestination(settledTabUrl, sourceUrl)) ||
          (!settledTabUrl && result?.ready !== false)
        )
          return this._blockPageActionPrivateDestination(run, { actionName, toolCall, actionHash });
        settledUrl = settledTabUrl;
      }
      if (actionName === 'page_list_tabs' && Array.isArray(result?.tabs)) {
        result.tabs = result.tabs.filter((tab) => {
          const tabUrl = normalizeHttpUrl(tab?.url || '');
          return Boolean(tabUrl) && !isPrivateDestination(tabUrl, sourceUrl);
        });
      }
      if (isNewDoc) {
        const landedBlock = await this._pageActionSiteGate(run, resultTabId);
        if (landedBlock) return landedBlock;
      }
      if (result && !result.actionReceipt) {
        const evidenceKind = defaultTabEvidence(actionName, result);
        if (evidenceKind) {
          result.actionReceipt = {
            disposition: result.ready === false ? 'not_delivered' : 'delivered_verified',
            evidence: { kind: evidenceKind },
          };
        }
      }
      if (isNewDoc && result?.ready === false)
        return this._tabReadyFailure(run, actionName, toolCall, actionHash, result, {
          failedTabId: actionName === 'page_open_tab' ? result.openedTabId : args.tabId,
          tabId: actionName === 'page_open_tab' ? result.openedTabId || null : args.tabId,
          fallback:
            actionName === 'page_open_tab'
              ? 'The new tab is not ready.'
              : 'The selected tab is not ready.',
          message:
            actionName === 'page_open_tab'
              ? 'The new tab did not become ready; it was skipped.'
              : 'The selected tab did not become ready; the run stayed on a healthy tab.',
        });
      if (result?.targetTabId && !(actionName === 'page_open_tab' && args.background === true)) {
        pa.targetTabId = result.targetTabId;
        if (isNewDoc) {
          pa.documentUrl = null;
          pa.snapshot = null;
          if (settledUrl) pa.trustedSourceUrl = settledUrl;
        }
      } else if (actionName === 'page_close_tab' && pa.errand === true) {
        pa.targetTabId = null;
        pa.documentUrl = null;
        pa.snapshot = null;
      }
      await this._settlePageActionCheckpoint(
        run,
        actionName,
        toolCall,
        actionHash,
        result?.actionReceipt
      );
      if (
        actionName === 'page_open_tab' &&
        result?.actionReceipt?.disposition === 'delivered_verified'
      ) {
        pa.repeatedQueryCounts?.clear?.();
        pa.unopenedSearchCount = 0;
      }
      emitState(run, emit, 'complete', actionName);
      return ok(result);
    } catch (error) {
      return this._handleTabActionFailure(
        run,
        actionName,
        toolCall,
        actionHash,
        error,
        'The tab action failed.'
      );
    } finally {
      this._clearPageActionInFlight(run, actionName, toolCall);
    }
  }
  async _checkExternalTabOpen(run, args, actionSourceUrl) {
    let destination;
    try {
      destination = new URL(args.url);
    } catch (_) {
      return blocked('PAGE_TAB_INVALID', 'A valid destination URL is required.');
    }
    let sourceOrigin = '';
    try {
      sourceOrigin = new URL(actionSourceUrl).origin;
    } catch (_) {
      /* invalid source origin */
    }
    if (isPrivateDestination(destination.href, actionSourceUrl)) {
      return blocked(
        'PAGE_TAB_PRIVATE_DESTINATION',
        'Act cannot open a private or local address from this page.'
      );
    }
    const sensitiveContext =
      isSensitiveOrigin(destination.origin) || isSensitiveOrigin(actionSourceUrl || sourceOrigin);
    const strictConfirmation =
      run.pageActions.strictMode === true && !run.pageActions.sessionApproval;
    if (sourceOrigin && destination.origin === sourceOrigin && !sensitiveContext) return null;
    if (!sensitiveContext && !strictConfirmation) return null;
    const approved = await this._requestPageActionConfirmation(
      run,
      'page_open_tab',
      args,
      { href: args.url, label: destination.hostname, tag: 'link' },
      {
        risk: 'medium',
        requiresConfirmation: true,
        reason: sensitiveContext
          ? 'Opening a destination from a sensitive context requires confirmation.'
          : 'Opening a destination requires confirmation in strict mode.',
      }
    );
    return approved ? null : blocked('PAGE_ACTION_DENIED', 'User denied opening that destination.');
  }
  async _executePageOpenLink(run, runId, actionName, toolCall, args, sourceUrl) {
    const pa = run.pageActions;
    const emit = this._emitEvent.bind(this);
    const signal = run.abortController.signal;
    if (args.snapshotId !== pa.snapshot?.snapshotId)
      return this._staleSnapshotRecovery(run, toolCall);
    const target = this._resolvePageActionElement(run, args.index);
    if (!target) return this._staleSnapshotRecovery(run, toolCall);
    if (target.elementKey) args.elementKey = target.elementKey;
    const origin = siteOriginOf(pa.snapshot?.url || pa.documentUrl);
    const policy = evaluatePolicy({
      actionName,
      target,
      strictMode: pa.strictMode === true,
      origin,
      sitePolicies: pa.sitePolicies,
    });
    if (!policy.allowed)
      return blocked('PAGE_ACTION_BLOCKED', policy.reason, { risk: policy.risk });
    if (target.href && isPrivateDestination(target.href, sourceUrl))
      return blocked('PAGE_NAVIGATION_BLOCKED', 'Cannot open a private or local address.');
    let linkOrigin = '';
    try {
      linkOrigin = new URL(target.href).origin;
    } catch (_) {
      /* invalid link origin */
    }
    const sensitiveContext = isSensitiveOrigin(origin) || isSensitiveOrigin(linkOrigin);
    const approvalKey =
      policy.risk === RISKS.HIGH && !sensitiveContext && pa.strictMode !== true
        ? highRiskApprovalKey(actionName, target, origin)
        : '';
    const highRiskGranted = Boolean(approvalKey) && pa.highRiskApprovals?.has(approvalKey) === true;
    const requiresConfirmation = highRiskGranted
      ? false
      : policy.risk === RISKS.HIGH ||
        sensitiveContext ||
        (policy.requiresConfirmation && !pa.sessionApproval);
    if (requiresConfirmation) {
      if (!(await this._requestPageActionConfirmation(run, actionName, args, target, policy)))
        return blocked('PAGE_ACTION_DENIED', 'The user denied this page action.', {
          risk: policy.risk,
        });
    }
    const linkBlock = await this._pageActionSiteGate(
      run,
      this._currentPageActionTabId(run),
      target.href
    );
    if (linkBlock) return linkBlock;
    const budget = consumeBudget(
      run,
      this._pageActionBudgetBucket(actionName, target, policy),
      actionName,
      emit
    );
    if (!budget.ok) return budget;
    const actionHash = stateHash(
      [
        actionName,
        args.index,
        args.snapshotId,
        targetLabel(target) || '',
        pa.snapshot?.fingerprint || '',
      ].join('\u0000')
    );
    await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
    this._assertPageActionRunActive(run);
    emitState(run, emit, 'running', actionName, {
      target: { label: target.label || target.text || target.tag, risk: policy.risk },
    });
    try {
      const targetTabId = this._currentPageActionTabId(run);
      const resolved = await this.pageActionExecutor(targetTabId, actionName, args, {
        runId,
        signal,
      });
      let rawUrl;
      try {
        const parsed = new URL(String(resolved?.linkUrl || ''));
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('unsafe scheme');
        rawUrl = parsed.href;
      } catch (_) {
        const error = new Error('Selected link has no safe HTTP(S) destination.');
        error.code = 'PAGE_NAVIGATION_BLOCKED';
        throw error;
      }
      if (isPrivateDestination(rawUrl, sourceUrl)) {
        const error = new Error('Cannot open a private or local address.');
        error.code = 'PAGE_NAVIGATION_BLOCKED';
        throw error;
      }
      const background = args.background === true;
      const result = await this.pageTabExecutor(
        runId,
        background ? 'page_open_tab' : 'page_navigate_tab',
        background ? { url: rawUrl, background: true } : { url: rawUrl, tabId: targetTabId },
        { signal }
      );
      const landedUrl = await this._getSettledPageTabUrl(
        result,
        result?.openedTabId || result?.targetTabId || targetTabId
      );
      if (
        (landedUrl && isPrivateDestination(landedUrl, sourceUrl)) ||
        (!landedUrl && result?.ready !== false)
      )
        return this._blockPageActionPrivateDestination(run, { actionName, toolCall, actionHash });
      const landedBlock = await this._pageActionSiteGate(
        run,
        result?.openedTabId || result?.targetTabId || targetTabId
      );
      if (landedBlock) return landedBlock;
      const resolvedSnapshot = resolved?.snapshot ? normalizeSnapshot(resolved.snapshot) : null;
      if (result?.ready === false) {
        return this._tabReadyFailure(run, actionName, toolCall, actionHash, result, {
          failedTabId: result.openedTabId,
          tabId: result.openedTabId || null,
          fallback: background ? 'The new tab is not ready.' : 'The current tab is not ready.',
          message: background
            ? 'The new tab did not become ready; it was skipped.'
            : 'The current tab did not become ready; continuing with partial progress.',
        });
      }
      if (background) {
        if (resolvedSnapshot) {
          pa.snapshot = resolvedSnapshot;
          pa.documentUrl = resolvedSnapshot.url || pa.documentUrl;
        }
      } else if (result?.targetTabId) {
        pa.targetTabId = result.targetTabId;
        pa.documentUrl = null;
        pa.snapshot = null;
        if (landedUrl) pa.trustedSourceUrl = landedUrl;
      }
      if (resolved?.actionReceipt && typeof resolved.actionReceipt === 'object') {
        result.actionReceipt = resolved.actionReceipt;
      } else if (!result.actionReceipt) {
        result.actionReceipt = {
          disposition: 'delivered_verified',
          evidence: { kind: background ? 'owned_tab_link_opened' : 'current_tab_link_navigated' },
        };
      }
      await this._settlePageActionCheckpoint(
        run,
        actionName,
        toolCall,
        actionHash,
        result.actionReceipt
      );
      if (result.actionReceipt?.disposition === 'delivered_verified') {
        pa.repeatedQueryCounts?.clear?.();
        pa.unopenedSearchCount = 0;
      }
      emitState(run, emit, 'complete', actionName, { receipt: result.actionReceipt || null });
      return ok(result);
    } catch (error) {
      return this._handleTabActionFailure(
        run,
        actionName,
        toolCall,
        actionHash,
        error,
        'The link could not be opened.'
      );
    } finally {
      this._clearPageActionInFlight(run, actionName, toolCall);
    }
  }
  async _tabReadyFailure(run, actionName, toolCall, actionHash, result, opts) {
    const failure = new Error(result?.tabError?.message || opts.fallback);
    failure.code = result?.tabError?.code || 'PAGE_ACTION_TAB_UNAVAILABLE';
    return this._pageTabUnavailableResult(
      run,
      actionName,
      toolCall,
      actionHash,
      failure,
      opts.message,
      { failedTabId: opts.failedTabId, tabId: opts.tabId, settle: true }
    );
  }
  async _handleTabActionFailure(run, actionName, toolCall, actionHash, error, fallbackMessage) {
    const emit = this._emitEvent.bind(this);
    emitState(run, emit, 'error', actionName, { error: error.message || fallbackMessage });
    if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION')
      return this._blockPageActionPrivateDestination(run, { actionName, toolCall, actionHash });
    if (error?.code === 'PAGE_STATE_STALE') {
      await this._settleTabFailure(
        run,
        actionName,
        toolCall,
        actionHash,
        notDelivered('stale_snapshot')
      );
      return this._staleSnapshotRecovery(run, toolCall);
    }
    if (this._isPageActionTabFailure(error)) {
      return this._pageTabUnavailableResult(
        run,
        actionName,
        toolCall,
        actionHash,
        error,
        this._pageActionConnectionErrorMessage(),
        { settle: true }
      );
    }
    const actionReceipt = notDelivered('tab_action_failed', {
      code: error.code || 'PAGE_TAB_FAILED',
    });
    await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
    return blocked(error.code || 'PAGE_TAB_FAILED', error.message, { actionReceipt });
  }
}
