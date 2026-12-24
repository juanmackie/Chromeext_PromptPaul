/** @fileoverview Incoming panel/notch action handlers: selected text, media for */
/** @module ChatPanelActions */
import { loadingManager } from '../../loadingManager.js';
import { normalizeToolChoice } from '../utils/toolChoiceBuilder.js';
import { buildExplainPrompt } from '../prompts.js';
import { getMediaAnalysisPrompt } from './ChatMedia.js';
import { buildSmartPromptRequest, pageMetadata } from './ChatPageActions.js';
import { setPageActionsEnabled } from './ChatPageAutomation.js';
import { trackInstructionUsage } from './ChatUsageAnalytics.js';
import { PRESET_MODES } from './ChatSelectionController.js';
import { showChatArea, showOneOffArea } from './ChatDom.js';
const PENDING_PANEL_ACTION_KEY = 'pendingPanelAction';
// prettier-ignore
export function createPanelActionsController(chat) {
  const { refs, state, streamState, chatUI } = chat;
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
      showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
      if (streamState.getMediaData().error)
        chatUI.addMessage('System', `❌ Error loading ${streamState.getMediaData().type}: ${streamState.getMediaData().error}`);
      else if (streamState.getMediaData().base64) chatUI.addMediaPreview(streamState.getMediaData());
    } else if (request.fromStartChat) {
      showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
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
    showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
    if (mediaData.loading) chatUI.addMessage('System', `Loading ${mediaData.type} for analysis...`);
    else if (mediaData.error) chatUI.addMessage('System', `Error loading ${mediaData.type}: ${mediaData.error}`);
    else if (mediaData.base64 || mediaData.textPrompt || mediaData.promptRequest) {
      if (mediaData.base64) {
        chat.setCurrentMediaData(mediaData);
        chatUI.addMediaPreview(streamState.getMediaData());
      }
      let analysisPrompt;
      if (mediaData.actionType === 'custom' && mediaData.instructionId) {
        chrome.storage.local.get(['instructions'], (result) => {
          const instructions = result.instructions || [];
          const instruction = instructions.find((i) => i.id === mediaData.instructionId);
          let instructionToolChoice = 'auto';
          let promptRequest = mediaData.promptRequest;
          if (instruction) {
            analysisPrompt = mediaData.textPrompt || instruction.content;
            instructionToolChoice = normalizeToolChoice(instruction.tool_choice);
            promptRequest = promptRequest
              ? { ...promptRequest, instruction: instruction.content }
              : { instruction: analysisPrompt, context: { type: 'media' } };
            chatUI.addMessage('System', `Using custom instruction: "${instruction.name}"`);
          } else {
            analysisPrompt = mediaData.textPrompt || getMediaAnalysisPrompt('default', streamState.getMediaData());
            promptRequest = promptRequest || {
              instruction: analysisPrompt,
              context: { type: 'media' },
            };
          }
          if (streamState.getMediaData()) chat.makeApiCallWithMedia(promptRequest, streamState.getMediaData(), instructionToolChoice);
          else chat.makeApiCall(promptRequest, instructionToolChoice);
        });
        return true;
      }
      if (mediaData.actionType === 'summarize') {
        analysisPrompt = mediaData.textPrompt || getMediaAnalysisPrompt('summarize', streamState.getMediaData());
        chatUI.addMessage('System', `Summarizing...`);
      } else if (mediaData.actionType === 'explain') {
        analysisPrompt = mediaData.textPrompt || getMediaAnalysisPrompt('explain', streamState.getMediaData());
        chatUI.addMessage('System', `Explaining...`);
      } else {
        analysisPrompt = mediaData.textPrompt || getMediaAnalysisPrompt('default', streamState.getMediaData());
        chatUI.addMessage('System', `Analyzing...`);
      }
      const promptRequest = mediaData.promptRequest || {
        instruction: analysisPrompt,
        context: { type: 'media' },
      };
      if (streamState.getMediaData()) chat.makeApiCallWithMedia(promptRequest, streamState.getMediaData());
      else chat.makeApiCall(promptRequest);
    }
    return true;
  }
  function applyNotchOpenActions(request) {
    if (!chat.processedPanelActions.accept(request.actionId)) return false;
    state.tabId = request.tabId;
    state.selectionOwnsTabId = false;
    showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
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
          if (request.act === true) await setPageActionsEnabled(true, loadingManager);
          await chat.loadPdfContent(pageData, null, textPrompt);
        })();
        return true;
      }
      if (!pageData.success || !pageData.content) {
        loadingManager.showToast('No page content was available for dictation.', 'error');
        return false;
      }
      const metadata = pageMetadata(pageData);
      void (async () => {
        if (request.act === true) await setPageActionsEnabled(true, loadingManager);
        await chat.makeApiCall(
          {
            instruction: textPrompt,
            context: {
              type: 'page_content',
              text: String(pageData.content).slice(0, 200_000),
              metadata,
            },
          },
          'auto'
        );
      })();
      return true;
    }
    if (selected && request.act !== true) {
      showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
      void chat.makeApiCall({ instruction: textPrompt, context: { type: 'selected_text', text: selected } }, 'auto');
      return true;
    }
    showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
    void (async () => {
      if (request.act === true) await setPageActionsEnabled(true, loadingManager);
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
    showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
    chrome.storage.local.get(['instructions'], (result) => {
      if (chrome.runtime.lastError) {
        loadingManager.showToast('Could not load the pinned prompt.', 'error');
        return;
      }
      const instruction = (result.instructions || []).find((entry) => String(entry?.id || '') === instructionId);
      if (!instruction) {
        loadingManager.showToast('Pinned prompt is no longer available.', 'warning');
        return;
      }
      const pageData = request.pageData || {};
      if (!pinnedSelection && !chat.hasConversation() && pageData.success && pageData.content) {
        const metadata = pageMetadata(pageData);
        trackInstructionUsage(instruction.id, 'notch');
        void chat.makeApiCall(
          {
            instruction: instruction.content,
            context: {
              type: 'page_content',
              text: String(pageData.content).slice(0, 200_000),
              metadata,
            },
          },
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
    showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
    void chat.runSelectedTextPrompt(buildExplainPrompt('selected text'), 'auto', 'explain selected text');
    return true;
  }
  function applyNotchPageAction(request) {
    if (!chat.processedPanelActions.accept(request.actionId)) return false;
    const response = request.pageData || {};
    if (response.isPdf) {
      state.tabId = request.tabId;
      state.selectionOwnsTabId = false;
      showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
      void chat.executePagePresetMode('summary');
      return true;
    }
    if (!response.success || !response.content) {
      loadingManager.showToast(response.error || 'No page content was available.', 'error');
      return false;
    }
    const metadata = pageMetadata(response);
    const promptRequest = buildSmartPromptRequest('summary', String(response.content).slice(0, 200_000), metadata, PRESET_MODES);
    state.tabId = request.tabId;
    state.selectionOwnsTabId = false;
    showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
    chatUI.addMessage('System', 'Summarizing page…');
    void chat.makeApiCall(promptRequest, 'auto');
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
    consumePendingPanelAction,
    consumePendingPanelActionOnLoad,
  };
}
