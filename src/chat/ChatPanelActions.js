/** @fileoverview Incoming panel/notch action handlers: selected text, media for */
/** @module ChatPanelActions */
import { loadingManager } from '../../loadingManager.js';
import { normalizeToolChoice } from '../utils/toolChoiceBuilder.js';
import { buildExplainPrompt } from '../prompts.js';
import { getMediaAnalysisPrompt } from './ChatMedia.js';
import { buildSmartPromptRequest, pageMetadata } from './ChatPageActions.js';
import { setPageActionsEnabled } from './ChatPageAutomation.js';
import { openProcedurePreview } from './ChatProcedurePreview.js';
import { summarizeWorkflowProcedure } from './ChatWorkflowSkills.js';
import { trackInstructionUsage } from './ChatUsageAnalytics.js';
import { PRESET_MODES } from './ChatSelectionController.js';
import { showChatArea, showOneOffArea } from './ChatDom.js';
const PENDING_PANEL_ACTION_KEY = 'pendingPanelAction';
export function createPanelActionsController(chat) {
  const { refs, state, streamState, chatUI } = chat;
  const showChat = () => showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
  const pageContextRequest = (instruction, pageData) => ({
    instruction,
    context: {
      type: 'page_content',
      text: String(pageData.content).slice(0, 200_000),
      metadata: pageMetadata(pageData),
    },
  });
  const enableActIfRequested = async (request) => {
    if (request.act === true) await setPageActionsEnabled(true, loadingManager);
  };
  function applySetSelectedTextAction(request) {
    if (!chat.processedPanelActions.accept(request.actionId)) return false;
    state.selectedText = request.selectedText || '';
    state.tabId = request.tabId;
    state.selectionOwnsTabId = true;
    chat.refreshSelectedTextActionState();
    if (request.textPrompt && request.textPrompt.trim()) {
      const instruction = request.textPrompt.trim();
      if (chat.getSelectedText()) void chat.runSelectedTextPrompt(instruction, 'auto', 'deep link');
      else void chat.makeApiCall({ instruction, context: { type: 'previous_response' } }, 'auto');
    }
    if (request.mediaData) {
      chat.setCurrentMediaData(request.mediaData);
      showChat();
      if (request.mediaData.error)
        chatUI.addMessage(
          'System',
          `❌ Error loading ${request.mediaData.type}: ${request.mediaData.error}`
        );
      else if (request.mediaData.base64) chatUI.addMediaPreview(request.mediaData);
    } else if (request.fromStartChat) {
      showChat();
      streamState.startNewConversation();
      chat.clearCurrentMediaData();
    } else {
      refs.selectedTextDiv.textContent = state.selectedText;
      showOneOffArea(refs.chatMainArea, refs.oneoffInstructionArea);
    }
    return true;
  }
  function applySetMediaForAnalysisAction(request) {
    if (!chat.processedPanelActions.accept(request.actionId)) {
      console.log('Chat: Ignoring duplicate setMediaForAnalysis actionId:', request.actionId);
      return false;
    }
    const mediaData = request.mediaData || {};
    state.tabId = request.tabId;
    state.selectionOwnsTabId = false;
    showChat();
    if (mediaData.loading) chatUI.addMessage('System', `Loading ${mediaData.type} for analysis...`);
    else if (mediaData.error)
      chatUI.addMessage('System', `Error loading ${mediaData.type}: ${mediaData.error}`);
    else if (mediaData.base64 || mediaData.textPrompt || mediaData.promptRequest) {
      if (mediaData.base64) {
        chat.setCurrentMediaData(mediaData);
        chatUI.addMediaPreview(mediaData);
      }
      const activeMedia = () => streamState.getMediaData();
      const requestFor = (instruction) =>
        mediaData.promptRequest || { instruction, context: { type: 'media' } };
      const sendMedia = (promptRequest, toolChoice = 'auto') => {
        const media = activeMedia();
        if (media) chat.makeApiCallWithMedia(promptRequest, media, toolChoice);
        else chat.makeApiCall(promptRequest, toolChoice);
      };
      if (mediaData.actionType === 'custom' && mediaData.instructionId) {
        chrome.storage.local.get(['instructions'], (result) => {
          const instruction = (result.instructions || []).find(
            (entry) => entry.id === mediaData.instructionId
          );
          let instructionToolChoice = 'auto';
          let promptRequest = mediaData.promptRequest;
          let analysisPrompt;
          if (instruction) {
            analysisPrompt = mediaData.textPrompt || instruction.content;
            instructionToolChoice = normalizeToolChoice(instruction.tool_choice);
            promptRequest = promptRequest
              ? { ...promptRequest, instruction: instruction.content }
              : { instruction: analysisPrompt, context: { type: 'media' } };
            chatUI.addMessage('System', `Using custom instruction: "${instruction.name}"`);
          } else {
            analysisPrompt =
              mediaData.textPrompt || getMediaAnalysisPrompt('default', activeMedia());
            promptRequest = requestFor(analysisPrompt);
          }
          sendMedia(promptRequest, instructionToolChoice);
        });
        return true;
      }
      const [mode, status] =
        mediaData.actionType === 'summarize'
          ? ['summarize', 'Summarizing...']
          : mediaData.actionType === 'explain'
            ? ['explain', 'Explaining...']
            : ['default', 'Analyzing...'];
      const analysisPrompt = mediaData.textPrompt || getMediaAnalysisPrompt(mode, activeMedia());
      chatUI.addMessage('System', status);
      const promptRequest = requestFor(analysisPrompt);
      sendMedia(promptRequest);
    }
    return true;
  }
  function applyNotchOpenActions(request) {
    if (!chat.processedPanelActions.accept(request.actionId)) return false;
    state.tabId = request.tabId;
    state.selectionOwnsTabId = false;
    showChat();
    const actionMenu = document.getElementById('quick-actions-more');
    if (actionMenu && actionMenu.getAttribute('aria-expanded') !== 'true') actionMenu.click();
    return true;
  }
  function applyNotchInstructionAction(request) {
    if (!chat.processedPanelActions.accept(request.actionId)) return false;
    const textPrompt = String(request.textPrompt || '')
      .trim()
      .slice(0, 20_000);
    if (!textPrompt) {
      loadingManager.showToast('An instruction is required.', 'warning');
      return false;
    }
    state.tabId = request.tabId;
    state.selectionOwnsTabId = false;
    const selected = String(request.selectedText || '')
      .trim()
      .slice(0, 20_000);
    const pageData = request.pageData || {};
    if (request.includePageContext === true) {
      if (pageData.isPdf && pageData.pdfUrl) {
        void (async () => {
          await enableActIfRequested(request);
          await chat.loadPdfContent(pageData, null, textPrompt);
        })();
        return true;
      }
      if (!pageData.success || !pageData.content) {
        loadingManager.showToast('No page content was available for dictation.', 'error');
        return false;
      }
      void (async () => {
        await enableActIfRequested(request);
        await chat.makeApiCall(pageContextRequest(textPrompt, pageData), 'auto');
      })();
      return true;
    }
    if (selected && request.act !== true) {
      showChat();
      void chat.makeApiCall(
        { instruction: textPrompt, context: { type: 'selected_text', text: selected } },
        'auto'
      );
      return true;
    }
    showChat();
    void (async () => {
      await enableActIfRequested(request);
      refs.userInput.value = textPrompt;
      refs.userInput.dispatchEvent(new Event('input'));
      await chat.sendMessage();
    })().catch((error) => {
      loadingManager.showToast(`Could not send instruction: ${error.message}`, 'error');
    });
    return true;
  }
  function applyNotchPinnedAction(request) {
    if (!chat.processedPanelActions.accept(request.actionId)) return false;
    const instructionId = String(request.instructionId || '').trim();
    if (!instructionId) {
      loadingManager.showToast('Pinned prompt is not available.', 'warning');
      return false;
    }
    state.tabId = request.tabId;
    const pinnedSelection = String(request.selectedText || '')
      .trim()
      .slice(0, 20_000);
    if (pinnedSelection) {
      state.selectedText = pinnedSelection;
      chat.refreshSelectedTextActionState();
    }
    state.selectionOwnsTabId = Boolean(pinnedSelection);
    showChat();
    chrome.storage.local.get(['instructions'], (result) => {
      if (chrome.runtime.lastError) {
        loadingManager.showToast('Could not load the pinned prompt.', 'error');
        return;
      }
      const instruction = (result.instructions || []).find(
        (entry) => String(entry?.id || '') === instructionId
      );
      if (!instruction) {
        loadingManager.showToast('Pinned prompt is no longer available.', 'warning');
        return;
      }
      const pageData = request.pageData || {};
      if (!pinnedSelection && !chat.hasConversation() && pageData.success && pageData.content) {
        trackInstructionUsage(instruction.id, 'notch');
        void chat.makeApiCall(
          pageContextRequest(instruction.content, pageData),
          normalizeToolChoice(instruction.tool_choice)
        );
        return;
      }
      void chat.executeSelectedTextInstruction(instruction, 'notch');
    });
    return true;
  }
  function applyNotchSelectionAction(request) {
    if (!chat.processedPanelActions.accept(request.actionId)) return false;
    const text = String(request.selectedText || '')
      .trim()
      .slice(0, 20_000);
    if (!text) {
      loadingManager.showToast('Select text first.', 'warning');
      return false;
    }
    state.selectedText = text;
    state.tabId = request.tabId;
    state.selectionOwnsTabId = true;
    chat.refreshSelectedTextActionState();
    showChat();
    void chat.runSelectedTextPrompt(
      buildExplainPrompt('selected text'),
      'auto',
      'explain selected text'
    );
    return true;
  }
  function applyNotchPageAction(request) {
    if (!chat.processedPanelActions.accept(request.actionId)) return false;
    const response = request.pageData || {};
    if (response.isPdf) {
      state.tabId = request.tabId;
      state.selectionOwnsTabId = false;
      showChat();
      void chat.executePagePresetMode('summary');
      return true;
    }
    if (!response.success || !response.content) {
      loadingManager.showToast(response.error || 'No page content was available.', 'error');
      return false;
    }
    const metadata = pageMetadata(response);
    const promptRequest = buildSmartPromptRequest(
      'summary',
      String(response.content).slice(0, 200_000),
      metadata,
      PRESET_MODES
    );
    state.tabId = request.tabId;
    state.selectionOwnsTabId = false;
    showChat();
    chatUI.addMessage('System', 'Summarizing page…');
    void chat.makeApiCall(promptRequest, 'auto');
    return true;
  }
  function applyNotchProcedureAction(request) {
    if (!chat.processedPanelActions.accept(request.actionId)) return false;
    const skillName = String(request.skillName || '')
      .trim()
      .slice(0, 64);
    if (!skillName) {
      loadingManager.showToast('Saved workflow is not available.', 'warning');
      return false;
    }
    state.tabId = request.tabId;
    state.selectionOwnsTabId = false;
    showChat();
    void (async () => {
      const savedProcedure = await chat.getSavedSkillProcedure?.(skillName);
      if (!savedProcedure) {
        loadingManager.showToast('Saved workflow is no longer available.', 'warning');
        return;
      }
      const preview = summarizeWorkflowProcedure(savedProcedure);
      openProcedurePreview({
        host: refs.inputArea,
        preview,
        onRun: (values) =>
          chat.makeApiCall(
            { instruction: `Run saved workflow "${skillName}".` },
            'auto',
            skillName,
            undefined,
            null,
            values
          ),
        onRunWithModel: () =>
          chat.makeApiCall(
            { instruction: `Run saved workflow "${skillName}".` },
            'auto',
            skillName
          ),
      });
    })().catch((error) => {
      loadingManager.showToast(`Could not open workflow: ${error.message}`, 'error');
    });
    return true;
  }
  const pendingActionHandlers = {
    setSelectedText: applySetSelectedTextAction,
    setMediaForAnalysis: applySetMediaForAnalysisAction,
    notchOpenActions: applyNotchOpenActions,
    notchInstructionAction: applyNotchInstructionAction,
    notchPinnedAction: applyNotchPinnedAction,
    notchSelectionAction: applyNotchSelectionAction,
    notchPageAction: applyNotchPageAction,
    notchProcedureAction: applyNotchProcedureAction,
  };
  function consumePendingPanelAction(pendingAction) {
    if (!pendingAction || !pendingActionHandlers[pendingAction.action]) return;
    if (pendingAction.queuedAt && Date.now() - pendingAction.queuedAt > 30000) {
      console.warn('Chat: Dropping stale queued action:', pendingAction.action);
      if (chrome.storage?.session) chrome.storage.session.remove([PENDING_PANEL_ACTION_KEY]);
      return;
    }
    if (pendingAction.tabId && state.panelTabId && pendingAction.tabId !== state.panelTabId) return;
    const consumed = pendingActionHandlers[pendingAction.action](pendingAction);
    if (chrome.storage?.session) chrome.storage.session.remove([PENDING_PANEL_ACTION_KEY]);
    console.log('Chat: Consumed pending panel action:', pendingAction.action, { consumed });
  }
  function consumePendingPanelActionOnLoad() {
    if (!chrome.storage?.session) return;
    chrome.storage.session.get([PENDING_PANEL_ACTION_KEY], (result) => {
      consumePendingPanelAction(result?.[PENDING_PANEL_ACTION_KEY]);
    });
  }
  if (chrome.storage?.session)
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'session') return;
      const pending = changes[PENDING_PANEL_ACTION_KEY];
      if (pending?.newValue) consumePendingPanelAction(pending.newValue);
    });
  return {
    applySetSelectedTextAction,
    applySetMediaForAnalysisAction,
    applyNotchOpenActions,
    applyNotchInstructionAction,
    applyNotchPinnedAction,
    applyNotchSelectionAction,
    applyNotchPageAction,
    applyNotchProcedureAction,
    consumePendingPanelAction,
    consumePendingPanelActionOnLoad,
  };
}
