/** @fileoverview Background Service Worker entry point for Prompt Paul. @module background */
import { MAX_IMPORTED_RECORDS } from './src/options/OptionsLimits.js';
import { isExtensionSender } from './src/utils/runtimeAuthorization.js';
import { randomId } from './src/utils/ids.js';
import { getHermesEndpoint } from './src/utils/profileRouting.js';
import { registerEvalRunHook } from './src/utils/evalHook.js';
import {
  clearDevDiagnostics,
  disableDevDiagnostics,
  enableDevDiagnostics,
  getDevDiagnostics,
  initializeDevDiagnostics,
  installDevErrorHandlers,
} from './src/utils/devDiagnostics.js';
import { PageTabController } from './src/orchestrator/PageTabController.js';
import RunOrchestrator from './src/orchestrator/RunOrchestrator.js';
import { HermesTransport, supportsHermesClientTools } from './src/orchestrator/HermesTransport.js';
import { getDefaultMemoryStore } from './src/memory/index.js';
import {
  createRecentWorkTracker,
  isRecentWorkEnabled,
  loadRecentWork,
  RECENT_WORK_ENABLED_KEY,
  RECENT_WORK_ENTRIES_KEY,
} from './src/context/index.js';
import { createExtractionService, createSearchService } from './src/background/extraction.js';
import { createCapabilityFlagCache } from './src/background/capabilityFlagCache.js';
import { createNotchService } from './src/background/notch.js';
import { createActNotificationController } from './src/background/actNotifications.js';
import { createMenuController } from './src/background/contextMenus.js';
import {
  ensurePageActionContentScript,
  invalidatePageActionReadiness,
  pageActionAvailabilityProvider,
  pageActionDocumentProvider,
  pageActionSitePolicyProvider,
  pageActionStrictModeProvider,
  pageFrameCoordinator,
  createPageActionExecutor,
} from './src/background/pageAction.js';
import {
  captureRunPageScreenshot,
  getExtensionOrigin,
  openChatWithContext,
} from './src/background/panelTabs.js';
import { handleExternalPanelMessage } from './src/background/panelMessages.js';
import { createProviderRuntime, resolveStoredRunConfig } from './src/background/providerRuntime.js';
import { createSkillManager } from './src/background/skillManager.js';
import { callUserDefinedEndpoint } from './src/background/tools.js';
import { trackActRunOutcome } from './src/background/analytics.js';
import { createMessageRouter } from './src/background/messageRouter.js';
import { createSyncRuntime } from './src/background/syncRuntime.js';

void initializeDevDiagnostics('background');
installDevErrorHandlers('background');
globalThis.promptPaulDevDiagnostics = {
  enable: enableDevDiagnostics,
  disable: disableDevDiagnostics,
  clear: clearDevDiagnostics,
  get: getDevDiagnostics,
};
const injectExtractionScripts = (tabId) =>
  chrome.scripting.executeScript({
    target: { tabId },
    files: [
      'libs/readability.js',
      'libs/turndown.js',
      'content_script_site_formatters.js',
      'content_script_unified.js',
    ],
  });
const pageTabController = new PageTabController();
const providerRuntime = createProviderRuntime({ HermesTransport });
const { codexAuthManager, hermesTransport } = providerRuntime;
const skillManager = createSkillManager({ maxImportedRecords: MAX_IMPORTED_RECORDS });
const extractionService = createExtractionService({ injectScripts: injectExtractionScripts });
const { executeTabContentExtraction } = extractionService;
let runOrchestrator = null;
const notchService = createNotchService({
  executeTabContentExtraction,
  getRunOrchestrator: () => runOrchestrator,
  skillManager,
});
const actNotificationController = createActNotificationController({ chrome, logger: console });
const menuController = createMenuController({ executeTabContentExtraction });
const pageActionExecutor = createPageActionExecutor({ getRunOrchestrator: () => runOrchestrator });
const searchService = createSearchService({ executeTabContentExtraction });
const capabilityFlagCache = createCapabilityFlagCache();
pageTabController.ensureTabReady = ensurePageActionContentScript;
runOrchestrator = new RunOrchestrator(skillManager, {
  codexAuthProvider: (profileId) => codexAuthManager.getValidAuth(profileId),
  hermesTransport,
  hermesClientToolsProvider: async (config) => {
    const capabilities = await hermesTransport.getCapabilities({
      id: config?.profileId,
      hermesEndpoint: getHermesEndpoint(config),
      hermesProfile: config?.hermesProfile,
      hermesRemoteConfirmed: config?.hermesRemoteConfirmed === true,
    });
    return supportsHermesClientTools(capabilities) ? capabilities : false;
  },
  userToolExecutor: (tool, args) =>
    callUserDefinedEndpoint(tool.endpointUrl, args, tool.httpMethod),
  ...searchService,
  webSearchStatusProvider: capabilityFlagCache.webSearchStatusProvider(() =>
    searchService.webSearchStatusProvider()
  ),
  pageScreenshotCapture: captureRunPageScreenshot,
  pageActionStrictModeProvider,
  pageActionAvailabilityProvider,
  pageActionDocumentProvider,
  pageActionExecutor,
  memoryStore: capabilityFlagCache.wrapMemoryStore(getDefaultMemoryStore()),
  pageActionSitePolicyProvider,
  recentWorkLoader: () => loadRecentWork(chrome.storage.local),
  recentWorkEnabledProvider: capabilityFlagCache.recentWorkEnabledProvider(() =>
    isRecentWorkEnabled(chrome.storage.local)
  ),
  pageTabExecutor: (runId, actionName, args, options = {}) =>
    pageTabController.execute(runId, actionName, { ...args, signal: options.signal }),
  pageTabRunRegistrar: (runId, sourceTabId, options = {}) => {
    pageTabController.registerRun(runId, sourceTabId, options);
    if (options.errand !== true) notchService.activateNotchRunTab(String(runId), sourceTabId);
  },
  pageTabRunDisposer: (runId) => {
    pageFrameCoordinator.deleteRun(runId);
    return Promise.all(
      pageTabController
        .getOwnedTabIds(runId)
        .map((tabId) =>
          pageActionExecutor(tabId, 'clearPageActionSession', {}, { runId }).catch(() => undefined)
        )
    ).finally(() => pageTabController.disposeRun(runId));
  },
  pageActionTabFailureHandler: (runId, tabId, failure) =>
    pageTabController.quarantine(runId, tabId, failure),
  actRunOutcomeTracker: (aggregate) => void trackActRunOutcome(aggregate),
  pageActionActivityHandler: (run, event) => {
    notchService.updateNotchActState(run, event);
    actNotificationController.handleActActivity(run, event);
  },
});
registerEvalRunHook({
  getExtensionOrigin,
  isExtensionSender,
  resolveStoredRunConfig,
  runOrchestrator,
  createOwnerToken: randomId,
});
const syncRuntime = createSyncRuntime({ chromeApi: chrome });
const routeRuntimeMessage = createMessageRouter({
  syncRuntime,
  runOrchestrator,
  skillManager,
  executeTabContentExtraction,
  handleNotchAction: notchService.handleNotchAction,
  isNotchActRunActive: notchService.isNotchActRunActive,
  getRunJournalStorageKey: RunOrchestrator.getRunJournalStorageKey,
  supportsHermesClientTools,
  providerRuntime,
});
chrome.runtime.onMessage.addListener((request, sender, sendResponse) =>
  routeRuntimeMessage(request, sender, sendResponse)
);
void syncRuntime.start();

const { queueMenuRebuild, handleContextMenuClick } = menuController;
const { syncDynamicNotchScript, handleNotchTabRemoved, invalidateNotchTabInjection } = notchService;
const { invalidateExtractionDependencies } = extractionService;
const recentWorkTracker = createRecentWorkTracker({ storage: chrome.storage.local });
const TAB_VISIT_DEBOUNCE_MS = 150;
const pendingTabVisitTimers = new Map();
const clearPendingTabVisit = (tabId) => {
  const timer = pendingTabVisitTimers.get(tabId);
  if (timer === undefined) return;
  clearTimeout(timer);
  pendingTabVisitTimers.delete(tabId);
};
const trackTab = (tabId) =>
  chrome.tabs
    .get(tabId)
    .then((tab) => recentWorkTracker.track(tab))
    .catch(() => {});
const scheduleTrackTab = (tabId) => {
  if (pendingTabVisitTimers.has(tabId)) return;
  const timer = setTimeout(() => {
    pendingTabVisitTimers.delete(tabId);
    void trackTab(tabId);
  }, TAB_VISIT_DEBOUNCE_MS);
  pendingTabVisitTimers.set(tabId, timer);
};
chrome.sidePanel.setOptions({ path: 'chat.html' }).catch((error) => console.error(error));
chrome.runtime.onInstalled.addListener(async (details) => {
  await queueMenuRebuild('onInstalled');
  if (details.reason === 'install') {
    const existing = await chrome.storage.local.get(['notchEnabled']);
    if (typeof existing.notchEnabled === 'undefined')
      await chrome.storage.local.set({ notchEnabled: false });
    chrome.tabs.create({ url: chrome.runtime.getURL('options.html?firstRun=1') });
  }
  await syncDynamicNotchScript();
});
chrome.runtime.onStartup.addListener(async () => {
  await queueMenuRebuild('onStartup');
  await syncDynamicNotchScript();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[RECENT_WORK_ENABLED_KEY] || changes[RECENT_WORK_ENTRIES_KEY]) {
    recentWorkTracker.handleStorageChange(changes, area);
  }
  if (changes.pageActionSitePolicies) {
    const policies = changes.pageActionSitePolicies.newValue || {};
    try {
      runOrchestrator.applySitePolicyChange(policies);
    } catch (error) {
      console.warn('[Act] Could not apply live site-policy tightening:', error?.message || error);
    }
  }
  if (changes.instructions) void queueMenuRebuild('instructions-changed');
  if (changes.notchEnabled)
    void syncDynamicNotchScript().catch((error) =>
      console.warn(
        'Prompt Paul: Could not update the optional notch script:',
        error?.message || error
      )
    );
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' || typeof changeInfo.url === 'string') {
    invalidatePageActionReadiness(tabId);
    invalidateNotchTabInjection(tabId);
    invalidateExtractionDependencies(tabId);
  }
  if (
    changeInfo.status === 'complete' ||
    typeof changeInfo.url === 'string' ||
    typeof changeInfo.title === 'string'
  )
    scheduleTrackTab(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  clearPendingTabVisit(tabId);
  invalidatePageActionReadiness(tabId);
  handleNotchTabRemoved(tabId);
  invalidateExtractionDependencies(tabId);
  void recentWorkTracker.flush();
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  clearPendingTabVisit(tabId);
  void trackTab(tabId).then(() => recentWorkTracker.flush());
  chrome.sidePanel
    .setOptions({ tabId, path: 'chat.html', enabled: true })
    .catch((error) => console.error(`Error setting side panel options for tab ${tabId}:`, error));
});
// Best-effort flush before worker suspension; Chrome may still terminate a worker without firing it.
chrome.runtime.onSuspend?.addListener?.(() => {
  void recentWorkTracker.flush();
});
chrome.contextMenus.onClicked.addListener(handleContextMenuClick);
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || tab.id === -1 || tab.id === undefined) return;
  try {
    await openChatWithContext({ tabId: tab.id, windowId: tab.windowId });
  } catch (error) {
    console.error('Background: Failed to open chat from toolbar action:', error);
  }
});
chrome.runtime.onMessageExternal.addListener((request, sender, sendResponse) =>
  handleExternalPanelMessage(request, sender, { openChatWithContext, sendResponse })
);
