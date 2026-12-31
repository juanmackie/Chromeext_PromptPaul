/**
 * @fileoverview Run completion metadata, bounded timing/usage accounting, output safety,
 * empty-response recovery predicates, and provider budget limits.
 * @module RunMetrics
 */
import { modelSupportsReasoning } from '../utils/profileRouting.js';
import { createThinkParser } from '../utils/inlineReasoning.js';
import { firstUsageAmount, normalizeUsageCurrency } from '../utils/usageAmount.js';
import { recordEvalTrace } from '../utils/evalTrace.js';
import * as rr from '../utils/runResilience.js';
import { waitForRetry } from '../utils/retryBackoff.js';
import { hasActiveToolCall } from './ProviderSupport.js';
import { buildPageTaskProgressEvent, capturePageTaskTarget } from './PageTaskProgress.js';
import { P } from './RunConstants.js';
import { RUN_STATES } from '../utils/runState.js';
const toCount = (v) => Math.max(0, Math.floor(Number(v) || 0));
const toMs = (v) => Math.max(0, Math.round(Number(v) || 0));
const asList = (v) => (Array.isArray(v) ? v : []);
const OUTPUT_SAFETY_FIRST_CHECK_CHARS = 512;
const OUTPUT_SAFETY_CHECK_INTERVAL_CHARS = 4_096;
const OUTPUT_SAFETY_SCAN_WINDOW_CHARS = 32_768;
export class RunMetricsMethods {
  _getWebSearchMetadata(run) {
    if (!run?.webSearch?.enabled) return null;
    const attempts = Number(run.webSearch.attempts || 0);
    const sources = asList(run.webSearch.sources);
    if (attempts === 0 && sources.length === 0) return null;
    const extractedPages = asList(run.webSearch.extractedPages);
    const extractionOutcomes = asList(run.webSearch.extractionOutcomes);
    const successful = extractionOutcomes.filter((o) => o?.status === 'success').length;
    const partial = extractedPages.length > 0 && extractedPages.length < P.MAX_READABLE_PAGES;
    return {
      enabled: true,
      attempts,
      sources,
      extractedPages,
      extractionOutcomes,
      extraction: { successful, partial, totalPages: extractedPages.length },
    };
  }
  _recordCompletionReason(run, reason) {
    const normalized = String(reason || '').trim();
    if (!normalized) return;
    run.completionReason = normalized;
    if (P.isTokenLimitReason(normalized)) run.tokenLimitReached = true;
  }
  _recordCompletionUsage(run, usage) {
    if (!run || !usage || typeof usage !== 'object' || Array.isArray(usage)) return;
    const merged = { ...(run.completionUsage || {}) };
    const inputTokens = firstUsageAmount(usage.prompt_tokens, usage.input_tokens);
    const outputTokens = firstUsageAmount(usage.completion_tokens, usage.output_tokens);
    if (inputTokens !== null) merged.inputTokens = inputTokens;
    if (outputTokens !== null) merged.outputTokens = outputTokens;
    const cost = firstUsageAmount(usage.cost, usage.total_cost);
    if (cost !== null) {
      merged.cost = cost;
      const currency = normalizeUsageCurrency(usage.currency);
      if (currency) merged.currency = currency;
    }
    if (Object.keys(merged).length > 0) run.completionUsage = merged;
  }
  _traceCompletionUsage(run) {
    if (!run?.completionUsage || run.completionUsageTraced === true) return;
    run.completionUsageTraced = true;
    if (run.config?.evalTaskId)
      recordEvalTrace(run.id, { kind: 'usage', tokenUsage: { ...run.completionUsage } });
  }
  _getCompletionMetadata(run) {
    return {
      provider: run.completionProvider || null,
      reason: run.completionReason || null,
      usage: run.completionUsage || null,
      hasReasoning: Boolean(run.hasReasoning),
      exhausted: Boolean(!run.accumulatedText.trim() && run.tokenLimitReached),
      recovered: Boolean(run.recoverySucceeded),
    };
  }
  _shouldRecoverEmptyResponse(run) {
    if (run.recoveryAttempted || run.accumulatedText.trim() || hasActiveToolCall(run)) return false;
    const resilience = run.resilience;
    if (!resilience) return run.hasReasoning;
    const signature =
      `${run.config?.provider || run.completionProvider || ''}|` +
      `${run.config?.modelName || ''}|` +
      `${run.completionReason || ''}`;
    resilience.emptyStreak =
      resilience.emptySignature === signature ? resilience.emptyStreak + 1 : 1;
    resilience.emptySignature = signature;
    return resilience.emptyStreak < 2;
  }
  _shouldRecoverEvalDryRunToolMarkup(run) {
    return Boolean(
      run?.config?.evalDryRun === true &&
      run.pageActions?.evalDryRunMutationIntercepted &&
      run.pageActions?.evalDryRunFinalInspectionComplete &&
      !run.recoveryAttempted &&
      this._hasRecoverableToolMarkup(run.accumulatedText || '')
    );
  }
  _shouldRecoverToolMarkup(run) {
    return Boolean(
      !run?.recoveryAttempted &&
      !hasActiveToolCall(run) &&
      this._hasRecoverableToolMarkup(run?.accumulatedText || '')
    );
  }
  _hasRecoverableToolMarkup(text) {
    for (const match of text.matchAll(/<tool_call>([\s\S]{0,4000}?)<\/tool_call>/gi)) {
      if (this._isInsideFencedCode(text, match.index)) continue;
      if (!text.slice(match.index + match[0].length).trim()) return true;
      if (this._toolMarkupPayloadIsCall(match[1])) return true;
    }
    return false;
  }
  _isInsideFencedCode(text, index) {
    const fences = text.slice(0, index).match(/^[ \t]*(?:`{3,}|~{3,})/gm);
    return Boolean(fences && fences.length % 2 === 1);
  }
  _toolMarkupPayloadIsCall(payload) {
    const text = String(payload || '').trim();
    if (!text) return false;
    if (/<function\s*=\s*[A-Za-z_][\w.-]*/i.test(text)) return true;
    const parsed = this._tryParseJson(text);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') return false;
    const call = parsed.value.function ?? parsed.value;
    const name = call.name ?? parsed.value.tool;
    const hasArguments = call.arguments != null || call.input != null || call.parameters != null;
    return typeof name === 'string' && name.trim().length > 0 && hasArguments;
  }
  _prepareEmptyResponseRecovery(run, prompt) {
    this._traceCompletionUsage(run);
    run.conversationHistory.push({
      role: 'user',
      content:
        prompt ||
        (run.hasReasoning
          ? P.EMPTY_REASONING_RECOVERY_PROMPT
          : 'The previous response was empty. Provide the final answer now without using tools.'),
    });
    Object.assign(
      run,
      { recoveryAttempted: true, accumulatedText: '', activeToolCall: null },
      { activeToolCalls: null, thinkingBlock: null, thinkParser: createThinkParser() },
      { completionReason: null, completionUsage: null, completionUsageTraced: false },
      { outputSafetyCheckLength: 0, outputSafetyTail: null, outputSafetyPending: '' }
    );
  }
  async _executeEmptyResponseRecovery(run, executeRecovery, prompt) {
    this._prepareEmptyResponseRecovery(run, prompt);
    if (run.resilience && !this._claimProviderCall(run)) {
      return this._finishAtRunLimit(run);
    }
    await executeRecovery();
  }
  _applyOpenAIOutputBudget(body, modelName) {
    if (!modelSupportsReasoning(modelName)) return;
    const normalized = String(modelName || '').replace(/^openai:/i, '');
    const key = /^(?:o[1-4](?:-|$)|gpt-5(?:-|$))/i.test(normalized)
      ? 'max_completion_tokens'
      : 'max_tokens';
    body[key] = P.OPENAI_REASONING_OUTPUT_TOKENS;
  }
  _claimProviderCall(run) {
    const claim = claimProviderCall(run.resilience, run.startedAt);
    if (claim.wrapUp)
      run.conversationHistory.push({ role: 'user', content: P.BUDGET_WRAP_UP_PROMPT });
    return claim.claimed;
  }
  _extendDeadlineForApprovalWait(run) {
    extendDeadlineForApprovalWait(run.resilience);
  }
  _finishAtRunLimit(run) {
    if (!run.accumulatedText.trim())
      run.accumulatedText =
        'The task reached its run limit before a final answer was available. Retry to continue.';
    return this._finalizeTextResponse(run);
  }
  _compactProviderHistory(run, maxTokens = rr.RUN_RESILIENCE_DEFAULTS.maxHistoryTokens) {
    if (!run?.resilience) return false;
    const result = rr.compactConversationHistory(run.conversationHistory, maxTokens);
    if (!result.compacted) return false;
    run.conversationHistory = result.messages;
    run.resilience.contextCompactions += 1;
    return true;
  }
  _markProviderError(error, status = null) {
    if (!error || error.code === 'REPETITIVE_OUTPUT') return error;
    error.provider = true;
    if (status != null && error.status == null) error.status = status;
    return error;
  }
  _checkOutputSafety(run, force = false) {
    const text = run.accumulatedText;
    const outputLength = text.length;
    const checkedLength = run.outputSafetyCheckLength || 0;
    const minGrowth =
      checkedLength === 0 ? OUTPUT_SAFETY_FIRST_CHECK_CHARS : OUTPUT_SAFETY_CHECK_INTERVAL_CHARS;
    if (!force && (outputLength < 120 || outputLength - checkedLength < minGrowth)) return;
    run.outputSafetyCheckLength = outputLength;
    const scanText = force ? text : this._takeOutputSafetyScanWindow(run, text);
    const repetition = rr.detectRepeatedOutput(scanText);
    if (!repetition) return;
    throw Object.assign(new Error(P.REPETITION_ERROR), {
      code: 'REPETITIVE_OUTPUT',
      repetition,
    });
  }
  _recordOutputSafetyContent(run, content) {
    const pending = (run.outputSafetyPending || '') + content;
    run.outputSafetyPending =
      pending.length > OUTPUT_SAFETY_SCAN_WINDOW_CHARS
        ? pending.slice(pending.length - OUTPUT_SAFETY_SCAN_WINDOW_CHARS)
        : pending;
  }
  _takeOutputSafetyScanWindow(run, text) {
    const pending = run.outputSafetyPending || '';
    run.outputSafetyPending = '';
    if (run.outputSafetyTail == null) {
      const missingPrefix =
        pending.length < text.length && pending.length !== OUTPUT_SAFETY_SCAN_WINDOW_CHARS;
      const window = this._outputSafetyScanWindow(missingPrefix ? text : pending);
      run.outputSafetyTail = window;
      return window;
    }
    const window = this._outputSafetyScanWindow((run.outputSafetyTail || '') + pending);
    run.outputSafetyTail = window;
    return window;
  }
  _outputSafetyScanWindow(text) {
    if (text.length <= OUTPUT_SAFETY_SCAN_WINDOW_CHARS) return text;
    let start = text.length - OUTPUT_SAFETY_SCAN_WINDOW_CHARS;
    const code = text.charCodeAt(start);
    const previous = text.charCodeAt(start - 1);
    if (code >= 0xdc00 && code <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) start += 1;
    return text.slice(start);
  }
  _emitReadableAnswer(run, content) {
    if (!content) return;
    if (run?.timing && run.timing.firstTokenMs === null && String(content).trim())
      run.timing.firstTokenMs = Math.max(0, Date.now() - run.timing.startedAt);
    run.accumulatedText += content;
    this._recordOutputSafetyContent(run, content);
    this._checkOutputSafety(run);
    this._emitEvent(run.id, { type: 'content', data: content });
  }
  async _withProviderTiming(run, dispatch) {
    const startedAt = Date.now();
    try {
      return await dispatch();
    } finally {
      if (run?.timing) {
        run.timing.providerMs += Date.now() - startedAt;
        run.timing.providerCalls += 1;
      }
    }
  }
  _getRunTiming(run) {
    const timing = run?.timing || {};
    const startedAt = Number(timing.startedAt) || Date.now();
    const raw = timing.firstTokenMs;
    const firstToken = raw == null ? NaN : Number(raw);
    const firstTokenMs = Number.isFinite(firstToken) ? Math.max(0, Math.round(firstToken)) : null;
    return {
      totalMs: Math.max(0, Date.now() - startedAt),
      providerMs: toMs(timing.providerMs),
      toolMs: toMs(timing.toolMs),
      firstTokenMs,
      providerCalls: Math.max(
        0,
        toCount(run?.resilience?.apiCallCount),
        toCount(timing.providerCalls)
      ),
      toolCalls: toCount(timing.toolCalls),
      retries: toCount(timing.retries),
      failures: toCount(timing.failures),
    };
  }
  async _recoverProviderError(run, error) {
    if (
      !run ||
      !this.activeRuns.has(run.id) ||
      run.config?.provider === 'hermes' ||
      !error?.provider ||
      error?.name === 'AbortError'
    )
      return false;
    const kind = rr.classifyProviderError(error);
    if (kind === 'context_overflow' && !run.resilience.contextRecoveryAttempted) {
      run.resilience.contextRecoveryAttempted = true;
      this._compactProviderHistory(run, 24_000);
      return this.activeRuns.has(run.id);
    }
    if (
      !rr.isRetryableProviderError(kind) ||
      run.accumulatedText.trim() ||
      hasActiveToolCall(run) ||
      run.resilience.providerRetries >= this.runResilience.maxProviderRetries
    )
      return false;
    const attempt = run.resilience.providerRetries;
    run.resilience.providerRetries += 1;
    if (run.timing) run.timing.retries = toCount(run.timing.retries) + 1;
    await waitForRetry(attempt, {
      baseMs: 250,
      maxMs: 4_000,
      jitter: 0.2,
      signal: run.abortController.signal,
    });
    return this.activeRuns.has(run.id);
  }
  _persistRunJournal(run, immediate = false) {
    return this.runJournal.persist(run, immediate);
  }
  getRunJournal(runId) {
    const run = this.activeRuns.get(runId);
    return run ? this.runJournal.getSnapshot(run) : null;
  }
  _emitEvent(runId, event) {
    const run = this.activeRuns.get(runId);
    const streamable =
      run && P.STREAM_EVENT_TYPES.has(event?.type) && typeof event.data === 'string' && event.data;
    if (streamable) {
      let buffer = this.streamEventBuffers.get(runId);
      if (!buffer) {
        buffer = { segments: [], chars: 0, timer: null };
        this.streamEventBuffers.set(runId, buffer);
        buffer.timer = setTimeout(() => this._flushStreamEvents(runId), P.STREAM_COALESCE_MS);
      }
      const previous = buffer.segments.at(-1);
      if (previous?.type === event.type) previous.data += event.data;
      else buffer.segments.push({ type: event.type, data: event.data });
      buffer.chars += event.data.length;
      if (buffer.chars >= P.STREAM_COALESCE_MAX_CHARS) this._flushStreamEvents(runId);
      return;
    }
    this._flushStreamEvents(runId);
    this._emitEventNow(runId, event);
  }
  _flushStreamEvents(runId) {
    const buffer = this.streamEventBuffers.get(runId);
    if (!buffer) return;
    clearTimeout(buffer.timer);
    this.streamEventBuffers.delete(runId);
    if (!this.activeRuns.has(runId)) return;
    this._emitEventNow(runId, { type: 'stream_batch', events: buffer.segments });
  }
  _emitEventNow(runId, event) {
    const run = this.activeRuns.get(runId);
    const enrichedEvent = {
      ...event,
      sequence: run ? (run.eventSequence += 1) : undefined,
      timestamp: Date.now(),
    };
    if (run) {
      run.journalUpdatedAt = enrichedEvent.timestamp;
      if (['complete', 'error', 'aborted'].includes(enrichedEvent.type)) {
        run.terminal = true;
        run.status =
          enrichedEvent.type === 'complete'
            ? RUN_STATES.COMPLETE
            : enrichedEvent.type === 'aborted'
              ? RUN_STATES.STOPPED
              : enrichedEvent.type;
      }
      if (!P.STREAM_EVENT_TYPES.has(enrichedEvent.type))
        this.runJournal.recordEvent(run, enrichedEvent);
    }
    try {
      this.pageActionActivityHandler?.(run, enrichedEvent);
    } catch (error) {
      console.warn(`[RunOrchestrator] Page activity notification failed for run ${runId}:`, error);
    }
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage)
      chrome.runtime
        .sendMessage({
          action: 'orchestratorEvent',
          runId,
          sourceTabId: run?.sourceTabId || null,
          event: enrichedEvent,
        })
        .catch((err) => {
          console.warn(`[RunOrchestrator] Emit failed for run ${runId}:`, err.message);
        });
    if (
      run &&
      enrichedEvent.type !== 'page_task_progress' &&
      P.PAGE_TASK_PROGRESS_TRIGGER_TYPES.has(enrichedEvent.type)
    )
      this._emitPageTaskProgress(run);
  }
  _emitPageTaskProgress(run) {
    if (!run?.pageActions?.enabled) return;
    this._emitEvent(run.id, buildPageTaskProgressEvent(run));
  }
  _capturePageTaskTarget(run, snapshot) {
    capturePageTaskTarget(run, snapshot);
  }
}
const clamp = (v, fallback, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
};
export function createRunBudgetConfig(o = {}) {
  const d = rr.RUN_RESILIENCE_DEFAULTS;
  return {
    maxIterations: clamp(o.maxIterations, d.maxIterations, 1, 1_000),
    runBudgetMs: clamp(o.runBudgetMs, d.runBudgetMs, 30_000, 24 * 60 * 60 * 1_000),
    maxProviderRetries: clamp(o.maxProviderRetries, d.maxProviderRetries, 0, 5),
    requestTimeoutMs: clamp(o.requestTimeoutMs, d.requestTimeoutMs, 1_000, 30 * 60 * 1_000),
  };
}
export function createRunBudgetState(config, now = Date.now()) {
  return {
    apiCallCount: 0,
    maxIterations: config.maxIterations,
    runBudgetMs: config.runBudgetMs,
    deadlineAt: now + config.runBudgetMs,
    graceCall: false,
    wrapUp: false,
    wrapUpNotice: false,
    providerRetries: 0,
    contextRecoveryAttempted: false,
    contextCompactions: 0,
    emptySignature: '',
    emptyStreak: 0,
  };
}
function claimProviderCall(state, startedAt, now = Date.now()) {
  if (now >= startedAt + state.runBudgetMs * 0.8) state.wrapUpNotice = true;
  const exhausted = state.apiCallCount >= state.maxIterations || now >= state.deadlineAt;
  if (!exhausted) {
    state.apiCallCount += 1;
    return { claimed: true, wrapUp: false };
  }
  if (state.graceCall) return { claimed: false, wrapUp: false };
  Object.assign(state, { graceCall: true, wrapUp: true });
  state.apiCallCount += 1;
  return { claimed: true, wrapUp: true };
}
function extendDeadlineForApprovalWait(state, now = Date.now()) {
  const started = state?.approvalWaitStartedAt;
  if (!started) return false;
  const elapsed = now - Number(started);
  if (elapsed > 0) {
    state.deadlineAt =
      Number(state.deadlineAt || 0) + Math.min(elapsed, rr.MAX_APPROVAL_WAIT_EXTENSION_MS);
    state.approvalWaitExtensions = Number(state.approvalWaitExtensions || 0) + 1;
  }
  state.approvalWaitStartedAt = null;
  return elapsed > 0;
}
