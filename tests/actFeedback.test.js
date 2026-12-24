import fs from 'node:fs';
import vm from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
const feedbackSource = fs.readFileSync(
  new URL('../content_script_act_feedback.js', import.meta.url),
  'utf8'
);
const eq = (actual, expected) => expect(actual).toBe(expected);
const same = (actual, expected) => expect(actual).toEqual(expected);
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
      runtime: { onMessage: { addListener: (listener) => listeners.push(listener) }, sendMessage },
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
it('installs once and keeps one glow host for repeated activity messages', () => {
  const feedback = createFeedbackSandbox();
  eq(feedback.listenerCount(), 1);
  vm.runInNewContext(feedbackSource, feedback.sandbox);
  eq(feedback.listenerCount(), 1);
  same(feedback.send({ action: 'notchActRunState', active: true, runId: 'run-a' }), {
    received: true,
  });
  eq(feedback.connectedGlowCount(), 1);
  feedback.send({ action: 'notchActRunState', active: true, runId: 'run-a' });
  feedback.send({ action: 'notchActRunState', active: true, runId: 'run-b' });
  expect([feedback.glowHosts.length, feedback.connectedGlowCount()]).toEqual([1, 1]);
  eq(feedback.send({ action: 'unrelated' }), undefined);
});
it('ignores a stale clear, updates the notch shell, and requires a run id', () => {
  const feedback = createFeedbackSandbox();
  const shell = attachShell(feedback);
  const running = () => shell.getAttribute('data-act-running');
  eq(running(), 'false');
  feedback.send({ action: 'notchActRunState', active: true, runId: 'run-a' });
  eq(running(), 'true');
  feedback.send({ action: 'notchActRunState', active: true, runId: 'run-b' });
  feedback.send({ action: 'notchActRunState', active: false, runId: 'run-a' });
  expect([feedback.connectedGlowCount(), running()]).toEqual([1, 'true']);
  feedback.send({ action: 'notchActRunState', active: false, runId: 'run-b' });
  expect([feedback.connectedGlowCount(), running()]).toEqual([0, 'false']);
  feedback.send({ action: 'notchActRunState', active: true });
  eq(feedback.connectedGlowCount(), 0);
  feedback.send({ action: 'notchActRunState', active: true, runId: 'run-c' });
  eq(attachShell(feedback).getAttribute('data-act-running'), 'true');
});
it('keeps the glow while the background still owns the run', () => {
  vi.useFakeTimers();
  const feedback = createFeedbackSandbox();
  const shell = attachShell(feedback);
  feedback.sendMessage.mockImplementation((_message, reply) => reply({ active: true }));
  feedback.send({ action: 'notchActRunState', active: true, runId: 'run-a' });
  eq(feedback.connectedGlowCount(), 1);
  vi.advanceTimersByTime(90_000);
  expect(feedback.sendMessage).toHaveBeenCalledWith(
    { action: 'notchActRunStateQuery', runId: 'run-a' },
    expect.any(Function)
  );
  eq(feedback.connectedGlowCount(), 1);
  vi.advanceTimersByTime(90_000);
  expect([feedback.connectedGlowCount(), shell.getAttribute('data-act-running')]).toEqual([
    1,
    'true',
  ]);
  feedback.sendMessage.mockImplementation((_message, reply) => reply({ active: false }));
  vi.advanceTimersByTime(90_000);
  eq(feedback.connectedGlowCount(), 0);
  eq(shell.getAttribute('data-act-running'), 'false');
});
it('stays bounded when the background never answers the lease check', () => {
  vi.useFakeTimers();
  const feedback = createFeedbackSandbox();
  const shell = attachShell(feedback);
  feedback.send({ action: 'notchActRunState', active: true, runId: 'run-a' });
  eq(feedback.connectedGlowCount(), 1);
  vi.advanceTimersByTime(90_000);
  eq(feedback.connectedGlowCount(), 1);
  vi.advanceTimersByTime(5_000);
  eq(feedback.connectedGlowCount(), 0);
  eq(shell.getAttribute('data-act-running'), 'false');
});
