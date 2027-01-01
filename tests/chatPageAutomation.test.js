import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { FakeElement as DomElement } from './helpers/fakeDom.js';
function installStorage() {
  const sessionState = {};
  const localState = {};
  const requestedStorage = [];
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
  return { sessionState, localState, requestedStorage };
}
describe('ChatPageAutomation Act permission', () => {
  let sessionState;
  let localState;
  let requestedStorage;
  beforeEach(() => {
    ({ sessionState, localState, requestedStorage } = installStorage());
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
    for (const expected of [true, true]) expect(await isPageActionsEnabled()).toBe(expected);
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
      setAttribute: (name, value) => (attributes[name] = value),
      getAttribute: (name) => attributes[name],
      addEventListener: () => {},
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
  class CardElement extends DomElement {
    constructor(tag) {
      CardElement.createdCount += 1;
      super(tag);
      this.className = '';
      this.dataset = {};
      this.style = {};
      this.parentElement = null;
      this.scrollHeight = 0;
      this.scrollTop = 0;
      this.clientHeight = 0;
      this.querySelectorAllCalls = 0;
      this.appendChildCalls = 0;
      this.removeChildCalls = 0;
      this.listeners = {};
    }
    get textContent() {
      return this._textContent || '';
    }
    set textContent(value) {
      this._textContent = String(value);
      if (Array.isArray(this.children) && this.children.length > 0) {
        for (const child of this.children) child.parentElement = null;
        this.children = [];
      }
    }
    appendChild(child) {
      this.appendChildCalls += 1;
      child.parent = this;
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      this.removeChildCalls += 1;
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
      if (selector.includes(' ')) {
        let current = this;
        for (const part of selector.split(' ')) {
          current = current.querySelector(part);
          if (!current) return null;
        }
        return current;
      }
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
    async click() {
      for (const handler of this.listeners.click || []) await handler();
    }
    get childElementCount() {
      return this.children.length;
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
  }
  CardElement.createdCount = 0;
  function withCardDocument(run) {
    CardElement.createdCount = 0;
    const originalDocument = globalThis.document;
    const restore = () => {
      if (originalDocument === undefined) delete globalThis.document;
      else globalThis.document = originalDocument;
    };
    globalThis.document = {
      createElement: (tag) => new CardElement(tag),
      createTextNode: (text) => ({ textContent: text, parentElement: null }),
    };
    let result;
    try {
      result = run();
    } catch (error) {
      restore();
      throw error;
    }
    if (result && typeof result.then === 'function') return result.finally(restore);
    restore();
    return result;
  }
  const outcomeText = (card) =>
    (card.querySelector('.page-task-progress-outcome-body').children || [])
      .map((child) => String(child.textContent || ''))
      .join('');
  const outcomeFor = (status) => ({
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
  });
  const expectControls = (card, hidden, stopDisabled, changeDisabled) => {
    expect(card.querySelector('.page-task-progress-controls').hidden).toBe(hidden);
    expect(card.querySelector('.page-task-progress-stop').disabled).toBe(stopDisabled);
    expect(card.querySelector('.page-task-progress-change-task').disabled).toBe(changeDisabled);
  };
  it('renders a clear bounded errand result summary for done, blocked, and failed outcomes', () => {
    withCardDocument(() => {
      for (const [status, reason, expected] of [
        ['done', null, 'Errand result: done.'],
        ['blocked', 'site_blocked', 'Errand result: blocked — Site policy blocked work.'],
        ['failed', 'ambiguous', 'Errand result: failed — Completion not verified.'],
      ]) {
        const card = updatePageTaskProgress(
          new CardElement('main'),
          {
            runId: `errand-${status}`,
            status: 'complete',
            errand: true,
            taskComplete: status === 'done',
            actOutcome: { status, reason },
            outcome: outcomeFor(status),
          },
          `errand-${status}`
        );
        expect(outcomeText(card)).toContain(expected);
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
    withCardDocument(() => {
      const chatArea = new CardElement('main');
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
    });
  });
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
      expect(card.querySelector('.page-task-progress-controls').hidden).toBe(false);
      updatePageTaskProgress(
        chatArea,
        { runId: 'run-controls', status: 'aborted' },
        'run-controls',
        handlers
      );
      expectControls(card, true, true, true);
      const missingHandlers = updatePageTaskProgress(
        chatArea,
        { runId: 'run-no-handlers', status: 'running' },
        'run-no-handlers'
      );
      expectControls(missingHandlers, true, true, true);
      const partial = updatePageTaskProgress(
        chatArea,
        { runId: 'run-partial', status: 'ready' },
        'run-partial',
        { onStop: vi.fn() }
      );
      expectControls(partial, false, false, true);
    });
  });
  it('reuses planner step nodes and updates labels, statuses, and order in place', () => {
    withCardDocument(() => {
      const chatArea = new CardElement('main');
      const progress = (steps) =>
        updatePageTaskProgress(
          chatArea,
          { runId: 'run-steps', status: 'running', hasPlanner: true, steps, sequence: 1 },
          'run-steps'
        );
      const card = progress([
        { label: 'Open form', status: 'pending' },
        { label: 'Fill fields', status: 'current' },
        { label: 'Submit', status: 'pending' },
      ]);
      const stepsEl = card.querySelector('.page-task-progress-steps');
      const initial = [...stepsEl.children];
      expect(initial.map((li) => li.textContent)).toEqual([
        '○ Open form',
        '● Fill fields',
        '○ Submit',
      ]);
      expect(initial.map((li) => li.dataset.stepStatus)).toEqual(['pending', 'current', 'pending']);
      stepsEl.appendChildCalls = 0;
      stepsEl.removeChildCalls = 0;
      progress([
        { label: 'Open form', status: 'completed' },
        { label: 'Fill fields now', status: 'completed' },
        { label: 'Submit', status: 'current' },
      ]);
      expect(stepsEl.children).toEqual(initial);
      expect(initial.map((li) => li.textContent)).toEqual([
        '✓ Open form',
        '✓ Fill fields now',
        '● Submit',
      ]);
      expect(initial.map((li) => li.dataset.stepStatus)).toEqual([
        'completed',
        'completed',
        'current',
      ]);
      expect(stepsEl.appendChildCalls).toBe(0);
      expect(stepsEl.removeChildCalls).toBe(0);
      progress([
        { label: 'Open form', status: 'completed' },
        { label: 'Fill fields now', status: 'completed' },
        { label: 'Submit', status: 'current' },
        { label: 'Confirm receipt', status: 'pending' },
      ]);
      expect(stepsEl.children.slice(0, 3)).toEqual(initial);
      expect(stepsEl.children[3].textContent).toBe('○ Confirm receipt');
      progress([
        { label: 'Open form', status: 'completed' },
        { label: 'Fill fields now', status: 'completed' },
      ]);
      expect(stepsEl.children).toEqual(initial.slice(0, 2));
      progress(
        Array.from({ length: 14 }, (_, index) => ({ label: `Step ${index}`, status: 'pending' }))
      );
      expect(stepsEl.children).toHaveLength(12);
      expect(stepsEl.children[11].textContent).toBe('○ Step 11');
      updatePageTaskProgress(
        chatArea,
        { runId: 'run-steps', status: 'complete', hasPlanner: false, steps: [], sequence: 2 },
        'run-steps'
      );
      expect(stepsEl.hidden).toBe(true);
      expect(stepsEl.children).toHaveLength(0);
    });
  });
  it('updates the outcome block in place and dedupes the Continue task button', async () => {
    await withCardDocument(async () => {
      const chatArea = new CardElement('main');
      const onResumeMission = vi.fn(async () => {});
      const handlers = { onStop: vi.fn(), onChangeTask: vi.fn(), onResumeMission };
      const event = {
        runId: 'run-outcome',
        status: 'running',
        sequence: 1,
        outcome: {
          status: 'running',
          taskComplete: false,
          hasMission: true,
          declined: false,
          completedSteps: 2,
          blockedSteps: 0,
          remainingSteps: 9,
          unverified: false,
          notDelivered: false,
          verified: true,
        },
      };
      const card = updatePageTaskProgress(chatArea, event, 'run-outcome', handlers);
      const outcome = card.querySelector('.page-task-progress-outcome');
      const body = card.querySelector('.page-task-progress-outcome-body');
      const declined = card.querySelector('.page-task-progress-outcome-declined');
      const continueButton = outcome.children.find(
        (child) => child.textContent === 'Continue task'
      );
      expect(outcome.children).toHaveLength(3);
      expect(continueButton).toBeTruthy();
      expect(declined.hidden).toBe(true);
      expect(outcomeText(card)).toContain('Verified work: 3 steps confirmed.');
      expect(outcomeText(card)).toContain('Unresolved: unfinished-steps.');
      expect(outcomeText(card)).toContain('Next: The task is still running.');
      const created = CardElement.createdCount;
      outcome.appendChildCalls = 0;
      outcome.removeChildCalls = 0;
      updatePageTaskProgress(
        chatArea,
        { ...event, title: 'Second update' },
        'run-outcome',
        handlers
      );
      expect(card.querySelector('.page-task-progress-outcome-body')).toBe(body);
      expect(card.querySelector('.page-task-progress-outcome-declined')).toBe(declined);
      expect(outcome.children.find((child) => child.textContent === 'Continue task')).toBe(
        continueButton
      );
      expect(CardElement.createdCount).toBe(created);
      expect(outcome.appendChildCalls).toBe(0);
      expect(outcome.removeChildCalls).toBe(0);
      await continueButton.click();
      expect(onResumeMission).toHaveBeenCalledWith('run-outcome');
      expect(continueButton.disabled).toBe(true);
      updatePageTaskProgress(
        chatArea,
        {
          ...event,
          status: 'complete',
          sequence: 2,
          outcome: {
            ...event.outcome,
            status: 'complete',
            taskComplete: true,
            declined: true,
            remainingSteps: 0,
          },
        },
        'run-outcome',
        handlers
      );
      expect(card.querySelector('.page-task-progress-outcome-body')).toBe(body);
      expect(card.querySelector('.page-task-progress-outcome-declined')).toBe(declined);
      expect(outcomeText(card)).toContain('Unresolved: none.');
      expect(outcomeText(card)).toContain('No recovery is needed');
      expect(declined.hidden).toBe(false);
      expect(declined.textContent).toContain('Declined: the user denied');
      expect(outcome.children.find((child) => child.textContent === 'Continue task')).toBe(
        continueButton
      );
      const nextResume = vi.fn(async () => {});
      const nextHandlers = { ...handlers, onResumeMission: nextResume };
      updatePageTaskProgress(
        chatArea,
        {
          ...event,
          status: 'complete',
          sequence: 3,
          outcome: { ...event.outcome, status: 'complete', taskComplete: true, remainingSteps: 0 },
        },
        'run-outcome',
        nextHandlers
      );
      const rebuiltButton = outcome.children.find((child) => child.textContent === 'Continue task');
      expect(rebuiltButton).not.toBe(continueButton);
      expect(rebuiltButton.disabled).toBe(false);
      await rebuiltButton.click();
      expect(nextResume).toHaveBeenCalledWith('run-outcome');
      expect(rebuiltButton.disabled).toBe(true);
      const runIdResume = vi.fn(async () => {});
      updatePageTaskProgress(
        chatArea,
        {
          ...event,
          runId: 'run-outcome-next',
          status: 'complete',
          sequence: 4,
          outcome: { ...event.outcome, status: 'complete', taskComplete: true, remainingSteps: 0 },
        },
        'run-outcome',
        { ...handlers, onResumeMission: runIdResume }
      );
      const runIdButton = outcome.children.find((child) => child.textContent === 'Continue task');
      await runIdButton.click();
      expect(runIdResume).toHaveBeenCalledWith('run-outcome-next');
      updatePageTaskProgress(
        chatArea,
        {
          ...event,
          runId: 'run-outcome-next',
          sequence: 5,
          outcome: { ...event.outcome, hasMission: false },
        },
        'run-outcome',
        { ...handlers, onResumeMission: runIdResume }
      );
      expect(outcome.children.some((child) => child.textContent === 'Continue task')).toBe(false);
      expect(outcome.children).toHaveLength(2);
      updatePageTaskProgress(
        chatArea,
        {
          ...event,
          runId: 'run-outcome-next',
          status: 'complete',
          sequence: 6,
          outcome: { ...event.outcome, status: 'complete', taskComplete: true, remainingSteps: 0 },
        },
        'run-outcome',
        { onStop: handlers.onStop, onChangeTask: handlers.onChangeTask }
      );
      expect(outcome.children.some((child) => child.textContent === 'Continue task')).toBe(false);
    });
  });
  it('keeps Continue task retryable when resuming the mission rejects', async () => {
    await withCardDocument(async () => {
      const chatArea = new CardElement('main');
      const onResumeMission = vi.fn(async () => {
        throw new Error('resume failed');
      });
      const card = updatePageTaskProgress(
        chatArea,
        {
          runId: 'run-retry',
          status: 'complete',
          taskComplete: true,
          outcome: {
            status: 'complete',
            taskComplete: true,
            hasMission: true,
            declined: false,
            completedSteps: 1,
            blockedSteps: 0,
            remainingSteps: 0,
            unverified: false,
            notDelivered: false,
            verified: true,
          },
        },
        'run-retry',
        { onResumeMission }
      );
      const button = card
        .querySelector('.page-task-progress-outcome')
        .children.find((child) => child.textContent === 'Continue task');
      await button.click();
      expect(onResumeMission).toHaveBeenCalledWith('run-retry');
      expect(button.disabled).toBe(false);
    });
  });
  it('avoids redundant DOM writes and scrolling for an unchanged progress event', () => {
    withCardDocument(() => {
      const chatArea = new CardElement('main');
      let height = 100;
      let top = 10;
      let client = 80;
      let layoutReads = 0;
      let scrollWrites = 0;
      Object.defineProperties(chatArea, {
        scrollHeight: {
          configurable: true,
          get: () => {
            layoutReads += 1;
            return height;
          },
        },
        clientHeight: {
          configurable: true,
          get: () => {
            layoutReads += 1;
            return client;
          },
        },
        scrollTop: {
          configurable: true,
          get: () => top,
          set: (value) => {
            scrollWrites += 1;
            top = value;
          },
        },
      });
      const handlers = {
        onStop: () => {},
        onChangeTask: () => {},
        onResumeMission: async () => {},
      };
      const event = {
        runId: 'run-stable',
        status: 'running',
        hasPlanner: true,
        steps: [
          { label: 'Open form', status: 'completed' },
          { label: 'Fill fields', status: 'current' },
        ],
        currentAction: 'page_click',
        title: 'Opening form',
        target: { label: 'Example page' },
        receipt: { disposition: 'delivered_verified', actionName: 'page_click' },
        sequence: 1,
        outcome: {
          status: 'running',
          taskComplete: false,
          hasMission: true,
          declined: false,
          completedSteps: 1,
          blockedSteps: 0,
          remainingSteps: 1,
          unverified: false,
          notDelivered: false,
          verified: true,
        },
      };
      const card = updatePageTaskProgress(chatArea, event, 'run-stable', handlers);
      expect(card.querySelector('.page-task-progress-status').textContent).toBe(
        'Current: Opening form · On: Example page'
      );
      expect(card.querySelector('.page-task-progress-receipt').textContent).toBe(
        'Last action (click): Verified'
      );
      expect(card.querySelector('.page-task-progress-waiting').hidden).toBe(true);
      expect(card.querySelector('.page-task-progress-waiting').textContent).toBe('');
      expect(top).toBe(100);
      expect(scrollWrites).toBe(1);
      const steps = card.querySelector('.page-task-progress-steps');
      const outcome = card.querySelector('.page-task-progress-outcome');
      const historyList = card.querySelector(
        '.page-task-progress-history .page-action-activity-list'
      );
      const created = CardElement.createdCount;
      layoutReads = 0;
      scrollWrites = 0;
      for (const node of [card, steps, outcome, historyList]) {
        node.appendChildCalls = 0;
        node.removeChildCalls = 0;
      }
      updatePageTaskProgress(chatArea, { ...event }, 'run-stable', handlers);
      expect(CardElement.createdCount).toBe(created);
      expect(layoutReads).toBe(0);
      expect(scrollWrites).toBe(0);
      expect(card.appendChildCalls).toBe(0);
      expect(steps.appendChildCalls).toBe(0);
      expect(steps.removeChildCalls).toBe(0);
      expect(outcome.appendChildCalls).toBe(0);
      expect(outcome.removeChildCalls).toBe(0);
      expect(historyList.appendChildCalls).toBe(0);
      expect(historyList.removeChildCalls).toBe(0);
      layoutReads = 0;
      scrollWrites = 0;
      top = 10;
      updatePageTaskProgress(
        chatArea,
        { ...event, title: 'Opening form again', waiting: 'approval' },
        'run-stable',
        handlers
      );
      expect(card.querySelector('.page-task-progress-status').textContent).toBe(
        'Current: Opening form again · On: Example page'
      );
      expect(card.querySelector('.page-task-progress-waiting').textContent).toBe(
        '⏳ Approval needed'
      );
      expect(card.querySelector('.page-task-progress-waiting').hidden).toBe(false);
      expect(layoutReads).toBeGreaterThan(0);
      expect(scrollWrites).toBe(1);
      height = 200;
      top = 0;
      layoutReads = 0;
      scrollWrites = 0;
      updatePageTaskProgress(
        chatArea,
        { ...event, title: 'Opening form far away' },
        'run-stable',
        handlers
      );
      expect(layoutReads).toBeGreaterThan(0);
      expect(scrollWrites).toBe(0);
    });
  });
  it('reuses the last history item for a repeated key and bounds history to 12', () => {
    withCardDocument(() => {
      const chatArea = new CardElement('main');
      const event = (sequence, currentAction = 'page_click') => ({
        runId: 'run-history',
        status: 'running',
        currentAction,
        sequence,
      });
      const card = updatePageTaskProgress(chatArea, event(1), 'run-history');
      const historyList = card.querySelector(
        '.page-task-progress-history .page-action-activity-list'
      );
      const firstItem = historyList.children[0];
      expect(firstItem.textContent).toBe('click');
      expect(firstItem.dataset.activityKey).toBe('task-progress:1');
      updatePageTaskProgress(chatArea, event(1), 'run-history');
      expect(historyList.children).toEqual([firstItem]);
      expect(historyList.appendChildCalls).toBe(1);
      updatePageTaskProgress(chatArea, event(1, 'page_type'), 'run-history');
      expect(historyList.children).toEqual([firstItem]);
      expect(firstItem.textContent).toBe('type');
      for (let sequence = 2; sequence <= 14; sequence += 1)
        updatePageTaskProgress(chatArea, event(sequence, `page_action_${sequence}`), 'run-history');
      expect(historyList.children).toHaveLength(12);
      expect(historyList.children[0].dataset.activityKey).toBe('task-progress:3');
      expect(historyList.children[11].dataset.activityKey).toBe('task-progress:14');
    });
  });
  it('recreates and reuses progress cards when a card is removed or the run id changes', () => {
    withCardDocument(() => {
      const chatArea = new CardElement('main');
      const event = { runId: 'run-card', currentAction: 'page_click', sequence: 1 };
      const first = updatePageTaskProgress(chatArea, event);
      expect(first.querySelector('.page-task-progress-outcome').hidden).toBe(true);
      chatArea.removeChild(first);
      const recreated = updatePageTaskProgress(chatArea, event);
      expect(recreated).not.toBe(first);
      expect(chatArea.children).toEqual([recreated]);
      expect(updatePageTaskProgress(chatArea, { ...event, sequence: 2 })).toBe(recreated);
      const other = updatePageTaskProgress(chatArea, {
        runId: 'run-other',
        currentAction: 'page_click',
        sequence: 1,
      });
      expect(other).not.toBe(recreated);
      expect(chatArea.children).toEqual([recreated, other]);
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
  class QuestionElement {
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
    globalThis.document = { createElement: (tag) => new QuestionElement(tag) };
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
  const findSubmit = (card) =>
    card.children
      .find((child) => child.className.includes('controls'))
      .children.find((child) => child.textContent === 'Send');
  const findInput = (card) =>
    card.children
      .find((child) => child.className.includes('controls'))
      .children.find((child) => child.tag === 'input');
  const renderConfirmation = (request) => {
    const chatArea = new QuestionElement('div');
    chatArea.scrollHeight = 0;
    chatArea.scrollTop = 0;
    chatArea.clientHeight = 0;
    return renderPageActionConfirmation(chatArea, request, vi.fn());
  };
  it('hides persistent and run-wide trust choices on a host-marked sensitive site', () => {
    const card = renderConfirmation({
      confirmationId: 'sensitive-confirm',
      action: 'Click Save',
      siteOrigin: 'https://accounts.google.com',
      siteTrustAllowed: false,
    });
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
    const card = renderConfirmation({
      confirmationId: 'confirm-1',
      action: 'Click Save',
      summary: 'Click Save',
    });
    expect(globalThis.document.activeElement).toBe(card);
    expect(card.tabIndex).toBe(-1);
    expect(card.attributes['aria-label']).toContain('Click Save');
  });
  const render = (resolveAuth) =>
    handlePageUserInputRequest(
      new QuestionElement('div'),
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
