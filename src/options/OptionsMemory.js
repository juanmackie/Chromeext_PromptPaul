/** @fileoverview Options UI for user-visible saved memory: enable toggle, add form, per-entry edit/delete, clear-all, count/cap, and loading/empty/error states. @module OptionsMemory */
import * as memory from '../memory/index.js';
import { escapeHtml } from '../utils/domSanitizer.js';
import { watchLocalStorageChanges } from './OptionsDom.js';
const truncateLabel = (text, maxLength = 80) => {
  const value = String(text || '');
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
};
export function setupMemoryHandlers({
  container,
  loadingManager = null,
  storage = null,
  store = null,
} = {}) {
  const doc =
    typeof container === 'string'
      ? globalThis.document
      : container?.ownerDocument || globalThis.document;
  const root = typeof container === 'string' ? doc?.getElementById(container) : container || null;
  if (!doc || !root) return null;
  const memoryStore = store || memory.createMemoryStore({ storage });
  let entries = [];
  let loading = true;
  let loadError = false;
  let editingId = null;
  let clearArmed = false;
  let saving = false;
  let revision = 0;
  const el = (tag, className = '', text = '') => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const notify = (message, isError = false) =>
    loadingManager?.showToast?.(message, isError ? 'error' : 'success');
  const wrapper = el('div', 'memory-manager');
  wrapper.innerHTML = `<div class="form-check form-switch mb-2"><input class="form-check-input" id="memoryEnabledToggle" type="checkbox" role="switch" aria-describedby="memoryEnabledHelp" /><label class="form-check-label" for="memoryEnabledToggle">Use saved memory in chats</label></div><div class="form-text mb-3" id="memoryEnabledHelp">When on, relevant saved entries are sent to your configured LLM endpoint with a chat request. Saved memory may be outdated and is treated as untrusted reference material.</div><form class="mb-3" novalidate><label class="form-label" for="memoryInput">Add a saved memory</label><div class="d-flex gap-2 flex-wrap align-items-start"><input class="form-control flex-grow-1" id="memoryInput" type="text" maxlength="${memory.MEMORY_CAPS.maxTextChars}" placeholder="One fact or preference, e.g. Prefers concise bullet answers" autocomplete="off" aria-describedby="memoryInputHelp memoryInputFeedback" /><button class="btn btn-primary" type="submit">Add</button></div><div class="form-text" id="memoryInputHelp">One concise fact or preference (max ${memory.MEMORY_CAPS.maxTextChars} characters). Never store passwords, codes, payment data, or sensitive personal information.</div><div class="form-text text-secondary-emphasis" id="memoryInputFeedback" aria-live="polite" role="status"></div></form><div class="d-flex gap-2 flex-wrap align-items-center justify-content-between mb-2"><span class="small text-secondary-emphasis" id="memoryCountText" aria-live="polite"></span><div class="d-flex gap-2 flex-wrap align-items-center" id="memoryClearControls"></div></div><div class="memory-list" id="memoryList" role="list" aria-label="Saved memory entries"></div>`;
  root.replaceChildren();
  root.append(wrapper);
  const byId = (id) => wrapper.querySelector(`#${id}`);
  const toggle = byId('memoryEnabledToggle');
  const addForm = wrapper.querySelector('form');
  const addInput = byId('memoryInput');
  const addButton = addForm.querySelector('button[type="submit"]');
  const feedback = byId('memoryInputFeedback');
  const countText = byId('memoryCountText');
  const clearControls = byId('memoryClearControls');
  const list = byId('memoryList');
  addForm.noValidate = true;
  const setFeedback = (message, isError = false) => {
    feedback.textContent = message;
    feedback.className = isError ? 'form-text text-danger' : 'form-text text-secondary-emphasis';
    feedback.setAttribute('role', isError ? 'alert' : 'status');
  };
  const setControlsEnabled = () => {
    const disabled = loading || loadError || saving;
    toggle.disabled = loading || loadError;
    addInput.disabled = disabled;
    addButton.disabled = disabled;
    if (loading || loadError) clearControls.replaceChildren();
  };
  const renderClearControls = () => {
    if (loading || loadError) return clearControls.replaceChildren();
    let html =
      '<button class="btn btn-outline-danger btn-sm" type="button" disabled>Clear all</button>';
    if (entries.length && !clearArmed) {
      html = `<button class="btn btn-outline-danger btn-sm" type="button" data-action="clear" aria-label="Clear all ${entries.length} saved memory entries">Clear all</button>`;
    } else if (entries.length) {
      html = `<span class="small text-danger">Clear all ${entries.length} saved ${entries.length === 1 ? 'entry' : 'entries'}?</span><button class="btn btn-danger btn-sm" type="button" data-action="confirm-clear" ${saving ? 'disabled' : ''}>Confirm clear all</button><button class="btn btn-outline-secondary btn-sm" type="button" data-action="cancel-clear">Cancel</button>`;
    }
    clearControls.innerHTML = html;
  };
  clearControls.addEventListener('click', (event) => {
    const button = event.target.closest?.('button[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    if (action === 'clear' || action === 'cancel-clear') {
      clearArmed = action === 'clear';
      renderClearControls();
      clearControls.querySelector('button')?.focus();
    } else if (action === 'confirm-clear') void handleClear(button);
  });
  const runAction = async (buttons, action, { onResult, onSuccess, onError }) => {
    if (saving) return;
    saving = true;
    for (const button of buttons) if (button) button.disabled = true;
    try {
      const result = await action();
      if (!result?.ok) return onError(result);
      onResult(result);
      saving = false;
      render();
      onSuccess();
    } catch (_) {
      onError(null);
    } finally {
      if (saving) {
        saving = false;
        for (const button of buttons) if (button) button.disabled = false;
        renderClearControls();
      }
    }
  };
  const handleDelete = (entry, button) =>
    runAction([button], () => memoryStore.remove(entry.id), {
      onResult: (result) => {
        entries = result.entries || entries;
        if (editingId === entry.id) editingId = null;
        clearArmed = false;
      },
      onSuccess: () => setFeedback('Saved entry deleted.'),
      onError: (result) => {
        const message = result
          ? result.message || 'Saved memory could not be updated.'
          : 'Saved memory could not be updated. Try again.';
        setFeedback(message, true);
        notify(result?.message || 'Saved memory could not be updated.', true);
      },
    });
  const handleUpdate = (entry, input, saveButton, cancelButton) =>
    runAction([saveButton, cancelButton], () => memoryStore.update(entry.id, input.value), {
      onResult: (result) => {
        entries = result.entries || entries;
        editingId = null;
      },
      onSuccess: () => {
        setFeedback('Saved changes.');
        list.querySelector('button')?.focus();
      },
      onError: (result) => {
        setFeedback(
          result
            ? result.message || 'That saved entry could not be updated.'
            : 'That saved entry could not be updated. Try again.',
          true
        );
        if (result) input.focus();
      },
    });
  const handleClear = (button) =>
    runAction([button], () => memoryStore.clear(), {
      onResult: () => {
        entries = [];
        editingId = null;
        clearArmed = false;
      },
      onSuccess: () => {
        setFeedback('All saved memory cleared.');
        notify('All saved memory cleared.');
        addInput.focus();
      },
      onError: (result) => {
        if (!result) return setFeedback('Saved memory could not be cleared. Try again.', true);
        const message = result.message || 'Saved memory could not be cleared.';
        setFeedback(message, true);
        notify(message, true);
      },
    });
  const renderList = () => {
    list.replaceChildren();
    const placeholder = (className, text) => list.append(el('p', className, text));
    if (loading) return placeholder('text-secondary-emphasis small mb-0', 'Loading saved memory…');
    if (loadError)
      return placeholder(
        'text-danger small mb-0',
        'Saved memory could not be loaded. Reload Options to try again.'
      );
    if (!entries.length)
      return placeholder(
        'text-secondary-emphasis small mb-0',
        'No saved memory yet. Add a fact or preference to use in chats.'
      );
    const ordered = [...entries].sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );
    const rowClass = 'd-flex gap-2 flex-wrap align-items-start border rounded p-2 mb-2';
    list.innerHTML = ordered
      .map((entry) => {
        if (editingId === entry.id) {
          const inputId = `memoryEditInput-${entry.id}`;
          return `<div class="${rowClass}" role="listitem"><label class="visually-hidden" for="${escapeHtml(inputId)}">Edit saved memory entry</label><input class="form-control form-control-sm flex-grow-1" id="${escapeHtml(inputId)}" data-id="${escapeHtml(entry.id)}" type="text" maxlength="${memory.MEMORY_CAPS.maxTextChars}" value="${escapeHtml(entry.text)}" aria-label="Edit saved memory entry" /><button class="btn btn-primary btn-sm" type="button" data-action="save" data-id="${escapeHtml(entry.id)}" aria-label="Save changes to saved memory entry">Save</button><button class="btn btn-outline-secondary btn-sm" type="button" data-action="cancel" data-id="${escapeHtml(entry.id)}">Cancel</button></div>`;
        }
        const labelText = escapeHtml(truncateLabel(entry.text));
        return `<div class="${rowClass}" role="listitem"><span class="flex-grow-1 text-break">${escapeHtml(entry.text)}</span><button class="btn btn-outline-secondary btn-sm" type="button" data-action="edit" data-id="${escapeHtml(entry.id)}" aria-label="Edit saved memory: ${labelText}">Edit</button><button class="btn btn-outline-danger btn-sm" type="button" data-action="delete" data-id="${escapeHtml(entry.id)}" aria-label="Delete saved memory: ${labelText}">Delete</button></div>`;
      })
      .join('');
  };
  list.addEventListener('click', (event) => {
    const button = event.target.closest?.('button[data-action]');
    if (!button) return;
    const entry = entries.find((item) => item.id === button.dataset.id);
    if (!entry) return;
    const action = button.dataset.action;
    if (action === 'edit') {
      editingId = entry.id;
      clearArmed = false;
      render();
      const editInput = list.querySelector(`#memoryEditInput-${entry.id}`);
      editInput?.focus();
      editInput?.select?.();
    } else if (action === 'delete') void handleDelete(entry, button);
    else if (action === 'save') {
      const row = button.closest('div[role="listitem"]');
      void handleUpdate(
        entry,
        row.querySelector('input'),
        button,
        row.querySelector('[data-action="cancel"]')
      );
    } else if (action === 'cancel') {
      editingId = null;
      render();
      list.querySelector('button')?.focus();
    }
  });
  list.addEventListener('keydown', (event) => {
    if (!event.target.matches?.('input[data-id]')) return;
    const entry = entries.find((item) => item.id === event.target.dataset.id);
    if (!entry) return;
    const row = event.target.closest('div[role="listitem"]');
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleUpdate(
        entry,
        event.target,
        row.querySelector('[data-action="save"]'),
        row.querySelector('[data-action="cancel"]')
      );
    } else if (event.key === 'Escape') {
      event.preventDefault();
      row.querySelector('[data-action="cancel"]')?.click();
    }
  });
  const render = () => {
    countText.textContent = loading
      ? 'Loading saved memory…'
      : loadError
        ? 'Saved memory unavailable'
        : `${entries.length} of ${memory.MEMORY_CAPS.maxEntries} saved`;
    setControlsEnabled();
    renderList();
    renderClearControls();
  };
  const refresh = async () => {
    const current = ++revision;
    loading = true;
    loadError = false;
    render();
    try {
      const [storedEntries, enabled] = await Promise.all([
        memoryStore.list(),
        memoryStore.isEnabled(),
      ]);
      if (current !== revision) return;
      entries = Array.isArray(storedEntries) ? storedEntries : [];
      toggle.checked = enabled !== false;
      loading = false;
    } catch (_) {
      if (current !== revision) return;
      loading = false;
      loadError = true;
    }
    render();
  };
  toggle.addEventListener('change', async () => {
    const desired = toggle.checked;
    toggle.disabled = true;
    try {
      const result = await memoryStore.setEnabled(desired);
      if (!result?.ok) {
        toggle.checked = !desired;
        setFeedback(result?.message || 'Memory setting could not be saved.', true);
        notify(result?.message || 'Memory setting could not be saved.', true);
        return;
      }
      setFeedback(
        desired
          ? 'Saved memory will be used in chats when relevant.'
          : 'Saved memory will not be used in chats.'
      );
    } catch (_) {
      toggle.checked = !desired;
      setFeedback('Memory setting could not be saved. Try again.', true);
    } finally {
      toggle.disabled = loading || loadError;
    }
  });
  addForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving || loading || loadError) return;
    saving = true;
    addButton.disabled = true;
    setControlsEnabled();
    try {
      const result = await memoryStore.add(addInput.value);
      if (!result?.ok) {
        setFeedback(result?.message || 'That fact could not be saved.', true);
        addInput.focus();
        return;
      }
      entries = result.entries || entries;
      clearArmed = false;
      addInput.value = '';
      saving = false;
      render();
      setFeedback(result.duplicate ? 'Updated the existing saved entry.' : 'Saved.');
      addInput.focus();
    } catch (_) {
      setFeedback('That fact could not be saved. Try again.', true);
    } finally {
      if (saving) {
        saving = false;
        render();
      }
    }
  });
  addInput.addEventListener('input', () => {
    if (feedback.getAttribute('role') === 'alert') setFeedback('');
  });
  if (!storage && !store)
    watchLocalStorageChanges(
      [memory.MEMORY_ENTRIES_KEY, memory.MEMORY_ENABLED_KEY],
      () => void refresh()
    );
  void refresh();
  return { refresh };
}
