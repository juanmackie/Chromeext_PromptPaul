/** @fileoverview Run lifecycle controller: response guard, stranded-run */
/** @module ChatRunController */
import { loadingManager } from '../../loadingManager.js';
import { chatComposer } from './ChatComposer.js';
import { setEffectiveProfile } from './ChatModelStatus.js';
import { RUN_STATES, setRunState } from '../utils/runState.js';
import { friendlyRuntimeErrorMessage } from '../utils/runtimeErrors.js';
import {
  abortRun,
  executeRun,
  getRunAuth,
  pauseActRunForChange,
  refreshRunOwnerToken,
  requestRunAction,
  resetRunState,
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
  renderRunRecoveryNotice,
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
export function createRunController(chat) {
  const { refs, state, streamState, chatUI } = chat;
  let isResponseInFlight = false;
  let responseRunToken = 0;
  let activeResponseRunToken = 0;
  let strandedRunSettlement = null;
  const MAX_TRACKED_RUN_TOOLS = 20;
  const MAX_TOOLS_PER_RUN = 20;
  function hasLiveStreamingRun() {
    return (
      Boolean(streamState.getRunId()) && Boolean(streamState.getCurrentStreamingContentElement())
    );
  }
  const isResponseBusy = () => isResponseInFlight || hasLiveStreamingRun();
  function seedRecoveredUserHistory(objective) {
    const history = streamState.getConversationHistory?.();
    if (Array.isArray(history) && history.length > 0) return { empty: false, seeded: false };
    if (objective) {
      streamState.addMessageToHistory({ role: 'user', content: objective });
      return { empty: true, seeded: true };
    }
    streamState.setRequireUserFirstHistory?.(true);
    return { empty: true, seeded: false };
  }
  function beginLlmBubble() {
    const { messageDiv, contentElement, uniqueIdString } = chatUI.addMessage('LLM', '');
    streamState.initStreamingElements(messageDiv, contentElement, uniqueIdString);
    return messageDiv;
  }
  function attachResumedRun(messageDiv, runId, sourceTabId, pageActionsEnabled = true) {
    streamState.setRunId(runId);
    messageDiv.dataset.runId = runId;
    streamState.setSourceTabId(sourceTabId);
    setPageActionsRunActive(pageActionsEnabled);
  }
  function recordToolUsed(runId, toolName) {
    const id = String(runId || '').trim();
    const name = String(toolName || '').trim();
    if (!id || !name) return;
    const used = chat.toolsUsedByRun.get(id) || new Set();
    if (used.size < MAX_TOOLS_PER_RUN) used.add(name.slice(0, 80));
    chat.toolsUsedByRun.set(id, used);
    while (chat.toolsUsedByRun.size > MAX_TRACKED_RUN_TOOLS)
      chat.toolsUsedByRun.delete(chat.toolsUsedByRun.keys().next().value);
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
      if (chat.actOutcomesByRunId.size > 8)
        chat.actOutcomesByRunId.delete(chat.actOutcomesByRunId.keys().next().value);
    }
  }
  function beginResponseRun() {
    if (isResponseBusy()) return 0;
    const strandedRunId = streamState.getRunId();
    if (strandedRunId) {
      console.warn('Chat: clearing stranded run state before starting a new run', {
        strandedRunId,
        sourceTabId: streamState.getSourceTabId(),
      });
      streamState.resetRun();
      void clearActiveRun(strandedRunId);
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
    const terminalEvent = [...(liveness.journal?.events || [])]
      .reverse()
      .find((entry) => ['complete', 'error', 'aborted'].includes(entry.type));
    if (terminalEvent) chat.finalizeStreamingBubbleForTerminal(terminalEvent);
    else chat.settleStreamingBubble('Response interrupted before it finished.');
    resetRunUi(RUN_STATES.IDLE, runId);
    resetRunState(streamState, runId);
    endResponseRun();
    return true;
  }
  async function runWithResponseGuard(run) {
    if (!isResponseBusy()) {
      let activeRecovery = null;
      try {
        activeRecovery = await loadActiveRunJournal();
      } catch (_) {
        /* Storage errors must never block sending. */
      }
      if (activeRecovery?.active === true && !activeRecovery.journal?.terminal) {
        renderRunRecoveryNotice(
          refs.chatArea,
          activeRecovery,
          (card) => card.remove(),
          watchActiveRun,
          restoreTerminalRun
        );
        loadingManager.showToast(
          'A previous run is still active. Watch or stop it before starting a new one.',
          'warning'
        );
        return { started: false };
      }
    }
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
  function resetRunUi(runState, runId = null) {
    setEffectiveProfile(null);
    setPageActionsRunActive(false);
    refs.userInput.disabled = false;
    refs.sendButton.disabled = false;
    refs.clearButton.textContent = 'Clear';
    if (runState === RUN_STATES.COMPLETE) chat.composer.finishDocumentSend();
    else chat.composer.cancelDocumentSend();
    setRunState(refs.inputArea, runState);
    const targetRunId = runId ?? streamState.getRunId();
    if (targetRunId) void clearActiveRun(targetRunId);
  }
  function beginRunUi() {
    refs.userInput.disabled = true;
    refs.sendButton.disabled = true;
    refs.clearButton.textContent = 'Stop';
    setRunState(refs.inputArea, RUN_STATES.STREAMING);
  }
  async function watchActiveRun(recovery) {
    const latestRecovery = await loadActiveRunJournal();
    if (latestRecovery?.journal?.terminal) {
      restoreTerminalRun(latestRecovery);
      return { status: 'restored_terminal' };
    }
    if (!latestRecovery?.active) {
      const staleRunId = String(
        latestRecovery?.pointer?.runId || recovery?.pointer?.runId || recovery?.journal?.runId || ''
      ).trim();
      if (staleRunId) void clearActiveRun(staleRunId);
      loadingManager.showToast('That run is no longer active.', 'warning');
      return { status: 'stale' };
    }
    if (isResponseBusy()) {
      loadingManager.showToast('A response is already in progress.', 'warning');
      throw new Error('A response is already in progress.');
    }
    const runId = String(
      latestRecovery.pointer?.runId || latestRecovery.journal?.runId || ''
    ).trim();
    const ownerToken = String(latestRecovery.ownerToken || '');
    if (!runId || !ownerToken || !setRunOwnerToken(runId, ownerToken)) {
      const message = 'Run reconnect authorization was not established. Reload Prompt Paul.';
      loadingManager.showToast(message, 'warning');
      throw new Error(message);
    }
    const messageDiv = beginLlmBubble();
    streamState.setNextOrchestratorEventSequence(latestRecovery.journal?.eventSequence || 0);
    attachResumedRun(
      messageDiv,
      runId,
      latestRecovery.pointer?.sourceTabId ?? latestRecovery.journal?.sourceTabId ?? null,
      latestRecovery.journal?.pageActions?.enabled === true
    );
    seedRecoveredUserHistory(
      String(latestRecovery.journal?.objective || latestRecovery.pointer?.objective || '').trim()
    );
    beginRunUi();
    const sourceTabId = streamState.getSourceTabId();
    const handleInput = (event) => {
      event.ownerToken = getRunAuth(runId).ownerToken;
      handlePageUserInputRequest(refs.chatArea, event, runId, sourceTabId, async () => {
        await refreshRunOwnerToken(runId);
        return getRunAuth(runId, sourceTabId);
      });
    };
    const activity =
      (fallbackState = null) =>
      (event) =>
        updatePageActionActivity(refs.chatArea, {
          ...event,
          runId,
          ...(fallbackState ? { state: event.state || fallbackState } : {}),
        });
    const handlers = {
      page_task_progress: (event) =>
        updatePageTaskProgress(refs.chatArea, { ...event, runId }, runId, {
          onStop: handlePageTaskStop,
          onChangeTask: handlePageTaskChange,
          onResumeMission: (missionRunId) => resumeActCheckpoint({ runId: missionRunId }),
        }),
      page_action_state: activity(),
      page_action_warning: activity('notice'),
      page_action_notice: activity('notice'),
      page_action_decision: (event) => {
        resolvePageActionConfirmation(refs.chatArea, event);
        updatePageActionActivity(refs.chatArea, {
          ...event,
          runId: event.runId || '',
          action: event.action || 'page action',
          state: event.timedOut ? 'no answer' : event.approved ? 'approved' : 'declined',
        });
      },
      page_action_confirmation: (event) =>
        renderPageActionConfirmation(
          refs.chatArea,
          event,
          (confirmationId, approved, approveAll, allowSite = false) =>
            requestRunAction(
              runId,
              'pageActionDecision',
              { confirmationId, approved, approveAll, allowSite },
              sourceTabId,
              'Approval was not accepted.'
            ),
          () => abortRun(runId)
        ),
      hermes_approval_required: (event) =>
        hermesChat.renderHermesApproval(
          refs.chatArea,
          event,
          (choice) =>
            requestRunAction(
              runId,
              'hermesApprovalDecision',
              { approvalId: event.approvalId, choice },
              sourceTabId,
              'This Hermes approval is no longer active.'
            ),
          () => abortRun(runId)
        ),
      page_user_input_request: handleInput,
      page_manual_intervention_request: handleInput,
    };
    let replaySawTerminal = false;
    const terminalGated = [
      'page_action_confirmation',
      'page_user_input_request',
      'page_manual_intervention_request',
      'hermes_approval_required',
    ];
    const events = latestRecovery.journal?.events || [];
    const resolvedConfirmationIds = new Set();
    const resolvedUserInputIds = new Set();
    const resolvedManualIds = new Set();
    const resolvedHermesIds = new Set();
    for (const event of events) {
      if (
        event.type === 'page_action_confirmation_resolved' ||
        event.type === 'page_action_decision'
      ) {
        if (event.confirmationId) resolvedConfirmationIds.add(event.confirmationId);
      } else if (event.type === 'page_user_input_resolved') {
        if (event.requestId) resolvedUserInputIds.add(event.requestId);
      } else if (event.type === 'page_manual_intervention_resumed') {
        if (event.requestId) resolvedManualIds.add(event.requestId);
      } else if (event.type === 'hermes_approval_updated') {
        if (event.approvalId) resolvedHermesIds.add(event.approvalId);
      }
    }
    const isResolvedRequest = (event) =>
      (event.type === 'page_action_confirmation' &&
        resolvedConfirmationIds.has(event.confirmationId)) ||
      (event.type === 'page_user_input_request' && resolvedUserInputIds.has(event.requestId)) ||
      (event.type === 'page_manual_intervention_request' &&
        resolvedManualIds.has(event.requestId)) ||
      (event.type === 'hermes_approval_required' && resolvedHermesIds.has(event.approvalId));
    for (const event of events) {
      if (['complete', 'error', 'aborted'].includes(event.type)) {
        replaySawTerminal = true;
        continue;
      }
      if (replaySawTerminal && terminalGated.includes(event.type)) continue;
      if (isResolvedRequest(event)) continue;
      handlers[event.type]?.(event);
    }
    return { status: 'watching' };
  }
  function restoreTerminalRun(recovery) {
    const event = [...(recovery?.journal?.events || [])]
      .reverse()
      .find((entry) => ['complete', 'error', 'aborted'].includes(entry.type));
    if (!event) return;
    if (event.type === 'complete' && event.content) {
      const body = buildRecoveredBody(event);
      const recoveredMessage = chatUI.addMessage('LLM', body);
      chatUI.appendRunTiming(recoveredMessage?.messageDiv, event.timing, event.completion);
      const answer = resolveAssistantHistoryContent(event);
      if (answer.trim()) {
        const objective = String(
          recovery?.journal?.objective || recovery?.pointer?.objective || ''
        ).trim();
        const { empty, seeded } = seedRecoveredUserHistory(objective);
        if (!empty || seeded)
          streamState.addMessageToHistory({ role: 'assistant', content: answer });
      }
    } else if (event.type === 'aborted') chatUI.addMessage('System', 'Response stopped');
    else
      chatUI.addMessage('System', `❌ Error: ${event.error || event.message || 'The run failed.'}`);
    const runId = String(recovery?.pointer?.runId || recovery?.journal?.runId || '').trim();
    if (runId) void clearActiveRun(runId);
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
          chatUI.addMessage(
            'User',
            formatUserMessageForDisplay(resumeInstruction),
            chatComposer.buildUserRequestIdentity(resumeInstruction)
          );
          streamState.addMessageToHistory({ role: 'user', content: resumeInstruction });
        }
        const messageDiv = beginLlmBubble();
        pendingBubble = messageDiv;
        beginRunUi();
        const resumed = await resumeActRun(checkpoint, options);
        attachResumedRun(messageDiv, resumed.runId, resumed.sourceTabId);
        recoveryCard?.remove();
        await executeRun(resumed.runId, []);
        try {
          await refreshActMissionCards(refs.chatArea, resumeActCheckpoint);
        } catch (_) {
          /* ignore */
        }
      } catch (error) {
        if (error?.destinationChoice && !options.confirmedSourceTabId) {
          pendingBubble?.remove();
          resetRunUi(RUN_STATES.IDLE);
          renderDestinationChoice(
            refs.chatArea,
            error.destinationChoice,
            (tabId) =>
              resumeActCheckpoint(checkpoint, recoveryCard, { confirmedSourceTabId: tabId }),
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
        chatUI.addMessage(
          'User',
          formatUserMessageForDisplay(instruction),
          chatComposer.buildUserRequestIdentity(instruction)
        );
        streamState.addMessageToHistory({ role: 'user', content: instruction });
        const messageDiv = beginLlmBubble();
        attachResumedRun(messageDiv, resumed.runId, resumed.sourceTabId);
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
      loadingManager.showToast(
        error?.message || 'This Act task could not be identified.',
        'warning'
      );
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
    streamState.resetRun();
  }
  async function stopApiRequest() {
    const runId = streamState.getRunId();
    if (!runId) {
      if (
        isResponseBusy() ||
        refs.inputArea?.dataset?.runState === RUN_STATES.STOPPING ||
        refs.inputArea?.dataset?.runState === RUN_STATES.STREAMING
      ) {
        resetRunUi(RUN_STATES.STOPPED);
        endResponseRun();
      }
      return;
    }
    setRunState(refs.inputArea, RUN_STATES.STOPPING);
    const acknowledged = await abortRun(runId);
    if (acknowledged) return;
    if (await settleStrandedRun()) return;
    if (streamState.getRunId() !== runId) return;
    const liveness = await inspectRunLiveness(runId);
    if (streamState.getRunId() !== runId) return;
    if (liveness.state === 'active') {
      if ((await refreshRunOwnerToken(runId)) && (await abortRun(runId))) return;
      if (streamState.getRunId() === runId) setRunState(refs.inputArea, RUN_STATES.STREAMING);
      loadingManager.showToast('Could not stop the active run yet. Try Stop again.', 'warning');
      return;
    }
    hermesChat.settleHermesApprovals(refs.chatArea, 'aborted');
    cancelPageActionConfirmations(refs.chatArea);
    chat.settleStreamingBubble?.('Response interrupted before it finished.');
    resetRunUi(RUN_STATES.STOPPED, runId);
    resetRunState(streamState, runId);
    endResponseRun();
    loadingManager.showToast(
      'The background run is no longer active; chat controls were reset.',
      'warning'
    );
  }
  const isCurrentProgressRun = (targetRunId) =>
    Boolean(targetRunId) && streamState.getRunId() === targetRunId;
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
    const instruction =
      response.instruction ||
      chatComposer.getLastUserPrompt(refs.chatArea) ||
      'Continue the Act task.';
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
