/**
 * @fileoverview Options UI for user-visible saved memory: enable toggle,
 * add-entry form with validation feedback, per-entry edit/delete, clear-all
 * confirmation, count vs cap, and loading/empty/error states. Untrusted entry
 * text is rendered with textContent only.
 * @module OptionsMemory
 */

import {
  MEMORY_CAPS,
  MEMORY_ENABLED_KEY,
  MEMORY_ENTRIES_KEY,
  createMemoryStore,
} from '../memory/index.js';

function truncateLabel(text, maxLength = 80) {
  const value = String(text || '');
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

/**
 * Render and wire the saved-memory manager into a container element.
 * @param {{container: Element|string, loadingManager?: object, storage?: object, store?: object}} options
 * @returns {{refresh: () => Promise<void>}|null}
 */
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

  const memoryStore = store || createMemoryStore({ storage });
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

  const notify = (message, isError = false) => {
    loadingManager?.showToast?.(message, isError ? 'error' : 'success');
  };

  root.replaceChildren();

  const wrapper = el('div', 'memory-manager');
  const toggleWrap = el('div', 'form-check form-switch mb-2');
  const toggle = el('input', 'form-check-input');
  toggle.type = 'checkbox';
  toggle.id = 'memoryEnabledToggle';
  toggle.setAttribute('role', 'switch');
  const toggleLabel = el('label', 'form-check-label', 'Use saved memory in chats');
  toggleLabel.htmlFor = 'memoryEnabledToggle';
  toggleWrap.append(toggle, toggleLabel);
  const toggleHelp = el(
    'div',
    'form-text mb-3',
    'When on, relevant saved entries are sent to your configured LLM endpoint with a chat request. Saved memory may be outdated and is treated as untrusted reference material.'
  );
  toggleHelp.id = 'memoryEnabledHelp';
  toggle.setAttribute('aria-describedby', 'memoryEnabledHelp');

  const addForm = el('form', 'mb-3');
  addForm.noValidate = true;
  const addLabel = el('label', 'form-label', 'Add a saved memory');
  addLabel.htmlFor = 'memoryInput';
  const addRow = el('div', 'd-flex gap-2 flex-wrap align-items-start');
  const addInput = el('input', 'form-control flex-grow-1');
  addInput.type = 'text';
  addInput.id = 'memoryInput';
  addInput.maxLength = MEMORY_CAPS.maxTextChars;
  addInput.placeholder = 'One fact or preference, e.g. Prefers concise bullet answers';
  addInput.autocomplete = 'off';
  addInput.setAttribute('aria-describedby', 'memoryInputHelp memoryInputFeedback');
  const addButton = el('button', 'btn btn-primary', 'Add');
  addButton.type = 'submit';
  addRow.append(addInput, addButton);
  const addHelp = el(
    'div',
    'form-text',
    `One concise fact or preference (max ${MEMORY_CAPS.maxTextChars} characters). Never store passwords, codes, payment data, or sensitive personal information.`
  );
  addHelp.id = 'memoryInputHelp';
  const feedback = el('div', 'form-text text-secondary-emphasis');
  feedback.id = 'memoryInputFeedback';
  feedback.setAttribute('aria-live', 'polite');
  feedback.setAttribute('role', 'status');
  addForm.append(addLabel, addRow, addHelp, feedback);

  const summaryRow = el(
    'div',
    'd-flex gap-2 flex-wrap align-items-center justify-content-between mb-2'
  );
  const countText = el('span', 'small text-secondary-emphasis', '');
  countText.id = 'memoryCountText';
  countText.setAttribute('aria-live', 'polite');
  const clearControls = el('div', 'd-flex gap-2 flex-wrap align-items-center');
  summaryRow.append(countText, clearControls);

  const list = el('div', 'memory-list');
  list.id = 'memoryList';
  list.setAttribute('role', 'list');
  list.setAttribute('aria-label', 'Saved memory entries');

  wrapper.append(toggleWrap, toggleHelp, addForm, summaryRow, list);
  root.append(wrapper);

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
    if (loading || loadError) {
      clearControls.replaceChildren();
    }
  };

  const renderClearControls = () => {
    clearControls.replaceChildren();
    if (loading || loadError) return;
    if (entries.length === 0) {
      const disabled = el('button', 'btn btn-outline-danger btn-sm', 'Clear all');
      disabled.type = 'button';
      disabled.disabled = true;
      clearControls.append(disabled);
      return;
    }
    if (!clearArmed) {
      const clearButton = el('button', 'btn btn-outline-danger btn-sm', 'Clear all');
      clearButton.type = 'button';
      clearButton.setAttribute('aria-label', `Clear all ${entries.length} saved memory entries`);
      clearButton.addEventListener('click', () => {
        clearArmed = true;
        renderClearControls();
        clearControls.querySelector('button')?.focus();
      });
      clearControls.append(clearButton);
      return;
    }
    const prompt = el(
      'span',
      'small text-danger',
      `Clear all ${entries.length} saved ${entries.length === 1 ? 'entry' : 'entries'}?`
    );
    const confirmButton = el('button', 'btn btn-danger btn-sm', 'Confirm clear all');
    confirmButton.type = 'button';
    confirmButton.disabled = saving;
    confirmButton.addEventListener('click', () => void handleClear(confirmButton));
    const cancelButton = el('button', 'btn btn-outline-secondary btn-sm', 'Cancel');
    cancelButton.type = 'button';
    cancelButton.addEventListener('click', () => {
      clearArmed = false;
      renderClearControls();
      clearControls.querySelector('button')?.focus();
    });
    clearControls.append(prompt, confirmButton, cancelButton);
  };

  const handleDelete = async (entry, button) => {
    if (saving) return;
    saving = true;
    button.disabled = true;
    try {
      const result = await memoryStore.remove(entry.id);
      if (!result?.ok) {
        setFeedback(result?.message || 'Saved memory could not be updated.', true);
        notify(result?.message || 'Saved memory could not be updated.', true);
        return;
      }
      entries = Array.isArray(result.entries) ? result.entries : entries;
      if (editingId === entry.id) editingId = null;
      clearArmed = false;
      saving = false;
      render();
      setFeedback('Saved entry deleted.');
    } catch (_) {
      setFeedback('Saved memory could not be updated. Try again.', true);
      notify('Saved memory could not be updated.', true);
    } finally {
      if (saving) {
        saving = false;
        button.disabled = false;
        renderClearControls();
      }
    }
  };

  const handleUpdate = async (entry, input, saveButton, cancelButton) => {
    if (saving) return;
    saving = true;
    saveButton.disabled = true;
    cancelButton.disabled = true;
    try {
      const result = await memoryStore.update(entry.id, input.value);
      if (!result?.ok) {
        setFeedback(result?.message || 'That saved entry could not be updated.', true);
        input.focus();
        return;
      }
      entries = Array.isArray(result.entries) ? result.entries : entries;
      editingId = null;
      saving = false;
      render();
      setFeedback('Saved changes.');
      list.querySelector('button')?.focus();
    } catch (_) {
      setFeedback('That saved entry could not be updated. Try again.', true);
    } finally {
      if (saving) {
        saving = false;
        saveButton.disabled = false;
        cancelButton.disabled = false;
        renderClearControls();
      }
    }
  };

  const handleClear = async (button) => {
    if (saving) return;
    saving = true;
    button.disabled = true;
    try {
      const result = await memoryStore.clear();
      if (!result?.ok) {
        setFeedback(result?.message || 'Saved memory could not be cleared.', true);
        notify(result?.message || 'Saved memory could not be cleared.', true);
        return;
      }
      entries = [];
      editingId = null;
      clearArmed = false;
      saving = false;
      render();
      setFeedback('All saved memory cleared.');
      notify('All saved memory cleared.');
      addInput.focus();
    } catch (_) {
      setFeedback('Saved memory could not be cleared. Try again.', true);
    } finally {
      if (saving) {
        saving = false;
        renderClearControls();
      }
    }
  };

  const renderList = () => {
    list.replaceChildren();
    if (loading) {
      list.append(el('p', 'text-secondary-emphasis small mb-0', 'Loading saved memory…'));
      return;
    }
    if (loadError) {
      list.append(
        el(
          'p',
          'text-danger small mb-0',
          'Saved memory could not be loaded. Reload Options to try again.'
        )
      );
      return;
    }
    if (entries.length === 0) {
      list.append(
        el(
          'p',
          'text-secondary-emphasis small mb-0',
          'No saved memory yet. Add a fact or preference to use in chats.'
        )
      );
      return;
    }
    const ordered = [...entries].sort((left, right) =>
      String(right.updatedAt || '').localeCompare(String(left.updatedAt || ''))
    );
    for (const entry of ordered) {
      const row = el('div', 'd-flex gap-2 flex-wrap align-items-start border rounded p-2 mb-2');
      row.setAttribute('role', 'listitem');
      if (editingId === entry.id) {
        const inputId = `memoryEditInput-${entry.id}`;
        const label = el('label', 'visually-hidden', 'Edit saved memory entry');
        label.htmlFor = inputId;
        const input = el('input', 'form-control form-control-sm flex-grow-1');
        input.id = inputId;
        input.type = 'text';
        input.maxLength = MEMORY_CAPS.maxTextChars;
        input.value = entry.text;
        input.setAttribute('aria-label', 'Edit saved memory entry');
        const saveButton = el('button', 'btn btn-primary btn-sm', 'Save');
        saveButton.type = 'button';
        saveButton.setAttribute('aria-label', 'Save changes to saved memory entry');
        const cancelButton = el('button', 'btn btn-outline-secondary btn-sm', 'Cancel');
        cancelButton.type = 'button';
        cancelButton.addEventListener('click', () => {
          editingId = null;
          render();
          list.querySelector('button')?.focus();
        });
        saveButton.addEventListener(
          'click',
          () => void handleUpdate(entry, input, saveButton, cancelButton)
        );
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void handleUpdate(entry, input, saveButton, cancelButton);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            cancelButton.click();
          }
        });
        row.append(label, input, saveButton, cancelButton);
      } else {
        const text = el('span', 'flex-grow-1 text-break', entry.text);
        const editButton = el('button', 'btn btn-outline-secondary btn-sm', 'Edit');
        editButton.type = 'button';
        editButton.setAttribute('aria-label', `Edit saved memory: ${truncateLabel(entry.text)}`);
        editButton.addEventListener('click', () => {
          editingId = entry.id;
          clearArmed = false;
          render();
          const editInput = list.querySelector(`#memoryEditInput-${entry.id}`);
          editInput?.focus();
          editInput?.select?.();
        });
        const deleteButton = el('button', 'btn btn-outline-danger btn-sm', 'Delete');
        deleteButton.type = 'button';
        deleteButton.setAttribute(
          'aria-label',
          `Delete saved memory: ${truncateLabel(entry.text)}`
        );
        deleteButton.addEventListener('click', () => void handleDelete(entry, deleteButton));
        row.append(text, editButton, deleteButton);
      }
      list.append(row);
    }
  };

  const render = () => {
    countText.textContent = loading
      ? 'Loading saved memory…'
      : loadError
        ? 'Saved memory unavailable'
        : `${entries.length} of ${MEMORY_CAPS.maxEntries} saved`;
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

  toggle.addEventListener('change', () => {
    const desired = toggle.checked;
    toggle.disabled = true;
    void memoryStore
      .setEnabled(desired)
      .then((result) => {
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
      })
      .catch(() => {
        toggle.checked = !desired;
        setFeedback('Memory setting could not be saved. Try again.', true);
      })
      .finally(() => {
        toggle.disabled = loading || loadError;
      });
  });

  addForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (saving || loading || loadError) return;
    saving = true;
    addButton.disabled = true;
    setControlsEnabled();
    void memoryStore
      .add(addInput.value)
      .then((result) => {
        if (!result?.ok) {
          setFeedback(result?.message || 'That fact could not be saved.', true);
          addInput.focus();
          return;
        }
        entries = Array.isArray(result.entries) ? result.entries : entries;
        clearArmed = false;
        addInput.value = '';
        saving = false;
        render();
        setFeedback(result.duplicate ? 'Updated the existing saved entry.' : 'Saved.');
        addInput.focus();
      })
      .catch(() => {
        setFeedback('That fact could not be saved. Try again.', true);
      })
      .finally(() => {
        if (saving) {
          saving = false;
          render();
        }
      });
  });

  addInput.addEventListener('input', () => {
    if (feedback.getAttribute('role') === 'alert') setFeedback('');
  });

  const storageOnChanged = globalThis.chrome?.storage?.onChanged;
  if (!storage && !store && typeof storageOnChanged?.addListener === 'function') {
    storageOnChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes?.[MEMORY_ENTRIES_KEY] || changes?.[MEMORY_ENABLED_KEY]) {
        void refresh();
      }
    });
  }

  void refresh();
  return { refresh };
}
