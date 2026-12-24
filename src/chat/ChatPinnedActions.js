/** @fileoverview Pinned quick-action buttons in the sidebar overflow menu. */
/** @module ChatPinnedActions */
import { loadingManager } from '../../loadingManager.js';
import { el, localStoreGet } from './ChatDom.js';
// prettier-ignore
export function createPinnedActionsController(chat) {
  const { refs } = chat;
  async function renderPinnedActions() {
    const container = refs.pinnedActionsContainer;
    if (!container) return;
    container.innerHTML = '';
    try {
      const { pinnedQuickActions, instructions } = await localStoreGet(['pinnedQuickActions', 'instructions']);
      const currentPins = pinnedQuickActions || [];
      const allInstructions = instructions || [];
      if (currentPins.length === 0) return;
      for (const pinId of currentPins) {
        const instruction = allInstructions.find((inst) => inst.id === pinId);
        if (!instruction) continue;
        const button = el('button', {
          className: 'quick-action-button pinned-action-item',
          dataset: { instructionId: instruction.id },
          text: instruction.name || 'Untitled prompt',
          title: instruction.name,
          on: {
            click: () => {
              const instructionToExecute = allInstructions.find((inst) => inst.id === button.dataset.instructionId);
              if (!instructionToExecute) {
                loadingManager.showToast('Error: Could not find instruction details.', 'error');
                return;
              }
              chat.executeSelectedTextInstruction(instructionToExecute);
            },
          },
        });
        container.appendChild(button);
      }
    } catch (error) {
      console.error('Error rendering pinned actions:', error);
      loadingManager.showToast('Error loading pinned actions.', 'error');
    }
  }
  renderPinnedActions();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.pinnedQuickActions || changes.instructions)) renderPinnedActions();
  });
  return { renderPinnedActions };
}
