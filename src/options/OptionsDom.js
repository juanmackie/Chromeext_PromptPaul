/** @fileoverview Shared DOM, storage, form, export/import, confirmation, and status helpers for the Options page modules. Safe to import in Node. @module OptionsDom */
import { MAX_IMPORT_FILE_BYTES, MAX_IMPORTED_RECORDS } from './OptionsLimits.js';
import { storageGet, storageSet } from '../utils/chromeStorageAccess.js';
export const byId = (id) => document.getElementById(id);
const toast = (message, type) => {
  if (typeof window !== 'undefined' && typeof window.showToast === 'function')
    window.showToast(message, type);
};
export const showError = (message) => showStatus(message, true);
export const showStatus = (message, isError = false) =>
  toast(message, isError ? 'error' : 'success');
export const showInfo = (message) => toast(message, 'info');
export function showConfirmModal(message, title = 'Confirm', confirmText = 'Confirm') {
  return new Promise((resolve) => {
    const modal = byId('confirmModal');
    const okBtn = byId('confirm-modal-ok');
    const cancelBtn = byId('confirm-modal-cancel');
    const Modal = window.bootstrap?.Modal;
    if (!modal || !okBtn || !cancelBtn || !Modal) {
      console.error('Options: Confirmation modal is unavailable.');
      return resolve(false);
    }
    byId('confirm-modal-title').textContent = title;
    byId('confirm-modal-message').textContent = message;
    okBtn.textContent = confirmText;
    const controller = new AbortController();
    let instance = null;
    const finish = (confirmed) => {
      controller.abort();
      instance?.hide();
      resolve(confirmed);
    };
    try {
      instance = Modal.getOrCreateInstance(modal);
      okBtn.addEventListener('click', () => finish(true), { signal: controller.signal });
      cancelBtn.addEventListener('click', () => finish(false), { signal: controller.signal });
      modal.addEventListener('hidden.bs.modal', () => finish(false), { signal: controller.signal });
      instance.show();
    } catch (error) {
      console.error('Options: Unable to show confirmation modal:', error);
      controller.abort();
      resolve(false);
    }
  });
}
export const setChromeStorage = (storageArea, values) => storageSet(storageArea, values);
export const getChromeStorage = (storageArea, keys) =>
  storageGet(storageArea, keys).catch(() => ({}));
export const getLocal = (keys) => getChromeStorage(chrome.storage.local, keys);
export const setLocal = (values) => setChromeStorage(chrome.storage.local, values);
export const removeLocal = (key) =>
  new Promise((resolve, reject) =>
    chrome.storage.local.remove(key, () => {
      const error = chrome.runtime?.lastError;
      if (error) reject(new Error(error.message || 'Storage delete failed.'));
      else resolve();
    })
  );
export function watchLocalStorageChanges(keys, onChange) {
  const onChanged = globalThis.chrome?.storage?.onChanged;
  if (typeof onChanged?.addListener !== 'function') return;
  onChanged.addListener((changes, area) => {
    if (area && area !== 'local') return;
    if (!changes || keys.some((key) => changes[key])) onChange(changes);
  });
}
export async function loadRecords(storageKey, maxRecords, normalize) {
  const result = await getLocal([storageKey]);
  const raw = Array.isArray(result[storageKey]) ? result[storageKey] : [];
  const list = typeof normalize === 'function' ? raw.map(normalize).filter(Boolean) : raw;
  return maxRecords === undefined ? list : list.slice(0, maxRecords);
}
export function importStorageJson(file, config) {
  const recordsKey = config.recordsKey;
  const maxRecords = config.maxRecords ?? MAX_IMPORTED_RECORDS;
  const overflowMessage =
    config.overflowMessage || `Import contains more than ${maxRecords} ${recordsKey}.`;
  const successMessage =
    config.successMessage ||
    `${recordsKey[0].toUpperCase()}${recordsKey.slice(1)} imported successfully.`;
  readJsonFile(file, {
    sizeError: config.sizeError,
    parseError: config.parseError || 'Error reading or parsing import file.',
    onData: (data) => {
      if (data.version !== (config.version ?? 1) || !Array.isArray(data[recordsKey]))
        return showStatus(config.invalidMessage || 'Invalid import file format.', true);
      if (data[recordsKey].length > maxRecords) return showStatus(overflowMessage, true);
      const prepared = config.prepare(data[recordsKey]);
      config.beforeSave?.(prepared);
      getLocal([config.storageKey]).then((result) => {
        const existing = Array.isArray(result[config.storageKey])
          ? result[config.storageKey].slice(0, maxRecords)
          : [];
        const next = config.merge(existing, prepared).slice(0, maxRecords);
        setLocal({ [config.storageKey]: next })
          .then(() => {
            showStatus(
              typeof successMessage === 'function' ? successMessage(prepared) : successMessage,
              false
            );
            config.afterImport?.(next);
          })
          .catch((error) => showError(`Import failed: ${error.message}`));
      });
    },
  });
}
export function exportStorageJson(storageKey, filename, buildPayload) {
  getLocal([storageKey]).then((result) =>
    downloadJson(filename, buildPayload(result[storageKey] || []))
  );
}
export function downloadJson(filename, payload) {
  const encoded = encodeURIComponent(JSON.stringify(payload, null, 2));
  const anchor = document.createElement('a');
  anchor.setAttribute('href', `data:text/json;charset=utf-8,${encoded}`);
  anchor.setAttribute('download', filename);
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}
async function readJsonFile(file, { sizeError, parseError, onData }) {
  if (file.size > MAX_IMPORT_FILE_BYTES) {
    showStatus(sizeError, true);
    return;
  }
  try {
    onData(JSON.parse(await file.text()));
  } catch (error) {
    console.error(parseError, error);
    showStatus(parseError, true);
  }
}
export function readFormFields(fields) {
  const values = {};
  for (const [key, spec] of Object.entries(fields)) {
    const { id, checkbox = false, trim = true, fallback = '' } = spec;
    const field = byId(id);
    if (!field) values[key] = fallback;
    else if (checkbox) values[key] = Boolean(field.checked);
    else values[key] = trim ? (field.value ?? '').trim() : (field.value ?? '');
  }
  return values;
}
export function writeFormFields(fields, values) {
  for (const [key, spec] of Object.entries(fields)) {
    if (!(key in values)) continue;
    const { id, checkbox = false } = spec;
    const field = byId(id);
    if (!field) continue;
    if (checkbox) field.checked = Boolean(values[key]);
    else field.value = values[key] ?? '';
  }
}
export function resetFormFields(fields) {
  for (const spec of Object.values(fields)) {
    const { id, checkbox = false, fallback = '' } = spec;
    const field = byId(id);
    if (!field) continue;
    if (checkbox) field.checked = Boolean(fallback);
    else field.value = fallback;
  }
}
export function populateToolDropdown() {
  const select = document.getElementById('instructionToolChoice');
  if (!select) {
    console.error('instructionToolChoice dropdown not found!');
    return;
  }
  while (select.options.length > 2) select.remove(select.options.length - 1);
  getLocal(['promptPaulTools'])
    .then((result) => {
      const tools = result.promptPaulTools || [];
      if (!tools.length) return;
      const separator = new Option('------ Tools ------', '');
      separator.disabled = true;
      select.appendChild(separator);
      for (const tool of tools) select.appendChild(new Option(tool.name, tool.name));
    })
    .catch((error) => {
      console.error('Error loading tools for dropdown:', error);
      showStatus('Error loading tools for dropdown: ' + error.message, true);
    });
}
