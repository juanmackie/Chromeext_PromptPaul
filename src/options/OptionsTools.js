/** @fileoverview User-defined tool editing, invocation settings, and import/export. @module OptionsTools */
import { MAX_IMPORTED_RECORDS } from './OptionsLimits.js';
import { escapeHtml } from '../utils/domSanitizer.js';
import { createUniqueId } from '../utils/ids.js';
import { normalizeToolDefinition } from '../utils/validation.js';
import * as dom from './OptionsDom.js';
const FIELDS = {
  name: { id: 'toolName' },
  description: { id: 'toolDescription' },
  parameters: { id: 'toolParameters' },
  endpointUrl: { id: 'toolEndpointUrl' },
  httpMethod: { id: 'toolHttpMethod', trim: false },
  id: { id: 'toolId', trim: false },
};
export function normalizeToolsForImport(importedTools) {
  if (!Array.isArray(importedTools)) return { valid: false, reason: 'format' };
  if (importedTools.length > MAX_IMPORTED_RECORDS) return { valid: false, reason: 'too_many' };
  const tools = importedTools
    .map((tool) => normalizeToolDefinition(tool))
    .filter((entry) => entry.valid)
    .map((entry) => entry.value);
  return { valid: true, tools, skippedCount: importedTools.length - tools.length };
}
export function setupToolHandlers({ setButtonLoading }) {
  const saveBtn = dom.byId('saveTool');
  const clearBtn = dom.byId('clearToolForm');
  const tableBody = document.querySelector('#toolsTable tbody');
  function loadTools() {
    chrome.storage.local.get(['promptPaulTools'], (result) => {
      tableBody.innerHTML = (result.promptPaulTools || [])
        .map(
          (tool) =>
            `<tr><td data-label="Name">${escapeHtml(tool.name)}</td><td data-label="Description">${escapeHtml(tool.description)}</td><td data-label="Actions"><button class="edit-tool-btn" data-id="${escapeHtml(tool.id)}">Edit</button><button class="delete-tool-btn" data-id="${escapeHtml(tool.id)}">Delete</button></td></tr>`
        )
        .join('');
    });
  }
  const clearToolForm = () => {
    dom.resetFormFields(FIELDS);
    dom.showStatus('Tool form cleared.');
  };
  tableBody?.addEventListener('click', (event) => {
    const button = event.target.closest?.('button');
    if (!button) return;
    const toolId = button.dataset.id;
    if (button.classList.contains('edit-tool-btn')) {
      chrome.storage.local.get(['promptPaulTools'], (result) => {
        if (chrome.runtime.lastError) {
          console.error('Error loading tool for edit:', chrome.runtime.lastError.message);
          return dom.showError('Error loading tool data.');
        }
        const tool = (result.promptPaulTools || []).find((entry) => entry.id === toolId);
        if (tool)
          dom.writeFormFields(FIELDS, {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters || '',
            endpointUrl: tool.endpointUrl || '',
            httpMethod: tool.httpMethod || '',
            id: tool.id,
          });
      });
    } else if (button.classList.contains('delete-tool-btn')) {
      if (!confirm('Are you sure you want to delete this tool?')) return;
      chrome.storage.local.get(['promptPaulTools'], (result) => {
        if (chrome.runtime.lastError) {
          console.error('Error loading tools for delete:', chrome.runtime.lastError.message);
          return dom.showError('Error loading tool data.');
        }
        const tools = (result.promptPaulTools || []).filter((entry) => entry.id !== toolId);
        chrome.storage.local.set({ promptPaulTools: tools }, () => {
          if (chrome.runtime.lastError) {
            console.error('Error deleting tool:', chrome.runtime.lastError.message);
            return dom.showError('Error deleting tool.');
          }
          dom.showStatus('Tool deleted.');
          loadTools();
          dom.populateToolDropdown();
          if (dom.byId('toolId').value === toolId) clearToolForm();
        });
      });
    }
  });
  saveBtn?.addEventListener('click', () => {
    setButtonLoading(saveBtn, true);
    const fields = dom.readFormFields(FIELDS);
    const normalized = normalizeToolDefinition({
      name: fields.name,
      description: fields.description,
      parameters: fields.parameters,
      endpointUrl: fields.endpointUrl,
      httpMethod: fields.httpMethod,
    });
    if (!normalized.valid) {
      dom.showError(normalized.error);
      setButtonLoading(saveBtn, false);
      return;
    }
    const record = {
      name: normalized.value.name,
      description: normalized.value.description,
      parameters: normalized.value.parameters,
      endpointUrl: normalized.value.endpointUrl,
      httpMethod: normalized.value.httpMethod,
    };
    chrome.storage.local.get(['promptPaulTools'], (result) => {
      const tools = result.promptPaulTools || [];
      const now = new Date().toISOString();
      const nextTools = fields.id
        ? tools.map((tool) =>
            tool.id === fields.id ? { ...tool, ...record, lastUpdated: now } : tool
          )
        : [
            ...tools,
            { id: createUniqueId('tool'), ...record, createdAt: now, lastUpdated: now },
          ].slice(0, MAX_IMPORTED_RECORDS);
      dom
        .setLocal({ promptPaulTools: nextTools })
        .then(() => {
          dom.showStatus(fields.id ? 'Tool updated.' : 'Tool added.');
          loadTools();
          dom.populateToolDropdown();
          clearToolForm();
        })
        .catch((error) =>
          dom.showError(`Tool could not be saved: ${error.message}. Your draft is preserved.`)
        )
        .finally(() => setButtonLoading(saveBtn, false));
    });
  });
  clearBtn?.addEventListener('click', clearToolForm);
  dom.byId('exportTools').addEventListener('click', () =>
    dom.exportStorageJson('promptPaulTools', 'prompt_paul_tools.json', (tools) => ({
      version: 1,
      tools,
    }))
  );
  dom.byId('importTools').addEventListener('click', () => dom.byId('importToolsFile').click());
  dom.byId('importToolsFile').addEventListener('change', (event) => {
    const file = event.target.files[0];
    if (!file) return;
    dom.importStorageJson(file, {
      sizeError: 'Tool import file is too large.',
      storageKey: 'promptPaulTools',
      recordsKey: 'tools',
      prepare: normalizeToolsForImport,
      beforeSave: (imported) => {
        if (imported.skippedCount > 0)
          dom.showStatus(
            `Skipped ${imported.skippedCount} invalid or reserved tool(s).`,
            false,
            true
          );
      },
      merge: (existing, imported) => {
        for (const tool of imported.tools) {
          const index = existing.findIndex((entry) => entry.id === tool.id);
          const now = new Date().toISOString();
          if (index > -1) existing[index] = { ...existing[index], ...tool, lastUpdated: now };
          else
            existing.push({
              ...tool,
              id: tool.id || createUniqueId('tool'),
              createdAt: tool.createdAt || now,
              lastUpdated: now,
            });
        }
        return existing;
      },
      afterImport: () => {
        loadTools();
        dom.populateToolDropdown();
      },
    });
  });
  loadTools();
}
