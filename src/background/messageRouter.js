/** @fileoverview Declarative runtime message router merging capability action tables. @module messageRouter */
import {
  getDevDiagnosticsStatus,
  recordDevDiagnostic,
  recordRemoteDevDiagnostic,
} from '../utils/devDiagnostics.js';
import {
  isContentScriptSender,
  isExtensionSender,
  isRunOwner,
  requestMatchesSenderTab,
} from '../utils/runtimeAuthorization.js';
import {
  getHermesEndpoint,
  getProfileToolSupport,
  resolvePreferredProfile,
} from '../utils/profileRouting.js';
import { fetchAvailableModels } from '../utils/modelDiscovery.js';
import { removeProfileHermesState, validateHermesKey } from '../utils/hermesKeys.js';
import {
  clearPageActionCheckpoint,
  getPageActionCheckpoint,
} from '../utils/pageActionCheckpoint.js';
import { getPageActionSiteOrigin } from '../utils/pageActionSitePolicies.js';
import { friendlyRuntimeErrorMessage } from '../utils/runtimeErrors.js';
import { randomId } from '../utils/ids.js';
import { rejectUnauthorizedMessage } from './messageUtils.js';
import { trackFeatureUsed, trackInstructionUsageById } from './analytics.js';
import {
  getHermesCredential,
  removeHermesCredential,
  setHermesCredential,
  resolveStoredRunConfig,
} from './providerRuntime.js';
import {
  getExtensionOrigin,
  openChatInTab,
  openChatWithContext,
  openPromptPaulForSelection,
  resolvePanelTabId,
} from './panelTabs.js';
import { pageActionDocumentProvider, pageActionSitePolicyStore } from './pageAction.js';
import {
  analyticsActionHandlers,
  devDiagnosticsActionHandlers,
  improveInstructionActionHandlers,
  pageContentActionHandlers,
  panelActionHandlers,
  searchActionHandlers,
  skillActionHandlers,
} from './panelMessages.js';
import { notchActionHandlers } from './notch.js';
import { improveInstructionForProfile, providerActionHandlers } from './providerMessages.js';
import { pageActionActionHandlers, runActionHandlers } from './runMessages.js';
import { syncActionHandlers } from './syncMessages.js';
export function createMessageRouter({
  runOrchestrator,
  skillManager,
  executeTabContentExtraction,
  handleNotchAction,
  isNotchActRunActive,
  getRunJournalStorageKey,
  supportsHermesClientTools,
  providerRuntime,
  syncRuntime,
}) {
  const extensionOrigin = getExtensionOrigin();
  const handlers = {
    ...devDiagnosticsActionHandlers,
    ...notchActionHandlers,
    ...improveInstructionActionHandlers,
    ...panelActionHandlers,
    ...analyticsActionHandlers,
    ...pageContentActionHandlers,
    ...skillActionHandlers,
    ...searchActionHandlers,
    ...providerActionHandlers,
    ...runActionHandlers,
    ...pageActionActionHandlers,
    ...syncActionHandlers,
  };
  const earlyActions = new Set([
    ...Object.keys(devDiagnosticsActionHandlers),
    ...Object.keys(notchActionHandlers),
    ...Object.keys(improveInstructionActionHandlers),
  ]);
  const base = {
    extensionOrigin,
    isExtensionSender,
    isContentScriptSender,
    requestMatchesSenderTab,
    rejectUnauthorizedMessage,
    recordRemoteDevDiagnostic,
    getDevDiagnosticsStatus,
    handleNotchAction,
    isNotchActRunActive,
    improveInstructionForProfile,
    trackFeatureUsed,
    chrome,
    openChatInTab,
    openChatWithContext,
    openPromptPaulForSelection,
    resolvePanelTabId,
    trackInstructionUsageById,
    executeTabContentExtraction,
    friendlyRuntimeErrorMessage,
    skillManager,
    ...providerRuntime,
    fetchAvailableModels,
    getHermesCredential,
    getHermesEndpoint,
    removeHermesCredential,
    removeProfileHermesState,
    setHermesCredential,
    supportsHermesClientTools,
    syncRuntime,
    validateHermesKey,
    clearPageActionCheckpoint,
    getPageActionCheckpoint,
    getRunJournalStorageKey,
    randomId,
    resolveStoredRunConfig,
    runOrchestrator,
    isAuthorizedRunRequest: (request, sender) =>
      isRunOwner(runOrchestrator.activeRuns.get(request?.runId), request, sender, extensionOrigin),
    getPageActionSiteOrigin,
    getProfileToolSupport,
    pageActionDocumentProvider,
    pageActionSitePolicyStore,
    resolvePreferredProfile,
  };
  return (request, sender, sendResponse) => {
    const action = typeof request?.action === 'string' ? request.action : '';
    const handler = Object.hasOwn(handlers, action) ? handlers[action] : null;
    const extensionPageSender = isExtensionSender(sender, extensionOrigin);
    const dependencies = { ...base, sendResponse, extensionPageSender };
    if (earlyActions.has(action)) return handler ? handler(request, sender, dependencies) : null;
    recordDevDiagnostic('runtime_message_received', {
      action: request?.action,
      sender: {
        extensionPage: extensionPageSender,
        contentScript: isContentScriptSender(sender, extensionOrigin),
        tabId: sender?.tab?.id || null,
        frameId: sender?.frameId || 0,
      },
      requestKeys: request && typeof request === 'object' ? Object.keys(request).sort() : [],
    });
    return handler ? handler(request, sender, dependencies) : undefined;
  };
}
