/** @fileoverview Custom instruction editing, search, pinning, and import/export. @module OptionsInstructions */
import {
  MAX_IMPORTED_RECORDS as MAX_RECORDS,
  MAX_INSTRUCTION_CONTENT_CHARS as MAX_CONTENT,
  MAX_INSTRUCTION_NAME_CHARS as MAX_NAME,
  MAX_INSTRUCTION_TAG_CHARS as MAX_TAG,
} from './OptionsLimits.js';
import { escapeHtml } from '../utils/domSanitizer.js';
import { createUniqueId, hashString } from '../utils/ids.js';
import * as dom from './OptionsDom.js';
const FIELDS = {
  name: { id: 'instructionName' },
  content: { id: 'instructionContent' },
  tags: { id: 'instructionTags' },
  id: { id: 'instructionId', trim: false },
  toolChoice: { id: 'instructionToolChoice' },
  modalityText: { id: 'modalityText', checkbox: true, fallback: true },
  modalityImage: { id: 'modalityImage', checkbox: true },
  modalityVideo: { id: 'modalityVideo', checkbox: true },
  modalityAudio: { id: 'modalityAudio', checkbox: true },
};
const MODALITIES = ['text', 'image', 'video', 'audio'];
const ALLOWED_MODALITIES = new Set(MODALITIES);
const modalityField = (name) => `modality${name[0].toUpperCase()}${name.slice(1)}`;
const clip = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const trimTag = (tag) =>
  String(tag || '')
    .trim()
    .slice(0, 40);
const normalizeInstructionId = (value, fallback) => {
  const cleaned = String(value || '')
    .trim()
    .slice(0, 256)
    .toLowerCase();
  return (
    cleaned
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || fallback
  );
};
function parseTags(value) {
  if (Array.isArray(value)) return value.slice(0, 64).map(trimTag).filter(Boolean);
  return String(value || '')
    .slice(0, MAX_TAG)
    .split(/[,;\n|]+/g)
    .map((tag) => tag.trim())
    .filter(Boolean);
}
export function normalizeInstructionTags(value) {
  const seen = new Set();
  const tags = [];
  for (const raw of parseTags(value)) {
    const tag = raw.replace(/\s+/g, ' ');
    const key = tag.toLowerCase();
    if (!tag || seen.has(key) || tags.length === 12) continue;
    seen.add(key);
    tags.push(tag.slice(0, 40));
  }
  return tags;
}
export function normalizeInstructionRecord(instruction) {
  if (!instruction || typeof instruction !== 'object') return null;
  const name = String(instruction.name || '').trim();
  const content = String(instruction.content || '').trim();
  if (!name || !content || name.length > MAX_NAME || content.length > MAX_CONTENT) return null;
  const rawMods = Array.isArray(instruction.modalities)
    ? instruction.modalities.slice(0, 16).map((v) => String(v).trim())
    : [];
  const modalities = [...new Set(rawMods.filter((v) => ALLOWED_MODALITIES.has(v)))];
  const rawChoice = instruction.tool_choice;
  const arrayChoice = Array.isArray(rawChoice)
    ? rawChoice
        .slice(0, 16)
        .map((v) => String(v).trim().slice(0, 64))
        .filter(Boolean)
    : null;
  const toolChoice =
    arrayChoice || (typeof rawChoice === 'string' ? rawChoice.trim().slice(0, 64) : '');
  const createdAt =
    clip(instruction.createdAt, 128) ||
    clip(instruction.lastUpdated, 128) ||
    new Date().toISOString();
  const fallbackId = `inst_${hashString(`${name}\n${content}\n${createdAt}`)}`;
  return {
    id: normalizeInstructionId(instruction.id, fallbackId),
    name,
    content,
    tags: normalizeInstructionTags(instruction.tags || []),
    tool_choice: toolChoice || 'none',
    modalities: modalities.length ? modalities : ['text'],
    createdAt,
    lastUpdated: clip(instruction.lastUpdated, 128) || createdAt,
  };
}
function formatToolChoiceDisplay(toolChoice) {
  if (!toolChoice) return 'None';
  if (!Array.isArray(toolChoice))
    return String(toolChoice).charAt(0).toUpperCase() + String(toolChoice).slice(1);
  if (!toolChoice.length || toolChoice.includes('none')) return 'None';
  return toolChoice.includes('auto') ? 'Auto' : toolChoice.join(', ');
}
const toolChoiceFieldValue = (toolChoice) =>
  Array.isArray(toolChoice) ? toolChoice.join(', ') : toolChoice || 'none';
export function getInstructionSearchTerms(query) {
  return String(query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}
export function matchesInstructionSearch(instruction, queryTerms) {
  if (queryTerms.length === 0) return true;
  const tags = (instruction.tags || []).join(' ');
  const haystack = [
    instruction.name,
    instruction.content,
    formatToolChoiceDisplay(instruction.tool_choice),
    tags,
  ]
    .join(' ')
    .toLowerCase();
  return queryTerms.every((term) => haystack.includes(term));
}
function renderTagChips(tags) {
  if (!tags?.length)
    return '<span class="instruction-tag-chip" style="opacity: 0.72;">No tags</span>';
  return tags.map((tag) => `<span class="instruction-tag-chip">${escapeHtml(tag)}</span>`).join('');
}
export function setupInstructionHandlers() {
  const saveBtn = document.getElementById('saveInstruction');
  const clearBtn = document.getElementById('clearForm');
  const searchInput = document.getElementById('instructionSearch');
  const countEl = document.getElementById('instructionsCount');
  const tableBody = document.querySelector('#instructionsTable tbody');
  let instructions = [];
  let pinned = new Set();
  let searchQuery = '';
  function renderInstructions() {
    const terms = getInstructionSearchTerms(searchQuery);
    const visible = instructions
      .filter((item) => matchesInstructionSearch(item, terms))
      .sort((a, b) => {
        const aPinned = pinned.has(a.id);
        const bPinned = pinned.has(b.id);
        return aPinned !== bPinned
          ? aPinned
            ? -1
            : 1
          : (a.name || '').localeCompare(b.name || '');
      });
    const count =
      visible.length === instructions.length
        ? `${instructions.length} instruction${instructions.length === 1 ? '' : 's'}`
        : `${visible.length} of ${instructions.length} instructions`;
    if (countEl) countEl.textContent = count;
    tableBody.innerHTML = visible.length
      ? visible
          .map((inst) => {
            const isPinned = pinned.has(inst.id);
            return `<tr><td data-label="Name">${escapeHtml(inst.name)}</td><td data-label="Tags"><div class="instruction-tags-cell">${renderTagChips(inst.tags || [])}</div></td><td data-label="Content">${escapeHtml(inst.content)}</td><td data-label="Tool Choice">${escapeHtml(formatToolChoiceDisplay(inst.tool_choice))}</td><td data-label="Pin"><button class="pin-btn${isPinned ? ' pinned' : ''}" data-id="${escapeHtml(inst.id)}" title="${isPinned ? 'Unpin from Quick Actions' : 'Pin to Quick Actions'}"><span class="material-symbols-outlined">${isPinned ? 'keep_off' : 'push_pin'}</span></button></td><td data-label="Actions"><div class="instruction-actions"><button class="edit-btn" data-id="${escapeHtml(inst.id)}">Edit</button><button class="improve-btn" data-id="${escapeHtml(inst.id)}">Improve</button><button class="delete-btn" data-id="${escapeHtml(inst.id)}">Delete</button></div></td></tr>`;
          })
          .join('')
      : `<tr><td colspan="6" style="text-align:center;color:var(--ext-muted-foreground);padding:1.5rem;">${instructions.length === 0 ? 'No instructions yet.' : 'No instructions match your search.'}</td></tr>`;
  }
  const fillForm = (inst) => {
    const modalities = inst.modalities || ['text'];
    const values = {
      name: inst.name,
      content: inst.content,
      tags: (inst.tags || []).join(', '),
      id: inst.id,
      toolChoice: toolChoiceFieldValue(inst.tool_choice),
    };
    for (const name of MODALITIES) values[modalityField(name)] = modalities.includes(name);
    dom.writeFormFields(FIELDS, values);
  };
  async function improveInstruction(inst) {
    dom.showStatus('Improving instruction...');
    try {
      const response = await new Promise((resolve) =>
        chrome.runtime.sendMessage({ action: 'improveInstruction', prompt: inst.content }, resolve)
      );
      if (!response || response.success !== true || typeof response.content !== 'string') {
        const message =
          response?.capability === 'unsupported'
            ? response.error || 'Improve Instruction is not supported for this profile.'
            : response?.error || 'Improve request failed.';
        dom.showError('Failed to improve instruction: ' + message);
        return;
      }
      dom.writeFormFields(FIELDS, {
        name: inst.name,
        content: response.content.trim(),
        tags: (inst.tags || []).join(', '),
        id: inst.id,
      });
      dom.showStatus('Instruction improved. Review and save.');
    } catch (error) {
      console.error('Error improving instruction:', error);
      dom.showError('Failed to improve instruction: ' + error.message);
    }
  }
  tableBody?.addEventListener('click', (event) => {
    const button = event.target.closest?.('button');
    if (!button) return;
    const id = button.dataset.id;
    if (button.classList.contains('pin-btn')) {
      dom.getLocal(['pinnedQuickActions']).then((result) => {
        let list = result.pinnedQuickActions || [];
        const pinning = !list.includes(id);
        list = pinning ? [...list, id] : list.filter((item) => item !== id);
        dom
          .setLocal({ pinnedQuickActions: list })
          .then(() => {
            dom.showStatus(
              pinning
                ? 'Instruction pinned to Quick Actions.'
                : 'Instruction unpinned from Quick Actions.'
            );
            pinned = new Set(list);
            renderInstructions();
          })
          .catch((error) => dom.showError(`Could not update pin: ${error.message}`));
      });
      return;
    }
    const inst = instructions.find((item) => item.id === id);
    if (button.classList.contains('edit-btn')) {
      if (inst) fillForm(inst);
    } else if (button.classList.contains('delete-btn')) {
      if (!confirm('Are you sure you want to delete this instruction?')) return;
      void (async () => {
        const next = (await dom.loadRecords('instructions')).filter((item) => item.id !== id);
        dom
          .setLocal({ instructions: next })
          .then(() => {
            dom.showStatus('Instruction deleted.');
            refreshInstructions();
            if (dom.byId('instructionId').value === id) clearForm();
          })
          .catch((error) => dom.showError(`Instruction could not be deleted: ${error.message}`));
      })();
    } else if (button.classList.contains('improve-btn') && inst) void improveInstruction(inst);
  });
  function refreshInstructions() {
    dom.getLocal(['instructions', 'pinnedQuickActions']).then((result) => {
      instructions = (result.instructions || []).map(normalizeInstructionRecord).filter(Boolean);
      pinned = new Set(result.pinnedQuickActions || []);
      renderInstructions();
    });
  }
  saveBtn?.addEventListener('click', async () => {
    const fields = dom.readFormFields(FIELDS);
    const modalities = MODALITIES.filter((name) => fields[modalityField(name)]);
    if (!fields.name || !fields.content)
      return dom.showError('Instruction name and content are required.');
    if (fields.name.length > MAX_NAME || fields.content.length > MAX_CONTENT) {
      return dom.showError(
        `Instruction name must be ${MAX_NAME} characters or less and content must be ${MAX_CONTENT} characters or less.`
      );
    }
    const existing = await dom.loadRecords('instructions', MAX_RECORDS, normalizeInstructionRecord);
    const now = new Date().toISOString();
    const prior = existing.find((inst) => inst.id === fields.id);
    const saved = normalizeInstructionRecord({
      ...fields,
      id: fields.id || createUniqueId('inst'),
      tool_choice: fields.toolChoice || 'none',
      modalities,
      createdAt: prior?.createdAt || now,
      lastUpdated: now,
    });
    if (!saved) return dom.showError('Instruction could not be saved.');
    const next = fields.id
      ? existing.map((inst) => (inst.id === fields.id ? saved : inst))
      : [...existing, saved].slice(0, MAX_RECORDS);
    dom
      .setLocal({ instructions: next })
      .then(() => {
        dom.showStatus(fields.id ? 'Instruction updated.' : 'Instruction added.');
        refreshInstructions();
        dom.resetFormFields(FIELDS);
      })
      .catch((error) => dom.showError(`Instruction could not be saved: ${error.message}`));
  });
  async function clearForm() {
    const { name, content } = dom.readFormFields(FIELDS);
    if (name !== '' || content !== '') {
      const confirmed = await dom.showConfirmModal(
        'Clear the form? Unsaved changes will be lost.',
        'Clear Form',
        'Clear'
      );
      if (!confirmed) return;
    }
    dom.resetFormFields(FIELDS);
    dom.showStatus('Form cleared.');
  }
  clearBtn?.addEventListener('click', clearForm);
  document.getElementById('exportInstructions').addEventListener('click', () =>
    dom.exportStorageJson('instructions', 'prompt_paul_instructions.json', (instructions) => ({
      version: 1,
      instructions,
    }))
  );
  document
    .getElementById('importInstructions')
    .addEventListener('click', () => document.getElementById('importFile').click());
  document.getElementById('importFile').addEventListener('change', (event) => {
    const file = event.target.files[0];
    if (!file) return;
    dom.importStorageJson(file, {
      sizeError: 'Instruction import file is too large.',
      storageKey: 'instructions',
      recordsKey: 'instructions',
      prepare: (records) => records.map(normalizeInstructionRecord).filter(Boolean),
      merge: (existing, incoming) => {
        for (const inst of incoming) {
          const index = existing.findIndex((item) => item.id === inst.id);
          const now = new Date().toISOString();
          if (index > -1)
            existing[index] = {
              ...inst,
              createdAt: existing[index].createdAt || inst.createdAt,
              lastUpdated: now,
            };
          else
            existing.push({
              ...inst,
              id: inst.id || createUniqueId('inst'),
              createdAt: inst.createdAt || now,
              lastUpdated: now,
            });
        }
        return existing;
      },
      afterImport: refreshInstructions,
    });
  });
  refreshInstructions();
  dom.populateToolDropdown();
  searchInput?.addEventListener('input', (event) => {
    searchQuery = event.target.value || '';
    renderInstructions();
  });
  searchInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && searchInput.value) {
      searchInput.value = '';
      searchQuery = '';
      renderInstructions();
      event.preventDefault();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (!((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k')) return;
    event.preventDefault();
    searchInput?.focus();
    searchInput?.select();
  });
}
