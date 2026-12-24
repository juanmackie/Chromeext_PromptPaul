/**
 * @fileoverview Provider turn execution, tool-call finalization, continuations, terminal text
 * response.
 * @module TurnExecution
 */
import { resolveUserInstruction } from '../prompts.js';
import { claimAutoReadUrls } from '../reach/index.js';
import { createThinkParser } from '../utils/inlineReasoning.js';
import * as actionResult1 from '../utils/pageActionResult.js';
import { classifyToolExecutionResult } from '../utils/toolResultOutcome.js';
import { recordDevDiagnostic } from '../utils/devDiagnostics.js';
import { recordEvalTrace } from '../utils/evalTrace.js';
import * as act from '../act/index.js';
import { isPageActionName, isPageActionReadOnly } from '../utils/pageActionPolicy.js';
import { P } from './RunConstants.js';
import { withServiceWorkerKeepAlive } from './ServiceWorkerKeepAlive.js';
const REFRESH_REQUIRED_MESSAGE =
  'Only one state-changing page action can run from a provider turn. The previous action may ' +
  'have changed the page and returned the current snapshot. Use that snapshotId and its indices ' +
  'for your next action; do not repeat the previous action.';
function pageActionResult(run, result) {
  return run.config?.evalTaskMode === 'mind2web'
    ? actionResult1.serializeMind2WebPageActionResult(result)
    : actionResult1.serializePageActionResult(result);
}
function refreshRequiredResult() {
  return {
    success: true,
    result: { error: 'PAGE_ACTION_REFRESH_REQUIRED', message: REFRESH_REQUIRED_MESSAGE },
  };
}
function traceAction(run, toolCall, actionResult, extra = {}) {
  recordEvalTrace(run.id, {
    kind: 'action',
    prompt: run.objective,
    llmResponse: run.accumulatedText,
    action: toolCall,
    actionResult,
    ...extra,
  });
}
function appendSyntheticToolTurn(run, toolCall, content) {
  run.conversationHistory.push(
    { role: 'assistant', content: null, tool_calls: [toolCall] },
    { role: 'tool', tool_call_id: toolCall.id, name: toolCall.function.name, content }
  );
}
export class TurnExecutionMethods {
  async execute(runId, requestConfig, internalContinuation = false) {
    const run = this.activeRuns.get(runId);
    if (!run) throw new Error(`Run ${runId} not found`);
    if (run.executeInProgress && !internalContinuation) return;
    if (!internalContinuation) run.executeInProgress = true;
    if (run.workerKeepAliveActive)
      return this._executeTurn(runId, requestConfig, internalContinuation);
    run.workerKeepAliveActive = true;
    try {
      return await withServiceWorkerKeepAlive(() =>
        this._executeTurn(runId, requestConfig, internalContinuation)
      );
    } finally {
      run.workerKeepAliveActive = false;
    }
  }
  async _executeTurn(runId, requestConfig, internalContinuation) {
    const executionStartedAt = Date.now();
    const run = this.activeRuns.get(runId);
    run.status = 'streaming';
    recordEvalTrace(runId, { kind: 'llm_turn_started', prompt: run.objective });
    recordDevDiagnostic('run_execution_started', {
      runId,
      provider: run.config.provider,
      internalContinuation,
      messageCount: Array.isArray(requestConfig?.messages) ? requestConfig.messages.length : 0,
    });
    Object.assign(
      run,
      { accumulatedText: '', activeToolCall: null, activeToolCalls: null },
      { thinkingBlock: null, hasReasoning: false, completionReason: null },
      { completionUsage: null, completionUsageTraced: false, completionProvider: null },
      { tokenLimitReached: false, recoveryAttempted: false, recoverySucceeded: false },
      { outputSafetyCheckLength: 0, thinkParser: createThinkParser() }
    );
    if (Array.isArray(requestConfig.messages) && requestConfig.messages.length > 0) {
      const newMessages = requestConfig.messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ ...m }));
      run.conversationHistory.push(...newMessages);
      if (!run.objective)
        run.objective = String(newMessages.find((m) => m.role === 'user')?.content || '').slice(
          0,
          4_000
        );
      requestConfig.messages = [];
    }
    this._initializeActPlanner(run, { notify: true });
    run.conversationHistory = this._sanitizeMessages(run.conversationHistory);
    const activeTabId =
      run.pageActions?.targetTabId || (run.pageActions?.errand ? null : run.sourceTabId) || null;
    run.conversationHistory = act.compactPageTaskHistory(run.conversationHistory, { activeTabId });
    if (
      run.webSearch?.enabled &&
      this.webSearchStatusProvider &&
      !(await this.webSearchStatusProvider())
    ) {
      this._terminateRun(run.id, {
        type: 'error',
        error: 'Web search requires a Brave Search API key. Configure it in Options.',
      });
      return;
    }
    const providerTurnStartedAt = Date.now();
    recordDevDiagnostic('provider_turn_started', {
      runId,
      provider: run.config.provider,
      model: run.config.model,
      apiCallCount: run.resilience.apiCallCount,
      wrapUp: run.resilience.wrapUp,
    });
    try {
      if (
        run.config?.actProcedure === true &&
        !run.pageActions.procedureAttempted &&
        (await this._replaySavedProcedure(run))
      )
        return;
      if (run.config.provider === 'hermes') {
        await this._withProviderTiming(run, () => this._executeHermes(run));
        recordDevDiagnostic('provider_turn_completed', {
          runId,
          provider: run.config.provider,
          durationMs: Date.now() - providerTurnStartedAt,
        });
        return;
      }
      if (!this._claimProviderCall(run)) {
        return this._finishAtRunLimit(run);
      }
      if (run.pageActions?.enabled && !run.pageActions.initialObservationCompleted) {
        const toolCall = {
          id: `${run.id}-initial-page-state`,
          type: 'function',
          function: { name: 'page_get_state', arguments: '{}' },
        };
        const result = await this.executeTool(run.id, toolCall);
        if (!this.activeRuns.has(run.id) || run.abortController.signal.aborted) return;
        appendSyntheticToolTurn(run, toolCall, pageActionResult(run, result));
        run.pageActions.initialObservationCompleted = true;
        recordEvalTrace(run.id, {
          kind: 'action',
          prompt: run.objective,
          action: toolCall,
          actionResult: result,
        });
        this._emitEvent(run.id, { type: 'tool_complete', toolCall, result });
      }
      if (this._readUrlAvailable(run) && !run.resilience?.wrapUp) {
        const instruction = resolveUserInstruction(run.config, run.conversationHistory);
        for (const url of claimAutoReadUrls(run, instruction)) {
          const toolCall = {
            id: `${run.id}-auto-read-${run.reach.reads}`,
            type: 'function',
            function: { name: 'read_url', arguments: JSON.stringify({ url }) },
          };
          const result = await this.executeTool(run.id, toolCall);
          if (!this.activeRuns.has(run.id) || run.abortController.signal.aborted) return;
          appendSyntheticToolTurn(
            run,
            toolCall,
            typeof result === 'string' ? result : JSON.stringify(result)
          );
        }
      }
      const tools = run.resilience.wrapUp ? [] : await this._buildTools(run);
      await this._withProviderTiming(run, () => {
        if (run.config.provider === 'codex') return this._executeCodex(run, tools);
        if (this._isAnthropicEndpoint(run.config.llmEndpoint))
          return this._executeAnthropic(run, tools);
        return this._executeOpenAI(run, tools);
      });
      run.resilience.providerRetries = 0;
      recordDevDiagnostic('provider_turn_completed', {
        runId,
        provider: run.config.provider,
        durationMs: Date.now() - providerTurnStartedAt,
        apiCallCount: run.resilience.apiCallCount,
      });
      run._webSearchMetadata = this._getWebSearchMetadata(run);
    } catch (error) {
      let finalError = error;
      try {
        if (await this._recoverProviderError(run, finalError))
          return this.execute(runId, { continueConversation: true }, true);
      } catch (recoveryError) {
        finalError = recoveryError;
      }
      if (finalError instanceof DOMException && finalError.name === 'AbortError') {
        console.log(`[Orchestrator] Run ${runId} aborted by user`);
        this._terminateRun(runId, { type: 'aborted' });
        return;
      }
      recordDevDiagnostic('run_execution_error', {
        runId,
        provider: run.config.provider,
        error: finalError,
        durationMs: Date.now() - executionStartedAt,
      });
      if (run.timing) run.timing.failures += 1;
      const errorMessage = finalError.name
        ? `${finalError.name}: ${finalError.message}`
        : finalError.message || finalError;
      console.error('[Orchestrator] Execute error:', errorMessage);
      this._terminateRun(runId, {
        type: 'error',
        error: finalError.message || String(finalError),
        errorCode: finalError.code || null,
      });
      throw finalError;
    }
  }
  async _finalizeToolCall(run) {
    this._traceCompletionUsage(run);
    run.status = 'executing_tool';
    run.toolCallIterations += 1;
    if (run.toolCallIterations > P.MAX_TOOL_CALL_RETRIES) {
      if (run.pageActions?.enabled) {
        run.resilience.wrapUp = true;
        run.activeToolCalls?.clear?.();
        Object.assign(run, { activeToolCall: null, accumulatedText: '', status: 'ready' });
        run.conversationHistory.push({ role: 'user', content: P.BUDGET_WRAP_UP_PROMPT });
        return this.execute(run.id, { continueConversation: true }, true);
      }
      const error = `Maximum tool call retries exceeded (${P.MAX_TOOL_CALL_RETRIES}).`;
      this._emitEvent(run.id, { type: 'error', error });
      throw new Error(error);
    }
    const toolCalls = run.activeToolCalls
      ? [...run.activeToolCalls.values()]
      : run.activeToolCall
        ? [run.activeToolCall]
        : [];
    recordEvalTrace(run.id, {
      kind: 'provider_turn_summary',
      providerCallIndex: run.evalProviderCallCount,
      toolNames: toolCalls.map((toolCall) => toolCall.function?.name || 'unknown'),
    });
    if (toolCalls.length === 0) return;
    if (run.resilience?.wrapUp) {
      run.activeToolCall = null;
      run.activeToolCalls?.clear?.();
      return this._finishAtRunLimit(run);
    }
    const assistantMessage = {
      role: 'assistant',
      content: run.accumulatedText || null,
      tool_calls: toolCalls,
    };
    if (run.thinkingBlock?.thinking && run.thinkingBlock?.signature)
      assistantMessage._anthropicThinking = run.thinkingBlock;
    run.conversationHistory.push(assistantMessage);
    const traceableToolCall = toolCalls.find(
      (t) =>
        t.function?.name !== 'web_search' ||
        (run.webSearch.outcome === 'idle' && !(run.webSearch.attempts > 0))
    );
    if (traceableToolCall)
      this._emitEvent(run.id, { type: 'tool_ready', toolCall: traceableToolCall });
    let pageMutationDelivered = false;
    for (const toolCall of toolCalls) {
      if (!this.activeRuns.has(run.id) || run.abortController.signal.aborted) return;
      const toolName = toolCall.function?.name || '';
      const stateChangingPageTool =
        (isPageActionName(toolName) && !isPageActionReadOnly(toolName)) ||
        act.PAGE_ACTION_TURN_MUTATIONS.has(toolName);
      if (pageMutationDelivered && stateChangingPageTool) {
        const result = refreshRequiredResult();
        run.conversationHistory.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          name: toolName,
          content: pageActionResult(run, result),
        });
        traceAction(run, toolCall, result);
        this._emitEvent(run.id, { type: 'tool_complete', toolCall, result });
        continue;
      }
      try {
        const actionStartedAt = Date.now();
        recordEvalTrace(run.id, { kind: 'action_started', actionName: toolName });
        const result = await this.executeTool(run.id, toolCall);
        traceAction(run, toolCall, result, { durationMs: Date.now() - actionStartedAt });
        if (!this.activeRuns.has(run.id) || run.abortController.signal.aborted) return;
        const toolOutcome = classifyToolExecutionResult(result);
        const inner = toolOutcome.payload;
        if (
          stateChangingPageTool &&
          ['delivered_verified', 'delivered_unverified'].includes(inner?.actionReceipt?.disposition)
        )
          pageMutationDelivered = true;
        if (
          !toolOutcome.executionFailed ||
          (run.pageActions?.enabled && toolOutcome.actOutcomeNotFailure)
        )
          run.toolCallIterations = 0;
        this._emitEvent(run.id, { type: 'tool_complete', toolCall, result });
        this._recordLoadedSkill(run, toolCall, result);
        if (run.toolChoiceState?.forcedUserTool === toolCall.function.name)
          run.toolChoiceState.forcedUserToolSatisfied = true;
        run.conversationHistory.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          name: toolCall.function.name,
          content: toolCall.function.name.startsWith('page_')
            ? pageActionResult(run, result)
            : typeof result === 'string'
              ? result
              : JSON.stringify(result),
        });
        this._attachPendingScreenshots(run);
      } catch (error) {
        if (
          !this.activeRuns.has(run.id) ||
          run.abortController.signal.aborted ||
          error?.name === 'AbortError'
        )
          return;
        run.conversationHistory.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          name: toolCall.function.name,
          content: `Error: ${error.message}`,
        });
        traceAction(
          run,
          toolCall,
          { error: error.message, code: error.code || null },
          { error: error.message }
        );
        this._emitEvent(run.id, { type: 'tool_error', toolCall, error: error.message });
      }
    }
    if (!this.activeRuns.has(run.id) || run.abortController.signal.aborted) return;
    Object.assign(run, { status: 'ready', activeToolCall: null });
    run.activeToolCalls?.clear?.();
    if (this.activeRuns.has(run.id))
      await this.execute(run.id, { continueConversation: true }, true);
  }
  async _continueUnresolvedActPlanner(run) {
    const pa = run?.pageActions;
    const planner = pa?.planner;
    const unresolvedPlanner =
      planner?.active &&
      !act.hasReceiptConsistentProgress(planner) &&
      !(act.isActQuotaComplete(planner) && planner.subGoals.every((g) => g.status === 'skipped'));
    const needsFinalVerification =
      !unresolvedPlanner &&
      (planner?.completedAt || pa?.pageMutationOccurred) &&
      pa?.finalVerificationCompleted !== true &&
      pa?.finalVerificationRequested !== true;
    if (
      (!unresolvedPlanner && !needsFinalVerification) ||
      pa?.siteBlocked ||
      pa?.evalDryRunMutationIntercepted ||
      run.resilience.wrapUp ||
      pa?.pendingConfirmation ||
      pa?.pendingUserInput ||
      pa?.pendingManualIntervention
    )
      return false;
    const attempts = Number(run.resilience.actPlannerContinuations || 0);
    if (attempts >= P.MAX_ACT_PLANNER_CONTINUATIONS) return false;
    run.resilience.actPlannerContinuations = attempts + 1;
    if (needsFinalVerification) pa.finalVerificationRequested = true;
    if (run.accumulatedText.trim())
      run.conversationHistory.push({ role: 'assistant', content: run.accumulatedText });
    const quota = planner?.quota;
    const quotaPending =
      quota &&
      !act.isActQuotaComplete(planner) &&
      Array.isArray(quota.done) &&
      Number.isFinite(Number(quota.target));
    const quotaNudge = quotaPending
      ? ' The task counts ' +
        `${quota.target} items and only ${act.countActQuotaDone(quota)} are recorded done: ` +
        'for each finished item call page_record_note with its item label and done status.'
      : '';
    run.conversationHistory.push({
      role: 'user',
      content:
        (needsFinalVerification
          ? 'Perform one fresh page_get_state inspection for final verification, then provide the final answer.'
          : P.ACT_PLANNER_CONTINUATION_PROMPT) + quotaNudge,
    });
    this._emitEvent(run.id, {
      type: 'continuation_start',
      reason: needsFinalVerification ? 'act_final_verification' : 'unresolved_act_planner',
      message: needsFinalVerification
        ? 'Checking the current page state before completing the Act task.'
        : 'Act task still has unresolved goals; continuing with planner guidance.',
    });
    await this.execute(run.id, { continueConversation: true }, true);
    return true;
  }
  async _continueMind2WebWithoutAction(run) {
    const pageActions = run?.pageActions;
    let skipReason = '';
    if (run?.config?.evalTaskMode !== 'mind2web') skipReason = 'not_mind2web';
    else if (!pageActions?.enabled) skipReason = 'act_disabled';
    else if (!pageActions.snapshot) skipReason = 'snapshot_missing';
    else if (pageActions.mind2webActionRetryUsed) skipReason = 'retry_used';
    else if (pageActions.evalDryRunMutationIntercepted) skipReason = 'action_already_proposed';
    else if (pageActions.siteBlocked) skipReason = 'site_blocked';
    else if (run.resilience?.wrapUp) skipReason = 'run_wrap_up';
    recordEvalTrace(run?.id, {
      kind: 'mind2web_recovery',
      eventType: skipReason || 'retry_started',
    });
    if (skipReason) return false;
    pageActions.mind2webActionRetryUsed = true;
    if (run.accumulatedText.trim())
      run.conversationHistory.push({ role: 'assistant', content: run.accumulatedText });
    run.conversationHistory.push({
      role: 'user',
      content:
        'Your last response did not propose a page action. Use the current snapshot to call exactly ' +
        'one available page action now: page_click, page_input, or page_select. Do not answer with ' +
        'text.',
    });
    this._emitEvent(run.id, {
      type: 'continuation_start',
      reason: 'mind2web_action_missing',
      message: 'Requesting the missing next page action.',
    });
    await this.execute(run.id, { continueConversation: true }, true);
    return true;
  }
  async _finalizeTextResponse(run) {
    this._traceCompletionUsage(run);
    try {
      this._checkOutputSafety(run, true);
    } catch (error) {
      this._terminateRun(
        run.id,
        { type: 'error', error: error.message, errorCode: error.code || null },
        { run }
      );
      return;
    }
    if (await this._continueMind2WebWithoutAction(run)) return;
    if (await this._continueUnresolvedActPlanner(run)) return;
    const grounding = this._getWebSearchMetadata(run);
    if (
      run.config?.evalDryRun === true &&
      run.pageActions?.lastActionReceipt?.disposition === 'not_delivered' &&
      run.pageActions.lastActionReceipt.evidence?.kind === 'dry_run_intercepted' &&
      !/\bnot\s+(?:delivered|performed|made|completed)\b/i.test(run.accumulatedText)
    )
      run.accumulatedText = [
        run.accumulatedText.trim(),
        'Dry-run: the requested page change was not delivered or performed.',
      ]
        .filter(Boolean)
        .join('\n\n');
    const planner = run?.pageActions?.planner;
    if (
      planner?.active &&
      (!act.hasReceiptConsistentProgress(planner) ||
        (planner.completedAt && run.pageActions.finalVerificationCompleted !== true)) &&
      (run.resilience.wrapUp ||
        Number(run.resilience.actPlannerContinuations || 0) >= P.MAX_ACT_PLANNER_CONTINUATIONS)
    )
      run.accumulatedText =
        `${run.accumulatedText.trim()}\n\n⚠️ Act task incomplete: the planner could not verify every sub-goal.`.trim();
    run.status = 'complete';
    if (run.accumulatedText.trim())
      run.conversationHistory.push({ role: 'assistant', content: run.accumulatedText });
    recordEvalTrace(run.id, {
      kind: 'llm_response',
      prompt: run.objective,
      llmResponse: run.accumulatedText,
    });
    const event = { type: 'complete', content: run.accumulatedText };
    const completion = this._getCompletionMetadata(run);
    if (
      completion.hasReasoning ||
      completion.recovered ||
      completion.usage ||
      (!run.accumulatedText.trim() && completion.reason)
    )
      event.completion = completion;
    if (grounding) event.grounding = grounding;
    this._terminateRun(run.id, event, { run });
  }
  async _replaySavedProcedure(run) {
    run.pageActions.procedureAttempted = true;
    const skill = run.config?.requestedSkill
      ? this.skillManager?.resolveSkill?.(run.config.requestedSkill)
      : null;
    const parsed = skill ? act.parseActProcedureFromMarkdown(skill.instructions) : null;
    if (!parsed) return false;
    if (!parsed.ok) {
      console.warn(`[Orchestrator] Saved procedure is invalid: ${parsed.error}`);
      return false;
    }
    let summary;
    try {
      summary = await act.replayActProcedure({
        procedure: parsed.procedure,
        values: run.config?.actProcedureValues || {},
        signal: run.abortController.signal,
        deps: {
          getState: () => this._getProcedurePageState(run),
          executeAction: (action) => this._executeProcedureAction(run, action),
          confirmInExecutor: true,
        },
      });
    } catch (error) {
      console.warn(`[Orchestrator] Procedure replay failed: ${error.message}`);
      return false;
    }
    if (!this.activeRuns.has(run.id) || run.abortController.signal.aborted) return true;
    if (summary.status === 'done') {
      run.pageActions.procedureCompleted = true;
      this._terminateRun(run.id, {
        type: 'complete',
        content:
          `The verified fast path completed all ${summary.totalSteps} steps in ` +
          `${Math.max(0, Math.round(summary.durationMs))} ms with no model calls. ` +
          'Review the page, or ask for a change.',
      });
      return true;
    }
    run.conversationHistory.push({
      role: 'user',
      content: this._procedureHandoffMessage(summary),
    });
    return false;
  }
  async _getProcedurePageState(run) {
    const sequence = (run.pageActions.procedureCallSequence || 0) + 1;
    run.pageActions.procedureCallSequence = sequence;
    const result = await this.executeTool(run.id, {
      id: `${run.id}-procedure-state-${sequence}`,
      type: 'function',
      function: { name: 'page_get_state', arguments: '{}' },
    });
    const snapshot = result?.result?.snapshot;
    let origin = '';
    try {
      origin = snapshot?.url ? new URL(snapshot.url).origin : '';
    } catch (_) {
      /* ignore */
    }
    return {
      origin,
      url: snapshot?.url || '',
      snapshotId: snapshot?.snapshotId || '',
      elements: Array.isArray(snapshot?.elements) ? snapshot.elements : [],
    };
  }
  async _executeProcedureAction(run, action) {
    const args = { snapshotId: action.snapshotId, index: action.index };
    if (action.step?.valueSlot) {
      const field = act.PROCEDURE_VALUE_ARGUMENTS[action.tool];
      if (field) args[field] = action.value;
    }
    const sequence = (run.pageActions.procedureCallSequence || 0) + 1;
    run.pageActions.procedureCallSequence = sequence;
    const result = await this.executeTool(run.id, {
      id: `${run.id}-procedure-step-${sequence}`,
      type: 'function',
      function: { name: action.tool, arguments: JSON.stringify(args) },
    });
    const inner = result?.result || {};
    return {
      disposition: inner.actionReceipt?.disposition,
      receipt: inner.actionReceipt || null,
      url: typeof inner.url === 'string' ? inner.url : null,
      error: typeof inner.error === 'string' ? inner.error : null,
    };
  }
  _procedureHandoffMessage(summary) {
    const remaining = (summary?.remainingSteps || [])
      .map(
        (step, position) =>
          `${position + 1}. ${step.tool} on "${step.label}" (${step.riskClass} risk)`
      )
      .join('\n');
    return [
      `The verified fast path stopped at step ${summary?.failedStepIndex} (${summary?.reason}). ` +
        `${summary?.completedSteps} of ${summary?.totalSteps} steps completed.`,
      summary?.uncertain
        ? 'The last action may have landed but was not verified. Inspect the page before acting, ' +
          'and do not repeat it blindly.'
        : 'Inspect the current page before acting.',
      remaining ? `Remaining steps:\n${remaining}` : '',
      'Continue the task from the current page state. Do not repeat completed steps.',
    ]
      .filter(Boolean)
      .join('\n\n');
  }
}
