/** @fileoverview Context menu build queue and click routing for all modalities. @module contextMenus */
import { CONTEXT_MENU_PROMPTS } from '../prompts.js';
import { NOTCH_MAX_PAGE_CHARS, NOTCH_MAX_SELECTION_CHARS } from './messageUtils.js';
import { buildMediaData, openSidePanelForTab, sendPanelMessage } from './panelTabs.js';
import { trackConfiguredInstructionUsage, trackErrorEvent } from './analytics.js';
const MODALITIES = ['selection', 'image', 'video', 'audio'];
const PROMPT_IDS = 'summarize analyze explain polish shorten formal casual proofread'.split(' ');
const menuTitle = (id) => (id === 'proofread' ? 'Proof Read' : id[0].toUpperCase() + id.slice(1));
const menu = (id, title, extra = {}) => ({ id, title, contexts: MODALITIES, ...extra });
const sendPanelText = (tabId, selectedText, extra = {}) =>
  sendPanelMessage({ action: 'setSelectedText', selectedText, tabId, ...extra });
const createMenu = (menuConfig) =>
  new Promise((resolve) => {
    chrome.contextMenus.create(menuConfig, () => {
      const error = chrome.runtime.lastError;
      if (error) console.warn(`Menu creation error for '${menuConfig.id}':`, error.message);
      resolve();
    });
  });
const removeAllMenus = () =>
  new Promise((resolve) => chrome.contextMenus.removeAll(() => resolve()));
async function createAllMenus(instructions = []) {
  const seenIds = new Set();
  const customMenus = [];
  for (const instruction of instructions || []) {
    const menuId = `custom_${instruction.id}`;
    if (seenIds.has(menuId)) {
      console.warn(`Skipping duplicate instruction ID: ${menuId}`);
      continue;
    }
    seenIds.add(menuId);
    customMenus.push(menu(menuId, instruction.name, { parentId: 'customInstructions' }));
  }
  const menus = [
    menu('oneoff_instruction', 'One-off Instruction'),
    menu('start_chat', 'Start Chat'),
    menu('prompt_paul', 'Query Prompt Paul'),
    ...PROMPT_IDS.map((id) => menu(id, menuTitle(id), { parentId: 'prompt_paul' })),
    menu('customInstructions', 'Custom Instructions'),
    ...customMenus,
    { id: 'separator', type: 'separator', contexts: MODALITIES },
    menu('manageInstructions', 'Manage Custom Instructions'),
  ];
  for (const item of menus) await createMenu(item);
}
const trackMenuInstruction = (instruction, tools, source) =>
  trackConfiguredInstructionUsage({ instruction, tools, source }).catch(() => {});
export function createMenuController({ executeTabContentExtraction }) {
  let activeRebuild = null;
  let dirty = false;
  let latestReason = 'unknown';
  const rebuildUnifiedMenus = async () => {
    const { instructions } = await chrome.storage.local.get(['instructions']);
    await removeAllMenus();
    await createAllMenus(instructions);
  };
  const rebuildMenus = async (initialReason) => {
    let reason = initialReason;
    try {
      for (;;) {
        dirty = false;
        try {
          await rebuildUnifiedMenus();
          console.log(`Menu rebuilt: ${reason}`);
        } catch (err) {
          console.error(`Menu rebuild failed (${reason}):`, err);
        }
        if (!dirty) return;
        reason = latestReason;
      }
    } finally {
      activeRebuild = null;
    }
  };
  const queueMenuRebuild = (reason = 'unknown') => {
    latestReason = reason;
    if (activeRebuild) {
      dirty = true;
      return activeRebuild;
    }
    activeRebuild = rebuildMenus(reason);
    return activeRebuild;
  };
  const handleContextMenuClick = async (info, tab) => {
    if (!info || typeof info !== 'object' || !tab || !Number.isInteger(tab.id) || tab.id < 0) {
      console.warn('Context menu invoked from invalid tab context - ignoring');
      return;
    }
    try {
      await openSidePanelForTab(tab.id, tab.windowId);
      const isMediaContext = ['image', 'video', 'audio'].includes(info.mediaType);
      const mediaUrl = typeof info.srcUrl === 'string' ? info.srcUrl.trim().slice(0, 2_048) : '';
      const mediaType = isMediaContext ? info.mediaType : 'text';
      const originalSelectionText = String(info.selectionText || '')
        .trim()
        .slice(0, NOTCH_MAX_SELECTION_CHARS);
      let promptContent = originalSelectionText;
      const contextType = originalSelectionText
        ? 'selected_text'
        : isMediaContext
          ? 'media'
          : 'page_content';
      if (!isMediaContext && !originalSelectionText)
        try {
          const tabDataResponse = await executeTabContentExtraction(tab.id);
          if (tabDataResponse && tabDataResponse.success)
            promptContent = String(tabDataResponse.content || '')
              .trim()
              .slice(0, NOTCH_MAX_PAGE_CHARS);
        } catch (error) {
          console.error('Background: Exception while fetching tab content:', error.message);
          promptContent = '';
        }
      let mediaData = null;
      if (isMediaContext && mediaUrl) {
        const { data, error } = await buildMediaData(mediaUrl, mediaType);
        if (error)
          await trackErrorEvent('network', `media_${error?.name || 'err'}`).catch(() => {});
        mediaData = data;
        if (info.menuItemId !== 'oneoff_instruction')
          await sendPanelText(tab.id, '', { mediaData: { ...mediaData, loading: false } });
      }
      const menuItemId = info.menuItemId;
      if (menuItemId === 'manageInstructions') {
        chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
        return;
      }
      if (menuItemId === 'oneoff_instruction') {
        if (isMediaContext) await sendPanelText(tab.id, '', { mediaData });
        else await sendPanelText(tab.id, promptContent || '');
        return;
      }
      if (menuItemId === 'start_chat') {
        await sendPanelText(tab.id, promptContent || '', { fromStartChat: true, mediaData });
        return;
      }
      const sendAnalysis = (actionType, instructionId, instruction) =>
        sendPanelMessage({
          action: 'setMediaForAnalysis',
          mediaData: {
            ...mediaData,
            actionType,
            instructionId,
            promptRequest: { instruction, context: { type: contextType, text: promptContent } },
          },
          tabId: tab.id,
        });
      if (menuItemId.startsWith('custom_')) {
        const instructionId = menuItemId.replace('custom_', '');
        const { instructions = [] } = await chrome.storage.local.get(['instructions']);
        const instruction = instructions.find((entry) => entry.id === instructionId);
        if (!instruction) {
          console.error('Custom instruction not found for ID:', instructionId);
          return;
        }
        await trackMenuInstruction(
          instruction.name || 'custom',
          instruction.tool_choice,
          'custom_menu'
        );
        await sendAnalysis('custom', instructionId, instruction.content);
        return;
      }
      const commandPrompt = CONTEXT_MENU_PROMPTS[menuItemId];
      if (!commandPrompt) return;
      await trackMenuInstruction(menuItemId, [], 'predefined_menu');
      await sendAnalysis(menuItemId, null, commandPrompt);
    } catch (error) {
      console.error('Error in context menu click handler:', error);
    }
  };
  return { queueMenuRebuild, handleContextMenuClick };
}
