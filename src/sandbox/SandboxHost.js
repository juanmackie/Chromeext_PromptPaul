/**
 * @fileoverview Panel-side owner of the sandbox frame.
 *
 * The host creates one iframe per program, forwards the execute request, and
 * kills the frame when the program answers or exceeds its deadline. A fresh
 * frame per program means no global state survives between executions and a
 * runaway synchronous loop is stopped by discarding its whole realm.
 *
 * Only extension-page senders may ask for execution, and the frame is embedded
 * in the side panel, so a run with no open panel gets an unavailable result
 * instead of hanging.
 *
 * @module SandboxHost
 */

import { isExtensionSender } from '../utils/runtimeAuthorization.js';
import {
  SANDBOX_ACTION,
  SANDBOX_CAPS,
  SANDBOX_CHANNEL,
  isSandboxResult,
  normalizeSandboxReply,
  normalizeSandboxTimeout,
  sandboxFailure,
} from './SandboxProtocol.js';

/** Path of the sandboxed page declared in the manifest. */
const SANDBOX_PAGE = 'sandbox.html';

export class SandboxHost {
  /**
   * @param {object} options
   * @param {Element} options.container - Element the frame is appended to.
   * @param {Window} options.window - Panel window.
   * @param {Document} options.document - Panel document.
   * @param {string} options.extensionOrigin - `chrome.runtime.getURL('')`.
   * @param {object} [options.logger]
   * @param {number} [options.timeoutMs]
   */
  constructor({
    container,
    window: win,
    document: doc,
    extensionOrigin,
    logger = console,
    timeoutMs = SANDBOX_CAPS.defaultTimeoutMs,
  } = {}) {
    this.container = container;
    this.window = win;
    this.document = doc;
    this.extensionOrigin = extensionOrigin || '';
    this.logger = logger;
    this.timeoutMs = timeoutMs;
    this.frame = null;
    this.pending = null;
    this.attached = false;
    this.disposed = false;
    this.sequence = 0;
    this.onFrameMessage = (event) => this.handleFrameMessage(event);
  }

  /**
   * Start listening for answers from the sandbox frame.
   * @returns {boolean} True when the host has everything it needs.
   */
  attach() {
    if (!this.window || !this.container || !this.document) return false;
    if (this.attached) return true;
    this.window.addEventListener('message', this.onFrameMessage);
    this.attached = true;
    return true;
  }

  /** Remove the listener and any live frame. */
  dispose() {
    this.disposed = true;
    this._killFrame();
    if (this.attached) this.window.removeEventListener('message', this.onFrameMessage);
    this.attached = false;
  }

  /**
   * Handle one runtime message, if it belongs to the sandbox.
   * @param {object} request
   * @param {object} sender
   * @returns {Promise<object>|null} A reply promise, or null for other actions.
   */
  handleRuntimeMessage(request, sender) {
    if (request?.action !== SANDBOX_ACTION) return null;
    // sender.url identifies the sending extension page. An injected content
    // script reports its page URL there, so it is rejected even though a tab is
    // attached to both.
    if (!isExtensionSender(sender, this.extensionOrigin)) {
      return Promise.resolve(
        sandboxFailure('SANDBOX_UNAUTHORIZED', 'Only this extension can run sandboxed code.')
      );
    }
    return this.execute(request);
  }

  /**
   * Run one program in a fresh frame.
   * @param {object} request - `{requestId?, code, timeoutMs?}`
   * @returns {Promise<object>} Bounded result or failure.
   */
  async execute(request = {}) {
    if (this.disposed || !this.attached) {
      return sandboxFailure('SANDBOX_UNAVAILABLE', 'The code sandbox is not available.');
    }
    if (this.pending) {
      return sandboxFailure(
        'SANDBOX_BUSY',
        'The sandbox is still running the previous program. Wait for its result.'
      );
    }
    const code = typeof request.code === 'string' ? request.code : '';
    if (!code.trim()) {
      return sandboxFailure('SANDBOX_CODE_INVALID', 'The program is empty.');
    }
    const requestId =
      typeof request.requestId === 'string' && request.requestId
        ? request.requestId.slice(0, 120)
        : `sandbox-${++this.sequence}`;
    const timeoutMs = normalizeSandboxTimeout(request.timeoutMs ?? this.timeoutMs);
    const { element, ready } = this._createFrame();

    return new Promise((resolve) => {
      const timer = this.window.setTimeout(() => {
        this.pending = null;
        this._killFrame();
        resolve(
          sandboxFailure(
            'SANDBOX_TIMEOUT',
            `The program ran longer than ${timeoutMs} ms and was stopped. Simplify it or split the work.`
          )
        );
      }, timeoutMs);

      this.pending = {
        requestId,
        settle: (result) => {
          this.window.clearTimeout(timer);
          this.pending = null;
          this._killFrame();
          resolve(result);
        },
      };

      ready.then(() => {
        if (!this.pending || this.pending.requestId !== requestId) return;
        element.contentWindow?.postMessage(
          { channel: SANDBOX_CHANNEL, type: 'execute', requestId, code },
          '*'
        );
      });
    });
  }

  /**
   * Accept one result from the frame that is currently running.
   * @param {MessageEvent} event
   * @returns {void}
   */
  handleFrameMessage(event) {
    if (!this.frame || !this.pending) return;
    if (event.source !== this.frame.contentWindow) return;
    if (!isSandboxResult(event.data) || event.data.requestId !== this.pending.requestId) return;
    this.pending.settle(normalizeSandboxReply(event.data));
  }

  /**
   * Create the frame for one program.
   * @private
   * @returns {{element: HTMLIFrameElement, ready: Promise<void>}}
   */
  _createFrame() {
    this._killFrame();
    const element = this.document.createElement('iframe');
    element.setAttribute('aria-hidden', 'true');
    element.setAttribute('tabindex', '-1');
    element.setAttribute('title', 'Prompt Paul code sandbox');
    element.src = SANDBOX_PAGE;
    const ready = new Promise((resolve) => {
      element.addEventListener('load', () => resolve(), { once: true });
    });
    this.container.appendChild(element);
    this.frame = element;
    return { element, ready };
  }

  /**
   * Discard the current frame and everything running in it.
   * @private
   * @returns {void}
   */
  _killFrame() {
    const element = this.frame;
    this.frame = null;
    if (element?.parentNode) element.parentNode.removeChild(element);
  }
}
