/** @fileoverview Side-panel preset menu, custom-prompts dropdown, slash-command */
/** @module ChatMenus */
import { loadingManager } from '../../loadingManager.js';
import { buildExplainPrompt } from '../prompts.js';
import { PRESET_MODES } from './ChatSelectionController.js';
import { getChatSkills } from './ChatLazy.js';
import { el, queryBackground } from './ChatDom.js';
// prettier-ignore
export function createMenusController(chat) {
  const { refs } = chat;
  const userInput = refs.userInput;
  let presetMenuVisible = false;
  let presetMenu = null;
  let customPromptsMenuVisible = false;
  let customPromptsMenu = null;
  let slashMenuVisible = false;
  let slashMenu = null;
  let slashCandidates = [];
  let slashActiveIndex = 0;
  let cachedSkills = [];
  let cachedSlashCommands = [];
  let slashLoaded = false;
  function createPresetMenu() {
    if (presetMenu) return presetMenu;
    presetMenu = el('div', { id: 'preset-menu' });
    for (const preset of Object.values(PRESET_MODES))
      presetMenu.appendChild(
        el('button', {
          className: 'preset-menu-item',
          dataset: { mode: preset.key },
          text: preset.label,
          on: {
            click: () => {
              hidePresetMenu();
              chat.executeSelectedTextMode(preset.key);
            },
          },
        })
      );
    document.body.appendChild(presetMenu);
    return presetMenu;
  }
  function positionMenu(menu, anchor) {
    const rect = anchor.getBoundingClientRect();
    menu.style.left = `${rect.left}px`;
    menu.style.top = `${rect.bottom + 4}px`;
  }
  function hidePresetMenu() {
    if (presetMenu) presetMenu.style.display = 'none';
    presetMenuVisible = false;
  }
  function showPresetMenu() {
    const menu = createPresetMenu();
    positionMenu(menu, refs.analyzeDropdown);
    menu.style.display = 'block';
    presetMenuVisible = true;
  }
  function createCustomPromptsMenu() {
    if (customPromptsMenu) return customPromptsMenu;
    customPromptsMenu = el('div', { id: 'custom-prompts-menu' });
    document.body.appendChild(customPromptsMenu);
    return customPromptsMenu;
  }
  async function populateCustomPromptsMenu() {
    const menu = createCustomPromptsMenu();
    menu.innerHTML = '';
    const { instructions, pinnedQuickActions } = await new Promise((resolve) => {
      chrome.storage.local.get(['instructions', 'pinnedQuickActions'], resolve);
    });
    const allInstructions = instructions || [];
    const pinnedIds = new Set(pinnedQuickActions || []);
    if (allInstructions.length === 0) {
      menu.innerHTML = '<div class="custom-prompt-item" style="color:var(--ext-muted-foreground);font-style:italic;cursor:default;">No custom prompts</div>';
      return;
    }
    const sorted = [...allInstructions].sort((a, b) => {
      const aPinned = pinnedIds.has(a.id);
      const bPinned = pinnedIds.has(b.id);
      if (aPinned && !bPinned) return -1;
      if (!aPinned && bPinned) return 1;
      return (a.name || '').localeCompare(b.name || '');
    });
    for (const instruction of sorted) {
      const isPinned = pinnedIds.has(instruction.id);
      const iconLetter = instruction.name ? instruction.name[0].toUpperCase() : '?';
      const item = el(
        'button',
        {
          className: 'custom-prompt-item' + (isPinned ? ' pinned' : ''),
          on: {
            click: () => {
              hideCustomPromptsMenu();
              chat.executeSelectedTextInstruction(instruction);
            },
          },
        },
        el('span', { className: 'custom-prompt-icon', text: iconLetter }),
        instruction.name || 'Untitled prompt'
      );
      menu.appendChild(item);
    }
  }
  function hideCustomPromptsMenu() {
    if (customPromptsMenu) customPromptsMenu.style.display = 'none';
    customPromptsMenuVisible = false;
  }
  async function showCustomPromptsMenu() {
    await populateCustomPromptsMenu();
    positionMenu(customPromptsMenu, refs.customPromptsDropdown);
    customPromptsMenu.style.display = 'block';
    customPromptsMenuVisible = true;
  }
  async function refreshSlashCandidates() {
    try {
      const resp = await queryBackground({ action: 'getSkills' }, { skills: [], slashCommands: [] });
      cachedSkills = resp?.skills || [];
      cachedSlashCommands = resp?.slashCommands || [];
    } catch {
      cachedSkills = [];
      cachedSlashCommands = [];
    }
  }
  function createSlashMenu() {
    if (slashMenu) return slashMenu;
    slashMenu = el('div', { id: 'slash-command-menu' });
    document.body.appendChild(slashMenu);
    return slashMenu;
  }
  function positionSlashMenu() {
    if (!slashMenu) return;
    const wrapper = document.getElementById('input-wrapper');
    if (!wrapper) return;
    const rect = wrapper.getBoundingClientRect();
    slashMenu.style.left = `${rect.left}px`;
    slashMenu.style.bottom = `${window.innerHeight - rect.top + 4}px`;
    slashMenu.style.top = 'auto';
  }
  function hideSlashMenu() {
    if (slashMenu) slashMenu.style.display = 'none';
    slashMenuVisible = false;
    slashActiveIndex = 0;
    slashLoaded = false;
  }
  function acceptSlash(candidate) {
    if (!candidate) return;
    const input = userInput || document.getElementById('user-input');
    if (!input) return;
    const val = input.value;
    const slashIdx = val.indexOf('/');
    input.value = slashIdx !== -1 ? val.slice(0, slashIdx) + candidate.label + ' ' : candidate.label + ' ';
    hideSlashMenu();
    input.focus();
  }
  function moveSlashActive(delta) {
    if (!slashMenuVisible || slashCandidates.length === 0) return;
    const items = slashMenu.querySelectorAll('.slash-menu-item');
    if (items.length === 0) return;
    items[slashActiveIndex]?.classList.remove('active');
    slashActiveIndex = (slashActiveIndex + delta + items.length) % items.length;
    items[slashActiveIndex]?.classList.add('active');
    items[slashActiveIndex]?.scrollIntoView({ block: 'nearest' });
  }
  async function updateSlashMenu(query) {
    const menu = createSlashMenu();
    const { buildSlashCandidates: build, filterSlashCandidates: filter } = (await getChatSkills()) || {};
    if (!build || !filter) return;
    const filtered = filter(query, build(cachedSkills, cachedSlashCommands));
    menu.innerHTML = '';
    slashActiveIndex = 0;
    if (filtered.length === 0) {
      menu.style.display = 'none';
      slashMenuVisible = false;
      return;
    }
    filtered.forEach((candidate, idx) => {
      const item = el(
        'button',
        {
          className: 'slash-menu-item' + (idx === 0 ? ' active' : ''),
          dataset: { index: idx },
          on: { click: () => acceptSlash(candidate) },
        },
        el('span', { className: 'slash-menu-name', text: candidate.label }),
        candidate.description ? el('span', { className: 'slash-menu-desc', text: candidate.description }) : null
      );
      menu.appendChild(item);
    });
    slashCandidates = filtered;
    positionSlashMenu();
    menu.style.display = 'block';
    slashMenuVisible = true;
  }
  function init() {
    refs.analyzeDropdown?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (presetMenuVisible) hidePresetMenu();
      else showPresetMenu();
    });
    refs.customPromptsDropdown?.addEventListener('click', (e) => {
      e.stopPropagation();
      customPromptsMenuVisible ? hideCustomPromptsMenu() : showCustomPromptsMenu();
    });
    document.addEventListener('click', (e) => {
      if (presetMenuVisible && !presetMenu?.contains(e.target)) hidePresetMenu();
      if (customPromptsMenuVisible && !customPromptsMenu?.contains(e.target) && !refs.customPromptsDropdown?.contains(e.target)) hideCustomPromptsMenu();
    });
    window.addEventListener(
      'scroll',
      () => {
        if (presetMenuVisible && presetMenu && refs.analyzeDropdown) positionMenu(presetMenu, refs.analyzeDropdown);
        if (customPromptsMenuVisible && customPromptsMenu && refs.customPromptsDropdown) positionMenu(customPromptsMenu, refs.customPromptsDropdown);
      },
      true
    );
    window.addEventListener('resize', () => {
      if (presetMenuVisible && presetMenu && refs.analyzeDropdown) positionMenu(presetMenu, refs.analyzeDropdown);
      if (customPromptsMenuVisible && customPromptsMenu && refs.customPromptsDropdown) positionMenu(customPromptsMenu, refs.customPromptsDropdown);
    });
    refs.analyzeButton?.addEventListener('click', () => {
      chat.executeLastSelectedMode();
    });
    refs.proofreadButton?.addEventListener('click', () => {
      chat.executeSelectedTextMode('proofread');
    });
    refs.explainButton?.addEventListener('click', async () => {
      await chat.runSelectedTextPrompt(buildExplainPrompt('selected text'), 'auto', 'run Explain');
    });
    refs.selectedTextRemoveButton?.addEventListener('click', () => {
      chat.clearSelectedTextState();
      loadingManager.showToast('Selected text detached: actions now continue the conversation', 'info');
    });
    userInput?.addEventListener('keydown', (event) => {
      if (slashMenuVisible) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          moveSlashActive(1);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          moveSlashActive(-1);
          return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          acceptSlash(slashCandidates[slashActiveIndex]);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          hideSlashMenu();
          return;
        }
      }
      if (event.key === 'Enter' && !event.shiftKey && !userInput.disabled) {
        event.preventDefault();
        chat.sendMessage();
      }
    });
    userInput?.addEventListener('input', async () => {
      const val = userInput.value;
      const match = val.match(/^\/(\S*)$/);
      if (!match) {
        hideSlashMenu();
        return;
      }
      await getChatSkills();
      if (!slashLoaded) {
        await refreshSlashCandidates();
        slashLoaded = true;
      }
      await updateSlashMenu(match[1]);
    });
    document.addEventListener('click', (e) => {
      if (slashMenuVisible && slashMenu && !slashMenu.contains(e.target) && e.target !== userInput) hideSlashMenu();
    });
  }
  return { init };
}
