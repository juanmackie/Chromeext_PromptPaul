/** @fileoverview Side-panel preset menu, custom-prompts dropdown, and slash-command autocomplete. */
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
  let slashActiveItem = null;
  let slashCatalog = null;
  let slashCatalogPromise = null;
  let slashCatalogVersion = 0;
  let slashCatalogHoldUntil = 0;
  let slashCatalogRevision = -1;
  let slashStaleUpToRevision = -1;
  // Newest revision observed from any reply; a lower value means the background service worker
  // restarted and its counter reset, so the cache gate must be cleared to recover.
  let slashLastSeenRevision = -1;
  let slashHeldCatalog = null;
  let slashLoaded = false;
  let builtSlashCandidates = null;
  let builtSlashCatalog = null;
  let renderedSlashCandidates = null;
  let slashItemNodes = new Map();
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
  const SLASH_CACHE_CHANGE_HOLD_MS = 500;
  // customSkills is the only storage key that changes installed skills; built-ins ship with the
  // extension, so one listener covers every invalidation source for the slash catalog.
  function invalidateSlashCatalog() {
    // Remember the newest revision seen so a pre-reload response replayed after this point cannot be
    // mistaken for fresh; the background bumps its revision when the skill reload completes.
    slashStaleUpToRevision = Math.max(slashStaleUpToRevision, slashCatalogRevision);
    slashCatalog = null;
    slashCatalogPromise = null;
    slashCatalogVersion += 1;
    slashCatalogHoldUntil = Date.now() + SLASH_CACHE_CHANGE_HOLD_MS;
    slashCatalogRevision = -1;
    slashHeldCatalog = null;
    slashLoaded = false;
    builtSlashCandidates = null;
    builtSlashCatalog = null;
    renderedSlashCandidates = null;
    slashItemNodes = new Map();
    if (slashMenuVisible) hideSlashMenu();
  }
  const slashCatalogHasEntries = (catalog) =>
    Boolean(catalog && (catalog.skills.length > 0 || catalog.slashCommands.length > 0));
  const normalizeSlashCatalog = (response) => ({
    skills: Array.isArray(response?.skills) ? response.skills : [],
    slashCommands: Array.isArray(response?.slashCommands) ? response.slashCommands : [],
    revision: Number.isFinite(response?.revision) ? response.revision : null,
  });
  function loadSlashCatalog() {
    if (slashCatalog) return Promise.resolve(slashCatalog);
    if (slashCatalogPromise) return slashCatalogPromise;
    const version = slashCatalogVersion;
    const pending = queryBackground({ action: 'getSkills' }, { skills: [], slashCommands: [] })
      .catch(() => ({}))
      .then((response) => {
        const catalog = normalizeSlashCatalog(response);
        if (version !== slashCatalogVersion) return catalog;
        let revisionRegressed = false;
        if (catalog.revision !== null && catalog.revision < slashLastSeenRevision) {
          // Background revision regressed (service worker restart or a reply that predates the
          // latest reload). Clear the gate so the cache can recover, but do not cache this reply;
          // the next fetch is authoritative. Within the hold it is still retained for reuse.
          slashStaleUpToRevision = -1;
          slashCatalogRevision = -1;
          slashHeldCatalog = null;
          revisionRegressed = true;
        }
        if (catalog.revision !== null) slashLastSeenRevision = catalog.revision;
        // The background increments a monotonic revision on every skill reload, so a response whose
        // revision is unchanged from the last invalidation predates that reload and must not be
        // cached as fresh. A failed or empty startup response is likewise left uncached so a later
        // open can retry. Within the post-change hold the stale response is still retained so a
        // keystroke burst reuses it instead of issuing one fetch per keystroke.
        if (
          !revisionRegressed &&
          (catalog.revision === null || catalog.revision > slashStaleUpToRevision) &&
          slashCatalogHasEntries(catalog)
        ) {
          slashCatalog = catalog;
          slashCatalogRevision = catalog.revision;
          slashLoaded = true;
        } else if (slashCatalogHasEntries(catalog) && Date.now() < slashCatalogHoldUntil) {
          slashHeldCatalog = catalog;
        }
        return catalog;
      })
      .finally(() => {
        if (slashCatalogPromise === pending) slashCatalogPromise = null;
      });
    slashCatalogPromise = pending;
    return pending;
  }
  function ensureSlashCatalog() {
    if (slashLoaded && slashCatalog) return slashCatalog;
    if (slashHeldCatalog && Date.now() < slashCatalogHoldUntil) return slashHeldCatalog;
    return loadSlashCatalog();
  }
  function createSlashMenu() {
    if (!slashMenu) {
      slashMenu = el('div', { id: 'slash-command-menu' });
      slashMenu.style.display = 'none';
      slashMenu.style.opacity = '0';
      slashMenu.style.transform = 'translateY(100vh)';
      slashMenu.style.pointerEvents = 'none';
      slashMenu.style.visibility = 'hidden';
      slashMenu.setAttribute('aria-hidden', 'true');
      document.body.appendChild(slashMenu);
    }
    return slashMenu;
  }
  function positionSlashMenu() {
    if (!slashMenu) return;
    const wrapper = document.getElementById('input-wrapper');
    if (!wrapper) return;
    const rect = wrapper.getBoundingClientRect();
    const left = `${rect.left}px`;
    const bottom = `${window.innerHeight - rect.top + 4}px`;
    if (slashMenu.style.left !== left) slashMenu.style.left = left;
    if (slashMenu.style.bottom !== bottom) slashMenu.style.bottom = bottom;
    if (slashMenu.style.top !== 'auto') slashMenu.style.top = 'auto';
  }
  function hideSlashMenu() {
    // Keep the menu laid out while closed so reopening the same candidate list does not relayout
    // hundreds of suggestions. It is moved offscreen, hidden with visibility and pointer-events
    // (which do not affect layout, so a short panel cannot hit-test the invisible buttons), and
    // aria-hidden so it also leaves the a11y tree and the tab order.
    if (slashMenu && slashMenu.style.opacity !== '0') {
      if (slashMenu.contains(document.activeElement)) document.activeElement.blur();
      slashMenu.style.opacity = '0';
      slashMenu.style.transform = 'translateY(100vh)';
      slashMenu.style.pointerEvents = 'none';
      slashMenu.style.visibility = 'hidden';
      slashMenu.setAttribute('aria-hidden', 'true');
    }
    slashMenuVisible = false;
    slashActiveIndex = 0;
  }
  function acceptSlash(candidate) {
    if (!candidate || !userInput) return;
    const val = userInput.value;
    const slashIdx = val.indexOf('/');
    const prefix = slashIdx !== -1 ? val.slice(0, slashIdx) : '';
    userInput.value = `${prefix}${candidate.label} `;
    hideSlashMenu();
    userInput.focus();
  }
  function moveSlashActive(delta) {
    if (!slashMenuVisible || slashCandidates.length === 0) return;
    const items = slashMenu.querySelectorAll('.slash-menu-item');
    if (items.length === 0) return;
    items[slashActiveIndex]?.classList.remove('active');
    slashActiveIndex = (slashActiveIndex + delta + items.length) % items.length;
    slashActiveItem = items[slashActiveIndex] || null;
    slashActiveItem?.classList.add('active');
    slashActiveItem?.scrollIntoView({ block: 'nearest' });
  }
  const sameSlashCandidates = (first, second) => {
    if (first === second) return true;
    if (!first || !second || first.length !== second.length) return false;
    for (let index = 0; index < first.length; index += 1)
      if (first[index] !== second[index]) return false;
    return true;
  };
  function slashItemNode(candidate) {
    let node = slashItemNodes.get(candidate);
    if (!node) {
      node = el(
        'button',
        {
          className: 'slash-menu-item',
          // Arrow keys drive selection from the input, so items stay out of the tab order.
          tabIndex: -1,
          on: { click: () => acceptSlash(candidate) },
        },
        spanEl(candidate.label, 'slash-menu-name'),
        candidate.description ? spanEl(candidate.description, 'slash-menu-desc') : null
      );
      slashItemNodes.set(candidate, node);
    }
    return node;
  }
  function renderSlashCandidates(menu, filtered) {
    if (sameSlashCandidates(renderedSlashCandidates, filtered)) return;
    const fragment = document.createDocumentFragment();
    filtered.forEach((candidate, index) => {
      const node = slashItemNode(candidate);
      const datasetIndex = String(index);
      if (node.dataset.index !== datasetIndex) node.dataset.index = datasetIndex;
      fragment.appendChild(node);
    });
    menu.replaceChildren(fragment);
    renderedSlashCandidates = filtered;
  }
  function setSlashActiveItem(item) {
    if (slashActiveItem === item) return;
    slashActiveItem?.classList.remove('active');
    slashActiveItem = item;
    slashActiveItem?.classList.add('active');
  }
  async function updateSlashMenu(query, catalog) {
    const menu = createSlashMenu();
    const { buildSlashCandidates: build, filterSlashCandidates: filter } = await getChatSkills();
    if (!build || !filter) return;
    if (builtSlashCandidates === null || builtSlashCatalog !== catalog) {
      builtSlashCandidates = build(catalog.skills, catalog.slashCommands);
      builtSlashCatalog = catalog;
      renderedSlashCandidates = null;
      slashItemNodes = new Map();
    }
    const filtered = filter(query, builtSlashCandidates);
    slashCandidates = filtered;
    slashActiveIndex = 0;
    if (filtered.length === 0) {
      setSlashActiveItem(null);
      renderedSlashCandidates = null;
      menu.replaceChildren();
      hideSlashMenu();
      menu.style.display = 'none';
      return;
    }
    positionSlashMenu();
    renderSlashCandidates(menu, filtered);
    setSlashActiveItem(slashItemNodes.get(filtered[0]) || null);
    menu.style.display = 'block';
    menu.style.opacity = '1';
    menu.style.transform = '';
    menu.style.pointerEvents = 'auto';
    menu.style.visibility = 'visible';
    menu.removeAttribute('aria-hidden');
    if (menu.scrollTop !== 0) menu.scrollTop = 0;
    slashMenuVisible = true;
  }
  function init() {
    chrome.storage?.onChanged?.addListener?.((changes, area) => {
      if (area === 'local' && changes.customSkills) invalidateSlashCatalog();
    });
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
      const version = slashCatalogVersion;
      const catalog = await ensureSlashCatalog();
      if (version !== slashCatalogVersion) {
        hideSlashMenu();
        return;
      }
      await updateSlashMenu(match[1], catalog);
    });
  }
  return { init };
}
