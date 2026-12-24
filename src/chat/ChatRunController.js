/** @fileoverview Run lifecycle controller: response guard, stranded-run */
/** @module ChatRunController */
import { loadingManager } from '../../loadingManager.js';
import { chatComposer } from './ChatComposer.js';
import { setEffectiveProfile } from './ChatModelStatus.js';
import { RUN_STATES, setRunState } from '../utils/runState.js';
import { friendlyRuntimeErrorMessage } from '../utils/runtimeErrors.js';
import {
  abortRun,
  clearRunOwnerToken,
  executeRun,
  getRunAuth,
  pauseActRunForChange,
  refreshRunOwnerToken,
  resumeActCorrection,
  resumeActRun,
  setRunOwnerToken,
} from './ChatAPI.js';
import {
  clearActiveRun,
  inspectRunLiveness,
  loadActiveRunJournal,
  loadSelectedActCheckpoint,
  refreshActMissionCards,
  renderDestinationChoice,
} from './ChatRunRecovery.js';
import {
  cancelPageActionConfirmations,
  handlePageUserInputRequest,
  renderPageActionConfirmation,
  resolvePageActionConfirmation,
  setPageActionsRunActive,
  updatePageActionActivity,
  updatePageTaskProgress,
} from './ChatPageAutomation.js';
import * as hermesChat from './ChatHermes.js';
import { buildRecoveredBody, resolveAssistantHistoryContent } from './ChatGrounding.js';
import { resolveResumeInstruction } from '../utils/pageActionCheckpoint.js';
import { formatUserMessageForDisplay } from './ChatDom.js';
// prettier-ignore
export function createRunController(chat) {
  const { refs, state, streamState, chatUI } = chat;
  let isResponseInFlight = false;
  let responseRunToken = 0;
  let activeResponseRunToken = 0;
  let strandedRunSettlement = null;
  const MAX_TRACKED_RUN_TOOLS = 20;
  const MAX_TOOLS_PER_RUN = 20;
  function hasLiveStreamingRun() {
    return Boolean(streamState.getRunId()) && Boolean(streamState.getCurrentStreamingContentElement());
  }
  const isResponseBusy = () => isResponseInFlight || hasLiveStreamingRun();
  function recordToolUsed(runId, toolName) {
    const id = String(runId || '').trim();
    const name = String(toolName || '').trim();
    if (!id || !name) return;
    const used = chat.toolsUsedByRun.get(id) || new Set();
    if (used.size < MAX_TOOLS_PER_RUN) used.add(name.slice(0, 80));
    chat.toolsUsedByRun.set(id, used);
    while (chat.toolsUsedByRun.size > MAX_TRACKED_RUN_TOOLS) chat.toolsUsedByRun.delete(chat.toolsUsedByRun.keys().next().value);
  }
  function getRunActOutcome(runId) {
    const id = String(runId || '').trim();
    return id ? (chat.actOutcomesByRunId.get(id) ?? null) : chat.lastActOutcome;
  }
  function recordActOutcome(runId, outcome) {
    const outcomeRunId = String(runId || '').trim() || null;
    chat.lastActOutcome = { ...outcome, runId: outcomeRunId };
    if (outcomeRunId) {
      chat.actOutcomesByRunId.set(outcomeRunId, chat.lastActOutcome);
      if (chat.actOutcomesByRunId.size > 8) chat.actOutcomesByRunId.delete(chat.actOutcomesByRunId.keys().next().value);
    }
  }
  function beginResponseRun() {
    if (isResponseBusy()) return 0;
    if (streamState.getRunId()) {
      console.warn('Chat: clearing stranded run state before starting a new run', {
        strandedRunId: streamState.getRunId(),
        sourceTabId: streamState.getSourceTabId(),
      });
      streamState.clearStreamingElements();
      streamState.clearStreamedText();
      streamState.setActiveToolCall(null);
      streamState.setRunId(null);
      streamState.setSourceTabId(null);
      void clearActiveRun();
    }
    activeResponseRunToken = ++responseRunToken;
    isResponseInFlight = true;
    chat.lastActOutcome = null;
    return activeResponseRunToken;
  }
  function endResponseRun(token = null) {
    if (token != null && token !== activeResponseRunToken) return;
    activeResponseRunToken = 0;
    isResponseInFlight = false;
    void chat.conversationControls?.refresh();
  }
  function rejectResponseRun() {
    console.warn('Chat: run start rejected - response already in flight', {
      currentRunId: streamState.getRunId(),
      sourceTabId: streamState.getSourceTabId(),
    });
    loadingManager.showToast('A response is already in progress', 'warning');
  }
  function settleStrandedRun() {
    if (!strandedRunSettlement)
      strandedRunSettlement = settleStrandedRunOnce().finally(() => {
        strandedRunSettlement = null;
      });
    return strandedRunSettlement;
  }
  async function settleStrandedRunOnce() {
    const runId = streamState.getRunId();
    if (!runId || !streamState.getCurrentStreamingContentElement()) return false;
    let liveness;
    try {
      liveness = await inspectRunLiveness(runId);
    } catch (_) {
      return false;
    }
    if (liveness.state !== 'inactive') return false;
    if (streamState.getRunId() !== runId) return false;
    console.warn('Chat: clearing stranded run state before starting a new run', {
      strandedRunId: runId,
      sourceTabId: streamState.getSourceTabId(),
    });
    hermesChat.settleHermesApprovals(refs.chatArea, 'aborted');
    cancelPageActionConfirmations(refs.chatArea);
    const terminalEvent = [...(liveness.journal?.events || [])].reverse().find((entry) => ['complete', 'error', 'aborted'].includes(entry.type));
    if (terminalEvent) chat.finalizeStreamingBubbleForTerminal(terminalEvent);
    else chat.settleStreamingBubble('Response interrupted before it finished.');
    resetRunUi(RUN_STATES.IDLE);
    streamState.clearStreamingElements();
    streamState.clearStreamedText();
    streamState.setActiveToolCall(null);
    clearRunOwnerToken(runId);
    streamState.setRunId(null);
    streamState.setSourceTabId(null);
    endResponseRun();
    return true;
  }
  async function runWithResponseGuard(run) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = beginResponseRun();
      if (token) {
        try {
          return { started: true, value: await run() };
        } finally {
          endResponseRun(token);
        }
      }
      if (attempt > 0 || !(await settleStrandedRun())) break;
    }
    rejectResponseRun();
    return { started: false };
  }
  function resetRunUi(runState) {
    setEffectiveProfile(null);
    setPageActionsRunActive(false);
    refs.userInput.disabled = false;
    refs.sendButton.disabled = false;
    refs.clearButton.textContent = 'Clear';
    if (runState === RUN_STATES.COMPLETE) chat.composer.finishDocumentSend();
    else chat.composer.cancelDocumentSend();
    setRunState(refs.inputArea, runState);
    void clearActiveRun();
  }
  function beginRunUi() {
    refs.userInput.disabled = true;
    refs.sendButton.disabled = true;
    refs.clearButton.textContent = 'Stop';
    setRunState(refs.inputArea, RUN_STATES.STREAMING);
  }
  async function watchActiveRun(recovery) {
    const latestRecovery = (await loadActiveRunJournal()) || recovery;
    if (!latestRecovery?.active) throw new Error('This run is no longer active.');
    if (isResponseBusy()) {
      loadingManager.showToast('A response is already in progress.', 'warning');
      throw new Error('A response is already in progress.');
    }
    const runId = String(latestRecovery.pointer?.runId || latestRecovery.journal?.runId || '').trim();
    const ownerToken = String(latestRecovery.ownerToken || '');
    if (!runId || !ownerToken || !setRunOwnerToken(runId, ownerToken)) throw new Error('Run reconnect authorization was not established. Reload Prompt Paul.');
    const { messageDiv, contentElement, uniqueIdString } = chatUI.addMessage('LLM', '');
    streamState.initStreamingElements(messageDiv, contentElement, uniqueIdString);
    streamState.setRunId(runId);
    messageDiv.dataset.runId = runId;
    streamState.setSourceTabId(latestRecovery.pointer?.sourceTabId ?? latestRecovery.journal?.sourceTabId ?? null);
    streamState.setNextOrchestratorEventSequence(latestRecovery.journal?.eventSequence || 0);
    setPageActionsRunActive(latestRecovery.journal?.pageActions?.enabled === true);
    beginRunUi();
    let replaySawTerminal = false;
    for (const event of latestRecovery.journal?.events || []) {
      if (['complete', 'error', 'aborted'].includes(event.type)) {
        replaySawTerminal = true;
        continue;
      }
      if (event.type === 'page_task_progress')
        updatePageTaskProgress(refs.chatArea, { ...event, runId }, runId, {
          onStop: handlePageTaskStop,
          onChangeTask: handlePageTaskChange,
          onResumeMission: (missionRunId) => resumeActCheckpoint({ runId: missionRunId }),
        });
      else if (event.type === 'page_action_state') updatePageActionActivity(refs.chatArea, { ...event, runId });
      else if (event.type === 'page_action_warning' || event.type === 'page_action_notice')
        updatePageActionActivity(refs.chatArea, {
          ...event,
          runId,
          state: event.state || 'notice',
        });
      else if (event.type === 'page_action_confirmation' && !replaySawTerminal)
        renderPageActionConfirmation(
          refs.chatArea,
          event,
          async (confirmationId, approved, approveAll, allowSite = false) => {
            if (!(await refreshRunOwnerToken(runId))) {
              throw new Error('Run reconnect authorization was not established. Reload Prompt Paul.');
            }
            const response = await chrome.runtime.sendMessage({
              action: 'pageActionDecision',
              runId,
              confirmationId,
              approved,
              approveAll,
              allowSite,
              ...getRunAuth(runId, streamState.getSourceTabId()),
            });
            if (!response?.success) {
              const error = new Error(response?.error || 'Approval was not accepted.');
              error.expired = response?.expired === true;
              throw error;
            }
            return response;
          },
          () => abortRun(runId)
        );
      else if (event.type === 'page_action_decision') {
        resolvePageActionConfirmation(refs.chatArea, event);
        updatePageActionActivity(refs.chatArea, {
          ...event,
          runId: event.runId || '',
          action: event.action || 'page action',
          state: event.timedOut ? 'no answer' : event.approved ? 'approved' : 'declined',
        });
      } else if (!replaySawTerminal) {
        if (event.type === 'page_user_input_request' || event.type === 'page_manual_intervention_request') {
          event.ownerToken = getRunAuth(runId).ownerToken;
          handlePageUserInputRequest(refs.chatArea, event, runId, streamState.getSourceTabId(), async () => {
            await refreshRunOwnerToken(runId);
            return getRunAuth(runId, streamState.getSourceTabId());
          });
        } else if (event.type === 'hermes_approval_required')
          hermesChat.renderHermesApproval(
            refs.chatArea,
            event,
            async (choice) => {
              if (!(await refreshRunOwnerToken(runId))) {
                throw new Error('Run reconnect authorization was not established. Reload Prompt Paul.');
              }
              const response = await chrome.runtime.sendMessage({
                action: 'hermesApprovalDecision',
                runId,
                approvalId: event.approvalId,
                choice,
                ...getRunAuth(runId, streamState.getSourceTabId()),
              });
              if (!response?.success) throw new Error(response?.error || 'This Hermes approval is no longer active.');
              return response;
            },
            () => abortRun(runId)
          );
      }
    }
  }
  function restoreTerminalRun(recovery) {
    const event = [...(recovery?.journal?.events || [])].reverse().find((entry) => ['complete', 'error', 'aborted'].includes(entry.type));
    if (!event) return;
    if (event.type === 'complete' && event.content) {
      const body = buildRecoveredBody(event);
      const recoveredMessage = chatUI.addMessage('LLM', body);
      chatUI.appendRunTiming(recoveredMessage?.messageDiv, event.timing, event.completion);
      const answer = resolveAssistantHistoryContent(event);
      if (answer.trim()) streamState.addMessageToHistory({ role: 'assistant', content: answer });
    } else if (event.type === 'aborted') chatUI.addMessage('System', 'Response stopped');
    else chatUI.addMessage('System', `❌ Error: ${event.error || event.message || 'The run failed.'}`);
    void clearActiveRun();
  }
  async function resumeActCheckpoint(checkpoint, recoveryCard, options = {}) {
    if (!checkpoint) return;
    await runWithResponseGuard(async () => {
      let pendingBubble = null;
      try {
        if (chat.composer.getActCorrection()) chat.composer.clearActCorrection();
        const instruction = String(checkpoint.instruction || '').trim();
        if (instruction) {
          const resumeInstruction = resolveResumeInstruction(instruction);
          chatUI.addMessage('User', formatUserMessageForDisplay(resumeInstruction), chatComposer.buildUserRequestIdentity(resumeInstruction));
          streamState.addMessageToHistory({ role: 'user', content: resumeInstruction });
        }
        const { messageDiv, contentElement, uniqueIdString } = chatUI.addMessage('LLM', '');
        pendingBubble = messageDiv;
        streamState.initStreamingElements(messageDiv, contentElement, uniqueIdString);
        beginRunUi();
        const resumed = await resumeActRun(checkpoint, options);
        streamState.setRunId(resumed.runId);
        messageDiv.dataset.runId = resumed.runId;
        streamState.setSourceTabId(resumed.sourceTabId);
        setPageActionsRunActive(true);
        recoveryCard?.remove();
        await executeRun(resumed.runId, []);
        try {
          await refreshActMissionCards(refs.chatArea, resumeActCheckpoint);
        } catch (_) { /* ignore */ }
      } catch (error) {
        if (error?.destinationChoice && !options.confirmedSourceTabId) {
          pendingBubble?.remove();
          resetRunUi(RUN_STATES.IDLE);
          renderDestinationChoice(
            refs.chatArea,
            error.destinationChoice,
            (tabId) => resumeActCheckpoint(checkpoint, recoveryCard, { confirmedSourceTabId: tabId }),
            () => {}
          );
          return;
        }
        handleRunFailure(error, 'resumeActCheckpoint');
        throw error;
      }
    });
  }
  async function makeActCorrectionCall(correction, text) {
    const instruction = String(text || '').trim();
    const outcome = await runWithResponseGuard(async () => {
      try {
        if (!instruction) return false;
        beginRunUi();
        const resumed = await resumeActCorrection({
          checkpointRunId: correction.runId,
          instruction,
        });
        chatUI.addMessage('User', formatUserMessageForDisplay(instruction), chatComposer.buildUserRequestIdentity(instruction));
        streamState.addMessageToHistory({ role: 'user', content: instruction });
        const { messageDiv, contentElement, uniqueIdString } = chatUI.addMessage('LLM', '');
        streamState.initStreamingElements(messageDiv, contentElement, uniqueIdString);
        streamState.setRunId(resumed.runId);
        messageDiv.dataset.runId = resumed.runId;
        streamState.setSourceTabId(resumed.sourceTabId);
        setPageActionsRunActive(true);
        await executeRun(resumed.runId, []);
        return true;
      } catch (error) {
        handleRunFailure(error, 'makeActCorrectionCall');
        return false;
      }
    });
    return outcome.started ? outcome.value === true : false;
  }
  async function onActFreshInspection(selectedOutcome) {
    let checkpoint;
    try {
      checkpoint = await loadSelectedActCheckpoint(selectedOutcome);
    } catch (error) {
      loadingManager.showToast(error?.message || 'This Act task could not be identified.', 'warning');
      return;
    }
    await resumeActCheckpoint(checkpoint, null);
  }
  function handleRunFailure(error, source, draft = null) {
    console.error(`${source} Error:`, error);
    chatUI.addMessage('System', 'Error: ' + friendlyRuntimeErrorMessage(error));
    resetRunUi(RUN_STATES.ERROR);
    if (draft) chat.restoreDraftRecord(draft);
    refs.userInput.focus();
    streamState.clearStreamingElements();
    streamState.clearStreamedText();
    streamState.appendStreamedText('');
    streamState.setActiveToolCall(null);
    streamState.setRunId(null);
    streamState.setSourceTabId(null);
  }
  async function stopApiRequest() {
    setRunState(refs.inputArea, RUN_STATES.STOPPING);
    if (streamState.getRunId()) await abortRun(streamState.getRunId());
  }
  const isCurrentProgressRun = (targetRunId) => Boolean(targetRunId) && streamState.getRunId() === targetRunId;
  function handlePageTaskStop(targetRunId) {
    if (!isCurrentProgressRun(targetRunId)) return;
    void stopApiRequest();
  }
  async function handlePageTaskChange(targetRunId) {
    if (!isCurrentProgressRun(targetRunId)) return;
    const response = await pauseActRunForChange(targetRunId);
    if (!response?.success) {
      loadingManager.showToast(response?.error || 'Could not pause this Act task.', 'warning');
      return;
    }
    const instruction = response.instruction || chatComposer.getLastUserPrompt(refs.chatArea) || 'Continue the Act task.';
    chat.composer.prefillActCorrection({ instruction, runId: targetRunId });
  }
  const getRunSourceTabId = () => state.tabId || state.panelTabId || null;
  return {
    hasLiveStreamingRun,
    isResponseBusy,
    beginResponseRun,
    endResponseRun,
    rejectResponseRun,
    settleStrandedRun,
    runWithResponseGuard,
    resetRunUi,
    beginRunUi,
    watchActiveRun,
    restoreTerminalRun,
    resumeActCheckpoint,
    makeActCorrectionCall,
    onActFreshInspection,
    handleRunFailure,
    stopApiRequest,
    handlePageTaskStop,
    handlePageTaskChange,
    getRunSourceTabId,
    recordToolUsed,
    getRunActOutcome,
    recordActOutcome,
    isResponseInFlight: () => isResponseInFlight,
  };
}
