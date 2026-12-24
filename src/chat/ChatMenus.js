/** @fileoverview Side-panel preset menu, custom-prompts dropdown, slash-command */
/** @module ChatMenus */
import { loadingManager } from '../../loadingManager.js';
import { buildExplainPrompt } from '../prompts.js';
import { PRESET_MODES } from './ChatSelectionController.js';
import { getChatSkills } from './ChatLazy.js';
import { btn, chromeStorageGet, el, queryBackground, spanEl } from './ChatDom.js';
function createFloatingMenu({ id, position, populate }) {
  let menu = null;
  let visible = false;
  const ensure = () => {
    if (!menu) {
      menu = el('div', { id });
      document.body.appendChild(menu);
    }
    return menu;
  };
  const reveal = (node) => {
    position(node);
    node.style.display = 'block';
    visible = true;
  };
  return {
    get visible() {
      return visible;
    },
    contains: (target) => Boolean(menu?.contains(target)),
    show: () => {
      const node = ensure();
      const result = populate?.(node);
      if (result && typeof result.then === 'function')
        return Promise.resolve(result).then(() => reveal(node));
      reveal(node);
      return Promise.resolve();
    },
    hide: () => {
      if (menu) menu.style.display = 'none';
      visible = false;
    },
    reposition: () => {
      if (visible && menu) position(menu);
    },
  };
}
export function createMenusController(chat) {
  const { refs } = chat;
  const userInput = refs.userInput;
  let slashMenuVisible = false;
  let slashMenu = null;
  let slashCandidates = [];
  let slashActiveIndex = 0;
  let cachedSkills = [];
  let cachedSlashCommands = [];
  let slashLoaded = false;
  const positionBelow = (anchor) => (menu) => {
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    menu.style.left = `${rect.left}px`;
    menu.style.top = `${rect.bottom + 4}px`;
  };
  const presetMenu = createFloatingMenu({
    id: 'preset-menu',
    position: positionBelow(refs.analyzeDropdown),
    populate: (menu) => {
      if (menu.children.length > 0) return;
      for (const preset of Object.values(PRESET_MODES))
        menu.appendChild(
          btn(
            preset.label,
            'preset-menu-item',
            () => {
              presetMenu.hide();
              chat.executeSelectedTextMode(preset.key);
            },
            { dataset: { mode: preset.key } }
          )
        );
    },
  });
  const customPromptsMenu = createFloatingMenu({
    id: 'custom-prompts-menu',
    position: positionBelow(refs.customPromptsDropdown),
    populate: async (menu) => {
      menu.innerHTML = '';
      const { instructions, pinnedQuickActions } = await chromeStorageGet('local', [
        'instructions',
        'pinnedQuickActions',
      ]);
      const allInstructions = instructions || [];
      const pinnedIds = new Set(pinnedQuickActions || []);
      if (allInstructions.length === 0) {
        menu.innerHTML =
          '<div class="custom-prompt-item" style="color:var(--ext-muted-foreground);font-style:italic;cursor:default;">No custom prompts</div>';
        return;
      }
      const sorted = [...allInstructions].sort(
        (a, b) =>
          Number(pinnedIds.has(b.id)) - Number(pinnedIds.has(a.id)) ||
          (a.name || '').localeCompare(b.name || '')
      );
      for (const instruction of sorted) {
        const isPinned = pinnedIds.has(instruction.id);
        const iconLetter = instruction.name ? instruction.name[0].toUpperCase() : '?';
        menu.appendChild(
          el(
            'button',
            {
              className: 'custom-prompt-item' + (isPinned ? ' pinned' : ''),
              on: {
                click: () => {
                  customPromptsMenu.hide();
                  chat.executeSelectedTextInstruction(instruction);
                },
              },
            },
            spanEl(iconLetter, 'custom-prompt-icon'),
            instruction.name || 'Untitled prompt'
          )
        );
      }
    },
  });
  async function refreshSlashCandidates() {
    const resp = await queryBackground(
      { action: 'getSkills' },
      { skills: [], slashCommands: [] }
    ).catch(() => ({}));
    cachedSkills = resp?.skills || [];
    cachedSlashCommands = resp?.slashCommands || [];
  }
  function createSlashMenu() {
    if (!slashMenu) {
      slashMenu = el('div', { id: 'slash-command-menu' });
      document.body.appendChild(slashMenu);
    }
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
    const prefix = slashIdx !== -1 ? val.slice(0, slashIdx) : '';
    input.value = `${prefix}${candidate.label} `;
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
    const { buildSlashCandidates: build, filterSlashCandidates: filter } =
      (await getChatSkills()) || {};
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
      menu.appendChild(
        el(
          'button',
          {
            className: 'slash-menu-item' + (idx === 0 ? ' active' : ''),
            dataset: { index: idx },
            on: { click: () => acceptSlash(candidate) },
          },
          spanEl(candidate.label, 'slash-menu-name'),
          candidate.description ? spanEl(candidate.description, 'slash-menu-desc') : null
        )
      );
    });
    slashCandidates = filtered;
    positionSlashMenu();
    menu.style.display = 'block';
    slashMenuVisible = true;
  }
  function init() {
    refs.analyzeDropdown?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (presetMenu.visible) presetMenu.hide();
      else void presetMenu.show();
    });
    refs.customPromptsDropdown?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (customPromptsMenu.visible) customPromptsMenu.hide();
      else void customPromptsMenu.show();
    });
    document.addEventListener('click', (e) => {
      if (presetMenu.visible && !presetMenu.contains(e.target)) presetMenu.hide();
      if (
        customPromptsMenu.visible &&
        !customPromptsMenu.contains(e.target) &&
        !refs.customPromptsDropdown?.contains(e.target)
      )
        customPromptsMenu.hide();
      if (slashMenuVisible && slashMenu && !slashMenu.contains(e.target) && e.target !== userInput)
        hideSlashMenu();
    });
    const repositionMenus = () => {
      presetMenu.reposition();
      customPromptsMenu.reposition();
    };
    window.addEventListener('scroll', repositionMenus, true);
    window.addEventListener('resize', repositionMenus);
    for (const [button, handler] of [
      [refs.analyzeButton, () => chat.executeLastSelectedMode()],
      [refs.proofreadButton, () => chat.executeSelectedTextMode('proofread')],
      [
        refs.explainButton,
        () =>
          chat.runSelectedTextPrompt(buildExplainPrompt('selected text'), 'auto', 'run Explain'),
      ],
      [
        refs.selectedTextRemoveButton,
        () => {
          chat.clearSelectedTextState();
          loadingManager.showToast(
            'Selected text detached: actions now continue the conversation',
            'info'
          );
        },
      ],
    ])
      button?.addEventListener('click', handler);
    const slashKeyActions = {
      ArrowDown: () => moveSlashActive(1),
      ArrowUp: () => moveSlashActive(-1),
      Enter: () => acceptSlash(slashCandidates[slashActiveIndex]),
      Tab: () => acceptSlash(slashCandidates[slashActiveIndex]),
      Escape: hideSlashMenu,
    };
    userInput?.addEventListener('keydown', (event) => {
      if (slashMenuVisible && slashKeyActions[event.key]) {
        event.preventDefault();
        slashKeyActions[event.key]();
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !userInput.disabled) {
        event.preventDefault();
        chat.sendMessage();
      }
    });
    userInput?.addEventListener('input', async () => {
      const match = userInput.value.match(/^\/(\S*)$/);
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
  }
  return { init };
}
