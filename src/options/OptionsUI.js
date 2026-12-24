/** @fileoverview Options UI helpers: setup status, section-save handling, credential masking, dirty tracking, and tab navigation. @module OptionsUI */
export const MASKED_KEY_PLACEHOLDER = '•••••••••••••• (configured; leave blank to keep)';
const CONNECTED_MESSAGE = {
  codex: 'Connected to your ChatGPT subscription. Open the side panel and start chatting.',
  hermes: 'Connected to the Hermes gateway. Open the side panel and start chatting.',
};
const DISCONNECTED_MESSAGE = {
  codex: 'Not connected yet. Sign in with ChatGPT below to start.',
  hermes: 'Not configured yet. Add and save a Hermes gateway URL below to start.',
  api: 'Not configured yet. Add your LLM endpoint, API key, and model below to start.',
};
export function createDirtyTracker(fields, options = {}) {
  const descriptors = Array.isArray(fields) ? fields : [];
  const onChange = typeof options.onChange === 'function' ? options.onChange : null;
  let baseline = new Map();
  const readValue = (descriptor) => {
    if (!descriptor?.element) return null;
    if (typeof descriptor.getValue === 'function') return descriptor.getValue(descriptor.element);
    return descriptor.element.value !== undefined ? descriptor.element.value : null;
  };
  const snapshot = () => (baseline = new Map(descriptors.map((d) => [d, readValue(d)])));
  const computeDirty = () => new Set(descriptors.filter((d) => readValue(d) !== baseline.get(d)));
  const emit = () => {
    const dirty = computeDirty();
    onChange?.(dirty.size > 0, Array.from(dirty));
    return dirty.size > 0;
  };
  const markClean = () => {
    snapshot();
    onChange?.(false, []);
  };
  const attachEvents = (root) => {
    const eventRoot = root || descriptors[0]?.element;
    if (!eventRoot || typeof eventRoot.addEventListener !== 'function') return () => {};
    const listener = () => emit();
    const events = ['input', 'change'];
    events.forEach((type) => eventRoot.addEventListener(type, listener, true));
    return () => events.forEach((type) => eventRoot.removeEventListener(type, listener, true));
  };
  snapshot();
  return {
    isDirty: () => computeDirty().size > 0,
    getDirtyCount: () => computeDirty().size,
    markClean,
    attachEvents,
  };
}
export function initUnsavedGuard(tracker, options = {}) {
  const { confirmBeforeUnload = true } = options || {};
  const isBrowser = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
  const onBeforeUnload = (event) => {
    if (!tracker?.isDirty()) return undefined;
    if (typeof navigator !== 'undefined' && navigator.userActivation?.hasBeenActive === false)
      return undefined;
    event.preventDefault();
    event.returnValue = '';
    return '';
  };
  if (!isBrowser) return () => {};
  const teardownAttach =
    typeof tracker?.attachEvents === 'function' ? tracker.attachEvents(document) : () => {};
  if (!confirmBeforeUnload) return teardownAttach;
  window.addEventListener('beforeunload', onBeforeUnload);
  return () => {
    if (typeof teardownAttach === 'function') teardownAttach();
    window.removeEventListener('beforeunload', onBeforeUnload);
  };
}
export function applyCredentialMask(input, configured, placeholder = MASKED_KEY_PLACEHOLDER) {
  if (!input) return;
  input.value = '';
  input.required = !configured;
  if (configured) {
    input.placeholder = placeholder;
    input.dataset.configured = 'true';
  } else {
    input.placeholder = input.dataset.originalPlaceholder || placeholder;
    delete input.dataset.configured;
  }
}
export function resolveCredentialValue(rawValue, isMaskedConfigured, storedValue) {
  const value = String(rawValue || '').trim();
  if (value) return value;
  if (isMaskedConfigured) return String(storedValue || '');
  return '';
}
export const resolveProfileCredentialValue = (
  rawValue,
  isMaskedConfigured,
  storedValue,
  pendingValue = ''
) => {
  const effective = String(pendingValue || storedValue || '');
  return resolveCredentialValue(rawValue, isMaskedConfigured || Boolean(effective), effective);
};
export function flashSaveFeedback(button, isError) {
  if (!button) return;
  button.classList.remove('is-success', 'is-error');
  void button.offsetWidth;
  button.classList.add(isError ? 'is-error' : 'is-success');
  if (typeof setTimeout === 'function')
    setTimeout(() => button.classList.remove('is-success', 'is-error'), 1800);
}
export function runErrorAwareSave(section) {
  const { write, successMessage, errorLabel, notify, button, onSuccess, markClean } = section;
  return async () => {
    try {
      await write();
      if (typeof onSuccess === 'function') onSuccess();
      notify(successMessage, false, true);
      flashSaveFeedback(button, false);
      if (typeof markClean === 'function') markClean();
    } catch (err) {
      notify(`${errorLabel}: ${(err && err.message) || 'Storage write failed.'}`, true, true);
      flashSaveFeedback(button, true);
    }
  };
}
export function renderSetupStatus(statusText, statusIcon, status, actionEl) {
  if (!statusText) return;
  const data = status || {};
  const connected = Boolean(data.connected);
  let icon = 'rocket_launch';
  let message = DISCONNECTED_MESSAGE[data.provider] || DISCONNECTED_MESSAGE.api;
  if (connected) {
    icon = 'check_circle';
    message =
      CONNECTED_MESSAGE[data.provider] ||
      `Connected: ${data.model || 'model'} via ${data.endpointHost || 'endpoint'}. Open the side panel and start chatting.`;
  } else if (data.error) {
    icon = 'error';
    message = `Connection check failed: ${data.error}.`;
  } else if (data.configured) {
    icon = 'check';
    message =
      'Configured - saved settings are ready to verify. Run a connection check to confirm they work.';
  }
  statusText.textContent = message;
  if (statusIcon) {
    statusIcon.textContent = icon;
    statusIcon.classList.toggle('is-connected', connected);
  }
  if (!actionEl) return;
  if (!connected && (data.error || data.configured) && typeof data.onRetry === 'function') {
    actionEl.textContent = data.retryLabel || (data.error ? 'Retry' : 'Check connection');
    actionEl.classList.remove('d-none');
    actionEl.onclick = data.onRetry;
  } else {
    actionEl.classList.add('d-none');
    actionEl.onclick = null;
  }
}
export function endpointHost(endpoint) {
  if (!endpoint) return '';
  try {
    return new URL(endpoint).hostname;
  } catch {
    return endpoint;
  }
}
function normalizeHashId(hash) {
  const raw = String(hash || '');
  const withoutHash = raw.startsWith('#') ? raw.slice(1) : raw;
  try {
    return decodeURIComponent(withoutHash).trim();
  } catch {
    return withoutHash.trim();
  }
}
const tabControlsPanel = (tab, panels) => {
  if (!tab || typeof tab.getAttribute !== 'function') return null;
  const id = tab.getAttribute('aria-controls');
  return id ? panels.find((panel) => panel && panel.id === id) || null : null;
};
export function resolveTabForHash(hash, options = {}) {
  const id = normalizeHashId(hash);
  if (!id) return null;
  const tabs = Array.isArray(options.tabs) ? options.tabs : [];
  const panels = Array.isArray(options.panels) ? options.panels : [];
  const attr = (el, name) =>
    typeof el?.getAttribute === 'function' ? el.getAttribute(name) : null;
  const directTab = tabs.find((tab) => tab && (tab.id === id || attr(tab, 'aria-controls') === id));
  if (directTab) return directTab;
  const directPanel = panels.find((panel) => panel && panel.id === id);
  if (directPanel) return tabs.find((tab) => tabControlsPanel(tab, panels) === directPanel) || null;
  if (typeof options.getElementById !== 'function') return null;
  const target = options.getElementById(id);
  if (!target) return null;
  const panel = panels.find(
    (candidate) =>
      candidate &&
      (candidate === target ||
        (typeof candidate.contains === 'function' && candidate.contains(target)))
  );
  return panel ? tabs.find((tab) => tabControlsPanel(tab, panels) === panel) || null : null;
}
export function initOptionsTabs(options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  const win = options.window || (typeof window !== 'undefined' ? window : null);
  const query = (selector) =>
    typeof doc?.querySelectorAll === 'function' ? Array.from(doc.querySelectorAll(selector)) : [];
  const tabs = Array.isArray(options.tabs) ? options.tabs : query('[role="tab"]');
  const panels = Array.isArray(options.panels) ? options.panels : query('[role="tabpanel"]');
  if (!tabs.length) {
    return {
      activate: () => false,
      applyHash: () => false,
      getActiveTab: () => null,
      destroy: () => {},
    };
  }
  const getHash =
    typeof options.getHash === 'function'
      ? options.getHash
      : () => String(win?.location?.hash || '');
  const lookupById =
    typeof options.getElementById === 'function'
      ? options.getElementById
      : typeof doc?.getElementById === 'function'
        ? (id) => doc.getElementById(id)
        : undefined;
  let activeTab = null;
  function activate(tab, { focus = false } = {}) {
    if (!tab || !tabs.includes(tab)) return false;
    const controlledId =
      tabControlsPanel(tab, panels)?.id ??
      (tab.getAttribute ? tab.getAttribute('aria-controls') : null);
    for (const item of tabs) {
      if (!item || typeof item.setAttribute !== 'function') continue;
      item.setAttribute('aria-selected', item === tab ? 'true' : 'false');
      item.setAttribute('tabindex', item === tab ? '0' : '-1');
    }
    for (const panel of panels) if (panel) panel.hidden = panel.id !== controlledId;
    activeTab = tab;
    if (focus && typeof tab.focus === 'function') tab.focus();
    return true;
  }
  function applyHash(hash, { smooth = true } = {}) {
    const tab = resolveTabForHash(hash, { tabs, panels, getElementById: lookupById });
    if (!tab) return false;
    activate(tab);
    const id = normalizeHashId(hash);
    const target = id && typeof lookupById === 'function' ? lookupById(id) : null;
    if (
      target &&
      !tabs.includes(target) &&
      !panels.includes(target) &&
      typeof target.scrollIntoView === 'function'
    ) {
      target.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    }
    return true;
  }
  const listeners = [];
  const addListener = (target, type, listener) => {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, listener);
    listeners.push({ target, type, listener });
  };
  tabs.forEach((tab, index) => {
    addListener(tab, 'click', () => activate(tab));
    addListener(tab, 'keydown', (event) => {
      const keys = {
        ArrowLeft: (index - 1 + tabs.length) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      };
      const next = keys[event.key];
      if (next === undefined) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      activate(tabs[next], { focus: true });
    });
  });
  addListener(win, 'hashchange', () => applyHash(getHash(), { smooth: true }));
  if (!applyHash(getHash(), { smooth: false }))
    activate(tabs.find((tab) => tab?.getAttribute?.('aria-selected') === 'true') || tabs[0]);
  return {
    activate,
    applyHash,
    getActiveTab: () => activeTab,
    destroy: () => {
      for (const { target, type, listener } of listeners) {
        if (typeof target?.removeEventListener === 'function')
          target.removeEventListener(type, listener);
      }
      listeners.length = 0;
    },
  };
}
