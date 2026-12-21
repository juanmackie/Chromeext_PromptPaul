/**
 * @fileoverview Options UI credential masking, dirty tracking, and save feedback.
 * @module optionsUI.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MASKED_KEY_PLACEHOLDER,
  createDirtyTracker,
  initUnsavedGuard,
  applyCredentialMask,
  resolveCredentialValue,
  resolveProfileCredentialValue,
  runErrorAwareSave,
  renderSetupStatus,
  resolveTabForHash,
  initOptionsTabs,
} from '../src/options/OptionsUI.js';

function makeInput(value = '') {
  const listeners = {};
  return {
    value,
    placeholder: '',
    required: true,
    dataset: {},
    addEventListener(type, fn) {
      listeners[type] = fn;
    },
    removeEventListener(type, fn) {
      if (listeners[type] === fn) delete listeners[type];
    },
    fire(type) {
      if (listeners[type]) listeners[type]();
    },
  };
}

function makeButton() {
  return { classList: { add: vi.fn(), remove: vi.fn() }, offsetWidth: 0 };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('credential masking', () => {
  it('masks a stored key and requires a typed one only when unconfigured', () => {
    const masked = makeInput('secret-value');
    applyCredentialMask(masked, true);
    expect(masked).toMatchObject({
      value: '',
      required: false,
      placeholder: MASKED_KEY_PLACEHOLDER,
    });
    expect(masked.dataset.configured).toBe('true');

    const unconfigured = makeInput('anything');
    unconfigured.dataset.configured = 'true';
    applyCredentialMask(unconfigured, false, 'Paste key');
    expect(unconfigured).toMatchObject({ value: '', required: true, placeholder: 'Paste key' });
    expect(unconfigured.dataset.configured).toBeUndefined();
  });

  it('preserves a stored credential unless the user types a replacement', () => {
    expect(resolveCredentialValue('  sk-123  ', false, 'old')).toBe('sk-123');
    expect(resolveCredentialValue('', true, 'stored-key')).toBe('stored-key');
    expect(resolveCredentialValue('', false, 'stored-key')).toBe('');

    expect(resolveProfileCredentialValue('', false, 'stored-key')).toBe('stored-key');
    expect(resolveProfileCredentialValue('new-key', true, 'stored-key')).toBe('new-key');
    expect(resolveProfileCredentialValue('', false, '', 'pending-key')).toBe('pending-key');
  });
});

describe('dirty tracking and unsaved-changes guard', () => {
  it('tracks changes from a baseline and stops after detaching', () => {
    const field = makeInput('initial');
    const onChange = vi.fn();
    const tracker = createDirtyTracker([{ element: field }], { onChange });
    expect(tracker.isDirty()).toBe(false);

    const detach = tracker.attachEvents(field);
    field.value = 'changed';
    field.fire('input');
    expect(tracker.getDirtyCount()).toBe(1);
    expect(onChange).toHaveBeenCalledWith(true, expect.any(Array));

    tracker.markClean();
    expect(tracker.isDirty()).toBe(false);
    const callsAfterMarkClean = onChange.mock.calls.length;

    detach();
    field.value = 'after detach';
    field.fire('input');
    expect(onChange).toHaveBeenCalledTimes(callsAfterMarkClean);
    expect(createDirtyTracker([{ element: null }]).isDirty()).toBe(false);
  });

  it('requests a beforeunload prompt only for dirty state and sticky user activation', () => {
    function runBeforeUnload({ dirty = true, activation = { hasBeenActive: true } } = {}) {
      const listeners = new Map();
      vi.stubGlobal('window', {
        addEventListener: vi.fn((type, listener) => listeners.set(type, listener)),
        removeEventListener: vi.fn(),
      });
      vi.stubGlobal('document', {});
      vi.stubGlobal('navigator', activation ? { userActivation: activation } : {});

      const field = makeInput('initial');
      const tracker = createDirtyTracker([{ element: field }]);
      if (dirty) field.value = 'changed';
      const teardown = initUnsavedGuard(tracker, { confirmBeforeUnload: true });
      const event = { preventDefault: vi.fn(), returnValue: undefined };
      const result = listeners.get('beforeunload')(event);
      teardown();
      return { event, result };
    }

    const willing = runBeforeUnload();
    expect(willing.event.preventDefault).toHaveBeenCalledOnce();
    expect(willing.event.returnValue).toBe('');
    expect(willing.result).toBe('');

    expect(runBeforeUnload({ activation: { hasBeenActive: false } }).result).toBeUndefined();
    expect(runBeforeUnload({ dirty: false }).result).toBeUndefined();
    // Without the user-activation API the prompt is preserved.
    expect(runBeforeUnload({ activation: null }).result).toBe('');
  });
});

describe('save feedback', () => {
  it('marks the save clean and reports success', async () => {
    const button = makeButton();
    const notify = vi.fn();
    const markClean = vi.fn();
    const onSuccess = vi.fn();
    const write = vi.fn().mockResolvedValue();

    await runErrorAwareSave({
      button,
      write,
      successMessage: 'Saved.',
      errorLabel: 'Failed',
      notify,
      onSuccess,
      markClean,
    })();

    expect(write).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith('Saved.', false, true);
    expect(button.classList.add).toHaveBeenCalledWith('is-success');
    expect(markClean).toHaveBeenCalledTimes(1);
  });

  it('surfaces a write error without marking the form clean', async () => {
    const button = makeButton();
    const notify = vi.fn();
    const markClean = vi.fn();

    await runErrorAwareSave({
      button,
      write: vi.fn().mockRejectedValue(new Error('boom')),
      successMessage: 'Saved.',
      errorLabel: 'Failed',
      notify,
      markClean,
    })();

    expect(notify).toHaveBeenCalledWith('Failed: boom', true, true);
    expect(button.classList.add).toHaveBeenCalledWith('is-error');
    expect(markClean).not.toHaveBeenCalled();
  });
});

describe('connection status rendering', () => {
  const makeTextEl = () => ({ textContent: '' });
  const makeIconEl = () => ({ textContent: '', classList: { toggle: vi.fn() } });

  it('renders connected and configured states without over-claiming', () => {
    const text = makeTextEl();
    const icon = makeIconEl();
    renderSetupStatus(text, icon, {
      connected: true,
      model: 'gpt-4',
      endpointHost: 'api.example.com',
    });
    expect(text.textContent).toContain('Connected');
    expect(text.textContent).toContain('gpt-4');
    expect(icon.classList.toggle).toHaveBeenCalledWith('is-connected', true);

    const configuredText = makeTextEl();
    const configuredIcon = makeIconEl();
    renderSetupStatus(configuredText, configuredIcon, { configured: true, provider: 'hermes' });
    expect(configuredText.textContent).toContain('Configured');
    expect(configuredText.textContent).not.toContain('Connected');
    expect(configuredText.textContent).toContain('check');

    const emptyText = makeTextEl();
    renderSetupStatus(emptyText, null, { configured: false });
    expect(emptyText.textContent).toContain('Not configured');
  });

  it('offers a retry action for a failed check and hides it when connected', () => {
    const text = makeTextEl();
    const action = { textContent: '', classList: { add: vi.fn(), remove: vi.fn() }, onclick: null };
    const onRetry = vi.fn();
    renderSetupStatus(
      text,
      makeIconEl(),
      {
        configured: true,
        error: 'gateway offline',
        provider: 'hermes',
        onRetry,
        retryLabel: 'Retry',
      },
      action
    );
    expect(text.textContent).toContain('failed');
    expect(action.classList.remove).toHaveBeenCalledWith('d-none');
    action.onclick();
    expect(onRetry).toHaveBeenCalled();

    const hiddenAction = {
      textContent: '',
      classList: { add: vi.fn(), remove: vi.fn() },
      onclick: null,
    };
    renderSetupStatus(makeTextEl(), null, { connected: true, provider: 'api' }, hiddenAction);
    expect(hiddenAction.classList.add).toHaveBeenCalledWith('d-none');
  });
});

function makeFakeElement({ id, attributes = {}, children = [] }) {
  const attrs = { ...attributes };
  const listeners = new Map();
  const element = {
    id,
    hidden: false,
    focused: false,
    scrollCalls: [],
    children,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    setAttribute: (name, value) => {
      attrs[name] = String(value);
    },
    addEventListener: (type, listener) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    removeEventListener: (type, listener) => {
      listeners.set(
        type,
        (listeners.get(type) || []).filter((item) => item !== listener)
      );
    },
    dispatch: (type, event = {}) => {
      for (const listener of [...(listeners.get(type) || [])]) {
        listener({ type, preventDefault: vi.fn(), ...event });
      }
    },
    focus: () => {
      element.focused = true;
    },
    contains: (target) => {
      if (target === element) return true;
      return children.some(
        (child) =>
          child === target || (typeof child.contains === 'function' && child.contains(target))
      );
    },
    scrollIntoView: (options) => {
      element.scrollCalls.push(options);
    },
  };
  return element;
}

function makeTabsFixture(hash = '') {
  const sections = {
    connectionSection: makeFakeElement({ id: 'connection' }),
    endpoint: makeFakeElement({ id: 'llmEndpoint' }),
    skillsCollapse: makeFakeElement({ id: 'skillsCollapse' }),
    toolsTable: makeFakeElement({ id: 'toolsTable' }),
    privacyStatus: makeFakeElement({ id: 'privacySaveStatus' }),
  };
  const tabs = [
    makeFakeElement({
      id: 'tab-connection',
      attributes: { 'aria-controls': 'panel-connection', 'aria-selected': 'true', tabindex: '0' },
    }),
    makeFakeElement({
      id: 'tab-act',
      attributes: { 'aria-controls': 'panel-act', 'aria-selected': 'false', tabindex: '-1' },
    }),
    makeFakeElement({
      id: 'tab-prompts',
      attributes: { 'aria-controls': 'panel-prompts', 'aria-selected': 'false', tabindex: '-1' },
    }),
    makeFakeElement({
      id: 'tab-data',
      attributes: { 'aria-controls': 'panel-data', 'aria-selected': 'false', tabindex: '-1' },
    }),
  ];
  const panels = [
    makeFakeElement({
      id: 'panel-connection',
      children: [sections.connectionSection, sections.endpoint],
    }),
    makeFakeElement({ id: 'panel-act', children: [] }),
    makeFakeElement({
      id: 'panel-prompts',
      children: [sections.skillsCollapse, sections.toolsTable],
    }),
    makeFakeElement({ id: 'panel-data', children: [sections.privacyStatus] }),
  ];
  const byId = new Map(
    [...tabs, ...panels, ...Object.values(sections)].map((element) => [element.id, element])
  );
  const fakeDocument = {
    querySelectorAll: (selector) => {
      if (selector === '[role="tab"]') return tabs;
      if (selector === '[role="tabpanel"]') return panels;
      return [];
    },
    getElementById: (id) => byId.get(id) || null,
  };
  const windowListeners = new Map();
  const fakeWindow = {
    location: { hash },
    addEventListener: (type, listener) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(listener);
    },
    removeEventListener: (type, listener) => {
      windowListeners.set(
        type,
        (windowListeners.get(type) || []).filter((item) => item !== listener)
      );
    },
    setHash: (nextHash) => {
      fakeWindow.location.hash = nextHash;
      for (const listener of [...(windowListeners.get('hashchange') || [])]) {
        listener({ type: 'hashchange' });
      }
    },
  };
  return {
    tabs,
    panels,
    sections,
    document: fakeDocument,
    window: fakeWindow,
  };
}

describe('options tabs', () => {
  it('switches panels on click and keeps ARIA state in sync', () => {
    const fixture = makeTabsFixture();
    const controller = initOptionsTabs(fixture);

    expect(controller.getActiveTab()).toBe(fixture.tabs[0]);
    expect(fixture.tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(fixture.tabs[0].getAttribute('tabindex')).toBe('0');
    expect(fixture.tabs[1].getAttribute('aria-selected')).toBe('false');
    expect(fixture.tabs[1].getAttribute('tabindex')).toBe('-1');
    expect(fixture.panels.map((panel) => panel.hidden)).toEqual([false, true, true, true]);

    fixture.tabs[2].dispatch('click');
    expect(controller.getActiveTab()).toBe(fixture.tabs[2]);
    expect(fixture.tabs[2].getAttribute('aria-selected')).toBe('true');
    expect(fixture.tabs[2].getAttribute('tabindex')).toBe('0');
    expect(fixture.tabs[0].getAttribute('aria-selected')).toBe('false');
    expect(fixture.tabs[0].getAttribute('tabindex')).toBe('-1');
    expect(fixture.panels.map((panel) => panel.hidden)).toEqual([true, true, false, true]);
    controller.destroy();
  });

  it('moves between tabs with ArrowLeft, ArrowRight, Home and End', () => {
    const fixture = makeTabsFixture();
    const controller = initOptionsTabs(fixture);

    const right = { key: 'ArrowRight', preventDefault: vi.fn() };
    fixture.tabs[0].dispatch('keydown', right);
    expect(right.preventDefault).toHaveBeenCalledOnce();
    expect(controller.getActiveTab()).toBe(fixture.tabs[1]);
    expect(fixture.tabs[1].focused).toBe(true);

    fixture.tabs[1].dispatch('keydown', { key: 'End' });
    expect(controller.getActiveTab()).toBe(fixture.tabs[3]);

    fixture.tabs[3].dispatch('keydown', { key: 'ArrowRight' });
    expect(controller.getActiveTab()).toBe(fixture.tabs[0]);

    fixture.tabs[0].dispatch('keydown', { key: 'ArrowLeft' });
    expect(controller.getActiveTab()).toBe(fixture.tabs[3]);

    fixture.tabs[3].dispatch('keydown', { key: 'Home' });
    expect(controller.getActiveTab()).toBe(fixture.tabs[0]);

    const ignored = { key: 'KeyA', preventDefault: vi.fn() };
    fixture.tabs[0].dispatch('keydown', ignored);
    expect(ignored.preventDefault).not.toHaveBeenCalled();
    expect(controller.getActiveTab()).toBe(fixture.tabs[0]);
    controller.destroy();
  });

  it('deep-links #connection and nested section hashes to the owning tab', () => {
    const fixture = makeTabsFixture('#connection');
    const controller = initOptionsTabs(fixture);

    expect(controller.getActiveTab()).toBe(fixture.tabs[0]);
    expect(fixture.panels.map((panel) => panel.hidden)).toEqual([false, true, true, true]);
    expect(fixture.sections.connectionSection.scrollCalls).toEqual([
      { behavior: 'auto', block: 'start' },
    ]);

    fixture.window.setHash('#skillsCollapse');
    expect(controller.getActiveTab()).toBe(fixture.tabs[2]);
    expect(fixture.panels.map((panel) => panel.hidden)).toEqual([true, true, false, true]);
    expect(fixture.sections.skillsCollapse.scrollCalls).toEqual([
      { behavior: 'smooth', block: 'start' },
    ]);

    fixture.window.setHash('#privacySaveStatus');
    expect(controller.getActiveTab()).toBe(fixture.tabs[3]);
    expect(fixture.sections.privacyStatus.scrollCalls).toHaveLength(1);

    fixture.window.setHash('#panel-act');
    expect(controller.getActiveTab()).toBe(fixture.tabs[1]);
    expect(fixture.panels.map((panel) => panel.hidden)).toEqual([true, false, true, true]);
    expect(fixture.sections.privacyStatus.scrollCalls).toHaveLength(1);

    fixture.window.setHash('#missing');
    expect(controller.getActiveTab()).toBe(fixture.tabs[1]);
    controller.destroy();
  });

  it('resolves tab ids, panel ids and unknown hashes', () => {
    const fixture = makeTabsFixture();
    const lookup = (id) =>
      [...fixture.tabs, ...fixture.panels, ...Object.values(fixture.sections)].find(
        (element) => element.id === id
      ) || null;
    const options = { tabs: fixture.tabs, panels: fixture.panels, getElementById: lookup };

    expect(resolveTabForHash('', options)).toBeNull();
    expect(resolveTabForHash('#tab-data', options)).toBe(fixture.tabs[3]);
    expect(resolveTabForHash('#panel-prompts', options)).toBe(fixture.tabs[2]);
    expect(resolveTabForHash('#toolsTable', options)).toBe(fixture.tabs[2]);
    expect(resolveTabForHash('#missing', options)).toBeNull();
  });
});
