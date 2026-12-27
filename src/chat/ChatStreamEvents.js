/** @fileoverview Chat runtime message router and orchestrator stream-event */
/** @module ChatStreamEvents */
import { loadingManager } from '../../loadingManager.js';
import { RUN_STATES } from '../utils/runState.js';
import { PAGE_ACTION_NAMES, PAGE_TAB_ACTION_NAMES } from '../utils/pageActionPolicy.js';
import {
  abortRun,
  getRunAuth,
  refreshRunOwnerToken,
  requestRunAction,
  resetRunState,
} from './ChatAPI.js';
import { buildFinalResponseBody, resolveAssistantHistoryContent } from './ChatGrounding.js';
import { classifyToolExecutionResult } from '../utils/toolResultOutcome.js';
import { postProcessRenderedContent, attachCopyListeners } from './ChatClipboard.js';
import * as hermesChat from './ChatHermes.js';
import {
  cancelPageActionConfirmations,
  handlePageUserInputRequest,
  renderPageActionConfirmation,
  resolvePageActionConfirmation,
  updatePageActionActivity,
  updatePageTaskProgress,
} from './ChatPageAutomation.js';
import { renderMarkdownInto } from './ChatDom.js';
const PAGE_ACTIVITY_TOOL_NAMES = new Set([...PAGE_ACTION_NAMES, ...PAGE_TAB_ACTION_NAMES]);
const isSkillLoaderTool = (toolName) => toolName === 'skill_view';
function tryParseToolPayload(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'object') return value;
  const normalized = String(value).trim();
  if (!normalized) return {};
  try {
    return JSON.parse(normalized);
  } catch (error) {
    for (let i = normalized.length - 1; i >= 0; i--) {
      const char = normalized[i];
      if (char !== '{' && char !== '[') continue;
      try {
        return JSON.parse(normalized.slice(i));
      } catch {
        /* ignore */
      }
    }
    throw error;
  }
}
async function runApprovalAction(runId, action, payload, sourceTabId, unavailable, warn, toast) {
  try {
    return await requestRunAction(runId, action, payload, sourceTabId, unavailable);
  } catch (error) {
    console.warn(warn, error.message);
    loadingManager.showToast(error.message || toast, 'error');
    throw error;
  }
}
export function createStreamEventsController(chat) {
  const { refs, state, streamState, chatUI } = chat;
  function finalizeReasoningIfOpen() {
    if (!streamState.getReasoningContentElement()) return;
    streamState.finalizeReasoning();
    chatUI.finalizeReasoningPanel(
      streamState.getCurrentStreamingMessageDiv(),
      streamState.getReasoningElapsedMs()
    );
    streamState.setReasoningContentElement(null);
  }
  function finalizeStreamingBubbleForTerminal(event) {
    const messageDiv = streamState.getCurrentStreamingMessageDiv();
    const contentElement = streamState.getCurrentStreamingContentElement();
    if (!messageDiv || !contentElement) return false;
    if (event.type === 'complete') {
      const body = buildFinalResponseBody(
        event.content,
        streamState.getStreamedText(),
        event.grounding?.sources || [],
        event.completion
      );
      renderMarkdownInto(contentElement, body);
      const answer = resolveAssistantHistoryContent(event, streamState.getStreamedText());
      if (answer.trim()) streamState.addMessageToHistory({ role: 'assistant', content: answer });
    } else if (event.type === 'error')
      renderMarkdownInto(contentElement, '❌ Error: ' + (event.error || 'unknown error'));
    else if (event.type === 'aborted') renderMarkdownInto(contentElement, 'Response stopped');
    else return false;
    chatUI.moveMessageToEnd(messageDiv);
    return true;
  }
  function settleStreamingBubble(content) {
    const messageDiv = streamState.getCurrentStreamingMessageDiv();
    const contentElement = streamState.getCurrentStreamingContentElement();
    if (!messageDiv || !contentElement) return false;
    finalizeReasoningIfOpen();
    renderMarkdownInto(contentElement, content);
    postProcessRenderedContent(contentElement);
    return chatUI.moveMessageToEnd(messageDiv);
  }
  function finishWithTerminalEvent(runId, event, runState, message, draftOutcome, focusInput) {
    hermesChat.settleHermesApprovals(
      refs.chatArea,
      runState === RUN_STATES.STOPPED ? 'aborted' : 'error'
    );
    chat.voiceLoopManager?.onRunFinished('');
    cancelPageActionConfirmations(refs.chatArea);
    if (!settleStreamingBubble(message)) chatUI.addMessage('System', message);
    chatUI.appendRunTiming(
      streamState.getCurrentStreamingMessageDiv(),
      event.timing,
      event.completion
    );
    chat.resetRunUi(runState, runId);
    chat.finalizeSubmittedDraft(runId, draftOutcome);
    if (focusInput) refs.userInput.focus();
    resetRunState(streamState, runId);
  }
  const eventHandlers = {
    reasoning: (event) => {
      if (streamState.getCurrentStreamingMessageDiv() && event.data) {
        if (!streamState.getReasoningContentElement()) {
          const reasoningEl = chatUI.ensureReasoningPanel(
            streamState.getCurrentStreamingMessageDiv()
          );
          streamState.setReasoningContentElement(reasoningEl);
        }
        streamState.markReasoningStart();
        streamState.queueRenderReasoning(event.data);
      }
    },
    content: (event) => {
      if (streamState.getCurrentStreamingContentElement() && event.data) {
        finalizeReasoningIfOpen();
        streamState.queueRenderChunk(event.data);
      }
    },
    page_action_confirmation: (event, runId, sourceTabId) => {
      renderPageActionConfirmation(
        refs.chatArea,
        event,
        (confirmationId, approved, approveAll, allowSite = false) =>
          runApprovalAction(
            runId,
            'pageActionDecision',
            { confirmationId, approved, approveAll, allowSite },
            sourceTabId ?? streamState.getSourceTabId(),
            'This page-action approval is no longer active.',
            'Chat: page-action decision failed:',
            'Could not send the page-action decision.'
          ),
        () => abortRun(runId)
      );
    },
    hermes_approval_required: (event, runId) => {
      hermesChat.renderHermesApproval(
        refs.chatArea,
        event,
        (choice) =>
          runApprovalAction(
            runId,
            'hermesApprovalDecision',
            { approvalId: event.approvalId, choice },
            streamState.getSourceTabId(),
            'This Hermes approval is no longer active.',
            'Chat: Hermes approval failed:',
            'Could not send the Hermes approval.'
          ),
        () => abortRun(runId)
      );
    },
    hermes_approval_updated: (event) => {
      hermesChat.settleHermesApproval(refs.chatArea, event);
    },
    page_action_decision: (event, runId) => {
      resolvePageActionConfirmation(refs.chatArea, event);
      updatePageActionActivity(refs.chatArea, {
        ...event,
        runId,
        action: event.action || 'page action',
        state: event.timedOut ? 'no answer' : event.approved ? 'approved' : 'declined',
      });
    },
    page_task_progress: (event, runId) => {
      updatePageTaskProgress(refs.chatArea, { ...event, runId }, runId, {
        onResumeMission: (missionRunId) => chat.resumeActCheckpoint({ runId: missionRunId }),
        onStop: chat.handlePageTaskStop,
        onChangeTask: chat.handlePageTaskChange,
      });
      if (event.outcome && typeof event.outcome === 'object')
        chat.recordActOutcome(runId, event.outcome);
    },
    page_action_state: (event, runId) => {
      updatePageActionActivity(refs.chatArea, {
        ...event,
        runId,
        message: event.error || event.message,
      });
    },
    page_action_warning: (event, runId) => {
      updatePageActionActivity(refs.chatArea, { ...event, runId, state: 'warning' });
    },
    page_action_notice: (event, runId) => {
      updatePageActionActivity(refs.chatArea, { ...event, runId, state: 'notice' });
    },
    page_user_input_request: (event, runId, sourceTabId) =>
      handleUserInput(event, runId, sourceTabId),
    page_manual_intervention_request: (event, runId, sourceTabId) =>
      handleUserInput(event, runId, sourceTabId),
    continuation_start: () => {
      streamState.startNewTurn();
      if (streamState.getCurrentStreamingContentElement())
        streamState.getCurrentStreamingContentElement().innerHTML = '';
    },
    tool_start: (event, runId) => {
      finalizeReasoningIfOpen();
      streamState.startNewTurn();
      streamState.setActiveToolCall(event.toolCall);
      if (!isSkillLoaderTool(event.toolCall?.function?.name))
        chat.recordToolUsed(runId, event.toolCall?.function?.name);
      if (streamState.getCurrentStreamingContentElement()) {
        const skillTool =
          event.capability === 'skill' || isSkillLoaderTool(event.toolCall.function.name);
        renderMarkdownInto(
          streamState.getCurrentStreamingContentElement(),
          skillTool
            ? `Loading skill: **${event.toolCall.function.name}**`
            : `⚙️ Using tool: **${event.toolCall.function.name}**`
        );
      }
    },
    tool_ready: (event) => {
      if (PAGE_ACTIVITY_TOOL_NAMES.has(event.toolCall?.function?.name)) return;
      chatUI.addMessage('System', `⚙️ Executing tool: **${event.toolCall.function.name}**...`);
    },
    tool_complete: (event) => {
      if (PAGE_ACTIVITY_TOOL_NAMES.has(event.toolCall?.function?.name)) return;
      if (isSkillLoaderTool(event.toolCall.function.name)) {
        try {
          chat.clearCurrentMediaData();
          const args = tryParseToolPayload(event.toolCall.function.arguments);
          const resultObj = tryParseToolPayload(event.result);
          const skillResult = resultObj?.result || resultObj;
          if (skillResult && skillResult.success) {
            chatUI.addMessage('System', `Loaded skill: **${args.name || 'unknown'}**`);
            const skillContent = JSON.stringify(skillResult);
            const contentPreview =
              skillContent.substring(0, 200) + (skillContent.length > 200 ? '...' : '');
            chatUI.addMessage(
              'System',
              `Skill instructions preview:\n\`\`\`\n${contentPreview}\n\`\`\``
            );
          } else chatUI.addMessage('System', `⚠️ Skill **${args.name || 'unknown'}** not found.`);
        } catch {
          console.warn(
            `Could not parse ${event.toolCall.function.name} arguments for traceability`
          );
        }
        return;
      }
      const outcome = classifyToolExecutionResult(tryParseToolPayload(event.result));
      if (outcome.payload?.skill)
        chatUI.addMessage(
          'System',
          `📚 Loaded skill: **${outcome.payload.skill.name || event.toolCall.function.name}**`
        );
      else if (outcome.status !== 'success')
        chatUI.addMessage(
          'System',
          `⚠️ Tool ${event.toolCall.function.name}: ${outcome.message || outcome.error || 'error'}`
        );
      else chatUI.addMessage('System', `✅ Tool ${event.toolCall.function.name} executed.`);
    },
    tool_error: (event) => {
      chatUI.addMessage(
        'System',
        `❌ Error executing tool ${event.toolCall.function.name}: ${event.error}`
      );
      streamState.setActiveToolCall(null);
    },
    complete: (event, runId) => {
      if (event.actProcedure) {
        chat.proceduresByRunId.set(runId, event.actProcedure);
        if (chat.proceduresByRunId.size > 8)
          chat.proceduresByRunId.delete(chat.proceduresByRunId.keys().next().value);
      }
      if (event.actProcedureRepair) chat.handleProcedureRepairOffer?.(event.actProcedureRepair);
      const wasNearBottom = chatUI.isNearBottom();
      hermesChat.settleHermesApprovals(refs.chatArea, 'complete');
      finalizeReasoningIfOpen();
      const body = buildFinalResponseBody(
        event.content,
        streamState.getStreamedText(),
        event.grounding?.sources || [],
        event.completion
      );
      const answer = resolveAssistantHistoryContent(event, streamState.getStreamedText());
      chat.voiceLoopManager?.onRunFinished(answer);
      const completedMessageDiv = streamState.getCurrentStreamingMessageDiv();
      if (streamState.getCurrentStreamingContentElement()) {
        renderMarkdownInto(streamState.getCurrentStreamingContentElement(), body);
        postProcessRenderedContent(streamState.getCurrentStreamingContentElement());
        const uid = streamState.getCurrentStreamingUniqueId();
        if (completedMessageDiv && uid) {
          const rawIcon = document.getElementById(`copy-icon-${uid}`);
          const formattedIcon = document.getElementById(`copy-formatted-icon-${uid}`);
          if (rawIcon && formattedIcon)
            attachCopyListeners(
              body,
              streamState.getCurrentStreamingContentElement(),
              rawIcon,
              formattedIcon
            );
        }
      } else chatUI.addMessage('LLM', body);
      if (completedMessageDiv) {
        chatUI.moveMessageToEnd(completedMessageDiv, { wasNearBottom });
        chatUI.appendRunTiming(completedMessageDiv, event.timing, event.completion);
      }
      if (answer.trim()) streamState.addMessageToHistory({ role: 'assistant', content: answer });
      chat.resetRunUi(RUN_STATES.COMPLETE, runId);
      chat.finalizeSubmittedDraft(runId, 'complete');
      resetRunState(streamState, runId);
      chat.refreshSelectedTextActionState();
    },
    aborted: (event, runId) => {
      finishWithTerminalEvent(
        runId,
        event,
        RUN_STATES.STOPPED,
        'Response stopped',
        'aborted',
        false
      );
    },
    error: (event, runId) => {
      finishWithTerminalEvent(
        runId,
        event,
        RUN_STATES.ERROR,
        `❌ Error: ${event.error}`,
        'error',
        true
      );
    },
  };
  function handleUserInput(event, runId, sourceTabId) {
    event.ownerToken = getRunAuth(runId).ownerToken;
    handlePageUserInputRequest(
      refs.chatArea,
      event,
      runId,
      sourceTabId ?? streamState.getSourceTabId(),
      async () => {
        await refreshRunOwnerToken(runId);
        return getRunAuth(runId, sourceTabId ?? streamState.getSourceTabId());
      }
    );
  }
  const panelActionHandlers = {
    setSelectedText: (request) => chat.applySetSelectedTextAction(request),
    setMediaForAnalysis: (request) => chat.applySetMediaForAnalysisAction(request),
    notchOpenActions: (request) => chat.applyNotchOpenActions(request),
    notchInstructionAction: (request) => chat.applyNotchInstructionAction(request),
    notchPinnedAction: (request) => chat.applyNotchPinnedAction(request),
    notchSelectionAction: (request) => chat.applyNotchSelectionAction(request),
    notchPageAction: (request) => chat.applyNotchPageAction(request),
    notchProcedureAction: (request) => chat.applyNotchProcedureAction(request),
  };
  function handleOrchestratorEvent(request, sendResponse) {
    const { runId, sourceTabId } = request;
    let event = request.event;
    const currentRunId = streamState.getRunId();
    const currentSourceTabId = streamState.getSourceTabId();
    const sourceTabsMatch =
      sourceTabId == null || currentSourceTabId == null || sourceTabId === currentSourceTabId;
    const isOwnedEvent = currentRunId && runId === currentRunId && sourceTabsMatch;
    if (!isOwnedEvent) {
      const terminalTypes = ['complete', 'error', 'aborted'];
      const terminalTargetsPanelRun =
        (!currentRunId && !chat.isResponseInFlight()) || runId === currentRunId;
      if (
        terminalTypes.includes(event.type) &&
        terminalTargetsPanelRun &&
        finalizeStreamingBubbleForTerminal(event)
      ) {
        chat.resetRunUi(RUN_STATES.IDLE, runId);
        resetRunState(streamState, runId);
        chat.endResponseRun();
        if (sendResponse) sendResponse({ success: true });
        return true;
      }
      if (sendResponse) sendResponse({ success: true, ignored: true });
      return true;
    }
    for (event of streamState.queueOrchestratorEvent(event)) {
      const handler = eventHandlers[event.type];
      if (handler) handler(event, runId, sourceTabId);
    }
    if (sendResponse) sendResponse({ success: true });
    return true;
  }
  function init() {
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
      if (sender.tab?.id && state.panelTabId === null) state.panelTabId = sender.tab.id;
      const isPanelAction =
        request.tabId != null && state.panelTabId != null && request.tabId !== state.panelTabId;
      const handler = panelActionHandlers[request.action];
      if (handler) {
        if (isPanelAction) {
          if (['setSelectedText', 'setMediaForAnalysis'].includes(request.action))
            console.log(
              'Chat: Ignoring',
              request.action,
              'for other panel',
              request.tabId,
              'vs',
              state.panelTabId
            );
          if (sendResponse) sendResponse({ success: true, ignored: true });
          return true;
        }
        const consumed = handler(request);
        if (sendResponse) sendResponse({ success: true, ignored: !consumed });
        return true;
      }
      if (request.action === 'orchestratorEvent')
        return handleOrchestratorEvent(request, sendResponse);
      return undefined;
    });
  }
  return { init, finalizeStreamingBubbleForTerminal, settleStreamingBubble };
}
