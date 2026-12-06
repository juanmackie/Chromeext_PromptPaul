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
