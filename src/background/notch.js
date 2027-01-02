/** @fileoverview Top Notch runtime: dynamic script sync, dictation leases, panel actions, per-tab Act glow state, and Notch message routing. @module notch */
import { randomId } from '../utils/ids.js';
import { requestMatchesSenderTab, isContentScriptSender } from '../utils/runtimeAuthorization.js';
import { sanitizePageActionUrl } from '../utils/pageDom.js';
import {
  NOTCH_MAX_INSTRUCTION_CHARS,
  NOTCH_MAX_PAGE_CHARS,
  NOTCH_MAX_SELECTION_CHARS,
  actionDispatcher,
  executeScript,
  readStorageMap,
  sendTabMessage,
  updateStorageMap,
} from './messageUtils.js';
import {
  getExtensionOrigin,
  isUsablePanelTab,
  openChatWithContext,
  openSidePanelForTab,
  sendPanelMessage,
} from './panelTabs.js';
const LEASE_KEY = 'notchDictationPanelLease';
const LEASE_MS = 10 * 60 * 1000;
const NOTCH_SCRIPT_ID = 'prompt-paul-notch';
const NOTCH_SCRIPT_FILES = ['diagnostics', 'act_feedback', 'notch'].map(
  (name) => `content_script_${name}.js`
);
const clip = (value, max) => String(value || '').slice(0, max);
const textPromptOf = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const selectedTextFor = (request) =>
  String(request?.selectedText || '')
    .trim()
    .slice(0, NOTCH_MAX_SELECTION_CHARS);
const pageDataFor = (extracted, tab, fallbackToTabTitle = true) => ({
  success: true,
  content: String(extracted.content).slice(0, NOTCH_MAX_PAGE_CHARS),
  title: clip(fallbackToTabTitle ? extracted.title || tab.title : extracted.title, 300),
  siteName: clip(extracted.siteName, 120),
  byline: clip(extracted.byline, 240),
  url: sanitizePageActionUrl(extracted.url || tab.url || ''),
  type: clip(extracted.type, 80),
});
const pdfDataFor = (extracted, tab, includeSuccess = true) => ({
  ...(includeSuccess ? { success: true } : {}),
  isPdf: true,
  pdfUrl: sanitizePageActionUrl(extracted.pdfUrl || tab.url || ''),
  title: clip(extracted.title || tab.title, 300),
});
async function panelAction(action, tabId, payload = {}, panelPromise = null) {
  const actionId = `notch-${randomId()}`;
  if (panelPromise) await panelPromise;
  else await openSidePanelForTab(tabId);
  return sendPanelMessage({ action, ...payload, tabId, actionId });
}
const queueAction = async (ctx, action, payload, openPromise = ctx.panelPromise) => {
  const result = await panelAction(action, ctx.tabId, payload, openPromise);
  return { success: true, queued: result.queuedFallback };
};
const ACTION_HANDLERS = {
  openOptions: async () => {
    await chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
    return { success: true };
  },
  prepareDictation: async (ctx) => {
    await ctx.panelPromise;
    return { success: true, panelToken: await ctx.createLease(ctx.tabId) };
  },
  openChat: (ctx) =>
    openChatWithContext(
      { tabId: ctx.tabId, windowId: ctx.windowId },
      { panelPromise: ctx.panelPromise }
    ),
  openActions: (ctx) => queueAction(ctx, 'notchOpenActions', {}),
  explainSelection: async (ctx) => {
    const selectedText = selectedTextFor(ctx.request);
    return selectedText
      ? queueAction(ctx, 'notchSelectionAction', { selectedText })
      : { success: false, error: 'Select text first.' };
  },
  runPinnedInstruction: async (ctx) => {
    const { request, tab, tabId } = ctx;
    const id = typeof request?.instructionId === 'string' ? request.instructionId.trim() : '';
    if (!id || id.length > 256) return { success: false, error: 'Pinned prompt is not available.' };
    const { instructions = [], pinnedQuickActions = [] } = await chrome.storage.local.get([
      'instructions',
      'pinnedQuickActions',
    ]);
    const isPinned =
      Array.isArray(pinnedQuickActions) && pinnedQuickActions.some((pinId) => String(pinId) === id);
    const instruction =
      Array.isArray(instructions) && instructions.find((entry) => String(entry?.id || '') === id);
    if (!isPinned || !instruction)
      return { success: false, error: 'Pinned prompt is no longer available.' };
    const selectedText = selectedTextFor(request);
    let pageData = null;
    if (!selectedText) {
      const extracted = await ctx.executeTabContentExtraction(tabId);
      if (extracted?.success && extracted.content) pageData = pageDataFor(extracted, tab);
    }
    return queueAction(ctx, 'notchPinnedAction', { instructionId: id, selectedText, pageData });
  },
  sendInstruction: async (ctx) => {
    const { request, tab, tabId, panelAlreadyOpen } = ctx;
    const textPrompt = textPromptOf(request?.textPrompt, NOTCH_MAX_INSTRUCTION_CHARS);
    if (!textPrompt) return { success: false, error: 'An instruction is required.' };
    const selectedText = selectedTextFor(request);
    let pageData = null;
    if (request?.includePageContext === true) {
      const extracted = await ctx.executeTabContentExtraction(tabId);
      if (extracted?.isPdf) pageData = pdfDataFor(extracted, tab, false);
      else if (extracted?.success && extracted.content) pageData = pageDataFor(extracted, tab);
      if (!pageData)
        return {
          success: false,
          error: extracted?.error || 'No page content was available for dictation.',
        };
    }
    return queueAction(
      ctx,
      'notchInstructionAction',
      {
        textPrompt,
        selectedText: pageData ? '' : selectedText,
        pageData,
        includePageContext: request?.includePageContext === true,
        act: request?.act === true,
      },
      panelAlreadyOpen ? Promise.resolve() : ctx.panelPromise
    );
  },
  summarizePage: async (ctx) => {
    const { tab, tabId } = ctx;
    const extracted = await ctx.executeTabContentExtraction(tabId);
    if (extracted?.isPdf)
      return queueAction(ctx, 'notchPageAction', { pageData: pdfDataFor(extracted, tab) });
    if (!extracted?.success || !extracted.content)
      return { success: false, error: extracted?.error || 'No page content was available.' };
    return queueAction(ctx, 'notchPageAction', { pageData: pageDataFor(extracted, tab, false) });
  },
  listOriginProcedures: async (ctx) => {
    const origin = originOfUrl(ctx.tab?.url);
    if (!origin) return { success: true, origin: '', procedures: [] };
    const procedures = ctx.skillManager?.getProceduresForOrigin?.(origin, 4) || [];
    return { success: true, origin, procedures };
  },
  runOriginProcedure: async (ctx) => {
    const origin = originOfUrl(ctx.tab?.url);
    const skillName =
      typeof ctx.request?.skillName === 'string' ? ctx.request.skillName.trim().slice(0, 64) : '';
    if (!origin || !skillName)
      return { success: false, error: 'Saved workflow is not available on this page.' };
    const procedures = ctx.skillManager?.getProceduresForOrigin?.(origin, 8) || [];
    if (!procedures.some((entry) => entry.name === skillName))
      return { success: false, error: 'Saved workflow does not match this site.' };
    return queueAction(ctx, 'notchProcedureAction', { skillName });
  },
};
function originOfUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : '';
  } catch (_) {
    return '';
  }
}
export function createNotchService({
  executeTabContentExtraction,
  getRunOrchestrator,
  skillManager,
}) {
  const runTabs = new Map();
  const dictationLeases = new Map();
  const feedbackInjections = new Map();
  const messageQueues = new Map();
  let syncQueue = Promise.resolve();
  const injectNotchIntoOpenTabs = async () => {
    const tabs = (await chrome.tabs.query({})).filter(
      (tab) => Number.isInteger(tab.id) && /^(?:https?:|file:)/u.test(tab.url || '')
    );
    await Promise.all(
      tabs.map((tab) => executeScript({ target: { tabId: tab.id }, files: NOTCH_SCRIPT_FILES }))
    );
  };
  const notifyNotchPreference = async (enabled) => {
    const tabs = (await chrome.tabs.query({})).filter((tab) => Number.isInteger(tab.id));
    await Promise.all(
      tabs.map((tab) => sendTabMessage(tab.id, { action: 'notchPreferenceChanged', enabled }))
    );
  };
  const syncDynamicNotchScript = () => {
    const next = syncQueue
      .catch(() => {})
      .then(async () => {
        const enabled = (await chrome.storage.local.get(['notchEnabled'])).notchEnabled === true;
        const registered = await chrome.scripting.getRegisteredContentScripts({
          ids: [NOTCH_SCRIPT_ID],
        });
        if (enabled) {
          if (!registered.length)
            await chrome.scripting.registerContentScripts([
              {
                id: NOTCH_SCRIPT_ID,
                matches: ['<all_urls>'],
                js: NOTCH_SCRIPT_FILES,
                allFrames: false,
                runAt: 'document_idle',
                persistAcrossSessions: true,
              },
            ]);
          else if (registered[0].js?.join() !== NOTCH_SCRIPT_FILES.join())
            await chrome.scripting.updateContentScripts([
              { id: NOTCH_SCRIPT_ID, js: NOTCH_SCRIPT_FILES },
            ]);
          await injectNotchIntoOpenTabs();
        } else if (registered.length)
          await chrome.scripting.unregisterContentScripts({ ids: [NOTCH_SCRIPT_ID] });
        await notifyNotchPreference(enabled);
      });
    syncQueue = next.catch(() => {});
    return next;
  };
  function injectActFeedbackScript(tabId) {
    const existing = feedbackInjections.get(tabId);
    if (existing) return existing;
    const pending = executeScript({ target: { tabId }, files: ['content_script_act_feedback.js'] })
      .then(({ error }) => {
        if (error) throw new Error(error.message || 'Could not load the Act activity indicator.');
      })
      .catch((error) => {
        if (feedbackInjections.get(tabId) === pending) feedbackInjections.delete(tabId);
        throw error;
      });
    feedbackInjections.set(tabId, pending);
    return pending;
  }
  function sendNotchActState(tabId, active, runId) {
    if (!Number.isInteger(tabId) || !runId) return;
    const previous = messageQueues.get(tabId) || Promise.resolve();
    const send = async () => {
      const { response, error } = await sendTabMessage(tabId, {
        action: 'notchActRunState',
        active,
        runId,
      });
      return !error && response?.received === true;
    };
    let settled;
    settled = previous
      .catch(() => {})
      .then(async () => {
        if (!(await send()) && active) {
          await injectActFeedbackScript(tabId);
          await send();
        }
      })
      .catch(() => {})
      .then(() => {
        if (messageQueues.get(tabId) === settled) messageQueues.delete(tabId);
      });
    messageQueues.set(tabId, settled);
  }
  function activateNotchRunTab(runId, tabId) {
    if (!runId || !Number.isInteger(tabId)) return;
    const trackedTabs = runTabs.get(runId) || new Set();
    for (const previousTabId of trackedTabs)
      if (previousTabId !== tabId) sendNotchActState(previousTabId, false, runId);
    sendNotchActState(tabId, true, runId);
    trackedTabs.add(tabId);
    runTabs.set(runId, trackedTabs);
  }
  function clearNotchRunTabs(runId, fallbackTabId = null) {
    const trackedTabs = runTabs.get(runId);
    if (trackedTabs) {
      for (const trackedTabId of trackedTabs) sendNotchActState(trackedTabId, false, runId);
      runTabs.delete(runId);
    } else if (fallbackTabId) sendNotchActState(fallbackTabId, false, runId);
  }
  function isNotchActRunActive(runId, tabId) {
    const run = getRunOrchestrator()?.activeRuns.get(runId);
    return Boolean(run && !run.terminal && runTabs.get(runId)?.has(tabId) === true);
  }
  function updateNotchActState(run, event) {
    if (!run?.pageActions?.enabled || !run.id) return;
    const runId = String(run.id);
    const targetTabId =
      Number(
        event?.tabId ||
          run.pageActions.targetTabId ||
          (run.pageActions.errand === true ? 0 : run.sourceTabId) ||
          0
      ) || null;
    if (['complete', 'error', 'aborted'].includes(event?.type)) {
      clearNotchRunTabs(runId, targetTabId);
      return;
    }
    if (!targetTabId) return;
    const trackedTabs = runTabs.get(runId);
    const targetChanged = !trackedTabs?.has(targetTabId) || trackedTabs.size > 1;
    if (targetChanged || String(event?.type || '').startsWith('page_action'))
      activateNotchRunTab(runId, targetTabId);
  }
  const readLeases = () => readStorageMap(chrome.storage.session, LEASE_KEY).catch(() => ({}));
  async function createNotchDictationLease(tabId) {
    const lease = {
      token: `dictation-${randomId()}`,
      expiresAt: Date.now() + LEASE_MS,
    };
    dictationLeases.set(tabId, lease);
    try {
      await updateStorageMap(chrome.storage.session, LEASE_KEY, (leases) => {
        leases[String(tabId)] = lease;
      });
    } catch (_) {
      /* keep in-memory lease */
    }
    return lease.token;
  }
  async function consumeNotchDictationLease(tabId, token) {
    const lease = dictationLeases.get(tabId) || (await readLeases())[String(tabId)] || null;
    const valid = Boolean(lease?.token === token && lease.expiresAt > Date.now());
    dictationLeases.delete(tabId);
    try {
      await updateStorageMap(chrome.storage.session, LEASE_KEY, (leases) => {
        if (leases[String(tabId)]?.token === token) delete leases[String(tabId)];
      });
    } catch (_) {
      /* keep in-memory lease */
    }
    return valid;
  }
  async function handleNotchAction(request, sender) {
    if (
      !isContentScriptSender(sender, getExtensionOrigin()) ||
      !requestMatchesSenderTab(sender, request?.tabId)
    )
      return { success: false, error: 'Notch actions must come from their page.' };
    const action = String(request?.notchAction || '');
    if (!Object.hasOwn(ACTION_HANDLERS, action))
      return { success: false, error: 'Unsupported notch action.' };
    const tabId = sender.tab.id;
    if (!isUsablePanelTab(sender.tab))
      return { success: false, error: 'Prompt Paul is not available on this page.' };
    const requestedDictationToken =
      action === 'sendInstruction' && typeof request?.dictationPanelToken === 'string'
        ? request.dictationPanelToken.trim()
        : '';
    const panelAlreadyOpen = requestedDictationToken
      ? await consumeNotchDictationLease(tabId, requestedDictationToken)
      : false;
    if (requestedDictationToken && !panelAlreadyOpen)
      return { success: false, error: 'The dictation session expired. Start dictation again.' };
    const panelPromise =
      action === 'openOptions' || action === 'listOriginProcedures' || panelAlreadyOpen
        ? null
        : openSidePanelForTab(tabId, sender.tab.windowId);
    const tab = await chrome.tabs.get(tabId);
    if (!isUsablePanelTab(tab)) {
      if (panelPromise) await panelPromise.catch(() => {});
      return { success: false, error: 'Prompt Paul is not available on this page.' };
    }
    return ACTION_HANDLERS[action]({
      request,
      sender,
      tab,
      tabId,
      windowId: sender.tab.windowId,
      panelPromise,
      panelAlreadyOpen,
      executeTabContentExtraction,
      skillManager,
      createLease: createNotchDictationLease,
    });
  }
  return {
    syncDynamicNotchScript,
    handleNotchAction,
    isNotchActRunActive,
    updateNotchActState,
    activateNotchRunTab,
    invalidateNotchTabInjection: (tabId) => feedbackInjections.delete(tabId),
    handleNotchTabRemoved: (tabId) => {
      feedbackInjections.delete(tabId);
      messageQueues.delete(tabId);
      for (const [runId, tabs] of runTabs)
        if (tabs.delete(tabId) && !tabs.size) runTabs.delete(runId);
    },
  };
}
export const notchActionHandlers = {
  notchActRunStateQuery(request, sender, dependencies) {
    const runId = typeof request.runId === 'string' ? request.runId.slice(0, 128) : '';
    const tabId = sender?.tab?.id;
    const authorized =
      Boolean(runId) &&
      dependencies.isContentScriptSender?.(sender, dependencies.extensionOrigin) === true &&
      Number.isInteger(tabId);
    dependencies.sendResponse({
      active: authorized && dependencies.isNotchActRunActive?.(runId, tabId) === true,
    });
    return true;
  },
  notchAction(request, sender, dependencies) {
    dependencies
      .handleNotchAction(request, sender)
      .then((result) => {
        if (
          result?.success &&
          request?.notchAction !== 'listOriginProcedures' &&
          dependencies.trackFeatureUsed
        ) {
          try {
            Promise.resolve(dependencies.trackFeatureUsed('notch')).catch(() => {});
          } catch (_) {
            /* best effort */
          }
        }
        return dependencies.sendResponse(result);
      })
      .catch((error) => dependencies.sendResponse({ success: false, error: error.message }));
    return true;
  },
};
export const handleNotchMessage = actionDispatcher(notchActionHandlers);
