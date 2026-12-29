import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MASKED_KEY_PLACEHOLDER,
  createDirtyTracker,
  initUnsavedGuard,
  applyCredentialMask,
  resolveCredentialValue,
  wirePasswordToggle,
  runErrorAwareSave,
  renderSetupStatus,
  resolveTabForHash,
  initOptionsTabs,
} from '../src/options/OptionsUI.js';
import { same } from './helpers/assertions.js';
const eq = (actual, expected) => expect(actual).toBe(expected);
const matches = (actual, expected) => expect(actual).toMatchObject(expected);
const makeInput = (value = '') => {
  const listeners = {};
  return {
    value,
    placeholder: '',
    required: true,
    dataset: {},
    addEventListener: (type, fn) => (listeners[type] = fn),
    removeEventListener: (type, fn) => listeners[type] === fn && delete listeners[type],
    fire: (type) => listeners[type]?.(),
  };
};
const makeButton = () => ({ classList: { add: vi.fn(), remove: vi.fn() }, offsetWidth: 0 });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('masks a stored key and requires a typed one only when unconfigured', () => {
  const masked = makeInput('secret-value');
  applyCredentialMask(masked, true);
  matches(masked, { value: '', required: false, placeholder: MASKED_KEY_PLACEHOLDER });
  eq(masked.dataset.configured, 'true');
  const unconfigured = makeInput('anything');
  unconfigured.dataset.configured = 'true';
  unconfigured.dataset.originalPlaceholder = 'Stale placeholder';
  applyCredentialMask(unconfigured, false, 'Paste key');
  matches(unconfigured, { value: '', required: true, placeholder: 'Paste key' });
  eq(unconfigured.dataset.configured, undefined);
});
it('toggles password input visibility and icon text', () => {
  const input = { type: 'password' };
  const icon = { textContent: 'visibility' };
  let handler = null;
  const toggle = {
    addEventListener: (type, fn) => {
      if (type === 'click') handler = fn;
    },
    querySelector: () => icon,
  };
  wirePasswordToggle(toggle, input);
  handler();
  expect([input.type, icon.textContent]).toEqual(['text', 'visibility_off']);
  handler();
  expect([input.type, icon.textContent]).toEqual(['password', 'visibility']);
});
it('preserves a stored credential unless the user types a replacement', () => {
  expect([
    resolveCredentialValue('  sk-123  ', false, 'old'),
    resolveCredentialValue('', true, 'stored-key'),
    resolveCredentialValue('', false, 'stored-key'),
  ]).toEqual(['sk-123', 'stored-key', '']);
});
it('tracks changes from a baseline and stops after detaching', () => {
  const field = makeInput('initial');
  const onChange = vi.fn();
  const tracker = createDirtyTracker([{ element: field }], { onChange });
  eq(tracker.isDirty(), false);
  const detach = tracker.attachEvents(field);
  field.value = 'changed';
  field.fire('input');
  eq(tracker.getDirtyCount(), 1);
  expect(onChange).toHaveBeenCalledWith(true, expect.any(Array));
  tracker.markClean();
  eq(tracker.isDirty(), false);
  const callsAfterMarkClean = onChange.mock.calls.length;
  detach();
  field.value = 'after detach';
  field.fire('input');
  expect(onChange).toHaveBeenCalledTimes(callsAfterMarkClean);
  eq(createDirtyTracker([{ element: null }]).isDirty(), false);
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
  expect([willing.event.returnValue, willing.result]).toEqual(['', '']);
  eq(runBeforeUnload({ activation: { hasBeenActive: false } }).result, undefined);
  eq(runBeforeUnload({ dirty: false }).result, undefined);
  eq(runBeforeUnload({ activation: null }).result, '');
});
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
  expect([write, onSuccess, markClean].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1]);
  expect(notify).toHaveBeenCalledWith('Saved.', false, true);
  expect(button.classList.add).toHaveBeenCalledWith('is-success');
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
    for (const expected of ['Connected', 'gpt-4']) expect(text.textContent).toContain(expected);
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
    setAttribute: (name, value) => (attrs[name] = String(value)),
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
      for (const fn of [...(listeners.get(type) || [])]) {
        fn({ type, preventDefault: vi.fn(), ...event });
      }
    },
    focus: () => (element.focused = true),
    contains: (target) =>
      target === element || children.some((child) => child === target || child.contains?.(target)),
    scrollIntoView: (options) => element.scrollCalls.push(options),
  };
  return element;
}
function makeTabsFixture(hash = '') {
  const sections = {};
  for (const [key, id] of [
    ['connectionSection', 'connection'],
    ['endpoint', 'llmEndpoint'],
    ['skillsCollapse', 'skillsCollapse'],
    ['toolsTable', 'toolsTable'],
    ['privacyStatus', 'privacySaveStatus'],
  ]) {
    sections[key] = makeFakeElement({ id });
  }
  const names = ['connection', 'act', 'prompts', 'data'];
  const tabs = names.map((name, index) =>
    makeFakeElement({
      id: `tab-${name}`,
      attributes: {
        'aria-controls': `panel-${name}`,
        'aria-selected': String(index === 0),
        tabindex: index === 0 ? '0' : '-1',
      },
    })
  );
  const panelChildren = [
    [sections.connectionSection, sections.endpoint],
    [],
    [sections.skillsCollapse, sections.toolsTable],
    [sections.privacyStatus],
  ];
  const panels = names.map((name, index) =>
    makeFakeElement({ id: `panel-${name}`, children: panelChildren[index] })
  );
  const byId = new Map(
    [...tabs, ...panels, ...Object.values(sections)].map((element) => [element.id, element])
  );
  const document = {
    querySelectorAll: (selector) =>
      selector === '[role="tab"]' ? tabs : selector === '[role="tabpanel"]' ? panels : [],
    getElementById: (id) => byId.get(id) || null,
  };
  const windowListeners = new Map();
  const on = (type, listener) => {
    if (!windowListeners.has(type)) windowListeners.set(type, []);
    windowListeners.get(type).push(listener);
  };
  const off = (type, listener) =>
    windowListeners.set(
      type,
      (windowListeners.get(type) || []).filter((item) => item !== listener)
    );
  const window = {
    location: { hash },
    addEventListener: on,
    removeEventListener: off,
    setHash: (nextHash) => {
      window.location.hash = nextHash;
      for (const listener of [...(windowListeners.get('hashchange') || [])]) {
        listener({ type: 'hashchange' });
      }
    },
  };
  return { tabs, panels, sections, document, window };
}
const tabState = (fixture, controller) => ({
  active: fixture.tabs.indexOf(controller.getActiveTab()),
  selected: fixture.tabs.map((tab) => tab.getAttribute('aria-selected')),
  tabindex: fixture.tabs.map((tab) => tab.getAttribute('tabindex')),
  hidden: fixture.panels.map((panel) => panel.hidden),
});
const view = (active, hidden) => ({
  active,
  selected: [0, 1, 2, 3].map((index) => String(index === active)),
  tabindex: [0, 1, 2, 3].map((index) => (index === active ? '0' : '-1')),
  hidden,
});
it('switches panels on click and keeps ARIA state in sync', () => {
  const fixture = makeTabsFixture();
  const controller = initOptionsTabs(fixture);
  expect(tabState(fixture, controller)).toEqual(view(0, [false, true, true, true]));
  fixture.tabs[2].dispatch('click');
  expect(tabState(fixture, controller)).toEqual(view(2, [true, true, false, true]));
  controller.destroy();
});
it('moves between tabs with ArrowLeft, ArrowRight, Home and End', () => {
  const fixture = makeTabsFixture();
  const controller = initOptionsTabs(fixture);
  const right = { key: 'ArrowRight', preventDefault: vi.fn() };
  fixture.tabs[0].dispatch('keydown', right);
  expect(right.preventDefault).toHaveBeenCalledOnce();
  eq(controller.getActiveTab(), fixture.tabs[1]);
  eq(fixture.tabs[1].focused, true);
  const visited = [];
  for (const [index, key] of [
    [1, 'End'],
    [3, 'ArrowRight'],
    [0, 'ArrowLeft'],
    [3, 'Home'],
  ]) {
    fixture.tabs[index].dispatch('keydown', { key });
    visited.push(fixture.tabs.indexOf(controller.getActiveTab()));
  }
  expect(visited).toEqual([3, 0, 3, 0]);
  const ignored = { key: 'KeyA', preventDefault: vi.fn() };
  fixture.tabs[0].dispatch('keydown', ignored);
  expect(ignored.preventDefault).not.toHaveBeenCalled();
  eq(controller.getActiveTab(), fixture.tabs[0]);
  controller.destroy();
});
it('deep-links #connection and nested section hashes to the owning tab', () => {
  const fixture = makeTabsFixture('#connection');
  const controller = initOptionsTabs(fixture);
  const route = () => [
    fixture.tabs.indexOf(controller.getActiveTab()),
    ...fixture.panels.map((panel) => panel.hidden),
  ];
  expect(route()).toEqual([0, false, true, true, true]);
  same(fixture.sections.connectionSection.scrollCalls, [{ behavior: 'auto', block: 'start' }]);
  fixture.window.setHash('#skillsCollapse');
  expect(route()).toEqual([2, true, true, false, true]);
  same(fixture.sections.skillsCollapse.scrollCalls, [{ behavior: 'smooth', block: 'start' }]);
  fixture.window.setHash('#privacySaveStatus');
  expect([route(), fixture.sections.privacyStatus.scrollCalls.length]).toEqual([
    [3, true, true, true, false],
    1,
  ]);
  fixture.window.setHash('#panel-act');
  expect([...route(), fixture.sections.privacyStatus.scrollCalls.length]).toEqual([
    1,
    true,
    false,
    true,
    true,
    1,
  ]);
  fixture.window.setHash('#missing');
  eq(controller.getActiveTab(), fixture.tabs[1]);
  controller.destroy();
});
it('resolves tab ids, panel ids and unknown hashes', () => {
  const fixture = makeTabsFixture();
  const lookup = (id) =>
    [...fixture.tabs, ...fixture.panels, ...Object.values(fixture.sections)].find(
      (element) => element.id === id
    ) || null;
  const options = { tabs: fixture.tabs, panels: fixture.panels, getElementById: lookup };
  const resolved = (hash) => {
    const tab = resolveTabForHash(hash, options);
    return tab ? fixture.tabs.indexOf(tab) : null;
  };
  expect(['', '#tab-data', '#panel-prompts', '#toolsTable', '#missing'].map(resolved)).toEqual([
    null,
    3,
    2,
    2,
    null,
  ]);
});
