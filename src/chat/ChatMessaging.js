/** @fileoverview Chat send pipeline: submission guards, skill/command expansion, and run execution. */
/** @module ChatMessaging */
import { loadingManager } from '../../loadingManager.js';
import { RUN_STATES } from '../utils/runState.js';
import { composeUserPrompt, getPromptInstruction } from '../prompts.js';
import { loadMemoryContextEntry } from '../memory/index.js';
import {
  abortRun,
  executeRun,
  getApiConfigCached,
  getTools,
  prepareRunMessages,
  selectOptimalProfile,
  startRun,
} from './ChatAPI.js';
import { buildEffectivePromptRequest } from './ChatContextAssembly.js';
import { clearActiveRun } from './ChatRunRecovery.js';
import { isWebSearchEnabled } from './ChatGrounding.js';
import { isPageActionsEnabled, setPageActionsRunActive } from './ChatPageAutomation.js';
import { setEffectiveProfile } from './ChatModelStatus.js';
import { createSubmissionDraft } from './ChatDraftPreservation.js';
import { chatComposer } from './ChatComposer.js';
import { summarizeWorkflowProcedure } from './ChatWorkflowSkills.js';
import { openProcedurePreview } from './ChatProcedurePreview.js';
import { getChatSkills } from './ChatLazy.js';
import {
  chromeStorageGet,
  formatUserMessageForDisplay,
  queryBackground,
  showChatArea,
} from './ChatDom.js';
async function sourceTabWarning(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0)
    return 'The original answer source is unavailable. Attach its context again.';
  try {
    await chrome.tabs.get(tabId);
    return '';
  } catch (_) {
    return 'The original source tab is no longer available. Attach its context again to continue.';
  }
}
export async function resolveSkillInput(message) {
  const skillsResp = await queryBackground({ action: 'getSkills' }, { skills: [] });
  const availableSkills = skillsResp?.skills || [];
  const skillsModule = await getChatSkills();
  const cmd = skillsModule.parseCommand(message, availableSkills);
  if (cmd.type === 'skills')
    return {
      type: 'skills',
      skillsModule,
      availableSkills,
      slashCommands: skillsResp?.slashCommands || [],
      skillName: null,
      body: message,
    };
  if (cmd.type === 'skill')
    return { type: 'skill', skillName: cmd.skillName, body: cmd.body || message };
  const detected = skillsModule.detectSkillIntent(message, availableSkills);
  if (detected)
    return { type: 'detected', skillName: detected.skillName, body: detected.body || message };
  return { type: 'none', skillName: null, body: message };
}
export function createMessagingController(chat) {
  const { refs, state, streamState, chatUI } = chat;
  let submissionInFlight = false;
  const buildMediaPromptRequest = (instruction, document) =>
    document
      ? chatComposer.buildDocumentPromptRequest(instruction, document)
      : { instruction, context: { type: 'media' } };
  async function runOrchestratedCall(input) {
    const {
      mediaMode,
      promptRequest,
      mediaData: mediaArg,
      tool_choice,
      requestedSkill,
      sourceTabIdOverride,
      submittedDraft,
      procedureValues,
      errand,
    } = input;
    const outcome = await chat.runWithResponseGuard(async () => {
      const draft =
        submittedDraft ||
        createSubmissionDraft({
          mediaData: mediaMode ? mediaArg : streamState.getMediaData(),
          document: chat.composer?.getPendingDocument?.() || null,
        });
      let acceptedRunId = null,
        addedUserDiv = null,
        addedUserHistory = null,
        addedBubble = null,
        runUiStarted = false;
      try {
        if (chat.composer?.getActCorrection?.()) chat.composer.clearActCorrection();
        if (!mediaMode && sourceTabIdOverride !== undefined) {
          const warning = await sourceTabWarning(sourceTabIdOverride);
          if (warning) {
            loadingManager.showToast(warning, 'warning');
            return false;
          }
        }
        const config = await getApiConfigCached();
        setEffectiveProfile(null);
        const mediaData = mediaMode ? mediaArg : streamState.getMediaData();
        let effectiveConfig = config;
        let routingNote = '';
        if (!mediaMode && mediaData && ['image', 'video'].includes(mediaData.type)) {
          try {
            const { profiles } = await chromeStorageGet('local', [
              'profiles',
              'lastSelectedProfileId',
            ]);
            const routing = await selectOptimalProfile(
              profiles || [],
              config.id || 'default',
              mediaData
            );
            if (routing.rerouted && routing.config) {
              effectiveConfig = routing.config;
              setEffectiveProfile(routing.config);
              console.log(`[Chat] Rerouted to vision-capable model: ${routing.config.modelName}`);
              routingNote = `Auto-switched to **${routing.config.modelName}** for image analysis.`;
            }
          } catch {
            /* ignore */
          }
        }
        const effectiveToolChoice =
          tool_choice === undefined || tool_choice === null || tool_choice === ''
            ? 'auto'
            : tool_choice;
        const webSearchEnabled = await isWebSearchEnabled();
        const pageActionsEnabled = await isPageActionsEnabled();
        const procedureRequested = !mediaMode && procedureValues != null;
        const errandRequested = !mediaMode && errand === true;
        const effectivePageActions = mediaMode
          ? pageActionsEnabled
          : pageActionsEnabled || procedureRequested || errandRequested;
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
          ...(procedureRequested
            ? { actProcedure: true, actProcedureValues: procedureValues }
            : {}),
          requestedSkill,
          userInstruction: getPromptInstruction(effectiveRequest),
          conversationId: streamState.getConversationId(),
          sourceTabId:
            mediaMode || sourceTabIdOverride === undefined
              ? chat.getRunSourceTabId()
              : sourceTabIdOverride,
        };
        const userHistoryMessage = userMessage
          ? mediaData?.type === 'image'
            ? {
                role: 'user',
                content: [
                  { type: 'text', text: userMessage },
                  {
                    type: 'image_url',
                    image_url: { url: `data:${mediaData.mimeType};base64,${mediaData.base64}` },
                  },
                ],
              }
            : {
                role: 'user',
                content: mediaMode ? [{ type: 'text', text: userMessage }] : userMessage,
              }
          : null;
        const runId = await startRun(runConfig);
        acceptedRunId = runId;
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
        await executeRun(
          runId,
          prepareRunMessages(runConfig, streamState.getConversationHistory())
        );
        return true;
      } catch (error) {
        if (acceptedRunId) {
          addedUserDiv?.remove?.();
          addedBubble?.remove?.();
          if (addedUserHistory) {
            const history = streamState.getConversationHistory();
            if (history[history.length - 1] === addedUserHistory) history.pop();
          }
          streamState.resetRun();
          if (runUiStarted) setPageActionsRunActive(false);
          void clearActiveRun(acceptedRunId);
          void abortRun(acceptedRunId);
        }
        if (/Configuration is incomplete|Failed to read configuration/i.test(error?.message || ''))
          chat.setupGuide?.reveal(
            'Connect a provider to send. Your draft and attachments are preserved.'
          );
        chat.handleRunFailure(error, mediaMode ? 'makeApiCallWithMedia' : 'makeApiCall');
        if (acceptedRunId) chat.finalizeSubmittedDraft(acceptedRunId, 'error');
        return false;
      }
    });
    return outcome.started ? outcome.value === true : false;
  }
  function makeApiCallWithMedia(
    promptRequest,
    mediaData,
    tool_choice = 'auto',
    requestedSkill = null,
    submittedDraft = null
  ) {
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
    if (errandArmedForSend && !errandForSend)
      loadingManager.showToast(
        'Errands accept typed text only; this attached task runs as a normal request.',
        'info'
      );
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
    let effectiveMessage = hasText
      ? message
      : hasMedia
        ? `Analyze this ${mediaData?.type || 'image'}`
        : '';
    if (hasText) {
      const skill = await resolveSkillInput(message);
      if (skill.type === 'skills') {
        chatUI.addMessage('User', formatUserMessageForDisplay(message));
        chatUI.addMessage(
          'System',
          skill.skillsModule.formatSkillsList(skill.availableSkills, skill.slashCommands)
        );
        refs.userInput.value = '';
        return;
      }
      requestedSkill = skill.skillName;
      effectiveMessage = skill.body;
      if (skill.type === 'skill')
        chatUI.addMessage('System', `Loading skill: **${requestedSkill}**`);
      else if (skill.type === 'detected')
        chatUI.addMessage(
          'System',
          `Skill detected: **${requestedSkill}**. Loading skill instructions...`
        );
    }
    if (requestedSkill && !hasMedia && !hasDocument) {
      const savedProcedure = await chat.getSavedSkillProcedure(requestedSkill);
      if (savedProcedure) {
        const preview = summarizeWorkflowProcedure(savedProcedure);
        const sendRequest = (values) =>
          makeApiCall(
            chat.buildPageScopedRequest(effectiveMessage),
            'auto',
            requestedSkill,
            undefined,
            submissionDraft,
            values
          );
        openProcedurePreview({
          host: refs.inputArea,
          preview,
          onRun: sendRequest,
          onRunWithModel: () => sendRequest(),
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
      await makeApiCall(
        chatComposer.buildDocumentPromptRequest(effectiveMessage, pendingDocument),
        'auto',
        requestedSkill,
        undefined,
        submissionDraft
      );
    else
      await makeApiCall(
        chat.buildPageScopedRequest(effectiveMessage),
        'auto',
        requestedSkill,
        undefined,
        submissionDraft,
        null,
        errandForSend
      );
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
      const skill = await resolveSkillInput(instruction);
      const requestedSkill = skill.skillName;
      const effectiveInstruction = skill.body || instruction;
      const announceSkill = () => {
        if (requestedSkill)
          chatUI.addMessage(
            'System',
            `🎯 Skill detected: **${requestedSkill}**. Loading skill instructions...`
          );
      };
      const mediaData = streamState.getMediaData();
      const deliver = async (
        promptRequest,
        { media = null, label = effectiveInstruction } = {}
      ) => {
        showChatArea(refs.chatMainArea, refs.oneoffInstructionArea);
        chatUI.addMessage('User', label);
        announceSkill();
        if (media) await makeApiCallWithMedia(promptRequest, media, 'auto', requestedSkill);
        else await makeApiCall(promptRequest, 'auto', requestedSkill);
        refs.instructionInput.value = '';
      };
      if (mediaData && mediaData.base64) {
        const mediaInfo = `[${mediaData.type.toUpperCase()} loaded]`;
        await deliver(
          { instruction: effectiveInstruction, context: { type: 'media' } },
          { media: mediaData, label: `${effectiveInstruction}\n\n[${mediaInfo}]` }
        );
        refs.selectedTextDiv.textContent = '';
        state.selectedText = null;
        chat.clearCurrentMediaData();
      } else if (state.selectedText && state.selectedText.trim()) {
        const selected = state.selectedText;
        await deliver(
          { instruction: effectiveInstruction, context: { type: 'selected_text', text: selected } },
          {
            label: `${effectiveInstruction}\n\n[Selected text: ${selected.substring(0, 50)}${selected.length > 50 ? '...' : ''}]`,
          }
        );
      } else if (state.lastLoadedPageRequest || chat.hasConversation()) {
        const promptRequest = state.lastLoadedPageRequest
          ? chat.buildPageScopedRequest(effectiveInstruction)
          : { instruction: effectiveInstruction, context: { type: 'previous_response' } };
        await deliver(promptRequest);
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
