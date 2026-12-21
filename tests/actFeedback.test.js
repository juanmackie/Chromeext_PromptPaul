/**
 * @fileoverview Act activity indicator: one owner for the glow and notch shell
 * state, stale-run clears ignored, and a bounded expiry when a terminal
 * message never arrives.
 * @module actFeedbackTests
 */
import fs from 'node:fs';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const feedbackSource = fs.readFileSync(
  new URL('../content_script_act_feedback.js', import.meta.url),
  'utf8'
);

function createGlowElement() {
  const attributes = new Map();
  const element = {
    isConnected: false,
    setAttribute: vi.fn((name, value) => attributes.set(name, String(value))),
    getAttribute: (name) => attributes.get(name) ?? null,
    attachShadow: vi.fn(() => ({ innerHTML: '' })),
    remove: vi.fn(() => {
      element.isConnected = false;
    }),
  };
  return element;
}

function createFeedbackSandbox() {
  const listeners = [];
  const glowHosts = [];
  const window = {};
  window.top = window;
  const document = {
    documentElement: {
      appendChild: vi.fn((element) => {
        element.isConnected = true;
      }),
    },
    createElement: vi.fn(() => {
      const element = createGlowElement();
      glowHosts.push(element);
      return element;
    }),
  };
  const sendMessage = vi.fn();
  const sandbox = {
    window,
    document,
    chrome: {
      runtime: {
        onMessage: { addListener: (listener) => listeners.push(listener) },
        sendMessage,
      },
    },
    setTimeout,
    clearTimeout,
  };
  vm.runInNewContext(feedbackSource, sandbox);
  return {
    document,
    glowHosts,
    sandbox,
    sendMessage,
    window,
    connectedGlowCount: () => glowHosts.filter((element) => element.isConnected).length,
    listenerCount: () => listeners.length,
    send: (message) => {
      let response;
      for (const listener of listeners) listener(message, {}, (value) => (response = value));
      return response;
    },
  };
}

function attachShell(feedback) {
  const attributes = new Map();
  const shell = {
    setAttribute: vi.fn((name, value) => attributes.set(name, String(value))),
    getAttribute: (name) => attributes.get(name) ?? null,
  };
  feedback.window.__promptPaulAttachActShell?.(shell);
  return shell;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Act activity feedback', () => {
  it('installs once and keeps one glow host for repeated activity messages', () => {
    const feedback = createFeedbackSandbox();
    expect(feedback.listenerCount()).toBe(1);

    // Dynamic registration and on-demand injection can both evaluate the script.
    vm.runInNewContext(feedbackSource, feedback.sandbox);
    expect(feedback.listenerCount()).toBe(1);

    expect(feedback.send({ action: 'notchActRunState', active: true, runId: 'run-a' })).toEqual({
      received: true,
    });
    expect(feedback.connectedGlowCount()).toBe(1);
    feedback.send({ action: 'notchActRunState', active: true, runId: 'run-a' });
    feedback.send({ action: 'notchActRunState', active: true, runId: 'run-b' });
    // One host is reused across runs and repeated messages.
    expect(feedback.glowHosts).toHaveLength(1);
    expect(feedback.connectedGlowCount()).toBe(1);
    // Unrelated messages are not answered by this listener.
    expect(feedback.send({ action: 'unrelated' })).toBeUndefined();
  });

  it('ignores a stale clear, updates the notch shell, and requires a run id', () => {
    const feedback = createFeedbackSandbox();
    const shell = attachShell(feedback);
    expect(shell.getAttribute('data-act-running')).toBe('false');

    feedback.send({ action: 'notchActRunState', active: true, runId: 'run-a' });
    expect(shell.getAttribute('data-act-running')).toBe('true');
    feedback.send({ action: 'notchActRunState', active: true, runId: 'run-b' });

    // The older run finishing must not clear the newer run's glow.
    feedback.send({ action: 'notchActRunState', active: false, runId: 'run-a' });
    expect(feedback.connectedGlowCount()).toBe(1);
    expect(shell.getAttribute('data-act-running')).toBe('true');

    feedback.send({ action: 'notchActRunState', active: false, runId: 'run-b' });
    expect(feedback.connectedGlowCount()).toBe(0);
    expect(shell.getAttribute('data-act-running')).toBe('false');

    // Activity without a run id is not attributable, so it shows nothing.
    feedback.send({ action: 'notchActRunState', active: true });
    expect(feedback.connectedGlowCount()).toBe(0);

    // A shell mounted during an active run inherits the current state.
    feedback.send({ action: 'notchActRunState', active: true, runId: 'run-c' });
    expect(attachShell(feedback).getAttribute('data-act-running')).toBe('true');
  });

  it('keeps the glow while the background still owns the run', () => {
    vi.useFakeTimers();
    const feedback = createFeedbackSandbox();
    const shell = attachShell(feedback);
    feedback.sendMessage.mockImplementation((_message, reply) => reply({ active: true }));
    feedback.send({ action: 'notchActRunState', active: true, runId: 'run-a' });
    expect(feedback.connectedGlowCount()).toBe(1);

    // Each lease expiry re-checks with the background instead of clearing.
    vi.advanceTimersByTime(90_000);
    expect(feedback.sendMessage).toHaveBeenCalledWith(
      { action: 'notchActRunStateQuery', runId: 'run-a' },
      expect.any(Function)
    );
    expect(feedback.connectedGlowCount()).toBe(1);
    vi.advanceTimersByTime(90_000);
    expect(feedback.connectedGlowCount()).toBe(1);
    expect(shell.getAttribute('data-act-running')).toBe('true');

    feedback.sendMessage.mockImplementation((_message, reply) => reply({ active: false }));
    vi.advanceTimersByTime(90_000);
    expect(feedback.connectedGlowCount()).toBe(0);
    expect(shell.getAttribute('data-act-running')).toBe('false');
  });

  it('stays bounded when the background never answers the lease check', () => {
    vi.useFakeTimers();
    const feedback = createFeedbackSandbox();
    const shell = attachShell(feedback);
    feedback.send({ action: 'notchActRunState', active: true, runId: 'run-a' });
    expect(feedback.connectedGlowCount()).toBe(1);

    vi.advanceTimersByTime(90_000);
    expect(feedback.connectedGlowCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(feedback.connectedGlowCount()).toBe(0);
    expect(shell.getAttribute('data-act-running')).toBe('false');
  });
});
