/**
 * @fileoverview Run-local Act page/session context and target resolution helpers.
 * @module ActPageContext
 */
// prettier-ignore
import { isPageActionName, isPageActionReadOnly, isPageTabActionName } from '../utils/pageActionPolicy.js';
import { normalizePageActionHttpUrl, sanitizePageActionUrl } from '../utils/pageDom.js';
import { recordDevDiagnostic } from '../utils/devDiagnostics.js';
import { recordPlannerEvidence } from './ActPlanner.js';
import { recordActOutcomeResult } from './ActOutcome.js';
import { actBlocked, notDeliveredReceipt } from './ActActionSupport.js';
const TAB_FAILURE_CODES = new Set([
  'PAGE_ACTION_NO_CONTENT_SCRIPT',
  'PAGE_ACTION_MESSAGE_FAILED',
  'PAGE_ACTION_TIMEOUT',
  'PAGE_ACTION_NAVIGATION_FAILED',
  'PAGE_ACTION_NAVIGATION_TIMEOUT',
  'PAGE_ACTION_TAB_UNAVAILABLE',
  'PAGE_ACTION_INJECTION_FAILED',
]);
const NAV_ACTIONS = new Set(['page_open_tab', 'page_open_link', 'page_switch_tab', 'page_go_back']);
// prettier-ignore
export class ActPageContextMethods {
  _isPageActionTabFailure(error) {
    return Boolean(error && TAB_FAILURE_CODES.has(String(error.code || '')));
  }
  _assertPageActionRunActive(run) {
    if (run.abortController.signal.aborted || !this.activeRuns.has(run.id)) throw new DOMException('The run was aborted.', 'AbortError');
  }
  _currentPageActionTabId(run) {
    const target = Number(run?.pageActions?.targetTabId || 0);
    if (target > 0) return target;
    if (run?.pageActions?.errand === true) return null;
    return Number(run?.sourceTabId || 0) || null;
  }
  _isPageActionMutation(actionName) {
    if (isPageActionName(actionName)) return !isPageActionReadOnly(actionName);
    return isPageTabActionName(actionName) && actionName !== 'page_list_tabs';
  }
  _needsFreshPageInspection(run) {
    const pa = run?.pageActions;
    if (!pa) return false;
    if (pa.recoveryCheckpoint) return true;
    return (
      ['delivered_unverified', 'in_flight'].includes(pa.lastActionReceipt?.disposition) && pa.reverifiedAfterUnverified !== true && pa.freshActionSnapshotAfterUnverified !== true
    );
  }
  _pageActionInspectionRequiredResult() {
    return actBlocked(
      'PAGE_ACTION_INSPECTION_REQUIRED',
      'The previous mutation was not verified. Inspect the current page with page_get_state before taking another state-changing action.',
      { actionReceipt: notDeliveredReceipt('inspection_required') }
    );
  }
  _recordPlannerActionResult(run, actionName, outcome) {
    const result = outcome?.result;
    const kind = result?.actionReceipt?.evidence?.kind;
    const plannerResult = kind === 'loop_blocked' || kind === 'no_progress_blocked' ? { ...result, snapshot: undefined } : result;
    recordPlannerEvidence(run?.pageActions?.planner, actionName, plannerResult);
    recordActOutcomeResult(run?.pageActions, result);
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
    } catch (_) { /* tab registry failure */ }
    recordDevDiagnostic('page_action_tab_quarantined', { runId: run.id, tabId, error, recovery });
    Object.assign(pa, {
      documentUrl: null,
      snapshot: null,
      elementIndex: new Map(),
      elementIndexDocumentUrl: null,
      lastActionHash: '',
      lastActionReceipt: null,
      reverifiedAfterUnverified: false,
      freshActionSnapshotAfterUnverified: false,
    });
    if (recovery.nextTargetTabId) pa.targetTabId = recovery.nextTargetTabId;
    else if (pa.errand === true) pa.targetTabId = null;
    else pa.targetTabId = tabId === run.sourceTabId ? tabId : null;
    return recovery;
  }
  _pageActionBudgetBucket(actionName, target, policy = {}) {
    if (isPageActionReadOnly(actionName) || actionName === 'page_list_tabs') return 'observation';
    if (NAV_ACTIONS.has(actionName) || policy.navigation === true || (actionName === 'page_click' && target?.href)) return 'navigation';
    return 'mutation';
  }
  _pageActionConnectionErrorMessage() {
    return 'The page stopped responding to page actions (the Prompt Paul content script is disconnected). Reload the tab and try again.';
  }
  _pageActionNavigationRecoveryMessage() {
    return 'The page changed during this run. The previous snapshot was discarded and the current page will be inspected before continuing.';
  }
  async _checkPageActionDocument(run) {
    if (!this.pageActionDocumentProvider || !run.pageActions?.documentUrl) return { changed: false };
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
  _adoptPageActionDocument(run, url) {
    const nextUrl = normalizePageActionHttpUrl(url);
    if (!nextUrl) return;
    const pa = run.pageActions;
    Object.assign(pa, {
      documentUrl: nextUrl,
      trustedSourceUrl: nextUrl,
      snapshot: null,
      elementIndex: new Map(),
      elementIndexDocumentUrl: nextUrl,
      lastActionHash: '',
      lastActionReceipt: null,
      reverifiedAfterUnverified: false,
      freshActionSnapshotAfterUnverified: false,
      repeatedActionCount: 0,
      noProgressMutationCount: 0,
      occludedTargetKey: '',
      occludedRepeatCount: 0,
    });
    try {
      pa.allowedOrigins.add(new URL(nextUrl).origin);
    } catch (_) { /* invalid URL ignored */ }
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
    return pa.elementIndex?.get(index) || pa.snapshot?.elements?.find((element) => element?.index === index) || null;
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
    const pa = run.pageActions;
    const stored = normalizePageActionHttpUrl(pa.trustedSourceUrl || '');
    if (stored) return stored;
    const known = normalizePageActionHttpUrl(pa.documentUrl || pa.snapshot?.url || '');
    if (known) {
      pa.trustedSourceUrl = known;
      return known;
    }
    if (!this.pageActionDocumentProvider || !tabId) return '';
    try {
      const current = normalizePageActionHttpUrl((await this.pageActionDocumentProvider(tabId))?.url || '');
      if (current) {
        pa.trustedSourceUrl = current;
        return current;
      }
    } catch (_) { /* unknown source stays empty */ }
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
}
