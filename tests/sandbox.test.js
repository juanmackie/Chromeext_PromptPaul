/**
 * @fileoverview Unit coverage for the sandboxed code capability: bounded
 * protocol formatting, the in-frame program runner, the panel host's request
 * correlation and timeout kill, the background client's failure handling, and
 * the per-run tool budget.
 * @module sandbox.test
 */

import { describe, expect, it, vi } from 'vitest';
import {
  SANDBOX_ACTION,
  SANDBOX_CAPS,
  SANDBOX_CHANNEL,
  SandboxHost,
  boundSandboxText,
  createSandboxExecutor,
  formatSandboxValue,
  getRunJsTool,
  getSandboxState,
  isSandboxAvailable,
  normalizeSandboxCode,
  normalizeSandboxReply,
  normalizeSandboxTimeout,
  runSandboxCode,
  runSandboxProgram,
  startSandboxRuntime,
} from '../src/sandbox/index.js';

/** Flush queued promise callbacks. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function createFakeWindow() {
  const listeners = new Map();
  const timers = new Map();
  let nextTimer = 1;
  return {
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    setTimeout(callback) {
      const id = nextTimer++;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    fireTimers() {
      for (const [id, callback] of [...timers]) {
        timers.delete(id);
        callback();
      }
    },
    dispatchMessage(event) {
      for (const listener of [...(listeners.get('message') || [])]) listener(event);
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
  };
}

function createFakeDocument() {
  const created = [];
  return {
    created,
    createElement(tagName) {
      const element = {
        tagName: String(tagName).toUpperCase(),
        attributes: {},
        posted: [],
        listeners: new Map(),
        parentNode: null,
        contentWindow: {
          postMessage(message) {
            element.posted.push(message);
          },
        },
        setAttribute(name, value) {
          this.attributes[name] = value;
        },
        addEventListener(type, listener) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(listener);
        },
        removeEventListener(type, listener) {
          this.listeners.get(type)?.delete(listener);
        },
        fire(type, event = {}) {
          for (const listener of [...(this.listeners.get(type) || [])]) listener(event);
        },
      };
      created.push(element);
      return element;
    },
  };
}

function createFakeContainer() {
  return {
    children: [],
    appendChild(element) {
      element.parentNode = this;
      this.children.push(element);
    },
    removeChild(element) {
      this.children = this.children.filter((child) => child !== element);
      element.parentNode = null;
    },
  };
}

describe('sandbox protocol', () => {
  it('bounds text and marks what was dropped', () => {
    const bounded = boundSandboxText('abcdefghij'.repeat(10), 40);
    expect(bounded.truncated).toBe(true);
    expect(bounded.originalLength).toBe(100);
    expect(bounded.text.startsWith('abcdefghij')).toBe(true);
    expect(bounded.text).toContain('truncated');
  });

  it('formats cyclic and non-JSON values without throwing', () => {
    const cyclic = { name: 'loop' };
    cyclic.self = cyclic;
    expect(formatSandboxValue(cyclic)).toContain('[circular]');
    expect(formatSandboxValue(10n)).toBe('10n');
    expect(formatSandboxValue(undefined)).toBe('undefined');
    expect(formatSandboxValue([1, 2])).toBe('[1,2]');
  });

  it('rejects empty, non-string, and oversized programs', () => {
    expect(normalizeSandboxCode(null).valid).toBe(false);
    expect(normalizeSandboxCode('   ').valid).toBe(false);
    expect(normalizeSandboxCode('x'.repeat(SANDBOX_CAPS.maxCodeChars + 1)).valid).toBe(false);
    expect(normalizeSandboxCode('  return 1;  ')).toEqual({ valid: true, code: 'return 1;' });
  });

  it('clamps timeouts into the bounded range', () => {
    expect(normalizeSandboxTimeout(undefined)).toBe(SANDBOX_CAPS.defaultTimeoutMs);
    expect(normalizeSandboxTimeout(-5)).toBe(SANDBOX_CAPS.minTimeoutMs);
    expect(normalizeSandboxTimeout(10 ** 9)).toBe(SANDBOX_CAPS.maxTimeoutMs);
    expect(normalizeSandboxTimeout('400')).toBe(400);
  });

  it('normalizes both a frame result and a host failure', () => {
    expect(normalizeSandboxReply({ ok: true, output: '4', durationMs: 3.6 })).toEqual({
      ok: true,
      output: '4',
      truncated: false,
      durationMs: 4,
    });
    expect(
      normalizeSandboxReply({ ok: false, error: 'SANDBOX_TIMEOUT', message: 'too slow' })
    ).toMatchObject({ ok: false, error: 'SANDBOX_TIMEOUT', message: 'too slow' });
    expect(normalizeSandboxReply(null)).toMatchObject({ ok: false, error: 'SANDBOX_FAILED' });
  });
});

describe('sandbox frame runtime', () => {
  function createFrameWindow() {
    const win = createFakeWindow();
    win.posted = [];
    win.parent = {
      postMessage(message) {
        win.posted.push(message);
      },
    };
    return win;
  }

  async function runInFrame(code) {
    const win = createFrameWindow();
    const runtime = startSandboxRuntime({ window: win });
    win.dispatchMessage({
      source: win.parent,
      data: { channel: SANDBOX_CHANNEL, type: 'execute', requestId: 'r1', code },
    });
    for (let i = 0; i < 20 && win.posted.length === 0; i += 1) await flush();
    runtime.dispose();
    return win.posted[0];
  }

  it('runs sync and async programs and collects console output and the value', async () => {
    const result = await runInFrame(
      "console.log('first', { a: 1 }); const v = await Promise.resolve(21); return v * 2;"
    );
    expect(result).toMatchObject({ requestId: 'r1', ok: true });
    expect(result.output).toContain('first {"a":1}');
    expect(result.output).toContain('=> 42');
  });

  it('reports a thrown error with its captured output', async () => {
    const result = await runInFrame("console.log('before'); throw new Error('boom');");
    expect(result).toMatchObject({ ok: false, error: 'SANDBOX_SCRIPT_ERROR' });
    expect(result.message).toContain('boom');
    expect(result.output).toContain('before');
  });

  it('ignores messages that do not come from the parent', async () => {
    const win = createFrameWindow();
    const runtime = startSandboxRuntime({ window: win });
    win.dispatchMessage({
      source: { postMessage() {} },
      data: { channel: SANDBOX_CHANNEL, type: 'execute', requestId: 'r1', code: 'return 1;' },
    });
    await flush();
    expect(win.posted).toHaveLength(0);
    runtime.dispose();
    expect(win.listenerCount('message')).toBe(0);
  });

  it('caps console calls and output size', async () => {
    const result = await runSandboxProgram(
      "for (let i = 0; i < 100000; i += 1) console.log('x'.repeat(200)); return 'done';"
    );
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.output.length).toBeLessThanOrEqual(SANDBOX_CAPS.maxOutputChars);
  });
});

describe('panel sandbox host', () => {
  function createHost() {
    const win = createFakeWindow();
    const doc = createFakeDocument();
    const container = createFakeContainer();
    const host = new SandboxHost({
      container,
      window: win,
      document: doc,
      extensionOrigin: 'chrome-extension://abc/',
      timeoutMs: 1_000,
      logger: { warn() {} },
    });
    host.attach();
    return { host, win, doc, container };
  }

  it('forwards a program to the frame and resolves its answer', async () => {
    const { host, win, doc, container } = createHost();
    const pending = host.execute({ code: 'return 2 + 2;', requestId: 'r1' });
    const frame = container.children[0];
    frame.fire('load');
    await flush();

    expect(frame.posted[0]).toMatchObject({
      channel: SANDBOX_CHANNEL,
      type: 'execute',
      requestId: 'r1',
      code: 'return 2 + 2;',
    });
    win.dispatchMessage({
      source: frame.contentWindow,
      data: {
        channel: SANDBOX_CHANNEL,
        type: 'result',
        requestId: 'r1',
        ok: true,
        output: '=> 4',
      },
    });

    await expect(pending).resolves.toMatchObject({ ok: true, output: '=> 4' });
    expect(container.children).toHaveLength(0);
    expect(doc.created).toHaveLength(1);
  });

  it('kills a runaway program on timeout and starts a fresh frame next time', async () => {
    const { host, win, container } = createHost();
    const timedOut = host.execute({ code: 'while (true) {}', requestId: 'slow', timeoutMs: 500 });
    win.fireTimers();
    await expect(timedOut).resolves.toMatchObject({ ok: false, error: 'SANDBOX_TIMEOUT' });
    expect(container.children).toHaveLength(0);

    const next = host.execute({ code: 'return 1;', requestId: 'fast' });
    expect(container.children).toHaveLength(1);
    container.children[0].fire('load');
    await flush();
    expect(container.children[0].posted[0]).toMatchObject({ requestId: 'fast' });
    win.dispatchMessage({
      source: container.children[0].contentWindow,
      data: { channel: SANDBOX_CHANNEL, type: 'result', requestId: 'fast', ok: true, output: '1' },
    });
    await expect(next).resolves.toMatchObject({ ok: true, output: '1' });
  });

  it('refuses a second program while one is running', async () => {
    const { host } = createHost();
    host.execute({ code: 'return 1;', requestId: 'one' });
    await expect(host.execute({ code: 'return 2;' })).resolves.toMatchObject({
      ok: false,
      error: 'SANDBOX_BUSY',
    });
  });

  it('accepts only extension-page senders', async () => {
    const { host, win, container } = createHost();
    await expect(
      host.handleRuntimeMessage({ action: SANDBOX_ACTION }, { url: 'https://example.com/' })
    ).resolves.toMatchObject({ ok: false, error: 'SANDBOX_UNAUTHORIZED' });
    await expect(
      host.handleRuntimeMessage(
        { action: SANDBOX_ACTION },
        { url: 'https://example.com/page', tab: { id: 4 } }
      )
    ).resolves.toMatchObject({ ok: false, error: 'SANDBOX_UNAUTHORIZED' });
    expect(host.handleRuntimeMessage({ action: 'somethingElse' }, {})).toBeNull();

    const accepted = host.handleRuntimeMessage(
      { action: SANDBOX_ACTION, code: 'return 1;' },
      { url: 'chrome-extension://abc/chat.html', tab: { id: 3 } }
    );
    expect(container.children).toHaveLength(1);
    win.fireTimers();
    await expect(accepted).resolves.toMatchObject({ ok: false, error: 'SANDBOX_TIMEOUT' });
  });

  it('ignores answers from another source or another request', async () => {
    const { host, win, container } = createHost();
    const pending = host.execute({ code: 'return 1;', requestId: 'r1' });
    container.children[0].fire('load');
    await flush();
    win.dispatchMessage({
      source: { postMessage() {} },
      data: { channel: SANDBOX_CHANNEL, type: 'result', requestId: 'r1', ok: true, output: 'x' },
    });
    win.dispatchMessage({
      source: container.children[0].contentWindow,
      data: { channel: SANDBOX_CHANNEL, type: 'result', requestId: 'other', ok: true, output: 'x' },
    });
    win.dispatchMessage({
      source: container.children[0].contentWindow,
      data: { channel: SANDBOX_CHANNEL, type: 'result', requestId: 'r1', ok: true, output: 'y' },
    });
    await expect(pending).resolves.toMatchObject({ ok: true, output: 'y' });
  });
});

describe('background sandbox client', () => {
  function createFakeChrome(mode) {
    const chrome = {
      runtime: {
        lastError: undefined,
        sent: [],
        sendMessage(message, callback) {
          this.sent.push(message);
          if (mode === 'ok') {
            callback({ ok: true, output: 'fine' });
          } else if (mode === 'error') {
            this.lastError = { message: 'Could not establish connection.' };
            callback(undefined);
            this.lastError = undefined;
          }
        },
      },
    };
    return chrome;
  }

  it('sends one bounded request and normalizes the answer', async () => {
    const chrome = createFakeChrome('ok');
    const execute = createSandboxExecutor({ chrome });
    await expect(
      execute({ code: 'return 1;', requestId: 'r1', runId: 'run-1' })
    ).resolves.toMatchObject({ ok: true, output: 'fine' });
    expect(chrome.runtime.sent[0]).toMatchObject({
      action: SANDBOX_ACTION,
      requestId: 'r1',
      runId: 'run-1',
      code: 'return 1;',
    });
  });

  it('turns a missing receiver into a readable failure', async () => {
    const chrome = createFakeChrome('error');
    const execute = createSandboxExecutor({ chrome });
    await expect(execute({ code: 'return 1;' })).resolves.toMatchObject({
      ok: false,
      error: 'SANDBOX_UNAVAILABLE',
    });
  });

  it('gives up when the panel never answers', async () => {
    const chrome = createFakeChrome('silent');
    const execute = createSandboxExecutor({ chrome, responseTimeoutMs: 5 });
    await expect(execute({ code: 'return 1;' })).resolves.toMatchObject({
      ok: false,
      error: 'SANDBOX_TIMEOUT',
    });
  });

  it('reports unavailability when runtime messaging does not exist', async () => {
    const execute = createSandboxExecutor({ chrome: {} });
    await expect(execute({ code: 'return 1;' })).resolves.toMatchObject({
      ok: false,
      error: 'SANDBOX_UNAVAILABLE',
    });
  });
});

describe('run_js tool', () => {
  it('describes a pure-compute scratchpad with a code parameter', () => {
    const tool = getRunJsTool();
    expect(tool.function.name).toBe('run_js');
    expect(tool.function.parameters.required).toEqual(['code']);
    expect(tool.function.description).toContain('sandbox');
  });

  it('is offered only to chat runs with an executor', () => {
    const executor = async () => ({ ok: true });
    expect(isSandboxAvailable({ config: {}, pageActions: { enabled: false } }, executor)).toBe(
      true
    );
    expect(isSandboxAvailable({ config: {}, pageActions: { enabled: true } }, executor)).toBe(
      false
    );
    expect(isSandboxAvailable({ config: { provider: 'hermes' } }, executor)).toBe(false);
    expect(isSandboxAvailable({ config: {} }, null)).toBe(false);
    expect(isSandboxAvailable(null, executor)).toBe(false);
  });

  it('runs through the executor and returns a bounded result', async () => {
    const run = { id: 'run-1' };
    const executor = vi.fn(async (request) => ({
      ok: true,
      output: `ran ${request.code}`,
      durationMs: 2,
    }));
    const result = await runSandboxCode(run, 'return 4;', executor);
    expect(result).toMatchObject({ success: true, result: { ok: true, output: 'ran return 4;' } });
    expect(getSandboxState(run).executions).toBe(1);
  });

  it('returns refusals instead of throwing', async () => {
    const executor = async () => ({ ok: true, output: '' });
    await expect(runSandboxCode({}, 'return 1;', null)).resolves.toMatchObject({
      result: { error: 'SANDBOX_UNAVAILABLE' },
    });
    await expect(runSandboxCode({}, '  ', executor)).resolves.toMatchObject({
      result: { error: 'SANDBOX_CODE_INVALID' },
    });
    await expect(
      runSandboxCode({}, 'return 1;', executor, { signal: AbortSignal.abort() })
    ).resolves.toMatchObject({ result: { error: 'SANDBOX_ABORTED' } });
  });

  it('enforces the per-run program budget before executing', async () => {
    const run = { sandbox: { executions: SANDBOX_CAPS.maxExecutionsPerRun } };
    const executor = vi.fn(async () => ({ ok: true, output: '' }));
    await expect(runSandboxCode(run, 'return 1;', executor)).resolves.toMatchObject({
      result: { error: 'SANDBOX_LIMIT' },
    });
    expect(executor).not.toHaveBeenCalled();
  });
});
