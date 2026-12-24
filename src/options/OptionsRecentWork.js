/** @fileoverview Options UI for the local recent-work metadata list. @module OptionsRecentWork */
import * as ctx from '../context/index.js';
import { watchLocalStorageChanges } from './OptionsDom.js';
function clearElement(element) {
  if (typeof element.replaceChildren === 'function') return element.replaceChildren();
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
const formatAbsoluteTime = (visitedAt) => new Date(visitedAt).toLocaleString();
export function setupRecentWorkHandlers(options = {}) {
  const doc = options.document || globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') return null;
  const container =
    typeof options.container === 'string'
      ? doc.getElementById(options.container)
      : options.container;
  if (!container) return null;
  const storage = options.storage || globalThis.chrome?.storage?.local;
  const loadingManager = options.loadingManager;
  const confirmFn = options.confirm || ((message) => globalThis.confirm(message));
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const node = (tag, className = '', id = '') => {
    const element = doc.createElement(tag);
    if (className) element.className = className;
    if (id) element.id = id;
    return element;
  };
  const attrs = (element, values) => {
    for (const [name, value] of Object.entries(values)) element.setAttribute(name, value);
    return element;
  };
  const textNode = (tag, text) => {
    const element = node(tag);
    element.textContent = text;
    return element;
  };
  const intro = node('p', 'text-secondary-emphasis small', 'recentWorkPrivacyHelp');
  intro.textContent = `Prompt Paul can remember a short local list of pages you visit so it can answer questions like “the page I opened earlier”. It stores only the page title, address without query or fragment, host, and visit time. Page text is never recorded. Sensitive account, password-manager, local/private, browser-internal, store, and incognito pages are excluded. Up to ${ctx.MAX_RECENT_WORK_ENTRIES} entries are kept for ${Math.round(ctx.RECENT_WORK_TTL_MS / 3_600_000)} hours on this device. Nothing is sent until you send a chat message and the assistant queries recent work.`;
  const toggle = node('input', 'form-check-input', 'recentWorkEnabledToggle');
  toggle.type = 'checkbox';
  attrs(toggle, { 'aria-describedby': 'recentWorkPrivacyHelp' });
  const label = node('label', 'form-check-label');
  attrs(label, { for: 'recentWorkEnabledToggle' });
  label.textContent = 'Enable recent work memory';
  const toggleWrap = node('div', 'form-check form-switch mb-2');
  toggleWrap.append(toggle, label);
  const status = node('p', 'small text-secondary-emphasis mb-2', 'recentWorkStatus');
  attrs(status, { role: 'status', 'aria-live': 'polite' });
  const list = node('ul', 'list-group list-group-flush mb-2', 'recentWorkList');
  attrs(list, { 'aria-label': 'Recorded recent pages' });
  const emptyState = node('p', 'text-secondary-emphasis small mb-2', 'recentWorkEmpty');
  const clearButton = node('button', 'btn btn-outline-danger btn-sm', 'recentWorkClear');
  clearButton.type = 'button';
  clearButton.textContent = 'Clear recent work';
  attrs(clearButton, { 'aria-label': 'Clear all recorded recent work entries from this browser' });
  const actions = node('div', 'd-flex gap-2 flex-wrap align-items-center');
  actions.append(clearButton);
  const wrapper = node('div', 'recent-work-manager');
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
      const absolute = formatAbsoluteTime(entry.visitedAt);
      const time = node('time');
      time.textContent = formatRelativeTime(entry.visitedAt, now);
      attrs(time, {
        datetime: new Date(entry.visitedAt).toISOString(),
        title: absolute,
        'aria-label': `Visited ${absolute}`,
      });
      const meta = node('div', 'small text-secondary-emphasis text-break');
      meta.append(textNode('span', entry.host), textNode('span', ' · '), time);
      const title = textNode('div', entry.title);
      title.className = 'fw-semibold text-break';
      attrs(title, { title: entry.url });
      const item = node('li', 'list-group-item px-0 bg-transparent');
      item.append(title, meta);
      list.append(item);
    }
  };
  const refresh = async () => {
    const current = ++revision;
    try {
      const [enabled, entries] = await Promise.all([
        ctx.isRecentWorkEnabled(storage),
        ctx.loadRecentWork(storage, nowFn()),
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
        await ctx.setRecentWorkEnabled(next, storage);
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
    if (
      !confirmFn(
        'Clear all recorded recent work? This removes every stored page title and address from this browser.'
      )
    )
      return;
    clearButton.disabled = true;
    void (async () => {
      try {
        await ctx.clearRecentWork(storage);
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
  watchLocalStorageChanges(
    [ctx.RECENT_WORK_ENABLED_KEY, ctx.RECENT_WORK_ENTRIES_KEY],
    () => void refresh()
  );
  void refresh();
  return { refresh };
}
