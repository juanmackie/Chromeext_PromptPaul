/** @fileoverview Side-panel chat entry point. Wires DOM references, shared */
/** @module chat */
import { setupThemeToggle } from './themeUtils.js';
import { loadingManager } from './loadingManager.js';
import { byId, refId } from './src/chat/ChatDom.js';
import { chatUI } from './src/chat/ChatUI.js';
import { getApiConfig } from './src/chat/ChatAPI.js';
import { profileStore, resolveUsableProfile } from './src/chat/ProfileStore.js';
import { StreamStateManager } from './src/chat/ChatStream.js';
import { chatComposer } from './src/chat/ChatComposer.js';
import { isPageActionsEnabled, initPageActionsToggle } from './src/chat/ChatPageAutomation.js';
import { initWebSearchToggle } from './src/chat/ChatGrounding.js';
import { initChatModelStatus } from './src/chat/ChatModelStatus.js';
import { initChatSetupGuide } from './src/chat/ChatSetupGuide.js';
import { initQuickActionsMenu } from './src/chat/ChatActionMenu.js';
import { restoreRunJournal } from './src/chat/ChatRunRecovery.js';
import { PanelActionTracker } from './src/chat/PanelActionTracker.js';
import { createRunController } from './src/chat/ChatRunController.js';
import { createSelectionController } from './src/chat/ChatSelectionController.js';
import { createPageController } from './src/chat/ChatPageController.js';
import { createAttachmentsController } from './src/chat/ChatAttachments.js';
import { createPanelActionsController } from './src/chat/ChatPanelActions.js';
import { createMessagingController } from './src/chat/ChatMessaging.js';
import { createStreamEventsController } from './src/chat/ChatStreamEvents.js';
import { createPinnedActionsController } from './src/chat/ChatPinnedActions.js';
import { createVoiceUiController } from './src/chat/ChatVoiceUi.js';
import { createMenusController } from './src/chat/ChatMenus.js';
import {
  initializeDevDiagnostics,
  installDevErrorHandlers,
  recordDevDiagnostic,
} from './src/utils/devDiagnostics.js';
async function getConversationConfig() {
  try {
    const profile = resolveUsableProfile(await profileStore.getSnapshot());
    if (profile) return { ...profile, profileId: profile.id };
  } catch (_) {
    /* Fall through to the authoritative config error path below. */
  }
  return getApiConfig();
}
void initializeDevDiagnostics('chat');
installDevErrorHandlers('chat');
const PANEL_OPENED_AT = performance.now();
document.addEventListener('DOMContentLoaded', () => {
  recordDevDiagnostic('chat_loaded', {
    href: window.location.href,
    userAgent: navigator.userAgent,
  });
  const REF_IDS = {
    selectedTextDiv: 'selectedText',
    instructionInput: 'instructionInput',
    submitBtn: 'submitBtn',
    darkThemeToggle: 'darkThemeToggle',
    setupGuideContainer: 'setup-guide',
    modelStatusElement: 'sidebar-model-status',
    modelModeElement: 'sidebar-mode-value',
    modelElement: 'sidebar-model-value',
    reasoningElement: 'sidebar-reasoning-value',
  };
  const REF_KEYS =
    'chatArea userInput sendButton selectedTextDiv selectedTextStrip selectedTextSnippet selectedTextRemoveButton instructionInput submitBtn chatMainArea oneoffInstructionArea addPageButton analyzeButton analyzeDropdown proofreadButton explainButton pinnedActionsContainer inputArea contextTray quickActionsRow clearButton customPromptsDropdown quickActionsSidebar quickActionsMenu pageActionsToggle webSearchToggle teachProcedureButton darkThemeToggle setupGuideContainer modelStatusElement modelModeElement modelElement reasoningElement'.split(
      ' '
    );
  const refs = Object.fromEntries(REF_KEYS.map((key) => [key, byId(REF_IDS[key] || refId(key))]));
  chatUI.initialize();
  initQuickActionsMenu(refs.quickActionsSidebar);
  const streamState = new StreamStateManager();
  streamState.setChatAreaRef(refs.chatArea);
  const state = {
    selectedText: null,
    tabId: null,
    selectionOwnsTabId: false,
    panelTabId: null,
    lastLoadedPageContext: null,
    lastLoadedPageRequest: null,
    pageContextHistoryMessage: null,
  };
  const chat = {
    refs,
    state,
    streamState,
    chatUI,
    processedPanelActions: new PanelActionTracker(),
    submittedDrafts: new Map(),
    toolsUsedByRun: new Map(),
    proceduresByRunId: new Map(),
    actOutcomesByRunId: new Map(),
    lastActOutcome: null,
    composer: null,
    setupGuide: null,
    conversationControls: null,
    voiceLoopManager: null,
  };
  Object.assign(chat, createRunController(chat));
  Object.assign(chat, createSelectionController(chat));
  Object.assign(chat, createPageController(chat));
  Object.assign(chat, createAttachmentsController(chat));
  Object.assign(chat, createPanelActionsController(chat));
  Object.assign(chat, createMessagingController(chat));
  Object.assign(chat, createStreamEventsController(chat));
  createMenusController(chat).init();
  chat.init();
  chat.composer = chatComposer.initComposer({
    container: refs.inputArea,
    tray: refs.contextTray,
    row: refs.quickActionsRow,
    chatArea: refs.chatArea,
    inputField: refs.userInput,
    overflowMenu: refs.quickActionsMenu,
    handlers: {
      onStop: () => chat.stopApiRequest(),
      onCancelActCorrection: () => chat.composer.clearActCorrection(),
      onAnalyze: () => chat.executeLastPageMode(),
      onMode: (modeKey) => chat.executeSelectedTextMode(modeKey),
      onPrompt: (instruction, actionLabel) => chat.sendComposerPrompt(instruction, actionLabel),
      getRunActOutcome: (runId) => chat.getRunActOutcome(runId),
      onActFreshInspection: (actOutcome) => chat.onActFreshInspection(actOutcome),
      onPageSummary: () => void chat.runStarterPageSummary(),
      onAskPage: () => void chat.runStarterAskPage(),
      onActPage: () => void chat.toggleActStarter(),
      onEdit: (instruction, request) => {
        const context = request?.context;
        if (context?.type === 'selected_text') chat.applySelectedTextContext(context.text);
        if (context?.type === 'document' && !chat.composer.getPendingDocument())
          chat.composer.setPendingDocument({
            name: context.metadata?.name || 'document',
            text: String(context.text || ''),
            truncated: false,
          });
        refs.userInput.value = instruction || '';
        refs.userInput.dispatchEvent(new Event('input'));
        refs.userInput.focus();
      },
      onDetachPage: () => chat.detachPageContext(),
      onPinContext: () => chat.pinAttachedContext(),
      onSaveSkill: (instruction, request, runId) => {
        const sourceRequest = request?.promptRequest || request;
        const fullInstruction =
          typeof sourceRequest?.instruction === 'string' ? sourceRequest.instruction : instruction;
        chat.openSaveWorkflowSkillDialog({ instruction: fullInstruction, runId });
      },
    },
  });
  chat.setupGuide = initChatSetupGuide({
    container: refs.setupGuideContainer,
    onSuggestion: (suggestion) => {
      if (suggestion.id === 'page-summarize') return chat.runStarterPageSummary();
      if (suggestion.id === 'ask-page') return chat.runStarterAskPage();
      if (suggestion.id === 'act-page') return chat.toggleActStarter();
    },
  });
  isPageActionsEnabled().then((enabled) => chat.composer.setActEnabled(enabled));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.pageActionsEnabled) {
      const enabled = Boolean(changes.pageActionsEnabled.newValue);
      chat.composer.setActEnabled(enabled);
      if (!enabled && chat.composer.getActCorrection())
        chat.composer.clearActCorrection({ clearInput: false });
    }
  });
  initPageActionsToggle(refs.pageActionsToggle, loadingManager);
  initWebSearchToggle(refs.webSearchToggle, loadingManager);
  refs.teachProcedureButton?.addEventListener(
    'click',
    () => void chat.toggleProcedureCapture(refs.teachProcedureButton)
  );
  if (refs.darkThemeToggle) setupThemeToggle(refs.darkThemeToggle);
  initChatModelStatus({
    statusElement: refs.modelStatusElement,
    modeElement: refs.modelModeElement,
    modelElement: refs.modelElement,
    reasoningElement: refs.reasoningElement,
  });
  chat.conversationControls = chatComposer.createConversationController({
    button: refs.clearButton,
    isBusy: chat.isResponseBusy,
    getConfig: getConversationConfig,
    stop: chat.stopApiRequest,
    resetHermes: async (profileId) => {
      const response = await chrome.runtime.sendMessage({
        action: 'endHermesConversation',
        profileId,
      });
      if (!response?.success)
        throw new Error(response?.error || 'Hermes could not start a new chat.');
    },
    clearLocal: () => {
      chat.clearSubmittedDrafts();
      chatUI.clearChat();
      chat.composer.clearActCorrection();
      streamState.startNewConversation();
      chat.clearCurrentMediaData();
      chat.composer.clearPendingDocument();
      if (state.lastLoadedPageContext) chat.detachPageContext(true);
      chat.clearSelectedTextState();
    },
    onError: (error) =>
      loadingManager.showToast(`Could not start a new chat: ${error.message}`, 'error'),
  });
  refs.clearButton?.addEventListener('click', chat.conversationControls.handleClick);
  void chat.conversationControls.refresh();
  profileStore.subscribe(() => void chat.conversationControls?.refresh());
  chat.consumePendingPanelActionOnLoad();
  createPinnedActionsController(chat);
  Object.assign(chat, createVoiceUiController(chat));
  void restoreRunJournal(
    refs.chatArea,
    chat.resumeActCheckpoint,
    chat.watchActiveRun,
    chat.restoreTerminalRun
  );
  recordDevDiagnostic('panel_ready', {
    openMs: Math.round(performance.now() - PANEL_OPENED_AT),
  });
});
