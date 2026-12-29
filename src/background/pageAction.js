/** @fileoverview Page-action bridge and executor: readiness, injection, messaging, policies, frame routing, and navigation recovery. @module pageAction */
import { recordDevDiagnostic } from '../utils/devDiagnostics.js';
import { isPageActionReadOnly, isPrivateDestinationBlocked } from '../utils/pageActionPolicy.js';
import { normalizePageActionHttpUrl, sanitizePageActionUrl } from '../utils/pageDom.js';
import { getCurrentPageSupport } from '../utils/permissionGuards.js';
import { createPageActionReadinessCache } from '../utils/pageActionReadiness.js';
import {
  createPageActionSitePolicyStore,
  getPageActionSiteOrigin,
} from '../utils/pageActionSitePolicies.js';
import { waitForRetry } from '../utils/retryBackoff.js';
import {
  codedError,
  friendlyRuntimeErrorMessage,
  isRuntimeMessageUndelivered,
} from '../utils/runtimeErrors.js';
import {
  ACT_PAGE_DOM_CAPS,
  compileActProcedure,
  createPageFrameCoordinator,
} from '../act/index.js';
import { executeScript, sendTabMessage, withTimeout } from './messageUtils.js';
const PAGE_ACTION_PING_TIMEOUT_MS = 1500;
const PAGE_ACTION_INJECTION_TIMEOUT_MS = 5000;
const PAGE_ACTION_READY_TIMEOUT_MS = 30_000;
const PAGE_ACTION_NAVIGATION_TIMEOUT_MS = 15_000;
const PAGE_ACTION_MESSAGE_TIMEOUT_MS = 15_000;
const PAGE_ACTION_BATCH_TIMEOUT_MAX_MS = 75_000;
const PING_RETRY = { baseMs: 250, maxMs: 250, jitter: 0 };
const READY_RETRY = { baseMs: 300, maxMs: 1_200, jitter: 0.15 };
const NAV_RETRY = { baseMs: 250, maxMs: 1_000, jitter: 0.15 };
const INJECTION_FAILED = 'PAGE_ACTION_INJECTION_FAILED';
const PAGE_ACTION_CONTENT_SCRIPTS = [
  'content_script_diagnostics.js',
  ...['readability', 'turndown', 'dom-accessibility-api'].map((name) => `libs/${name}.js`),
  ...['site_formatters', 'unified', 'page_actions'].map((name) => `content_script_${name}.js`),
];
const abortError = () => new DOMException('The run was aborted.', 'AbortError');
const noScript = (message) => codedError(message, 'PAGE_ACTION_NO_CONTENT_SCRIPT');
const unavailable = (message) => codedError(message, 'PAGE_ACTION_UNAVAILABLE');
const timeoutError = () =>
  codedError('The page did not respond to the action in time.', 'PAGE_ACTION_TIMEOUT');
const pageActionReadinessCache = createPageActionReadinessCache({
  ttlMs: 60_000,
  maxEntries: 32,
});
export const pageActionSitePolicyStore = createPageActionSitePolicyStore({
  get: (keys) => chrome.storage.local.get(keys),
  set: (values) => chrome.storage.local.set(values),
});
export const pageActionSitePolicyProvider = () => pageActionSitePolicyStore.read();
export const pageActionStrictModeProvider = async () => {
  const result = await chrome.storage.local.get(['pageActionsStrictMode']);
  return result.pageActionsStrictMode === true;
};
export const invalidatePageActionReadiness = (tabId) => pageActionReadinessCache.invalidate(tabId);
const pingPageActionContentScript = async (tabId) => {
  const { response, error } = await withTimeout(
    sendTabMessage(tabId, { action: 'pageActionPing' }, { frameId: 0 }),
    PAGE_ACTION_PING_TIMEOUT_MS,
    { response: null, error: 'timeout' }
  );
  return { connected: !error && Boolean(response?.success) };
};
const verifyPageActionConnection = async (tabId, signal) => {
  if ((await pingPageActionContentScript(tabId)).connected) return true;
  await waitForRetry(0, { ...PING_RETRY, signal });
  return (await pingPageActionContentScript(tabId)).connected;
};
const injectPageActionFrameScripts = async (tabId) =>
  !(
    await executeScript({
      target: { tabId, allFrames: true },
      files: ['content_script_page_actions.js'],
    })
  ).error;
const injectPageActionFrameScriptsInFrames = async (tabId, frames) => {
  const results = await Promise.all(
    frames.map(async (frame) => {
      if (typeof frame.documentId !== 'string' || !frame.documentId) return false;
      const { error, results: executed } = await executeScript({
        target: { tabId, documentIds: [frame.documentId] },
        files: ['content_script_page_actions.js'],
      });
      return (
        !error &&
        Array.isArray(executed) &&
        executed.some((result) => result.documentId === frame.documentId)
      );
    })
  );
  return new Set(frames.filter((_, index) => results[index]).map((frame) => frame.frameId));
};
const injectPageActionContentScript = async (tabId) => {
  const outcome = await withTimeout(
    executeScript({ target: { tabId }, files: PAGE_ACTION_CONTENT_SCRIPTS }),
    PAGE_ACTION_INJECTION_TIMEOUT_MS,
    null
  );
  if (!outcome)
    throw codedError('Content script injection did not complete in time.', INJECTION_FAILED);
  if (outcome.error)
    throw codedError(outcome.error.message || 'Content script injection failed.', INJECTION_FAILED);
  await injectPageActionFrameScripts(tabId);
};
export async function ensurePageActionContentScript(tabId, signal) {
  const numericTabId = Number(tabId);
  const deadline = Date.now() + PAGE_ACTION_READY_TIMEOUT_MS;
  let injected = false;
  let lastError = null;
  let attempt = 0;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw abortError();
    let tab;
    try {
      tab = await chrome.tabs.get(numericTabId);
    } catch (error) {
      lastError = error;
      break;
    }
    const url = String(tab?.url || tab?.pendingUrl || '').trim();
    if (url && getCurrentPageSupport(url).available) {
      if (await verifyPageActionConnection(numericTabId, signal)) {
        await injectPageActionFrameScripts(numericTabId);
        return true;
      }
      if (!injected && tab.status !== 'loading') {
        await injectPageActionContentScript(numericTabId);
        injected = true;
      }
    } else if (url) throw noScript('This browser page cannot host Prompt Paul page actions.');
    await waitForRetry(attempt++, { ...READY_RETRY, signal });
  }
  const error = noScript(
    'The Prompt Paul content script did not become ready in time. Reload the tab and try again.'
  );
  error.cause = lastError?.message || '';
  throw error;
}
const markPageActionReadiness = async (tabId, documentUrl) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab?.status === 'loading') return false;
  } catch (_) {
    return false;
  }
  return pageActionReadinessCache.mark(tabId, documentUrl);
};
export const pageActionAvailabilityProvider = async (tabId) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!getCurrentPageSupport(tab?.url).available)
      throw unavailable(
        'Act is on, but this page cannot host page actions. Open a regular web page and try again.'
      );
    await ensurePageActionContentScript(tabId);
    await markPageActionReadiness(tabId, tab?.url);
    return true;
  } catch (error) {
    if (error?.code === 'PAGE_ACTION_UNAVAILABLE') throw error;
    if (['PAGE_ACTION_NO_CONTENT_SCRIPT', 'PAGE_ACTION_INJECTION_FAILED'].includes(error?.code))
      throw noScript(
        'Page actions are on, but the Prompt Paul content script is not ready in this tab. Reload the tab and try again.'
      );
    const actionable = unavailable(
      'Act is on, but the selected page is no longer available. Open a regular web page and try again.'
    );
    actionable.cause = error?.message || '';
    throw actionable;
  }
};
export const pageActionDocumentProvider = async (tabId) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab?.url ? { url: sanitizePageActionUrl(tab.url) } : null;
  } catch (_) {
    return null;
  }
};
const getPageActionTabUrl = async (tabId) => {
  const tab = await chrome.tabs.get(tabId);
  return sanitizePageActionUrl(tab?.url || '');
};
async function pollBridge(tabId, signal, previousUrl) {
  const deadline = Date.now() + PAGE_ACTION_NAVIGATION_TIMEOUT_MS;
  let attempt = 0;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw abortError();
    if (previousUrl == null)
      try {
        if (await ensurePageActionContentScript(tabId, signal)) return true;
      } catch (_) {
        /* keep waiting */
      }
    else {
      let currentUrl;
      try {
        currentUrl = await getPageActionTabUrl(tabId);
      } catch (_) {
        throw codedError(
          'The source tab is no longer available for page navigation.',
          'PAGE_ACTION_NAVIGATION_FAILED'
        );
      }
      if (currentUrl && currentUrl !== previousUrl)
        try {
          if (await ensurePageActionContentScript(tabId, signal)) return { url: currentUrl };
        } catch (_) {
          /* keep waiting */
        }
    }
    await waitForRetry(attempt++, { ...NAV_RETRY, signal });
  }
  throw previousUrl == null
    ? codedError('The page did not reconnect to page actions in time.', 'PAGE_ACTION_TIMEOUT')
    : codedError(
        'The approved page navigation did not complete in time.',
        'PAGE_ACTION_NAVIGATION_TIMEOUT'
      );
}
const waitForPageActionNavigation = (tabId, previousUrl, signal) =>
  pollBridge(tabId, signal, previousUrl);
const waitForPageActionBridge = (tabId, signal) => pollBridge(tabId, signal, null);
function messageDeliveryError(runtimeMessage) {
  const error = new Error(friendlyRuntimeErrorMessage(runtimeMessage));
  error.code = 'PAGE_ACTION_MESSAGE_FAILED';
  if (isRuntimeMessageUndelivered(runtimeMessage)) error.notDelivered = true;
  return error;
}
function pageResponseError(response) {
  const error = new Error(response.error || 'The page action failed.');
  error.code = response.code || 'PAGE_ACTION_FAILED';
  if (response.preDispatch === true) error.preDispatch = true;
  if (response.occluder && typeof response.occluder === 'object')
    error.occluder = response.occluder;
  return error;
}
function sendPageActionMessage(
  tabId,
  message,
  signal,
  timeoutMs = PAGE_ACTION_MESSAGE_TIMEOUT_MS,
  frameId = 0
) {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let onAbort = null;
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(value || { success: false, error: 'Empty page-action response.' });
    };
    if (signal) {
      onAbort = () => finish(null, abortError());
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => finish(null, timeoutError()), timeoutMs);
    sendTabMessage(tabId, message, { frameId }).then(({ response, error: runtimeMessage }) => {
      if (runtimeMessage) finish(null, messageDeliveryError(runtimeMessage));
      else if (response?.success === false) finish(null, pageResponseError(response));
      else finish(response, null);
    });
  });
}
const getPageActionMessageTimeoutMs = (actionName, args = {}) => {
  if (actionName !== 'page_batch' || !Array.isArray(args.actions))
    return PAGE_ACTION_MESSAGE_TIMEOUT_MS;
  const waitMs = args.actions.reduce((total, action) => {
    if (action?.name !== 'page_wait') return total;
    const requested = Number(action.args?.timeoutMs ?? 5_000);
    return total + (Number.isFinite(requested) ? Math.max(0, Math.min(10_000, requested)) : 5_000);
  }, 0);
  return Math.min(PAGE_ACTION_BATCH_TIMEOUT_MAX_MS, PAGE_ACTION_MESSAGE_TIMEOUT_MS + waitMs);
};
export const pageFrameCoordinator = createPageFrameCoordinator({
  chrome: { scripting: { executeScript: (details) => chrome.scripting.executeScript(details) } },
  getCurrentPageSupport,
  getPageActionSiteOrigin,
  sendPageActionMessage,
  injectPageActionFrameScriptsInFrames,
  messageTimeoutMs: PAGE_ACTION_MESSAGE_TIMEOUT_MS,
});
const buildFrameArgs = (args, route) =>
  route
    ? {
        ...args,
        snapshotId: route.snapshotId,
        ...(Number.isInteger(route.index) ? { index: route.index } : {}),
        elementKey: route.elementKey,
      }
    : args;
const buildActionMessage = (actionName, runId, frameArgs, options, blockedOrigins) =>
  actionName === 'clearPageActionSession'
    ? { action: 'clearPageActionSession', runId }
    : {
        action: 'pageAction',
        runId,
        pageAction: actionName,
        args: frameArgs,
        ...(options.skipIfSatisfied === true ? { skipIfSatisfied: true } : {}),
        blockedOrigins,
      };
const summarizeSnapshot = (s) =>
  s
    ? {
        snapshotId: s.snapshotId,
        fingerprint: s.fingerprint,
        url: sanitizePageActionUrl(s.url || ''),
        elementCount: Array.isArray(s.elements) ? s.elements.length : 0,
      }
    : null;
const summarizeResponse = (r) => ({
  success: r?.success,
  error: r?.error,
  code: r?.code,
  navigated: Boolean(r?.navigated),
  navigationUrl: sanitizePageActionUrl(r?.navigationUrl || ''),
  snapshot: summarizeSnapshot(r?.snapshot),
  actionReceipt: r?.actionReceipt || null,
  scopeDiff: r?.scopeDiff || null,
});
function diagnosticResponseFor(actionName, response) {
  const diagnostic = { ...(response || {}) };
  delete diagnostic.screenshot;
  if (actionName === 'page_webmcp_tools' || actionName === 'page_webmcp_call') {
    delete diagnostic.tools;
    delete diagnostic.toolResult;
    delete diagnostic.text;
  }
  return diagnostic;
}
function recordResponseDiagnostics(base, actionName, response, startedAt) {
  const durationMs = Date.now() - startedAt;
  recordDevDiagnostic(
    'page_action_message_response_detail',
    { ...base, response: diagnosticResponseFor(actionName, response), durationMs },
    { persist: false }
  );
  recordDevDiagnostic('page_action_message_response', {
    ...base,
    response: summarizeResponse(response),
    durationMs,
  });
}
const mapFindTextResult = (runId, actionName, response, args) => {
  if (actionName === 'page_find_text')
    return pageFrameCoordinator.mapFindTextIndices(runId, response);
  if (actionName !== 'page_batch' || !Array.isArray(response?.results)) return response;
  return {
    ...response,
    results: response.results.map((item, index) =>
      args?.actions?.[index]?.name === 'page_find_text'
        ? pageFrameCoordinator.mapFindTextIndices(runId, item)
        : item
    ),
  };
};
export async function startProcedureCapture(tabId) {
  const numericTabId = Number(tabId);
  if (!Number.isInteger(numericTabId) || numericTabId <= 0)
    return { success: false, error: 'A valid tab is required to record a procedure.' };
  let tab;
  try {
    tab = await chrome.tabs.get(numericTabId);
  } catch (_) {
    return { success: false, error: 'The selected tab is no longer available.' };
  }
  const url = String(tab?.url || tab?.pendingUrl || '').trim();
  if (!getCurrentPageSupport(url).available)
    return {
      success: false,
      error: 'This browser page cannot be recorded. Open a regular web page and try again.',
    };
  const origin = getPageActionSiteOrigin(url);
  const policies = await pageActionSitePolicyProvider().catch(() => ({}));
  if (origin && policies?.[origin] === 'block')
    return {
      success: false,
      error: 'Act is blocked on this site. Review site policies in Options.',
    };
  try {
    await ensurePageActionContentScript(numericTabId);
  } catch (error) {
    return {
      success: false,
      error: error?.message || 'The page could not prepare procedure recording.',
    };
  }
  const { response, error } = await withTimeout(
    sendTabMessage(numericTabId, { action: 'startProcedureCapture' }, { frameId: 0 }),
    PAGE_ACTION_MESSAGE_TIMEOUT_MS,
    { response: null, error: 'timeout' }
  );
  if (error) return { success: false, error: friendlyRuntimeErrorMessage(error) };
  if (response?.success !== true)
    return { success: false, error: response?.error || 'Could not start recording on this page.' };
  return { success: true, origin: response.origin || origin, tabId: numericTabId };
}
export async function stopProcedureCapture(tabId) {
  const numericTabId = Number(tabId);
  if (!Number.isInteger(numericTabId) || numericTabId <= 0)
    return { success: false, error: 'A valid tab is required to stop recording.' };
  const { response, error } = await withTimeout(
    sendTabMessage(numericTabId, { action: 'stopProcedureCapture' }, { frameId: 0 }),
    PAGE_ACTION_MESSAGE_TIMEOUT_MS,
    { response: null, error: 'timeout' }
  );
  if (error) return { success: false, error: friendlyRuntimeErrorMessage(error) };
  if (response?.success !== true)
    return { success: false, error: response?.error || 'Could not stop recording on this page.' };
  let tab;
  try {
    tab = await chrome.tabs.get(numericTabId);
  } catch (_) {
    return { success: false, error: 'The recorded tab is no longer available.' };
  }
  const currentUrl = String(tab?.url || tab?.pendingUrl || '').trim();
  if (!getCurrentPageSupport(currentUrl).available)
    return {
      success: false,
      error: 'Recording stopped, but this page is no longer supported.',
    };
  const currentOrigin = getPageActionSiteOrigin(currentUrl);
  const policies = await pageActionSitePolicyProvider().catch(() => ({}));
  const recordedOrigin = String(response.origin || '');
  if (
    (currentOrigin && policies?.[currentOrigin] === 'block') ||
    (recordedOrigin && policies?.[recordedOrigin] === 'block')
  )
    return {
      success: false,
      reason: 'site_blocked',
      error: 'Act is blocked on this site. The recording was discarded.',
    };
  if (response.refusedSensitive === true)
    return {
      success: false,
      reason: 'sensitive_step',
      error: 'Recording included a sensitive field and was discarded.',
    };
  const origin = recordedOrigin;
  const receipts = Array.isArray(response.receipts) ? response.receipts : [];
  const compiled = compileActProcedure({
    actOutcome: { status: 'done' },
    origin,
    receipts,
  });
  if (!compiled.ok)
    return {
      success: false,
      origin,
      procedure: null,
      reason: compiled.error,
      error: compiled.reason,
      count: receipts.length,
    };
  return {
    success: true,
    origin,
    procedure: compiled.procedure,
    reason: null,
    error: null,
    count: compiled.procedure.steps.length,
  };
}
export function createPageActionExecutor({ getRunOrchestrator }) {
  return async function pageActionExecutor(tabId, actionName, args, options = {}) {
    const startedAt = Date.now();
    const runOrchestrator = getRunOrchestrator();
    const base = { runId: options.runId, tabId, action: actionName };
    const record = (type, data, extra) => recordDevDiagnostic(type, data, extra);
    record('page_action_executor_start', {
      ...base,
      expectNavigation: options.expectNavigation === true,
    });
    if (!tabId) {
      record('page_action_executor_rejected', {
        ...base,
        code: 'PAGE_ACTION_NO_TAB',
        durationMs: Date.now() - startedAt,
      });
      throw codedError(
        'No supported source tab is available for page actions.',
        'PAGE_ACTION_NO_TAB'
      );
    }
    const isClear = actionName === 'clearPageActionSession';
    const policies = runOrchestrator.activeRuns.get(options.runId)?.pageActions?.sitePolicies || {};
    const blockedOrigins = Object.keys(policies)
      .filter((origin) => policies[origin] === 'block')
      .slice(0, ACT_PAGE_DOM_CAPS.maxElements);
    const assertSiteAllowed = async (url = '') => {
      if (isClear || !blockedOrigins.length) return;
      if (
        blockedOrigins.includes(getPageActionSiteOrigin(url || (await getPageActionTabUrl(tabId))))
      )
        throw codedError(
          'Act is blocked on this site. Review site policies in Options.',
          'PAGE_ACTION_SITE_BLOCKED'
        );
    };
    // A public page may not steer Act into a private, loopback, or metadata host.
    const assertPublicDestination = (destination, source) => {
      if (!destination || !isPrivateDestinationBlocked(destination, source)) return;
      throw codedError(
        'Act stopped: this page reached a private or local address. A public page may only reach public http(s) destinations.',
        'PAGE_ACTION_PRIVATE_DESTINATION'
      );
    };
    const { isCurrentSnapshot, route: frameRoute } = pageFrameCoordinator.resolveRoute(
      options.runId,
      args
    );
    if (
      isCurrentSnapshot &&
      ((Number.isInteger(args?.index) && !frameRoute) || (args?.focused === true && !frameRoute))
    ) {
      const error = codedError(
        'The indexed frame target is no longer available. Inspect the page again.',
        'PAGE_STATE_STALE'
      );
      error.preDispatch = true;
      throw error;
    }
    const frameArgs = buildFrameArgs(args, frameRoute);
    const message = buildActionMessage(
      actionName,
      options.runId,
      frameArgs,
      options,
      blockedOrigins
    );
    const expectNavigation = options.expectNavigation === true;
    let previousUrl = await getPageActionTabUrl(tabId).catch(() => '');
    const initialTabUrl = normalizePageActionHttpUrl(previousUrl);
    const currentTabUrl = () => getPageActionTabUrl(tabId).catch(() => '');
    const destinationSourceUrl = () => {
      const run = runOrchestrator?.activeRuns?.get(options.runId);
      return (
        normalizePageActionHttpUrl(run?.pageActions?.trustedSourceUrl || '') ||
        normalizePageActionHttpUrl(run?.config?.sourceTabOrigin || '') ||
        normalizePageActionHttpUrl(
          run?.pageActions?.documentUrl || run?.pageActions?.snapshot?.url || ''
        ) ||
        initialTabUrl ||
        ''
      );
    };
    let usedCachedReadiness = false;
    const refreshReadiness = async () => {
      pageActionReadinessCache.invalidate(tabId);
      await ensurePageActionContentScript(tabId, options.signal);
      const verifiedUrl = await getPageActionTabUrl(tabId);
      await assertSiteAllowed(verifiedUrl);
      assertPublicDestination(verifiedUrl, destinationSourceUrl());
      await markPageActionReadiness(tabId, verifiedUrl);
      return verifiedUrl;
    };
    if (isClear) pageActionReadinessCache.invalidate(tabId);
    else {
      await assertSiteAllowed(previousUrl);
      assertPublicDestination(previousUrl, destinationSourceUrl());
      usedCachedReadiness = pageActionReadinessCache.get(tabId, previousUrl);
      if (!usedCachedReadiness) previousUrl = await refreshReadiness();
    }
    const messageTimeoutMs = getPageActionMessageTimeoutMs(actionName, args);
    const send = (msg, frameId) =>
      sendPageActionMessage(tabId, msg, options.signal, messageTimeoutMs, frameId);
    let retriedCachedBridge = false;
    const checkedSend = async (
      messageOverride = message,
      targetFrameId = frameRoute?.frameId ?? 0
    ) => {
      await assertSiteAllowed();
      if (!isClear) assertPublicDestination(await currentTabUrl(), destinationSourceUrl());
      let response;
      try {
        response = await send(messageOverride, targetFrameId);
      } catch (error) {
        const currentUrl = await currentTabUrl();
        if (
          !isClear &&
          usedCachedReadiness &&
          !retriedCachedBridge &&
          error?.code === 'PAGE_ACTION_MESSAGE_FAILED' &&
          error?.notDelivered === true &&
          currentUrl === previousUrl
        ) {
          retriedCachedBridge = true;
          usedCachedReadiness = false;
          previousUrl = await refreshReadiness();
          assertPublicDestination(await currentTabUrl(), destinationSourceUrl());
          response = await send(messageOverride, targetFrameId);
        } else throw error;
      }
      await assertSiteAllowed();
      if (response?.snapshot?.url) await assertSiteAllowed(response.snapshot.url);
      return response;
    };
    const navigationOutcome = async (navigation, extra = {}) => {
      await assertSiteAllowed(navigation.url);
      assertPublicDestination(navigation.url, destinationSourceUrl());
      return { success: true, navigated: true, navigationUrl: navigation.url, ...extra };
    };
    try {
      let response = isClear ? await checkedSend(message, 0) : await checkedSend();
      if (isClear) {
        const frames = await pageFrameCoordinator.getFrameDescriptors(tabId);
        await Promise.all(
          frames
            .filter((frame) => !frame.isTop)
            .map((frame) => send(message, frame.frameId).catch(() => null))
        );
      }
      if (response?.snapshot && !isClear) {
        const canReuseTopSnapshot = !frameRoute || frameRoute.frameId === 0;
        const topResponse =
          actionName === 'page_get_state' && !frameRoute
            ? response
            : canReuseTopSnapshot
              ? { success: true, snapshot: response.snapshot }
              : await checkedSend(
                  {
                    action: 'pageAction',
                    runId: options.runId,
                    pageAction: 'page_get_state',
                    args: {},
                    blockedOrigins,
                  },
                  0
                ).catch(() => null);
        if (topResponse?.snapshot) {
          const mergedSnapshot = await pageFrameCoordinator.collectSnapshots({
            tabId,
            runId: options.runId,
            blockedOrigins,
            signal: options.signal,
            topResponse,
          });
          if (mergedSnapshot) response = { ...response, snapshot: mergedSnapshot };
        }
      }
      recordResponseDiagnostics(base, actionName, response, startedAt);
      response = mapFindTextResult(options.runId, actionName, response, args);
      const responseUrl = sanitizePageActionUrl(response?.snapshot?.url || '');
      if (responseUrl && previousUrl && responseUrl !== previousUrl) {
        assertPublicDestination(responseUrl, destinationSourceUrl());
        pageActionReadinessCache.invalidate(tabId);
        return { ...response, navigated: true, navigationUrl: responseUrl };
      }
      let currentUrl = '';
      try {
        currentUrl = await getPageActionTabUrl(tabId);
      } catch (_) {
        if (!expectNavigation) return response;
        throw _;
      }
      if (currentUrl) await assertSiteAllowed(currentUrl);
      if (!isClear) assertPublicDestination(currentUrl, destinationSourceUrl());
      if (currentUrl && previousUrl && currentUrl !== previousUrl)
        if ((await pingPageActionContentScript(tabId)).connected) {
          pageActionReadinessCache.invalidate(tabId);
          return { ...response, navigated: true, navigationUrl: currentUrl };
        }
      if (!isClear && response?.success !== false)
        await markPageActionReadiness(tabId, currentUrl || previousUrl);
      return response;
    } catch (error) {
      if (
        [
          'PAGE_ACTION_MESSAGE_FAILED',
          'PAGE_ACTION_NO_CONTENT_SCRIPT',
          'PAGE_ACTION_INJECTION_FAILED',
          'PAGE_ACTION_TIMEOUT',
        ].includes(error?.code)
      )
        pageActionReadinessCache.invalidate(tabId);
      record('page_action_executor_error', { ...base, error, durationMs: Date.now() - startedAt });
      if (!['PAGE_ACTION_MESSAGE_FAILED', 'PAGE_ACTION_TIMEOUT'].includes(error?.code)) throw error;
      let currentUrl;
      try {
        currentUrl = await getPageActionTabUrl(tabId);
      } catch (_) {
        throw error;
      }
      if (
        error?.code === 'PAGE_ACTION_TIMEOUT' &&
        !isPageActionReadOnly(actionName) &&
        currentUrl === previousUrl
      )
        throw codedError(
          'The page stopped responding after the action. It may be showing a browser dialog or still be busy.',
          'PAGE_ACTION_UNRESPONSIVE'
        );
      if (expectNavigation)
        return navigationOutcome(
          await waitForPageActionNavigation(tabId, previousUrl, options.signal)
        );
      if (actionName === 'page_get_state' && currentUrl && currentUrl === previousUrl) {
        await waitForPageActionBridge(tabId, options.signal);
        return await checkedSend();
      }
      if (!currentUrl || !previousUrl || currentUrl === previousUrl) throw error;
      return navigationOutcome(
        await waitForPageActionNavigation(tabId, previousUrl, options.signal),
        { delivery: 'unknown' }
      );
    }
  };
}
