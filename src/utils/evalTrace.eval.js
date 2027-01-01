/** @fileoverview Bounded trace storage used only by the evaluation build.
 * @module evalTraceEvaluation */
import { serializePageActionResult } from './pageActionResult.js';
import { normalizeActOutcome } from '../act/index.js';
const MAX_OBSERVED_TEXT_CHARS = 24_000;
const MAX_STEPS = 256;
const MAX_TRACE_CHARS = 512 * 1024;
const SECRET_KEY_PATTERN =
  /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|password|passcode|otp|credential|client[_-]?secret|secret|private[_-]?key|token)$/i;
const SECRET_VALUE_PATTERN =
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+|\b(?:sk|pk)-[A-Za-z0-9_-]{16,}\b|\bAIza[A-Za-z0-9_-]{20,}\b/gi;
const SECRET_ASSIGNMENT_PATTERN =
  /((?:["']?)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|password|passcode|otp|credential|client[_-]?secret|secret|private[_-]?key|token)(?:["']?\s*[:=]\s*["']?))[^"',}\s]+/gi;
const MUTATING_PAGE_ACTIONS = new Set(
  (
    'page_click page_input page_set_value page_keypress page_select page_scroll ' +
    'page_open_tab page_open_link page_navigate_tab page_switch_tab page_go_back page_close_tab'
  ).split(' ')
);
const traces = new Map();
const actionCallbacks = new Map();
const textEncoder = new TextEncoder();
function copyRedacted(step, details, source, target, maxChars) {
  if (details[source] !== undefined) step[target] = redactString(details[source], maxChars);
}
function copyNumber(step, details, key, minimum = 0, fallback = 0) {
  if (details[key] !== undefined) {
    step[key] = Math.max(minimum, Number(details[key]) || fallback);
  }
}
function redactString(value, maxChars) {
  return String(value ?? '')
    .replace(SECRET_VALUE_PATTERN, '$1[REDACTED]')
    .replace(SECRET_ASSIGNMENT_PATTERN, '$1[REDACTED]')
    .slice(0, maxChars);
}
function sanitize(value, key = '', depth = 0, maxStringChars = 12_000) {
  if (SECRET_KEY_PATTERN.test(String(key))) return '[REDACTED]';
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return redactString(value, maxStringChars);
  if (depth >= 5) return '[depth limit]';
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((item) => sanitize(item, '', depth + 1, maxStringChars));
  }
  if (typeof value !== 'object') return redactString(value, maxStringChars);
  const result = {};
  for (const [childKey, childValue] of Object.entries(value).slice(0, 64)) {
    result[childKey] = sanitize(childValue, childKey, depth + 1, maxStringChars);
  }
  return result;
}
const isInitialPageInspectionStep = (step) =>
  step?.kind === 'action' && step.action_taken?.function?.name === 'page_get_state';
const isMutatingPageActionStep = (step) =>
  step?.kind === 'action' && MUTATING_PAGE_ACTIONS.has(step.action_taken?.function?.name);
function protectedTraceStepIndices(steps) {
  const protectedIndices = new Set();
  const firstInspection = steps.findIndex(isInitialPageInspectionStep);
  const firstMutation = steps.findIndex(isMutatingPageActionStep);
  if (firstInspection >= 0) protectedIndices.add(firstInspection);
  if (firstMutation >= 0) protectedIndices.add(firstMutation);
  return protectedIndices;
}
function boundedTrace(trace) {
  let result = trace;
  while (JSON.stringify(result).length > MAX_TRACE_CHARS && result.steps.length > 1) {
    const protectedIndices = protectedTraceStepIndices(result.steps);
    const dropIndex = result.steps.findIndex((_, index) => !protectedIndices.has(index));
    if (dropIndex < 0) break;
    result = { ...result, steps: result.steps.filter((_, index) => index !== dropIndex) };
  }
  return result;
}
function deriveObservedText(action, actionResult) {
  const name = String(action?.function?.name || actionResult?.result?.name || '');
  if (name !== 'page_get_state' && name !== 'page_find_text') return '';
  const inner = actionResult?.result || {};
  if (name === 'page_find_text') {
    const matches = Array.isArray(inner.matches) ? inner.matches.map(String) : [];
    const labels = Array.isArray(inner.indexedLabels) ? inner.indexedLabels.map(String) : [];
    const observed = [...matches, ...labels].join('\n');
    return observed ? redactString(observed, MAX_OBSERVED_TEXT_CHARS) : '';
  }
  const snapshot = inner.snapshot || {};
  const text = [snapshot.header, snapshot.content, snapshot.readableContent, snapshot.footer]
    .filter((part) => typeof part === 'string' && part)
    .join('\n');
  return redactString(text, MAX_OBSERVED_TEXT_CHARS);
}
const MAX_TERMINAL_TIMING_MS = 24 * 60 * 60 * 1_000;
const MAX_TERMINAL_TIMING_COUNT = 1_000_000;
function boundedTerminalTiming(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ms = (value) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
    return Math.round(Math.min(MAX_TERMINAL_TIMING_MS, Math.max(0, value)));
  };
  const count = (value) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
    return Math.floor(Math.min(MAX_TERMINAL_TIMING_COUNT, Math.max(0, value)));
  };
  const firstToken = raw.firstTokenMs;
  return {
    totalMs: ms(raw.totalMs),
    providerMs: ms(raw.providerMs),
    toolMs: ms(raw.toolMs),
    firstTokenMs:
      typeof firstToken === 'number' && Number.isFinite(firstToken)
        ? Math.round(Math.min(MAX_TERMINAL_TIMING_MS, Math.max(0, firstToken)))
        : null,
    providerCalls: count(raw.providerCalls),
    toolCalls: count(raw.toolCalls),
    retries: count(raw.retries),
    failures: count(raw.failures),
  };
}
function buildTerminal(type, content, details) {
  const timing = boundedTerminalTiming(details.timing);
  return sanitize({
    type: String(type || 'complete').slice(0, 32),
    content,
    error: details.error,
    errorCode: details.errorCode,
    actOutcome: normalizeActOutcome(details.actOutcome),
    actDiagnostics: details.actDiagnostics,
    ...(timing ? { timing } : {}),
  });
}
export function beginEvalTrace(details = {}) {
  const runId = String(details.runId || '').slice(0, 128);
  if (!runId) return null;
  const trace = {
    schemaVersion: 1,
    taskId: redactString(details.taskId, 128),
    runId,
    task: redactString(details.task, 4_000),
    dryRun: details.dryRun !== false,
    startedAt: Date.now(),
    steps: [],
    terminal: null,
    measurement: {
      predictionCaptured: false,
      timeToFirstActionMs: null,
      cleanupTimeMs: null,
      terminalReason: null,
    },
  };
  actionCallbacks.delete(runId);
  traces.set(runId, trace);
  return trace;
}
export function setEvalTraceActionCallback(runId, callback) {
  const key = String(runId);
  if (!traces.has(key) || typeof callback !== 'function') {
    actionCallbacks.delete(key);
    return;
  }
  actionCallbacks.set(key, callback);
}
export function recordEvalTrace(runId, details = {}) {
  const trace = traces.get(String(runId));
  if (!trace) return null;
  const actionName = String(details.action?.function?.name || details.actionName || '');
  const capturesFirstMutation =
    details.kind === 'action' &&
    MUTATING_PAGE_ACTIONS.has(actionName) &&
    trace.measurement.predictionCaptured !== true;
  if (trace.steps.length >= MAX_STEPS && details.kind !== 'terminal') {
    if (!capturesFirstMutation) return null;
    const protectedIndices = protectedTraceStepIndices(trace.steps);
    let replaceIndex = -1;
    for (let index = trace.steps.length - 1; index >= 0; index -= 1) {
      if (!protectedIndices.has(index)) {
        replaceIndex = index;
        break;
      }
    }
    if (replaceIndex < 0) return null;
    trace.steps.splice(replaceIndex, 1);
  }
  const step = {
    stepIndex: trace.steps.length,
    timestamp: Date.now(),
    kind: String(details.kind || 'event').slice(0, 32),
  };
  copyRedacted(step, details, 'prompt', 'prompt', 12_000);
  if (Array.isArray(details.providerMessages)) {
    step.providerMessages = sanitize(details.providerMessages.slice(0, 8), '', 0, 40_000);
  }
  copyRedacted(step, details, 'llmResponse', 'llm_response', 12_000);
  if (details.action !== undefined) step.action_taken = sanitize(details.action);
  if (details.actionResult !== undefined) step.action_result = sanitize(details.actionResult);
  if (details.kind === 'action') {
    const observedText = deriveObservedText(details.action, details.actionResult);
    if (observedText) step.observedText = observedText;
  }
  copyNumber(step, details, 'messageCount');
  copyNumber(step, details, 'payloadChars');
  copyNumber(step, details, 'toolCount');
  const snapshot = details.actionResult?.result?.snapshot || details.actionResult?.snapshot;
  if (snapshot) {
    step.snapshotBytes = {
      before: textEncoder.encode(JSON.stringify({ snapshot })).length,
      after: textEncoder.encode(serializePageActionResult({ snapshot })).length,
    };
  }
  if (details.eventType) step.eventType = String(details.eventType).slice(0, 64);
  copyNumber(step, details, 'providerCallIndex', 1, 1);
  copyRedacted(step, details, 'servedModelId', 'servedModelId', 120);
  copyRedacted(step, details, 'actionName', 'actionName', 80);
  if (Array.isArray(details.toolNames)) {
    step.toolNames = details.toolNames.slice(0, 16).map((name) => redactString(name, 80));
  }
  if (details.error) step.error = redactString(details.error, 1_000);
  copyNumber(step, details, 'durationMs');
  if (details.tokenUsage && typeof details.tokenUsage === 'object') {
    step.tokenUsage = sanitize(details.tokenUsage);
  }
  if (trace.steps.length < MAX_STEPS) {
    step.stepIndex = trace.steps.length;
    trace.steps.push(step);
  }
  let callback = null;
  if (capturesFirstMutation) {
    const capturedAt = Date.now();
    callback = actionCallbacks.get(String(runId)) || null;
    trace.measurement = {
      ...trace.measurement,
      predictionCaptured: true,
      timeToFirstActionMs: Math.max(0, capturedAt - trace.startedAt),
      terminalReason: callback ? 'prediction_captured' : trace.measurement.terminalReason,
    };
    actionCallbacks.delete(String(runId));
  }
  if (details.kind === 'terminal') {
    actionCallbacks.delete(String(runId));
    trace.terminal = buildTerminal(details.terminalType, details.llmResponse, details);
  }
  const bounded = boundedTrace(trace);
  traces.set(String(runId), bounded);
  if (callback) {
    try {
      callback({ runId: String(runId), step, actionName: step.action_taken?.function?.name });
    } catch (_) {
      // Evaluation callbacks are best-effort and must not break trace recording.
    }
  }
  return step;
}
export function finishEvalTrace(runId, terminal = {}) {
  const trace = traces.get(String(runId));
  if (!trace) return null;
  if (!trace.terminal) trace.terminal = buildTerminal(terminal.type, terminal.content, terminal);
  trace.finishedAt = Date.now();
  trace.measurement = {
    ...trace.measurement,
    cleanupTimeMs:
      trace.measurement.predictionCaptured === true
        ? Math.max(0, trace.finishedAt - trace.startedAt - trace.measurement.timeToFirstActionMs)
        : null,
  };
  actionCallbacks.delete(String(runId));
  const bounded = boundedTrace(trace);
  traces.set(String(runId), bounded);
  return bounded;
}
export const getEvalTrace = (runId) => traces.get(String(runId)) || null;
export function clearEvalTrace(runId) {
  actionCallbacks.delete(String(runId));
  traces.delete(String(runId));
}
