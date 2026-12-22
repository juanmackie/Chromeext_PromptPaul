/**
 * @fileoverview Unit tests for the session-scoped Act permission.
 * @module chatPageAutomation.test
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  isPageActionsEnabled,
  setPageActionsEnabled,
  setPageActionsRunActive,
  initPageActionsToggle,
  formatPlainLanguageDisposition,
  handlePageUserInputRequest,
  updatePageActionActivity,
  updatePageTaskProgress,
  renderPageActionConfirmation,
} from '../src/chat/ChatPageAutomation.js';

describe('ChatPageAutomation Act permission', () => {
  let sessionState;
  let localState;
  let requestedStorage;

  beforeEach(() => {
    sessionState = {};
    localState = {};
    requestedStorage = [];
    const makeStorage = (state, area) => ({
      get: (keys, callback) => {
        requestedStorage.push({ area, operation: 'get', keys });
        callback(
          Object.fromEntries(
            keys.map((key) => [key, state[key]]).filter(([, value]) => value !== undefined)
          )
        );
      },
      set: (updates, callback) => {
        requestedStorage.push({ area, operation: 'set', updates });
        Object.assign(state, updates);
        callback?.();
      },
      remove: (keys, callback) => {
        requestedStorage.push({ area, operation: 'remove', keys });
        keys.forEach((key) => delete state[key]);
        callback?.();
      },
    });
    global.chrome = {
      storage: {
        session: makeStorage(sessionState, 'session'),
        local: makeStorage(localState, 'local'),
      },
    };
  });

  afterEach(() => {
    delete global.chrome;
  });

  it('defaults off until enabled and reads the persisted local value first', async () => {
    expect(await isPageActionsEnabled()).toBe(false);
    expect(requestedStorage[0]).toMatchObject({ area: 'local', operation: 'get' });

    localState.pageActionsEnabled = true;
    sessionState.pageActionsEnabled = false;
    expect(await isPageActionsEnabled()).toBe(true);

    localState.pageActionsEnabled = false;
    sessionState.pageActionsEnabled = true;
    expect(await isPageActionsEnabled()).toBe(false);
  });

  it('honors a legacy session value until the next toggle writes local', async () => {
    sessionState.pageActionsEnabled = true;
    expect(await isPageActionsEnabled()).toBe(true);

    await setPageActionsEnabled(true);
    expect(localState.pageActionsEnabled).toBe(true);
    expect(sessionState.pageActionsEnabled).toBeUndefined();
    expect(await isPageActionsEnabled()).toBe(true);
  });

  it('reports Act storage failures instead of claiming success', async () => {
    global.chrome.runtime = { lastError: { message: 'quota exceeded' } };

    await expect(setPageActionsEnabled(true)).rejects.toThrow('quota exceeded');
  });

  it('keeps Act enabled across runs and browser sessions until explicitly disabled', async () => {
    await setPageActionsEnabled(true);

    expect(await isPageActionsEnabled()).toBe(true);
    expect(await isPageActionsEnabled()).toBe(true);
    expect(localState.pageActionsEnabled).toBe(true);

    await setPageActionsEnabled(false);
    expect(await isPageActionsEnabled()).toBe(false);
    expect(localState.pageActionsEnabled).toBe(false);
  });

  it('keeps the sidebar Act shading through the active run', async () => {
    const attributes = {};
    const toggle = {
      dataset: {},
      disabled: false,
      setAttribute(name, value) {
        attributes[name] = value;
      },
      getAttribute(name) {
        return attributes[name];
      },
      addEventListener() {},
    };
    global.chrome.storage.onChanged = { addListener() {} };

    initPageActionsToggle(toggle);
    await setPageActionsEnabled(true);
    expect(attributes['aria-pressed']).toBe('true');

    setPageActionsRunActive(true);
    expect(attributes['aria-pressed']).toBe('true');
    expect(toggle.dataset.runActive).toBe('true');
    expect(toggle.disabled).toBe(true);

    setPageActionsRunActive(false);
    expect(attributes['aria-pressed']).toBe('true');
    expect(toggle.dataset.runActive).toBe('false');
    expect(toggle.disabled).toBe(false);

    await setPageActionsEnabled(false);
    expect(attributes['aria-pressed']).toBe('false');
  });
});

describe('ChatPageAutomation run-card reuse', () => {
  class CardElement {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.style = {};
      this.hidden = false;
      this.parentElement = null;
      this.scrollHeight = 0;
      this.scrollTop = 0;
      this.clientHeight = 0;
      this.textContent = '';
      this.querySelectorAllCalls = 0;
      this.listeners = {};
    }

    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }

    append(...children) {
      children.forEach((child) => this.appendChild(child));
    }

    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentElement = null;
      return child;
    }

    querySelectorAll(selector) {
      this.querySelectorAllCalls += 1;
      return this.children.filter((child) =>
        selector === '[data-page-action-activity]'
          ? child.dataset.pageActionActivity === 'true'
          : selector === '[data-page-task-progress]'
            ? child.dataset.pageTaskProgress === 'true'
            : false
      );
    }

    querySelector(selector) {
      const className = selector.startsWith('.') ? selector.slice(1) : '';
      for (const child of this.children) {
        if (
          String(child.className || '')
            .split(/\s+/)
            .includes(className)
        )
          return child;
        const nested = child.querySelector?.(selector);
        if (nested) return nested;
      }
      return null;
    }

    setAttribute(name, value) {
      this.attributes[name] = value;
    }

    addEventListener(type, handler) {
      (this.listeners[type] = this.listeners[type] || []).push(handler);
    }

    click() {
      (this.listeners.click || []).forEach((handler) => handler());
    }

    get childElementCount() {
      return this.children.length;
    }

    get firstElementChild() {
      return this.children[0] || null;
    }
  }

  it('renders a clear bounded errand result summary for done, blocked, and failed outcomes', () => {
    withCardDocument(() => {
      const cases = [
        ['done', null, 'Errand result: done.'],
        ['blocked', 'site_blocked', 'Errand result: blocked — Site policy blocked work.'],
        ['failed', 'ambiguous', 'Errand result: failed — Completion not verified.'],
      ];
      for (const [status, reason, expected] of cases) {
        const chatArea = new CardElement('main');
        const card = updatePageTaskProgress(
          chatArea,
          {
            runId: `errand-${status}`,
            status: 'complete',
            errand: true,
            taskComplete: status === 'done',
            actOutcome: { status, reason },
            outcome: {
              status: 'complete',
              waiting: null,
              taskComplete: status === 'done',
              unverified: false,
              notDelivered: false,
              verified: status === 'done',
              declined: false,
              completedSteps: status === 'done' ? 1 : 0,
              blockedSteps: 0,
              remainingSteps: 0,
            },
          },
          `errand-${status}`
        );
        const body = card.querySelector('.page-task-progress-outcome-body');
        const text = (body.children || []).map((child) => String(child.textContent || '')).join('');
        expect(text).toContain(expected);
      }
    });
  });

  it('shows completed and remaining planner work with blocked or skipped steps', () => {
    withCardDocument(() => {
      const chatArea = new CardElement('main');
      const card = updatePageTaskProgress(
        chatArea,
        {
          runId: 'run-plan',
          status: 'running',
          hasPlanner: true,
          steps: [
            { index: 0, label: 'Open form', status: 'completed' },
            { index: 1, label: 'Fill fields', status: 'completed' },
            { index: 2, label: 'Review summary', status: 'current' },
            { index: 3, label: 'Submit', status: 'pending' },
            { index: 4, label: 'Confirm receipt', status: 'blocked' },
          ],
        },
        'run-plan'
      );
      const summary = card.querySelector('.page-task-progress-work-summary');
      expect(summary.hidden).toBe(false);
      expect(summary.textContent).toContain('Completed 2/5: Open form; Fill fields');
      expect(summary.textContent).toContain('Remaining 2: Review summary; Submit');
      expect(summary.textContent).toContain('Blocked/skipped 1: Confirm receipt');

      updatePageTaskProgress(
        chatArea,
        { runId: 'run-plan', status: 'complete', hasPlanner: false, steps: [] },
        'run-plan'
      );
      expect(summary.hidden).toBe(true);
      expect(summary.textContent).toBe('');
    });
  });

  it('reuses progress and activity cards without rescanning the transcript', () => {
    const originalDocument = globalThis.document;
    globalThis.document = {
      createElement: (tag) => new CardElement(tag),
      createTextNode: (text) => ({ textContent: text, parentElement: null }),
    };
    const chatArea = new CardElement('main');
    try {
      const progress = { runId: 'run-cache', currentAction: 'page_get_state', sequence: 1 };
      updatePageTaskProgress(chatArea, progress);
      updatePageTaskProgress(chatArea, { ...progress, sequence: 2 });
      const activity = { runId: 'run-cache', action: 'page_click', state: 'complete', sequence: 1 };
      updatePageActionActivity(chatArea, activity);
      updatePageActionActivity(chatArea, { ...activity, sequence: 2 });

      expect(chatArea.querySelectorAllCalls).toBe(2);
      expect(chatArea.children).toHaveLength(2);
      expect(chatArea.children[0].dataset.pageTaskProgress).toBe('true');
      expect(chatArea.children[1].dataset.pageActionActivity).toBe('true');
    } finally {
      if (originalDocument === undefined) delete globalThis.document;
      else globalThis.document = originalDocument;
    }
  });

  function withCardDocument(run) {
    const originalDocument = globalThis.document;
    globalThis.document = {
      createElement: (tag) => new CardElement(tag),
      createTextNode: (text) => ({ textContent: text, parentElement: null }),
    };
    try {
      run();
    } finally {
      if (originalDocument === undefined) delete globalThis.document;
      else globalThis.document = originalDocument;
    }
  }

  it('shows Stop and Change task for a live progress event and calls each handler with the run id', () => {
    withCardDocument(() => {
      const chatArea = new CardElement('main');
      const onStop = vi.fn();
      const onChangeTask = vi.fn();
      const card = updatePageTaskProgress(
        chatArea,
        { runId: 'run-live', status: 'running', currentAction: 'page_click' },
        'run-live',
        { onStop, onChangeTask }
      );
      const controls = card.querySelector('.page-task-progress-controls');
      const stop = card.querySelector('.page-task-progress-stop');
      const changeTask = card.querySelector('.page-task-progress-change-task');
      expect(controls.hidden).toBe(false);
      expect(stop.textContent).toBe('Stop');
      expect(changeTask.textContent).toBe('Change task');
      expect(stop.disabled).toBe(false);
      expect(changeTask.disabled).toBe(false);

      stop.click();
      expect(onStop).toHaveBeenCalledWith('run-live');
      expect(stop.disabled).toBe(true);
      expect(changeTask.disabled).toBe(true);

      const nextStop = vi.fn();
      const nextChange = vi.fn();
      updatePageTaskProgress(
        chatArea,
        { runId: 'run-live', status: 'executing_tool', currentAction: 'page_click' },
        'run-live',
        { onStop: nextStop, onChangeTask: nextChange }
      );
      expect(card.querySelector('.page-task-progress-stop')).toBe(stop);
      expect(stop.disabled).toBe(false);
      expect(changeTask.disabled).toBe(false);
      changeTask.click();
      expect(nextChange).toHaveBeenCalledWith('run-live');
      expect(nextStop).not.toHaveBeenCalled();
      expect(stop.disabled).toBe(true);
      expect(changeTask.disabled).toBe(true);
    });
  });

  it('hides and disables progress controls for terminal status or missing handlers', () => {
    withCardDocument(() => {
      const chatArea = new CardElement('main');
      const handlers = { onStop: vi.fn(), onChangeTask: vi.fn() };
      const card = updatePageTaskProgress(
        chatArea,
        { runId: 'run-controls', status: 'running' },
        'run-controls',
        handlers
      );
      const controls = card.querySelector('.page-task-progress-controls');
      const stop = card.querySelector('.page-task-progress-stop');
      const changeTask = card.querySelector('.page-task-progress-change-task');
      expect(controls.hidden).toBe(false);

      updatePageTaskProgress(
        chatArea,
        { runId: 'run-controls', status: 'aborted' },
        'run-controls',
        handlers
      );
      expect(controls.hidden).toBe(true);
      expect(stop.disabled).toBe(true);
      expect(changeTask.disabled).toBe(true);

      const missingHandlers = updatePageTaskProgress(
        chatArea,
        { runId: 'run-no-handlers', status: 'running' },
        'run-no-handlers'
      );
      expect(missingHandlers.querySelector('.page-task-progress-controls').hidden).toBe(true);
      expect(missingHandlers.querySelector('.page-task-progress-stop').disabled).toBe(true);
      expect(missingHandlers.querySelector('.page-task-progress-change-task').disabled).toBe(true);

      const partial = updatePageTaskProgress(
        chatArea,
        { runId: 'run-partial', status: 'ready' },
        'run-partial',
        { onStop: vi.fn() }
      );
      expect(partial.querySelector('.page-task-progress-controls').hidden).toBe(false);
      expect(partial.querySelector('.page-task-progress-stop').disabled).toBe(false);
      expect(partial.querySelector('.page-task-progress-change-task').disabled).toBe(true);
    });
  });
});

describe('ChatPageAutomation plain-language delivery mapping', () => {
  it('maps each receipt disposition to plain language', () => {
    expect(formatPlainLanguageDisposition('delivered_verified')).toBe('Verified');
    expect(formatPlainLanguageDisposition('delivered_unverified')).toBe(
      'Performed - verification unavailable'
    );
    expect(formatPlainLanguageDisposition('not_delivered')).toBe('Not performed');
  });

  it('returns an empty string for unknown or missing dispositions', () => {
    expect(formatPlainLanguageDisposition(undefined)).toBe('');
    expect(formatPlainLanguageDisposition(null)).toBe('');
    expect(formatPlainLanguageDisposition('weird')).toBe('');
  });
});

describe('ChatPageAutomation clarification card', () => {
  class FakeElement {
    constructor(tag) {
      this.tag = tag;
      this.className = '';
      this.children = [];
      this.dataset = {};
      this.listeners = {};
      this.attributes = {};
      this.disabled = false;
      this.value = '';
      this.textContent = '';
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      nodes.forEach((node) => this.appendChild(node));
    }
    setAttribute(name, value) {
      this.attributes[name] = value;
    }
    addEventListener(name, handler) {
      this.listeners[name] = handler;
    }
    querySelectorAll() {
      return [];
    }
    querySelector(selector) {
      const cls = selector.replace('.', '');
      for (const child of this.children) {
        if (child.className === cls) return child;
        const nested = child.querySelector?.(selector);
        if (nested) return nested;
      }
      return null;
    }
    focus() {
      globalThis.document.activeElement = this;
    }
  }

  let sent;
  let response;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    response = { success: true };
    globalThis.document = { createElement: (tag) => new FakeElement(tag) };
    globalThis.chrome = {
      runtime: {
        sendMessage: async (message) => {
          sent.push(message);
          return response;
        },
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.document;
    delete globalThis.chrome;
  });

  const findSubmit = (card) => {
    const controls = card.children.find((child) => child.className.includes('controls'));
    return controls.children.find((child) => child.textContent === 'Send');
  };
  const findInput = (card) => {
    const controls = card.children.find((child) => child.className.includes('controls'));
    return controls.children.find((child) => child.tag === 'input');
  };

  it('hides persistent and run-wide trust choices on a host-marked sensitive site', () => {
    const chatArea = new FakeElement('div');
    chatArea.scrollHeight = 0;
    chatArea.scrollTop = 0;
    chatArea.clientHeight = 0;
    const card = renderPageActionConfirmation(
      chatArea,
      {
        confirmationId: 'sensitive-confirm',
        action: 'Click Save',
        siteOrigin: 'https://accounts.google.com',
        siteTrustAllowed: false,
      },
      vi.fn()
    );
    const controls = card.children.find((child) => child.className.includes('controls'));
    expect(
      controls.children.find((child) => child.textContent.includes('Always allow')).hidden
    ).toBe(true);
    expect(
      controls.children.find((child) => child.textContent.includes('Approve similar')).hidden
    ).toBe(true);
    expect(
      card.children.some((child) =>
        child.textContent.includes(
          'Saved site trust and run-wide approvals are unavailable on this sensitive site.'
        )
      )
    ).toBe(true);
  });

  it('focuses the approval card rather than approving by default', () => {
    const chatArea = new FakeElement('div');
    chatArea.scrollHeight = 0;
    chatArea.scrollTop = 0;
    chatArea.clientHeight = 0;
    const card = renderPageActionConfirmation(
      chatArea,
      { confirmationId: 'confirm-1', action: 'Click Save', summary: 'Click Save' },
      vi.fn()
    );
    expect(globalThis.document.activeElement).toBe(card);
    expect(card.tabIndex).toBe(-1);
    expect(card.attributes['aria-label']).toContain('Click Save');
  });

  const render = (resolveAuth) =>
    handlePageUserInputRequest(
      new FakeElement('div'),
      { type: 'page_user_input_request', requestId: 'input-1', question: 'Which one?' },
      'run-1',
      7,
      resolveAuth
    );

  it('sends the owner token resolved at click time', async () => {
    const card = render(async () => ({ ownerToken: 'fresh-token', sourceTabId: 7 }));
    findInput(card).value = 'first';
    await findSubmit(card).listeners.click();
    expect(sent[0]).toMatchObject({
      action: 'pageUserInputResponse',
      ownerToken: 'fresh-token',
      sourceTabId: 7,
      answer: 'first',
    });
    expect(card.dataset.decision).toBe('sent');
  });

  it('closes the card when the background reports the question expired', async () => {
    response = { success: false, expired: true, error: 'gone' };
    const card = render();
    await findSubmit(card).listeners.click();
    expect(card.dataset.decision).toBe('expired');
    expect(findSubmit(card).disabled).toBe(true);
    expect(card.querySelector('.page-action-inline-error').textContent).toBe('gone');
  });

  it('keeps the card retryable after a non-expiry failure', async () => {
    response = { success: false, error: 'boom' };
    const card = render();
    await findSubmit(card).listeners.click();
    expect(card.dataset.decision).toBeUndefined();
    expect(findSubmit(card).disabled).toBe(false);
  });

  it('expires on its own after the background wait window', () => {
    const card = render();
    vi.advanceTimersByTime(120_000);
    expect(card.dataset.decision).toBe('expired');
    expect(findInput(card).disabled).toBe(true);
  });
});
