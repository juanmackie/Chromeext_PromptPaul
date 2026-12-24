/** @fileoverview Chat send pipeline: submission guards, skill/command */
/** @module ChatMessaging */
import { loadingManager } from '../../loadingManager.js';
import { RUN_STATES } from '../utils/runState.js';
import { composeUserPrompt, getPromptInstruction } from '../prompts.js';
import { loadMemoryContextEntry } from '../memory/index.js';
import {
  executeRun,
  getApiConfigCached,
  getRunAuth,
  getTools,
  prepareRunMessages,
  selectOptimalProfile,
  startRun,
} from './ChatAPI.js';
import { buildEffectivePromptRequest } from './ChatContextAssembly.js';
import { isWebSearchEnabled } from './ChatGrounding.js';
import { isPageActionsEnabled, setPageActionsRunActive } from './ChatPageAutomation.js';
import { setEffectiveProfile } from './ChatModelStatus.js';
import { createSubmissionDraft } from './ChatDraftPreservation.js';
import { chatComposer } from './ChatComposer.js';
import { summarizeWorkflowProcedure } from './ChatWorkflowSkills.js';
import { openProcedurePreview } from './ChatProcedurePreview.js';
import { getChatSkills } from './ChatLazy.js';
import { formatUserMessageForDisplay, queryBackground, showChatArea } from './ChatDom.js';
// prettier-ignore
export function createMessagingController(chat) {
  const { refs, state, streamState, chatUI } = chat;
  let submissionInFlight = false;
  const buildMediaPromptRequest = (instruction, document) =>
    document ? chatComposer.buildDocumentPromptRequest(instruction, document) : { instruction, context: { type: 'media' } };
  async function runOrchestratedCall(input) {
    const { mediaMode, promptRequest, mediaData: mediaArg, tool_choice, requestedSkill, sourceTabIdOverride, submittedDraft, procedureValues, errand } = input;
    const outcome = await chat.runWithResponseGuard(async () => {
      const draft =
        submittedDraft ||
        createSubmissionDraft({
          mediaData: mediaMode ? mediaArg : streamState.getMediaData(),
          document: chat.composer?.getPendingDocument?.() || null,
        });
      let acceptedRunId = null,
        ownerToken = '',
        addedUserDiv = null,
        addedUserHistory = null,
        addedBubble = null,
        runUiStarted = false;
      try {
        if (chat.composer?.getActCorrection?.()) chat.composer.clearActCorrection();
        if (!mediaMode && sourceTabIdOverride !== undefined) {
          if (!Number.isInteger(sourceTabIdOverride) || sourceTabIdOverride <= 0) {
            loadingManager.showToast('The original answer source is unavailable. Attach its context again.', 'warning');
            return false;
          }
          try {
            await chrome.tabs.get(sourceTabIdOverride);
          } catch (_) {
            loadingManager.showToast('The original source tab is no longer available. Attach its context again to continue.', 'warning');
            return false;
          }
        }
        const config = await getApiConfigCached();
        setEffectiveProfile(null);
        const mediaData = mediaMode ? mediaArg : streamState.getMediaData();
        let effectiveConfig = config;
        let routingNote = '';
        if (!mediaMode && mediaData && (mediaData.type === 'image' || mediaData.type === 'video')) {
          try {
            const { profiles } = await new Promise((resolve) => {
              chrome.storage.local.get(['profiles', 'lastSelectedProfileId'], resolve);
            });
            const routing = await selectOptimalProfile(profiles || [], config.id || 'default', mediaData);
            if (routing.rerouted && routing.config) {
              effectiveConfig = routing.config;
              setEffectiveProfile(routing.config);
              console.log(`[Chat] Rerouted to vision-capable model: ${routing.config.modelName}`);
              routingNote = `Auto-switched to **${routing.config.modelName}** for image analysis.`;
            }
          } catch { /* ignore */ }
        }
        const effectiveToolChoice = tool_choice === undefined || tool_choice === null || tool_choice === '' ? 'auto' : tool_choice;
        const webSearchEnabled = await isWebSearchEnabled();
        const pageActionsEnabled = await isPageActionsEnabled();
        const procedureRequested = !mediaMode && procedureValues != null;
        const errandRequested = !mediaMode && errand === true;
        const effectivePageActions = mediaMode ? pageActionsEnabled : pageActionsEnabled || procedureRequested || errandRequested;
        const memoryContext = await loadMemoryContextEntry({
          instruction: getPromptInstruction(promptRequest),
        });
        const effectiveRequest = buildEffectivePromptRequest({
          promptRequest,
          activeContexts: memoryContext ? [memoryContext] : [],
          pinnedContexts: chat.composer?.getPinnedContexts?.() || [],
          hasMedia: mediaMode ? true : Boolean(mediaData),
          modelId: mediaMode ? config.modelName : effectiveConfig.modelName,
        });
        const userMessage = composeUserPrompt(effectiveRequest);
        const runConfig = {
          provider: effectiveConfig.provider || 'api',
          profileId: effectiveConfig.profileId || effectiveConfig.id,
          llmEndpoint: effectiveConfig.llmEndpoint,
          hermesEndpoint: effectiveConfig.hermesEndpoint,
          hermesProfile: effectiveConfig.hermesProfile,
          hermesRemoteConfirmed: effectiveConfig.hermesRemoteConfirmed === true,
          modelName: effectiveConfig.modelName,
          ...(mediaMode ? {} : { modelToolSupport: effectiveConfig.modelToolSupport }),
          reasoningLevel: effectiveConfig.reasoningLevel,
          systemPrompt: effectiveConfig.systemPrompt,
          tool_choice: effectiveToolChoice,
          tools: await getTools(),
          webSearch: webSearchEnabled,
          pageActions: effectivePageActions,
          pageActionsMultiTab: effectivePageActions,
          ...(mediaMode ? { mediaData } : {}),
          ...(errandRequested ? { errand: true } : {}),
          ...(procedureRequested ? { actProcedure: true, actProcedureValues: procedureValues } : {}),
          requestedSkill,
          userInstruction: getPromptInstruction(effectiveRequest),
          conversationId: streamState.getConversationId(),
          sourceTabId: mediaMode || sourceTabIdOverride === undefined ? chat.getRunSourceTabId() : sourceTabIdOverride,
        };
        let userHistoryMessage = null;
        if (userMessage) {
          if (mediaData && mediaData.type === 'image')
            userHistoryMessage = {
              role: 'user',
              content: [
                { type: 'text', text: userMessage },
                {
                  type: 'image_url',
                  image_url: { url: `data:${mediaData.mimeType};base64,${mediaData.base64}` },
                },
              ],
            };
          else
            userHistoryMessage = {
              role: 'user',
              content: mediaMode ? [{ type: 'text', text: userMessage }] : userMessage,
            };
        }
        const runId = await startRun(runConfig);
        acceptedRunId = runId;
        ownerToken = getRunAuth(runId).ownerToken;
        if (routingNote) chatUI.addMessage('System', routingNote);
        if (userMessage) {
          addedUserDiv = chatUI.addMessage(
            'User',
            formatUserMessageForDisplay(userMessage),
            mediaMode ? { promptRequest: effectiveRequest, mediaData } : effectiveRequest
          ).messageDiv;
          if (userHistoryMessage) {
            streamState.addMessageToHistory(userHistoryMessage);
            addedUserHistory = userHistoryMessage;
          }
        }
        const { messageDiv, contentElement, uniqueIdString } = chatUI.addMessage('LLM', '');
        addedBubble = messageDiv;
        streamState.initStreamingElements(messageDiv, contentElement, uniqueIdString);
        chat.beginRunUi();
        runUiStarted = true;
        streamState.setRunId(runId);
        messageDiv.dataset.runId = runId;
        streamState.setSourceTabId(runConfig.sourceTabId);
        if (effectivePageActions) setPageActionsRunActive(true);
        chat.commitSubmittedDraft(runId, draft);
        await executeRun(runId, prepareRunMessages(runConfig, streamState.getConversationHistory()));
        return true;
      } catch (error) {
        if (acceptedRunId) {
          addedUserDiv?.remove?.();
          addedBubble?.remove?.();
          if (addedUserHistory) {
            const history = streamState.getConversationHistory();
            if (history[history.length - 1] === addedUserHistory) history.pop();
          }
          streamState.clearStreamingElements();
          streamState.clearStreamedText();
          streamState.setActiveToolCall(null);
          streamState.setRunId(null);
          streamState.setSourceTabId(null);
          if (runUiStarted) setPageActionsRunActive(false);
          if (ownerToken) {
            if (mediaMode) void chrome.runtime.sendMessage({ action: 'abortRun', runId: acceptedRunId, ownerToken }).catch(() => {});
            else {
              try {
                void Promise.resolve(
                  chrome.runtime.sendMessage({
                    action: 'abortRun',
                    runId: acceptedRunId,
                    ownerToken,
                  })
                ).catch(() => {});
              } catch (_) { /* ignore */ }
            }
          }
        }
        if (/Configuration is incomplete|Failed to read configuration/i.test(error?.message || ''))
          chat.setupGuide?.reveal('Connect a provider to send. Your draft and attachments are preserved.');
        chat.handleRunFailure(error, mediaMode ? 'makeApiCallWithMedia' : 'makeApiCall');
        if (acceptedRunId) chat.finalizeSubmittedDraft(acceptedRunId, 'error');
        return false;
      }
    });
    return outcome.started ? outcome.value === true : false;
  }
  function makeApiCallWithMedia(promptRequest, mediaData, tool_choice = 'auto', requestedSkill = null, submittedDraft = null) {
    return runOrchestratedCall({
      mediaMode: true,
      promptRequest,
      mediaData,
      tool_choice,
      requestedSkill,
      submittedDraft,
    });
  }
  function makeApiCall(
    promptRequest = null,
    tool_choice = 'auto',
    requestedSkill = null,
    sourceTabIdOverride = undefined,
    submittedDraft = null,
    procedureValues = null,
    errand = false
  ) {
    return runOrchestratedCall({
      mediaMode: false,
      promptRequest,
      tool_choice,
      requestedSkill,
      sourceTabIdOverride,
      submittedDraft,
      procedureValues,
      errand,
    });
  }
  async function sendMessageInner() {
    streamState.setActiveToolCall(null);
    const message = refs.userInput.value;
    const mediaData = streamState.getMediaData();
    const pendingDocument = chat.composer.getPendingDocument();
    const hasText = message.trim().length > 0;
    const hasMedia = Boolean(mediaData?.base64);
    const hasDocument = Boolean(pendingDocument);
    if (!((hasText || hasMedia || hasDocument) && !refs.userInput.disabled)) return;
    const submissionDraft = createSubmissionDraft({
      text: hasText ? message : '',
      mediaData: hasMedia ? mediaData : null,
      document: hasDocument ? pendingDocument : null,
    });
    const errandArmedForSend = chat.isErrandArmed();
    if (errandArmedForSend) chat.setErrandArmed(false);
    const errandForSend = errandArmedForSend && hasText && !hasMedia && !hasDocument;
    if (errandArmedForSend && !errandForSend) loadingManager.showToast('Errands accept typed text only; this attached task runs as a normal request.', 'info');
    const actCorrection = chat.composer.getActCorrection();
    if (actCorrection && hasText && !hasMedia && !hasDocument) {
      const actEnabled = await isPageActionsEnabled();
      if (!actEnabled) chat.composer.clearActCorrection({ clearInput: false });
      else {
        const accepted = await chat.makeActCorrectionCall(actCorrection, message.trim());
        if (accepted) {
          chat.composer.clearActCorrection();
          refs.userInput.value = '';
        }
        return;
      }
    }
    let requestedSkill = null;
    let effectiveMessage = hasText ? message : hasMedia ? `Analyze this ${mediaData?.type || 'image'}` : '';
    if (hasText) {
      const skillsResp = await queryBackground({ action: 'getSkills' }, { skills: [] });
      const availableSkills = skillsResp && skillsResp.skills ? skillsResp.skills : [];
      const skillsModule = await getChatSkills();
      const cmd = skillsModule.parseCommand(message, availableSkills);
      if (cmd.type === 'skills') {
        chatUI.addMessage('User', formatUserMessageForDisplay(message));
        const slashCommands = skillsResp.slashCommands || [];
        chatUI.addMessage('System', skillsModule.formatSkillsList(availableSkills, slashCommands));
        refs.userInput.value = '';
        return;
      }
      if (cmd.type === 'skill') {
        requestedSkill = cmd.skillName;
        effectiveMessage = cmd.body || message;
        chatUI.addMessage('System', `Loading skill: **${requestedSkill}**`);
      } else {
        const detectedSkill = skillsModule.detectSkillIntent(message, availableSkills);
        if (detectedSkill) {
          requestedSkill = detectedSkill.skillName;
          effectiveMessage = detectedSkill.body || message;
          chatUI.addMessage('System', `Skill detected: **${requestedSkill}**. Loading skill instructions...`);
        }
      }
    }
    if (requestedSkill && !hasMedia && !hasDocument) {
      const savedProcedure = await chat.getSavedSkillProcedure(requestedSkill);
      if (savedProcedure) {
        openProcedurePreview({
          host: refs.inputArea,
          preview: summarizeWorkflowProcedure(savedProcedure),
          onRun: (values) => makeApiCall(chat.buildPageScopedRequest(effectiveMessage), 'auto', requestedSkill, undefined, submissionDraft, values),
          onRunWithModel: () => makeApiCall(chat.buildPageScopedRequest(effectiveMessage), 'auto', requestedSkill, undefined, submissionDraft),
        });
        return;
      }
    }
    if (hasMedia)
      await makeApiCallWithMedia(
        buildMediaPromptRequest(effectiveMessage, hasDocument ? pendingDocument : null),
        mediaData,
        'auto',
        requestedSkill,
        submissionDraft
      );
    else if (hasDocument)
      await makeApiCall(chatComposer.buildDocumentPromptRequest(effectiveMessage, pendingDocument), 'auto', requestedSkill, undefined, submissionDraft);
    else await makeApiCall(chat.buildPageScopedRequest(effectiveMessage), 'auto', requestedSkill, undefined, submissionDraft, null, errandForSend);
  }
  async function sendMessage() {
    if (submissionInFlight) {
      chat.rejectResponseRun();
      return;
    }
    submissionInFlight = true;
    try {
      await sendMessageInner();
    } finally {
      submissionInFlight = false;
    }
  }
  async function handleSubmitButton() {
    streamState.setActiveToolCall(null);
    const instruction = refs.instructionInput.value;
    if (!instruction.trim()) {
      loadingManager.showToast('Please enter an instruction', 'warning');
      return;
    }
    if (chat.isResponseBusy() && !(await chat.settleStrandedRun())) {
      chat.rejectResponseRun();
      return;
    }
    refs.submitBtn.disabled = true;
    try {
      const skillsResp = await queryBackground({ action: 'getSkills' }, { skills: [] });
      const availableSkills = skillsResp && skillsResp.skills ? skillsResp.skills : [];
      const skillsModule = await getChatSkills();
      const cmd = skillsModule.parseCommand(instruction, availableSkills);
      let requestedSkill = null;
      let effectiveInstruction = instruction;
      if (cmd.type === 'skill') {
        requestedSkill = cmd.skillName;
        effectiveInstruction = cmd.body || instruction;
      } else {
        const detectedSkill = skillsModule.detectSkillIntent(instruction, availableSkills);
        if (detectedSkill) {
          requestedSkill = detectedSkill.skillName;
          effectiveInstruction = detectedSkill.body || instruction;
        }
      }
      if (streamState.getMediaData() && streamState.getMediaData().base64) {
        const mediaInfo = `[${streamState.getMediaData().type.toUpperCase()} loaded]`;
        showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
        chatUI.addMessage('User', `${effectiveInstruction}\n\n[${mediaInfo}]`);
        if (requestedSkill) chatUI.addMessage('System', `🎯 Skill detected: **${requestedSkill}**. Loading skill instructions...`);
        await makeApiCallWithMedia({ instruction: effectiveInstruction, context: { type: 'media' } }, streamState.getMediaData(), 'auto', requestedSkill);
        refs.instructionInput.value = '';
        refs.selectedTextDiv.textContent = '';
        state.selectedText = null;
        chat.clearCurrentMediaData();
      } else if (state.selectedText && state.selectedText.trim()) {
        const promptRequest = {
          instruction: effectiveInstruction,
          context: { type: 'selected_text', text: state.selectedText },
        };
        showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
        chatUI.addMessage(
          'User',
          `${effectiveInstruction}\n\n[Selected text: ${state.selectedText.substring(0, 50)}${state.selectedText.length > 50 ? '...' : ''}]`
        );
        if (requestedSkill) chatUI.addMessage('System', `🎯 Skill detected: **${requestedSkill}**. Loading skill instructions...`);
        await makeApiCall(promptRequest, 'auto', requestedSkill);
        refs.instructionInput.value = '';
      } else if (state.lastLoadedPageRequest || chat.hasConversation()) {
        const promptRequest = state.lastLoadedPageRequest
          ? chat.buildPageScopedRequest(effectiveInstruction)
          : { instruction: effectiveInstruction, context: { type: 'previous_response' } };
        showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
        chatUI.addMessage('User', effectiveInstruction);
        if (requestedSkill) chatUI.addMessage('System', `🎯 Skill detected: **${requestedSkill}**. Loading skill instructions...`);
        await makeApiCall(promptRequest, 'auto', requestedSkill);
        refs.instructionInput.value = '';
      } else loadingManager.showToast('Please select text or load media first', 'warning');
    } catch (error) {
      if (error.name === 'AbortError') chatUI.addMessage('System', 'Response stopped');
      else {
        let errorMsg = error.message;
        if (error.details) errorMsg += ` (Details: ${JSON.stringify(error.details)})`;
        loadingManager.showToast('Error: ' + errorMsg, 'error');
        console.error('Error in one-off instruction submission:', error);
      }
      chat.resetRunUi(RUN_STATES.IDLE);
    } finally {
      refs.submitBtn.disabled = false;
    }
  }
  refs.sendButton?.addEventListener('click', sendMessage);
  refs.submitBtn?.addEventListener('click', handleSubmitButton);
  return { makeApiCallWithMedia, buildMediaPromptRequest, makeApiCall, sendMessage };
}
