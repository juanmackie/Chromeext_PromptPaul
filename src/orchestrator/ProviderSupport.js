/**
 * @fileoverview Shared provider execution mechanics: method installation, evaluation-trace
 * timing, bounded SSE line decoding, tool-start events, and the common post-stream
 * finalize/recovery tail.
 * @module ProviderSupport
 */
import { createBoundedSseBuffer } from '../utils/streamSafety.js';
import { recordEvalTrace } from '../utils/evalTrace.js';
import { P } from './RunConstants.js';
export function installMethods(target, source) {
  const descs = Object.getOwnPropertyDescriptors(source.prototype);
  for (const name of Object.keys(descs))
    if (name !== 'constructor') Object.defineProperty(target.prototype, name, descs[name]);
}
const TERMINAL_PROVIDER_TIMING_EVENTS = new Set([
  'stream_completed',
  'stream_failed',
  'request_failed',
  'request_rejected',
]);
export function startProviderTiming(run, provider = null) {
  if (provider) run.completionProvider = provider;
  const providerCallIndex = (run.evalProviderCallCount = (run.evalProviderCallCount || 0) + 1);
  run.providerTimingStarted = (run.providerTimingStarted || 0) + 1;
  const started = Date.now();
  let settled = false;
  const handle = {
    providerCallIndex,
    trace: (eventType, extra = {}) => {
      if (settled) return;
      const elapsed = Date.now() - started;
      if (TERMINAL_PROVIDER_TIMING_EVENTS.has(eventType)) {
        settled = true;
        if (run.timing) {
          run.timing.providerMs = (Number(run.timing.providerMs) || 0) + elapsed;
          run.timing.providerCalls = (Number(run.timing.providerCalls) || 0) + 1;
        }
        if (run.activeProviderTiming === handle) run.activeProviderTiming = null;
      }
      recordEvalTrace(run.id, {
        kind: 'provider_timing',
        eventType,
        providerCallIndex,
        durationMs: elapsed,
        ...extra,
      });
    },
  };
  run.activeProviderTiming = handle;
  recordEvalTrace(run.id, {
    kind: 'provider_timing',
    eventType: 'request_started',
    providerCallIndex,
  });
  return handle;
}
const isSseTrimWhitespace = (code) => {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  if (code < 0x80) return false;
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
};
export async function* streamSseData(response, opts = {}) {
  const { maxBufferBytes, trimLine = false, onFirstChunk } = opts;
  const missingStreamMessage =
    opts.missingStreamMessage || 'The response did not include a readable stream.';
  if (!response.body?.getReader) throw new Error(missingStreamMessage);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const buffer = createBoundedSseBuffer(maxBufferBytes);
  let first = true;
  const dataPayload = (raw) => {
    const rawLength = raw.length;
    if (rawLength === 0) return null;
    let lineStart = 0;
    let lineEnd = rawLength;
    if (trimLine) {
      let code = raw.charCodeAt(0);
      while (
        lineStart < lineEnd &&
        (code === 0x20 ||
          (code >= 0x09 && code <= 0x0d) ||
          (code >= 0x80 && isSseTrimWhitespace(code)))
      ) {
        lineStart += 1;
        code = raw.charCodeAt(lineStart);
      }
      if (lineEnd > lineStart) {
        code = raw.charCodeAt(lineEnd - 1);
        while (
          lineEnd > lineStart &&
          (code === 0x20 ||
            (code >= 0x09 && code <= 0x0d) ||
            (code >= 0x80 && isSseTrimWhitespace(code)))
        ) {
          lineEnd -= 1;
          code = raw.charCodeAt(lineEnd - 1);
        }
      }
    }
    if (lineEnd - lineStart < 5) return null;
    if (
      raw.charCodeAt(lineStart) !== 0x64 ||
      raw.charCodeAt(lineStart + 1) !== 0x61 ||
      raw.charCodeAt(lineStart + 2) !== 0x74 ||
      raw.charCodeAt(lineStart + 3) !== 0x61 ||
      raw.charCodeAt(lineStart + 4) !== 0x3a
    )
      return null;
    let payloadStart = lineStart + 5;
    if (payloadStart < lineEnd) {
      let code = raw.charCodeAt(payloadStart);
      while (
        payloadStart < lineEnd &&
        (code === 0x20 ||
          (code >= 0x09 && code <= 0x0d) ||
          (code >= 0x80 && isSseTrimWhitespace(code)))
      ) {
        payloadStart += 1;
        code = raw.charCodeAt(payloadStart);
      }
      if (lineEnd > payloadStart) {
        code = raw.charCodeAt(lineEnd - 1);
        while (
          lineEnd > payloadStart &&
          (code === 0x20 ||
            (code >= 0x09 && code <= 0x0d) ||
            (code >= 0x80 && isSseTrimWhitespace(code)))
        ) {
          lineEnd -= 1;
          code = raw.charCodeAt(lineEnd - 1);
        }
      }
    }
    return payloadStart >= lineEnd ? '' : raw.slice(payloadStart, lineEnd);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      buffer.append(decoder.decode());
      for (let line; (line = buffer.nextLine()) !== null;) {
        const payload = dataPayload(line);
        if (payload !== null) yield payload;
      }
      const rest = buffer.remaining();
      if (rest.length > 0) {
        const payload = dataPayload(rest);
        if (payload !== null) yield payload;
      }
      break;
    }
    if (first) {
      first = false;
      onFirstChunk?.();
    }
    buffer.append(decoder.decode(value, { stream: true }));
    for (let line; (line = buffer.nextLine()) !== null;) {
      const payload = dataPayload(line);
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
