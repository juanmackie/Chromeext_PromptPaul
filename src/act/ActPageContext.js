/**
 * @fileoverview Run-local Act page/session context and target resolution helpers.
 * @module ActPageContext
 */
import {
  isPageActionName,
  isPageActionReadOnly,
  isPageTabActionName,
} from '../utils/pageActionPolicy.js';
import { normalizePageActionHttpUrl, sanitizePageActionUrl } from '../utils/pageDom.js';
import { recordDevDiagnostic } from '../utils/devDiagnostics.js';
import { recordPlannerEvidence } from './ActPlanner.js';
import { recordActOutcomeResult } from './ActOutcome.js';
import { actBlocked, notDeliveredReceipt } from './ActActionSupport.js';
const TAB_FAILURE_CODES = new Set(
  'PAGE_ACTION_NO_CONTENT_SCRIPT PAGE_ACTION_MESSAGE_FAILED PAGE_ACTION_TIMEOUT PAGE_ACTION_NAVIGATION_FAILED PAGE_ACTION_NAVIGATION_TIMEOUT PAGE_ACTION_TAB_UNAVAILABLE PAGE_ACTION_INJECTION_FAILED'.split(
    ' '
  )
);
const NAV_ACTIONS = new Set('page_open_tab page_open_link page_switch_tab page_go_back'.split(' '));
export class ActPageContextMethods {
  _isPageActionTabFailure(error) {
    return TAB_FAILURE_CODES.has(String(error?.code || ''));
  }
  _assertPageActionRunActive(run) {
    if (run.abortController.signal.aborted || !this.activeRuns.has(run.id))
      throw new DOMException('The run was aborted.', 'AbortError');
  }
  _currentPageActionTabId(run) {
    const target = Number(run?.pageActions?.targetTabId || 0);
    if (target > 0) return target;
    return run?.pageActions?.errand === true ? null : Number(run?.sourceTabId || 0) || null;
  }
  _isPageActionMutation(actionName) {
    if (isPageActionName(actionName)) return !isPageActionReadOnly(actionName);
    return isPageTabActionName(actionName) && actionName !== 'page_list_tabs';
  }
  _needsFreshPageInspection(run) {
    const pa = run?.pageActions;
    if (!pa) return false;
    if (pa.recoveryCheckpoint) return true;
    if (
      pa.lastActionReceipt?.evidence?.settleSkipped === true &&
      pa.reverifiedAfterUnverified !== true
    )
      // Hidden-fast settling did not observe quiet, even when the synchronous DOM change
      // verified delivery; async effects can still make the returned snapshot stale.
      return true;
    return (
      ['delivered_unverified', 'in_flight'].includes(pa.lastActionReceipt?.disposition) &&
      pa.reverifiedAfterUnverified !== true &&
      pa.freshActionSnapshotAfterUnverified !== true
    );
  }
  _pageActionInspectionRequiredResult() {
    const actionReceipt = notDeliveredReceipt('inspection_required');
    return actBlocked('PAGE_ACTION_INSPECTION_REQUIRED', 'Inspect page first.', { actionReceipt });
  }
  _recordPlannerActionResult(run, actionName, outcome) {
    const result = outcome?.result;
    const kind = result?.actionReceipt?.evidence?.kind;
    recordPlannerEvidence(
      run?.pageActions?.planner,
      actionName,
      kind === 'loop_blocked' || kind === 'no_progress_blocked'
        ? { ...result, snapshot: undefined }
        : result
    );
    recordActOutcomeResult(run?.pageActions, result);
  }
  _resetPageActionObservation(pa, overrides = {}) {
    Object.assign(pa, {
      documentUrl: null,
      snapshot: null,
      elementIndex: new Map(),
      elementIndexDocumentUrl: null,
      lastActionHash: '',
      lastActionReceipt: null,
      reverifiedAfterUnverified: false,
      freshActionSnapshotAfterUnverified: false,
      ...overrides,
    });
  }
  _quarantinePageActionTab(run, error, failedTabId = null) {
    const pa = run.pageActions;
    const tabId = Number(failedTabId || this._currentPageActionTabId(run) || 0);
    if (!pa.unavailableTabs) pa.unavailableTabs = new Set();
    if (tabId) pa.unavailableTabs.add(tabId);
    let recovery = { tabId, nextTargetTabId: null, available: false };
    try {
      recovery =
        this.pageActionTabFailureHandler?.(run.id, tabId, {
          code: error?.code,
          message: error?.message,
        }) || recovery;
    } catch (_) {
      /* tab registry failure */
    }
    recordDevDiagnostic('page_action_tab_quarantined', { runId: run.id, tabId, error, recovery });
    this._resetPageActionObservation(pa);
    if (recovery.nextTargetTabId) pa.targetTabId = recovery.nextTargetTabId;
    else if (pa.errand === true) pa.targetTabId = null;
    else pa.targetTabId = tabId === run.sourceTabId ? tabId : null;
    return recovery;
  }
  _pageActionBudgetBucket(actionName, target, policy = {}) {
    if (isPageActionReadOnly(actionName) || actionName === 'page_list_tabs') return 'observation';
    return NAV_ACTIONS.has(actionName) ||
      policy.navigation === true ||
      (actionName === 'page_click' && target?.href)
      ? 'navigation'
      : 'mutation';
  }
  _pageActionConnectionErrorMessage() {
    return 'The page stopped responding (content script disconnected). Reload the tab and try again.';
  }
  _pageActionNavigationRecoveryMessage() {
    return 'The page changed during this run; the previous snapshot was discarded.';
  }
  async _readPageActionTabUrl(tabId) {
    if (!this.pageActionDocumentProvider || !tabId) return '';
    try {
      return normalizePageActionHttpUrl((await this.pageActionDocumentProvider(tabId))?.url || '');
    } catch (_) {
      return '';
    }
  }
  async _checkPageActionDocument(run) {
    if (!this.pageActionDocumentProvider || !run.pageActions?.documentUrl)
      return { changed: false };
    const url = await this._readPageActionTabUrl(this._currentPageActionTabId(run));
    return url
      ? { changed: url !== run.pageActions.documentUrl, url }
      : { changed: false, unavailable: true };
  }
  _adoptPageActionDocument(run, url) {
    const nextUrl = normalizePageActionHttpUrl(url);
    if (!nextUrl) return;
    const pa = run.pageActions;
    this._resetPageActionObservation(pa, {
      documentUrl: nextUrl,
      trustedSourceUrl: nextUrl,
      elementIndexDocumentUrl: nextUrl,
      repeatedActionCount: 0,
      noProgressMutationCount: 0,
      occludedTargetKey: '',
      occludedRepeatCount: 0,
    });
  }
  _mergePageActionElements(run, snapshot) {
    const pa = run?.pageActions;
    if (!pa || !Array.isArray(snapshot?.elements) || snapshot.elements.length === 0) return;
    const documentUrl = sanitizePageActionUrl(snapshot.url || '');
    if (!documentUrl || documentUrl !== pa.elementIndexDocumentUrl) {
      pa.elementIndex = new Map();
      pa.elementIndexDocumentUrl = documentUrl;
    }
    for (const element of snapshot.elements) {
      if (Number.isInteger(element?.index)) pa.elementIndex.set(element.index, element);
    }
  }
  _resolvePageActionElement(run, index) {
    const pa = run?.pageActions;
    if (!pa) return null;
    return (
      pa.elementIndex?.get(index) ||
      pa.snapshot?.elements?.find((element) => element?.index === index) ||
      null
    );
  }
  async _getPageActionSourceUrl(run, tabId) {
    const pa = run.pageActions;
    const stored = normalizePageActionHttpUrl(pa.trustedSourceUrl || '');
    if (stored) return stored;
    const known = normalizePageActionHttpUrl(pa.documentUrl || pa.snapshot?.url || '');
    if (known) return (pa.trustedSourceUrl = known);
    const current = await this._readPageActionTabUrl(tabId);
    if (current) pa.trustedSourceUrl = current;
    return current;
  }
  async _getSettledPageTabUrl(result, fallbackTabId) {
    const fromResult = normalizePageActionHttpUrl(result?.tab?.url || result?.navigationUrl || '');
    if (fromResult) return fromResult;
    return this._readPageActionTabUrl(result?.openedTabId || result?.targetTabId || fallbackTabId);
  }
  async _guardedPageActionSite(run, tabId, destination = '') {
    const block = await this._pageActionSiteGate(run, tabId, destination);
    this._assertPageActionRunActive(run);
    return block;
  }
}
