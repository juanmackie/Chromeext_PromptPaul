/**
 * @fileoverview Options UI for the local recent-work metadata list.
 * @module OptionsRecentWork
 */

import {
  MAX_RECENT_WORK_ENTRIES,
  RECENT_WORK_ENABLED_KEY,
  RECENT_WORK_ENTRIES_KEY,
  RECENT_WORK_TTL_MS,
  clearRecentWork,
  isRecentWorkEnabled,
  loadRecentWork,
  setRecentWorkEnabled,
} from '../context/index.js';

function clearElement(element) {
  if (typeof element.replaceChildren === 'function') {
    element.replaceChildren();
    return;
  }
  element.textContent = '';
  if (Array.isArray(element.children)) element.children = [];
}

function formatRelativeTime(visitedAt, now) {
  const elapsed = Math.max(0, now - visitedAt);
  if (elapsed < 60_000) return 'just now';
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} min ago`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)} hr ago`;
  return `${Math.floor(elapsed / 86_400_000)} d ago`;
}

function formatAbsoluteTime(visitedAt) {
  try {
    return new Date(visitedAt).toLocaleString();
  } catch (_) {
    return new Date(visitedAt).toISOString();
  }
}

/**
 * Render recent-work controls into the parent-provided container.
 *
 * Shows an enable/pause toggle, a short privacy explanation, the bounded list
 * of stored entries (title, host, relative/absolute time), and a confirmed
 * clear-all button. All untrusted metadata is written with textContent.
 *
 * @param {object} [options] - DOM and dependency inputs.
 * @param {Element|string} [options.container] - Container element or id; defaults to `recentWorkManager`.
 * @param {object} [options.loadingManager] - Optional toast/loading helper.
 * @param {object} [options.document] - Document-like object (tests).
 * @param {object} [options.storage] - Storage area (defaults to chrome.storage.local).
 * @param {Function} [options.confirm] - Confirmation function (defaults to global confirm).
 * @param {Function} [options.now] - Clock function (tests).
 * @returns {{refresh: () => Promise<void>}|null}
 */
export function setupRecentWorkHandlers(options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') return null;

  let container = options.container;
  if (typeof container === 'string') container = doc.getElementById?.(container) || null;
  if (!container) container = doc.getElementById?.('recentWorkManager') || null;
  if (!container) return null;

  const storage = options.storage || globalThis.chrome?.storage?.local;
  const loadingManager = options.loadingManager;
  const confirmFn =
    typeof options.confirm === 'function'
      ? options.confirm
      : (message) => {
          if (typeof globalThis.confirm === 'function') return globalThis.confirm(message);
          return false;
        };
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();

  const create = (tag, className, text) => {
    const element = doc.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };

  const wrapper = create('div', 'recent-work-manager');
  const intro = create(
    'p',
    'text-secondary-emphasis small',
    `Prompt Paul can remember a short local list of pages you visit so it can answer questions like “the page I opened earlier”. It stores only the page title, address without query or fragment, host, and visit time. Page text is never recorded. Sensitive account, password-manager, local/private, browser-internal, store, and incognito pages are excluded. Up to ${MAX_RECENT_WORK_ENTRIES} entries are kept for ${Math.round(RECENT_WORK_TTL_MS / 3_600_000)} hours on this device. Nothing is sent until you send a chat message and the assistant queries recent work.`
  );
  intro.id = 'recentWorkPrivacyHelp';

  const toggleWrap = create('div', 'form-check form-switch mb-2');
  const toggle = create('input', 'form-check-input');
  toggle.type = 'checkbox';
  toggle.id = 'recentWorkEnabledToggle';
  toggle.setAttribute('aria-describedby', 'recentWorkPrivacyHelp');
  const toggleLabel = create('label', 'form-check-label', 'Enable recent work memory');
  toggleLabel.setAttribute('for', 'recentWorkEnabledToggle');
  toggleWrap.append(toggle, toggleLabel);

  const status = create('p', 'small text-secondary-emphasis mb-2', '');
  status.id = 'recentWorkStatus';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  const list = create('ul', 'list-group list-group-flush mb-2');
  list.id = 'recentWorkList';
  list.setAttribute('aria-label', 'Recorded recent pages');

  const emptyState = create('p', 'text-secondary-emphasis small mb-2', '');
  emptyState.id = 'recentWorkEmpty';

  const actions = create('div', 'd-flex gap-2 flex-wrap align-items-center');
  const clearButton = create('button', 'btn btn-outline-danger btn-sm', 'Clear recent work');
  clearButton.type = 'button';
  clearButton.id = 'recentWorkClear';
  clearButton.setAttribute(
    'aria-label',
    'Clear all recorded recent work entries from this browser'
  );
  actions.append(clearButton);

  wrapper.append(intro, toggleWrap, status, emptyState, list, actions);
  clearElement(container);
  container.append(wrapper);

  let revision = 0;

  const setStatus = (message, isError = false) => {
    status.textContent = message;
    status.className = isError ? 'small text-danger mb-2' : 'small text-secondary-emphasis mb-2';
  };

  const renderEntries = (entries, enabled) => {
    clearElement(list);
    if (!entries.length) {
      list.hidden = true;
      emptyState.hidden = false;
      emptyState.textContent = enabled
        ? 'No recent pages recorded yet. Pages you visit in normal browser windows will appear here.'
        : 'Recent work tracking is paused. No recent pages are stored.';
      clearButton.disabled = true;
      return;
    }
    const now = nowFn();
    list.hidden = false;
    emptyState.hidden = true;
    clearButton.disabled = false;
    for (const entry of entries) {
      const item = create('li', 'list-group-item px-0 bg-transparent');
      const title = create('div', 'fw-semibold text-break', entry.title);
      title.setAttribute('title', entry.url);
      const meta = create('div', 'small text-secondary-emphasis text-break');
      const host = create('span', '', entry.host);
      const separator = create('span', '', ' · ');
      const absolute = formatAbsoluteTime(entry.visitedAt);
      const time = create('time', '', formatRelativeTime(entry.visitedAt, now));
      time.setAttribute('datetime', new Date(entry.visitedAt).toISOString());
      time.setAttribute('title', absolute);
      time.setAttribute('aria-label', `Visited ${absolute}`);
      meta.append(host, separator, time);
      item.append(title, meta);
      list.append(item);
    }
  };

  const refresh = async () => {
    const current = ++revision;
    if (!storage) {
      renderEntries([], true);
      setStatus('Recent work storage is unavailable.', true);
      clearButton.disabled = true;
      return;
    }
    try {
      const [enabled, entries] = await Promise.all([
        isRecentWorkEnabled(storage),
        loadRecentWork(storage, nowFn()),
      ]);
      if (current !== revision) return;
      toggle.checked = enabled;
      renderEntries(entries, enabled);
      setStatus(
        enabled
          ? 'Recent work tracking is on.'
          : 'Recent work tracking is paused. Stored entries stay until you clear them.'
      );
    } catch (_) {
      if (current !== revision) return;
      clearElement(list);
      list.hidden = true;
      emptyState.hidden = false;
      emptyState.textContent = 'Recent work could not be loaded.';
      clearButton.disabled = true;
      setStatus('Recent work could not be loaded.', true);
    }
  };

  toggle.addEventListener('change', () => {
    const next = toggle.checked === true;
    toggle.disabled = true;
    void (async () => {
      try {
        if (!storage) throw new Error('Recent work storage is unavailable.');
        await setRecentWorkEnabled(next, storage);
        await refresh();
        setStatus(
          next
            ? 'Recent work tracking is on.'
            : 'Recent work tracking is paused. Stored entries stay until you clear them.'
        );
      } catch (_) {
        toggle.checked = !next;
        setStatus('Recent work setting could not be saved.', true);
        loadingManager?.showToast?.('Recent work setting could not be saved.', 'error');
      } finally {
        toggle.disabled = false;
      }
    })();
  });

  clearButton.addEventListener('click', () => {
    const confirmed = confirmFn(
      'Clear all recorded recent work? This removes every stored page title and address from this browser.'
    );
    if (!confirmed) return;
    clearButton.disabled = true;
    void (async () => {
      try {
        if (!storage) throw new Error('Recent work storage is unavailable.');
        await clearRecentWork(storage);
        await refresh();
        setStatus('Recent work cleared.');
        loadingManager?.showToast?.('Recent work cleared.', 'success', 3000);
      } catch (_) {
        clearButton.disabled = false;
        setStatus('Recent work could not be cleared.', true);
        loadingManager?.showToast?.('Recent work could not be cleared.', 'error');
      }
    })();
  });

  const storageEvent = globalThis.chrome?.storage?.onChanged;
  if (typeof storageEvent?.addListener === 'function') {
    storageEvent.addListener((changes, areaName) => {
      if (areaName && areaName !== 'local') return;
      if (!changes || changes[RECENT_WORK_ENABLED_KEY] || changes[RECENT_WORK_ENTRIES_KEY]) {
        void refresh();
      }
    });
  }

  void refresh();
  return { refresh };
}
