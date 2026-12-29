/**
 * @fileoverview Shared provider execution mechanics: method installation, evaluation-trace
 * timing, bounded SSE line decoding, tool-start events, and the common post-stream
 * finalize/recovery tail.
 * @module ProviderSupport
 */
import { appendBoundedSseBuffer as appendSse } from '../utils/streamSafety.js';
import { recordEvalTrace } from '../utils/evalTrace.js';
import { P } from './RunConstants.js';
export function installMethods(target, source) {
  const descs = Object.getOwnPropertyDescriptors(source.prototype);
  for (const name of Object.keys(descs))
    if (name !== 'constructor') Object.defineProperty(target.prototype, name, descs[name]);
}
export function startProviderTiming(run, provider = null) {
  if (provider) run.completionProvider = provider;
  const providerCallIndex = (run.evalProviderCallCount = (run.evalProviderCallCount || 0) + 1);
  const started = Date.now();
  recordEvalTrace(run.id, {
    kind: 'provider_timing',
    eventType: 'request_started',
    providerCallIndex,
  });
  return {
    providerCallIndex,
    trace: (eventType, extra = {}) =>
      recordEvalTrace(run.id, {
        kind: 'provider_timing',
        eventType,
        providerCallIndex,
        durationMs: Date.now() - started,
        ...extra,
      }),
  };
}
export async function* streamSseData(response, opts = {}) {
  const { maxBufferBytes, trimLine = false, onFirstChunk } = opts;
  const missingStreamMessage =
    opts.missingStreamMessage || 'The response did not include a readable stream.';
  if (!response.body?.getReader) throw new Error(missingStreamMessage);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let first = true;
  const dataPayload = (raw) => {
    const line = trimLine ? raw.trim() : raw;
    return line.startsWith('data:') ? line.slice(5).trim() : null;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      buffer = appendSse(buffer, decoder.decode(), maxBufferBytes);
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const payload = dataPayload(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        if (payload !== null) yield payload;
      }
      if (buffer.length > 0) {
        const payload = dataPayload(buffer);
        if (payload !== null) yield payload;
      }
      break;
    }
    if (first) {
      first = false;
      onFirstChunk?.();
    }
    buffer = appendSse(buffer, decoder.decode(value, { stream: true }), maxBufferBytes);
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const payload = dataPayload(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      if (payload !== null) yield payload;
    }
  }
}
export function providerToolHint(run, status) {
  return run.webSearch?.enabled && (status === 400 || status === 422)
    ? ' The selected endpoint may not support function calling; disable Web grounding or choose a tool-capable model.'
    : '';
}
export const providerTimeoutError = (mark = false) =>
  Object.assign(
    new Error('Provider request timed out.'),
    mark ? { code: 'provider_timeout', provider: true } : { code: 'provider_timeout' }
  );
export const hasActiveToolCall = (run) =>
  Boolean(run.activeToolCall || (run.activeToolCalls && run.activeToolCalls.size > 0));
export function emitToolStart(host, run, toolCall) {
  const name = String(toolCall?.function?.name || '');
  const isTool = host.toolImplementations.has(name);
  const isSkill = Boolean(name && host.skillManager?.hasSkill(name));
  const capability = isSkill && !isTool ? 'skill' : isTool ? 'tool' : 'unknown';
  host._emitEvent(run.id, { type: 'tool_start', toolCall, capability });
}
export async function finalizeProviderTurn(
  host,
  run,
  { allowRecovery = true, recovery = false, tools = [], rerun, extraRecovery = null } = {}
) {
  if (hasActiveToolCall(run)) return host._finalizeToolCall(run);
  const recover = (fn, prompt) => host._executeEmptyResponseRecovery(run, fn, prompt);
  if (allowRecovery && extraRecovery?.matches(run))
    return recover(extraRecovery.recover, extraRecovery.prompt);
  if (allowRecovery && host._shouldRecoverToolMarkup(run))
    return recover(
      () => rerun(tools, { allowRecovery: false, recovery: true }),
      P.MARKUP_RECOVERY_PROMPT
    );
  if (allowRecovery && host._shouldRecoverEmptyResponse(run))
    return recover(() => rerun([], { allowRecovery: false, recovery: true }));
  if (recovery && run.accumulatedText.trim()) run.recoverySucceeded = true;
  return host._finalizeTextResponse(run);
}
