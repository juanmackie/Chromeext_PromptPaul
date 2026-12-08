/**
 * @fileoverview Message shapes, caps, and formatting shared by the sandboxed
 * code page, the panel-side host, and the background tool client.
 *
 * One request is one program: the background asks the panel to run code, the
 * panel forwards it to a fresh sandboxed frame, the frame answers with its
 * console output and return value, and the panel relays that bounded result.
 * Nothing here touches the page or the extension APIs; the frame has no
 * access to either, so the only capability a program gets is plain JavaScript.
 *
 * @module SandboxProtocol
 */

/** Namespace on every message between the host and the sandbox frame. */
export const SANDBOX_CHANNEL = 'prompt-paul-sandbox';

/** Runtime message action the background uses to ask the panel to run code. */
export const SANDBOX_ACTION = 'sandboxExecute';

/** Bounded limits for one program and one run. */
export const SANDBOX_CAPS = Object.freeze({
  /** Longest accepted program source. */
  maxCodeChars: 20_000,
  /** Console output and return value the model sees. */
  maxOutputChars: 16_000,
  /** Console calls one program may make. */
  maxConsoleCalls: 2_000,
  /** Programs one provider response may run. */
  maxExecutionsPerRun: 10,
  /** Wall-clock limit for one program. */
  defaultTimeoutMs: 5_000,
  /** Lowest configurable limit, kept for fast, deterministic tests. */
  minTimeoutMs: 250,
  /** Highest configurable limit. */
  maxTimeoutMs: 5_000,
  /** Longest formatted return value. */
  maxValueChars: 8_000,
  /** Longest one console line. */
  maxLineChars: 1_000,
});

/**
 * Build the canonical failure result.
 * @param {string} code - Stable machine code.
 * @param {string} message - Human-readable explanation for the model.
 * @param {object} [extra] - Bounded extra fields.
 * @returns {{ok: false, error: string, message: string}}
 */
export function sandboxFailure(code, message, extra = {}) {
  return { ok: false, error: String(code), message: String(message), ...extra };
}

/**
 * Bound text to a character cap, keeping the start and marking the loss.
 * @param {unknown} raw - Value to bound.
 * @param {number} [maxChars]
 * @returns {{text: string, truncated: boolean, originalLength: number}}
 */
export function boundSandboxText(raw, maxChars = SANDBOX_CAPS.maxOutputChars) {
  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  if (text.length <= maxChars) {
    return { text, truncated: false, originalLength: text.length };
  }
  const marker = `\n…[truncated ${text.length - maxChars} characters]`;
  const keep = Math.max(0, maxChars - marker.length);
  return { text: text.slice(0, keep) + marker, truncated: true, originalLength: text.length };
}

/**
 * Accept a program source or explain why it cannot run.
 * @param {unknown} raw
 * @returns {{valid: true, code: string} | {valid: false, error: string}}
 */
export function normalizeSandboxCode(raw) {
  if (typeof raw !== 'string') {
    return { valid: false, error: 'The program must be JavaScript source as a string.' };
  }
  const code = raw.trim();
  if (!code) return { valid: false, error: 'The program is empty.' };
  if (code.length > SANDBOX_CAPS.maxCodeChars) {
    return {
      valid: false,
      error: `The program is longer than ${SANDBOX_CAPS.maxCodeChars} characters. Keep only the code that produces the answer.`,
    };
  }
  return { valid: true, code };
}

/**
 * Normalize a requested timeout into the bounded range.
 * @param {unknown} raw
 * @returns {number}
 */
export function normalizeSandboxTimeout(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return SANDBOX_CAPS.defaultTimeoutMs;
  return Math.min(
    SANDBOX_CAPS.maxTimeoutMs,
    Math.max(SANDBOX_CAPS.minTimeoutMs, Math.floor(value))
  );
}

/**
 * Format one value for a console line or the return value.
 * Cyclic and non-JSON values degrade to a readable label instead of throwing.
 * @param {unknown} value
 * @param {number} [maxChars]
 * @returns {string}
 */
export function formatSandboxValue(value, maxChars = SANDBOX_CAPS.maxValueChars) {
  if (typeof value === 'string') return boundSandboxText(value, maxChars).text;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'function') return `[function ${value.name || 'anonymous'}]`;
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return value.toString();
  if (typeof value !== 'object') return String(value);

  const seen = new WeakSet();
  let json;
  try {
    json = JSON.stringify(value, (_key, item) => {
      if (typeof item === 'bigint') return `${item}n`;
      if (typeof item === 'function') return `[function ${item.name || 'anonymous'}]`;
      if (item && typeof item === 'object') {
        if (seen.has(item)) return '[circular]';
        seen.add(item);
      }
      return item;
    });
  } catch (_error) {
    json = undefined;
  }
  return boundSandboxText(json === undefined ? String(value) : json, maxChars).text;
}

/**
 * Format one console call as a single bounded line.
 * @param {unknown[]} args
 * @returns {string}
 */
export function formatConsoleLine(args) {
  const parts = (Array.isArray(args) ? args : [args]).map((arg) =>
    typeof arg === 'string'
      ? boundSandboxText(arg, SANDBOX_CAPS.maxLineChars).text
      : formatSandboxValue(arg, SANDBOX_CAPS.maxLineChars)
  );
  return boundSandboxText(parts.join(' '), SANDBOX_CAPS.maxLineChars).text;
}

/**
 * Check one execute request posted into the sandbox frame.
 * @param {unknown} message
 * @returns {boolean}
 */
export function isSandboxExecuteRequest(message) {
  return Boolean(
    message &&
    typeof message === 'object' &&
    message.channel === SANDBOX_CHANNEL &&
    message.type === 'execute' &&
    typeof message.requestId === 'string' &&
    message.requestId.length > 0 &&
    typeof message.code === 'string'
  );
}

/**
 * Check one result posted back from the sandbox frame.
 * @param {unknown} message
 * @returns {boolean}
 */
export function isSandboxResult(message) {
  return Boolean(
    message &&
    typeof message === 'object' &&
    message.channel === SANDBOX_CHANNEL &&
    message.type === 'result' &&
    typeof message.requestId === 'string' &&
    typeof message.ok === 'boolean'
  );
}

/**
 * Normalize any sandbox answer into the shape the tool result carries.
 * @param {unknown} raw
 * @returns {{ok: boolean} & Record<string, unknown>}
 */
export function normalizeSandboxReply(raw) {
  if (!raw || typeof raw !== 'object') {
    return sandboxFailure('SANDBOX_FAILED', 'The code sandbox returned no result.');
  }

  const durationMs = Number.isFinite(raw.durationMs)
    ? Math.max(0, Math.round(raw.durationMs))
    : undefined;
  const output =
    typeof raw.output === 'string' ? boundSandboxText(raw.output) : { text: '', truncated: false };

  if (raw.ok === true) {
    const reply = {
      ok: true,
      output: output.text,
      truncated: Boolean(raw.truncated) || output.truncated,
    };
    if (durationMs !== undefined) reply.durationMs = durationMs;
    return reply;
  }

  const failure = sandboxFailure(
    typeof raw.error === 'string' && raw.error ? raw.error.slice(0, 80) : 'SANDBOX_FAILED',
    boundSandboxText(raw.message || raw.error || 'The program could not run.', 600).text
  );
  if (output.text) failure.output = output.text;
  if (durationMs !== undefined) failure.durationMs = durationMs;
  return failure;
}
