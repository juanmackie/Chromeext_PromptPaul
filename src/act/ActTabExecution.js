/**
 * @fileoverview Owned-tab Act actions: opening, switching, history, listing, closing, and link navigation.
 * @module ActTabExecution
 */
// prettier-ignore
import { PAGE_ACTION_RISKS, evaluatePageActionPolicy, isPrivateDestinationBlocked, normalizePageTabActionArgs } from '../utils/pageActionPolicy.js';
// prettier-ignore
import { normalizePageActionHttpUrl, normalizePageSnapshot, pageStateHash } from '../utils/pageDom.js';
// prettier-ignore
import { getPageActionSiteOrigin, isPageActionSensitiveOrigin } from '../utils/pageActionSitePolicies.js';
// prettier-ignore
import { actBlocked, actOk, actTargetLabel, consumePageActionBudget, emitActState, notDeliveredReceipt } from './ActActionSupport.js';
const NEW_DOC_ACTIONS = new Set(['page_open_tab', 'page_switch_tab', 'page_go_back']);
// prettier-ignore
const defaultTabEvidence = (actionName, result) => actionName === 'page_open_tab' ? (result.reused ? 'owned_tab_reused' : 'owned_tab_ready') : actionName === 'page_switch_tab' ? 'owned_tab_selected' : actionName === 'page_go_back' ? 'owned_tab_back_navigation' : 'owned_tab_closed';
// prettier-ignore
export class ActTabExecutionMethods {
  async _executePageTabAction(runId, actionName, toolCall) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled || !this.pageTabExecutor) {
      return actBlocked('MULTI_TAB_ACTIONS_DISABLED', 'Multi-tab page actions are disabled for this run.');
    }
    const pa = run.pageActions;
    const emit = this._emitEvent.bind(this);
    pa.currentActivityAction = actionName;
    pa.currentActionTitle = null;
    const normalized = normalizePageTabActionArgs(actionName, this._parseToolArguments(toolCall.function.arguments));
    if (!normalized.valid) return actBlocked('PAGE_TAB_INVALID', normalized.error);
    const args = normalized.value;
    const tabId = this._currentPageActionTabId(run);
    // prettier-ignore
    const siteBlock = (await this._pageActionSiteGate(run, tabId)) || (actionName === 'page_open_tab' ? await this._pageActionSiteGate(run, tabId, args.url) : null);
    this._assertPageActionRunActive(run);
    if (siteBlock) return siteBlock;
    const sourceUrl = await this._getPageActionSourceUrl(run, tabId);
    const liveTabUrl = await this._getLivePageActionTabUrl(tabId);
    if (liveTabUrl && isPrivateDestinationBlocked(liveTabUrl, sourceUrl)) {
      return this._blockPageActionPrivateDestination(run);
    }
    if (actionName === 'page_open_tab') {
      const openBlock = await this._checkExternalTabOpen(run, args, sourceUrl);
      if (openBlock) return openBlock;
    }
    if (actionName === 'page_open_link') {
      return this._executePageOpenLink(run, runId, actionName, toolCall, args, sourceUrl);
    }
    if (actionName === 'page_open_tab') {
      try {
        pa.allowedOrigins.add(new URL(args.url).origin);
      } catch (_) {
        return actBlocked('PAGE_TAB_INVALID', 'A valid destination URL is required.');
      }
    }
    // prettier-ignore
    const closeSensitive = [pa.trustedSourceUrl || '', pa.documentUrl || '', pa.snapshot?.url || ''].some((url) => isPageActionSensitiveOrigin(url));
    if (actionName === 'page_close_tab' && (closeSensitive || (pa.strictMode === true && !pa.sessionApproval))) {
      // prettier-ignore
      const approved = await this._requestPageActionConfirmation(run, actionName, args, { label: `tab ${args.tabId}`, tag: 'tab' },
        { risk: 'medium', requiresConfirmation: true, reason: 'Closing a tab is a reversible browser action limited to tabs owned by this run.' });
      if (!approved) return actBlocked('PAGE_TAB_CLOSE_DENIED', 'The user denied closing the tab.');
    }
    // prettier-ignore
    const budget = consumePageActionBudget(run, this._pageActionBudgetBucket(actionName, null, {}), actionName, emit);
    if (!budget.ok) return budget;
    const actionHash = pageStateHash(JSON.stringify({ actionName, args }));
    await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
    this._assertPageActionRunActive(run);
    emitActState(run, emit, 'running', actionName);
    const tabSourceUrl = await this._getPageActionSourceUrl(run, this._currentPageActionTabId(run));
    let settledUrl = '';
    try {
      // prettier-ignore
      const result = await this.pageTabExecutor(runId, actionName, args, { signal: run.abortController.signal });
      const isNewDoc = NEW_DOC_ACTIONS.has(actionName);
      if (isNewDoc) {
        // prettier-ignore
        const settledTabUrl = await this._getSettledPageTabUrl(result, result?.openedTabId || result?.targetTabId || args.tabId || this._currentPageActionTabId(run));
        if ((settledTabUrl && isPrivateDestinationBlocked(settledTabUrl, tabSourceUrl)) || (!settledTabUrl && result?.ready !== false)) {
          return this._blockPageActionPrivateDestination(run, { actionName, toolCall, actionHash });
        }
        settledUrl = settledTabUrl;
      }
      if (actionName === 'page_list_tabs' && Array.isArray(result?.tabs)) {
        result.tabs = result.tabs.filter((tab) => {
          const tabUrl = normalizePageActionHttpUrl(tab?.url || '');
          return Boolean(tabUrl) && !isPrivateDestinationBlocked(tabUrl, tabSourceUrl);
        });
      }
      if (isNewDoc) {
        // prettier-ignore
        const landedBlock = await this._pageActionSiteGate(run, result?.openedTabId || result?.targetTabId || args.tabId || this._currentPageActionTabId(run));
        if (landedBlock) return landedBlock;
      }
      if (result && !result.actionReceipt) {
        // prettier-ignore
        result.actionReceipt = { disposition: result.ready === false ? 'not_delivered' : 'delivered_verified', evidence: { kind: defaultTabEvidence(actionName, result) } };
      }
      if (isNewDoc && result?.ready === false) {
        // prettier-ignore
        const readyFailure = await this._handleTabReadyFailure(run, actionName, toolCall, actionHash, result, args);
        if (readyFailure) return readyFailure;
      }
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
      // prettier-ignore
      await this._settlePageActionCheckpoint(run, actionName, toolCall, actionHash, result?.actionReceipt);
      if (actionName === 'page_open_tab' && result?.actionReceipt?.disposition === 'delivered_verified') {
        pa.repeatedQueryCounts?.clear?.();
        pa.unopenedSearchCount = 0;
      }
      emitActState(run, emit, 'complete', actionName);
      return actOk(result);
    } catch (error) {
      // prettier-ignore
      return this._handleTabActionFailure(run, actionName, toolCall, actionHash, error, 'The tab action failed.');
    } finally {
      this._clearPageActionInFlight(run, actionName, toolCall);
    }
  }
  async _checkExternalTabOpen(run, args, actionSourceUrl) {
    let destination;
    try {
      destination = new URL(args.url);
    } catch (_) {
      return actBlocked('PAGE_TAB_INVALID', 'A valid destination URL is required.');
    }
    let sourceOrigin = '';
    try {
      sourceOrigin = new URL(actionSourceUrl).origin;
    } catch (_) { /* invalid source origin */ }
    if (isPrivateDestinationBlocked(destination.href, actionSourceUrl)) {
      return actBlocked('PAGE_TAB_PRIVATE_DESTINATION', 'Act cannot open a private or local address from this page. Use a public http(s) URL, or open that page yourself.');
    }
    const objective = String(run.objective || '').toLowerCase();
    const explicitlyRequested = objective.includes(destination.hostname.toLowerCase());
    // prettier-ignore
    const observedLink = [...(run.pageActions.elementIndex?.values?.() || [])].some((element) => { try { const link = new URL(element.href); return link.origin === destination.origin && link.pathname === destination.pathname; } catch (_) { return false; } });
    const needsExternalApproval =
      !explicitlyRequested &&
      !observedLink &&
      (isPageActionSensitiveOrigin(destination.origin) ||
        isPageActionSensitiveOrigin(actionSourceUrl || sourceOrigin) ||
        (run.pageActions.strictMode === true && !run.pageActions.sessionApproval));
    if (!sourceOrigin || destination.origin === sourceOrigin || !needsExternalApproval) return null;
    // prettier-ignore
    const approved = await this._requestPageActionConfirmation(run, 'page_open_tab', args, { href: args.url, label: destination.hostname, tag: 'link' },
      { risk: 'medium', requiresConfirmation: true, reason: 'Opening an unrequested external destination may disclose information in its URL.' });
    return approved ? null : actBlocked('PAGE_ACTION_DENIED', 'The user denied opening this external destination.');
  }
  async _executePageOpenLink(run, runId, actionName, toolCall, args, sourceUrl) {
    const pa = run.pageActions;
    const emit = this._emitEvent.bind(this);
    if (args.snapshotId !== pa.snapshot?.snapshotId) {
      return actBlocked('PAGE_STATE_STALE', 'The page snapshot is stale. Call page_get_state again before opening a link.');
    }
    const target = this._resolvePageActionElement(run, args.index);
    if (!target) {
      return actBlocked('PAGE_STATE_STALE', 'The link is not in the current page snapshot. Call page_get_state again.');
    }
    if (target.elementKey) args.elementKey = target.elementKey;
    const origin = getPageActionSiteOrigin(pa.snapshot?.url || pa.documentUrl);
    // prettier-ignore
    const policy = evaluatePageActionPolicy({ actionName, target, strictMode: pa.strictMode === true, origin, sitePolicies: pa.sitePolicies });
    if (!policy.allowed) {
      return actBlocked('PAGE_ACTION_BLOCKED', policy.reason, { risk: policy.risk });
    }
    if (target.href && isPrivateDestinationBlocked(target.href, sourceUrl)) {
      return actBlocked('PAGE_NAVIGATION_BLOCKED', 'Act cannot open a private or local address from this page.');
    }
    let linkOrigin = '';
    try {
      linkOrigin = new URL(target.href).origin;
    } catch (_) { /* invalid link origin */ }
    if (policy.risk === PAGE_ACTION_RISKS.HIGH || isPageActionSensitiveOrigin(origin)) {
      // prettier-ignore
      const approved = await this._requestPageActionConfirmation(run, actionName, args, target, policy);
      if (!approved) {
        return actBlocked('PAGE_ACTION_DENIED', 'The user denied this page action.', {
          risk: policy.risk,
        });
      }
    }
    // prettier-ignore
    const linkBlock = await this._pageActionSiteGate(run, this._currentPageActionTabId(run), target.href);
    if (linkBlock) return linkBlock;
    if (linkOrigin) pa.allowedOrigins.add(linkOrigin);
    // prettier-ignore
    const budget = consumePageActionBudget(run, this._pageActionBudgetBucket(actionName, target, policy), actionName, emit);
    if (!budget.ok) return budget;
    // prettier-ignore
    const actionHash = pageStateHash(JSON.stringify({ actionName, index: args.index, snapshotId: args.snapshotId, target: actTargetLabel(target) || '', fingerprint: pa.snapshot?.fingerprint || '' }));
    await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
    this._assertPageActionRunActive(run);
    // prettier-ignore
    emitActState(run, emit, 'running', actionName, { target: { label: target.label || target.text || target.tag, risk: policy.risk } });
    try {
      // prettier-ignore
      const resolved = await this.pageActionExecutor(this._currentPageActionTabId(run), actionName, args, { runId, signal: run.abortController.signal });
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
      // prettier-ignore
      const result = await this.pageTabExecutor(runId, background ? 'page_open_tab' : 'page_navigate_tab', background ? { url: rawUrl, background: true } : { url: rawUrl, tabId: targetTabId }, { signal: run.abortController.signal });
      // prettier-ignore
      const landedUrl = await this._getSettledPageTabUrl(result, result?.openedTabId || result?.targetTabId || targetTabId);
      if ((landedUrl && isPrivateDestinationBlocked(landedUrl, sourceUrl)) || (!landedUrl && result?.ready !== false)) {
        return this._blockPageActionPrivateDestination(run, { actionName, toolCall, actionHash });
      }
      // prettier-ignore
      const landedBlock = await this._pageActionSiteGate(run, result?.openedTabId || result?.targetTabId || targetTabId);
      if (landedBlock) return landedBlock;
      const resolvedSnapshot = resolved?.snapshot ? normalizePageSnapshot(resolved.snapshot) : null;
      if (result?.ready === false) {
        // prettier-ignore
        const failure = new Error(result?.tabError?.message || (background ? 'The new tab is not ready for page actions.' : 'The current tab is not ready for page actions.'));
        failure.code = result?.tabError?.code || 'PAGE_ACTION_TAB_UNAVAILABLE';
        const recovery = this._quarantinePageActionTab(run, failure, result.openedTabId);
        const actionReceipt = notDeliveredReceipt('tab_unavailable');
        await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
        // prettier-ignore
        return actBlocked('PAGE_TAB_UNAVAILABLE', background ? 'The new tab did not become ready; it was skipped and the run can continue.' : 'The current tab did not become ready; the run can continue with partial progress.',
          { code: failure.code, handled: true, scope: 'tab', tabId: result.openedTabId || null, nextTargetTabId: recovery.nextTargetTabId, actionReceipt });
      }
      if (args.background === true) {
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
        // prettier-ignore
        result.actionReceipt = { disposition: 'delivered_verified', evidence: { kind: background ? 'owned_tab_link_opened' : 'current_tab_link_navigated' } };
      }
      // prettier-ignore
      await this._settlePageActionCheckpoint(run, actionName, toolCall, actionHash, result.actionReceipt);
      if (result.actionReceipt?.disposition === 'delivered_verified') {
        pa.repeatedQueryCounts?.clear?.();
        pa.unopenedSearchCount = 0;
      }
      emitActState(run, emit, 'complete', actionName, { receipt: result.actionReceipt || null });
      return actOk(result);
    } catch (error) {
      // prettier-ignore
      return this._handleTabActionFailure(run, actionName, toolCall, actionHash, error, 'The link could not be opened.');
    } finally {
      this._clearPageActionInFlight(run, actionName, toolCall);
    }
  }
  async _handleTabReadyFailure(run, actionName, toolCall, actionHash, result, args) {
    const isOpen = actionName === 'page_open_tab';
    // prettier-ignore
    const failure = new Error(result?.tabError?.message || (isOpen ? 'The new tab is not ready for page actions.' : 'The selected tab is not ready for page actions.'));
    failure.code = result?.tabError?.code || 'PAGE_ACTION_TAB_UNAVAILABLE';
    // prettier-ignore
    const recovery = this._quarantinePageActionTab(run, failure, isOpen ? result.openedTabId : args.tabId);
    const actionReceipt = notDeliveredReceipt('tab_unavailable');
    await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
    // prettier-ignore
    return actBlocked('PAGE_TAB_UNAVAILABLE', isOpen ? 'The new tab did not become ready; it was skipped and the run can continue.' : 'The selected tab did not become ready; the run stayed on a healthy tab.',
      { code: failure.code, handled: true, scope: 'tab', tabId: isOpen ? result.openedTabId || null : args.tabId, nextTargetTabId: recovery.nextTargetTabId, actionReceipt });
  }
  async _handleTabActionFailure(run, actionName, toolCall, actionHash, error, fallbackMessage) {
    const emit = this._emitEvent.bind(this);
    emitActState(run, emit, 'error', actionName, { error: error.message || fallbackMessage });
    if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
      return this._blockPageActionPrivateDestination(run, { actionName, toolCall, actionHash });
    }
    if (this._isPageActionTabFailure(error)) {
      const recovery = this._quarantinePageActionTab(run, error);
      const actionReceipt = notDeliveredReceipt('tab_unavailable');
      await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
      // prettier-ignore
      return actBlocked('PAGE_TAB_UNAVAILABLE', this._pageActionConnectionErrorMessage(), { code: error.code, handled: true, scope: 'tab', tabId: recovery.tabId, nextTargetTabId: recovery.nextTargetTabId, actionReceipt });
    }
    // prettier-ignore
    const actionReceipt = notDeliveredReceipt('tab_action_failed', { code: error.code || 'PAGE_TAB_FAILED' });
    await this._settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt);
    return actBlocked(error.code || 'PAGE_TAB_FAILED', error.message, { actionReceipt });
  }
}
