/**
 * @fileoverview Background-side client that asks the side panel to run code.
 *
 * The service worker owns no DOM, so it cannot host the sandbox frame itself.
 * It sends one runtime message and waits for the panel's bounded answer. A
 * closed panel, a missing host, or a silent one resolves to a failure the model
 * can read instead of hanging the run.
 *
 * @module SandboxClient
 */

import {
  SANDBOX_ACTION,
  SANDBOX_CAPS,
  normalizeSandboxReply,
  sandboxFailure,
} from './SandboxProtocol.js';

/** Extra wait on top of the host's own deadline before giving up. */
const RESPONSE_GRACE_MS = 2_000;

/**
 * Send one runtime message and resolve its response.
 * @param {object} chrome - Chrome APIs.
 * @param {object} message
 * @returns {Promise<unknown>}
 */
function sendRuntimeMessage(chrome, message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(new Error(error.message));
        return;
      }
      resolve(response);
    });
  });
}

/**
 * Create the executor the orchestrator calls for the `run_js` tool.
 * @param {object} options
 * @param {object} options.chrome - Chrome APIs.
 * @param {object} [options.logger]
 * @param {number} [options.responseTimeoutMs]
 * @returns {(request: {code: string, requestId?: string, runId?: string|null, timeoutMs?: number}) => Promise<object>}
 */
export function createSandboxExecutor({ chrome, logger = console, responseTimeoutMs } = {}) {
  const waitMs = responseTimeoutMs || SANDBOX_CAPS.maxTimeoutMs + RESPONSE_GRACE_MS;

  return async function executeSandboxCode(request = {}) {
    if (!chrome?.runtime?.sendMessage) {
      return sandboxFailure(
        'SANDBOX_UNAVAILABLE',
        'Code execution is not available in this browser context.'
      );
    }

    const message = {
      action: SANDBOX_ACTION,
      requestId:
        typeof request.requestId === 'string' && request.requestId
          ? request.requestId
          : `sandbox-${Date.now().toString(36)}`,
      runId: request.runId ?? null,
      code: typeof request.code === 'string' ? request.code : '',
      timeoutMs: request.timeoutMs ?? SANDBOX_CAPS.defaultTimeoutMs,
    };

    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(
        () =>
          resolve(
            sandboxFailure(
              'SANDBOX_TIMEOUT',
              'The code sandbox did not answer in time. The side panel may be closed or busy.'
            )
          ),
        waitMs
      );
    });

    try {
      const response = await Promise.race([sendRuntimeMessage(chrome, message), deadline]);
      return normalizeSandboxReply(response);
    } catch (error) {
      logger?.warn?.('[Sandbox] Code execution request failed:', error?.message || error);
      return sandboxFailure(
        'SANDBOX_UNAVAILABLE',
        'The code sandbox is not reachable. Open the Prompt Paul side panel and try again.'
      );
    } finally {
      clearTimeout(timer);
    }
  };
}
