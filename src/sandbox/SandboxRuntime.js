/**
 * @fileoverview The sandboxed page's program runner.
 *
 * This module runs inside the sandbox frame, an opaque-origin extension page
 * with no chrome APIs and no access to its parent's document. It accepts one
 * execute request from its parent, runs the program as an async function body,
 * and posts back bounded console output, the return value, or the error.
 *
 * Timeouts and frame lifetime are the parent's job: a synchronous loop cannot
 * be interrupted from inside the same thread, so the host discards the whole
 * frame instead of asking it to stop.
 *
 * @module SandboxRuntime
 */

import {
  SANDBOX_CAPS,
  SANDBOX_CHANNEL,
  boundSandboxText,
  formatConsoleLine,
  formatSandboxValue,
  isSandboxExecuteRequest,
} from './SandboxProtocol.js';

/**
 * Run one program and collect its bounded output.
 * @param {string} code - Program source.
 * @param {{now?: () => number}} [options]
 * @returns {Promise<{ok: boolean, output: string, truncated: boolean, error?: string, durationMs: number}>}
 */
export async function runSandboxProgram(code, options = {}) {
  const now = options.now || (() => Date.now());
  const startedAt = now();
  const lines = [];
  let consoleCalls = 0;
  let size = 0;
  let truncated = false;

  const push = (line) => {
    if (consoleCalls >= SANDBOX_CAPS.maxConsoleCalls) {
      truncated = true;
      return;
    }
    consoleCalls += 1;
    if (size >= SANDBOX_CAPS.maxOutputChars) {
      truncated = true;
      return;
    }
    const bounded = boundSandboxText(line, SANDBOX_CAPS.maxOutputChars);
    const remaining = SANDBOX_CAPS.maxOutputChars - size;
    lines.push(bounded.text.slice(0, remaining));
    size += Math.min(bounded.text.length, remaining) + 1;
    if (bounded.truncated) truncated = true;
  };

  const consoleProxy = {};
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    consoleProxy[level] = (...args) => push(formatConsoleLine(args));
  }

  try {
    // The wrapper keeps top-level await and return working, and 'use strict'
    // stops accidental globals. The program still runs in this frame's realm,
    // which is why the frame, not this wrapper, is the security boundary.
    const runner = new Function('console', `'use strict';\nreturn (async () => {\n${code}\n})();`);
    const value = await runner(consoleProxy);
    if (value !== undefined) push(`=> ${formatSandboxValue(value)}`);
    return {
      ok: true,
      output: lines.join('\n'),
      truncated,
      durationMs: now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      output: lines.join('\n'),
      truncated,
      error: 'SANDBOX_SCRIPT_ERROR',
      message: boundSandboxText(
        `${error?.name || 'Error'}: ${error?.message || String(error)}`,
        500
      ).text,
      durationMs: now() - startedAt,
    };
  }
}

/**
 * Listen for execute requests from the parent and answer each one.
 * @param {{window?: Window}} [options]
 * @returns {{dispose: () => void}}
 */
export function startSandboxRuntime(options = {}) {
  const win = options.window || globalThis.window;
  if (!win) return { dispose() {} };

  const listener = (event) => {
    if (event.source !== win.parent) return;
    if (!isSandboxExecuteRequest(event.data)) return;
    const { requestId, code } = event.data;
    runSandboxProgram(code).then((result) => {
      win.parent.postMessage(
        { channel: SANDBOX_CHANNEL, type: 'result', requestId, ...result },
        '*'
      );
    });
  };

  win.addEventListener('message', listener);
  return { dispose: () => win.removeEventListener('message', listener) };
}
