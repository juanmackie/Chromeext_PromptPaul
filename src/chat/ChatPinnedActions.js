/** @fileoverview Pinned quick-action buttons in the sidebar overflow menu. */
/** @module ChatPinnedActions */
import { loadingManager } from '../../loadingManager.js';
import { btn, localStoreGet } from './ChatDom.js';
export function createPinnedActionsController(chat) {
  const { refs } = chat;
  async function renderPinnedActions() {
    const container = refs.pinnedActionsContainer;
    if (!container) return;
    container.innerHTML = '';
    try {
      const { pinnedQuickActions, instructions } = await localStoreGet([
        'pinnedQuickActions',
        'instructions',
      ]);
      const currentPins = pinnedQuickActions || [];
      const allInstructions = instructions || [];
      if (currentPins.length === 0) return;
      for (const pinId of currentPins) {
        const instruction = allInstructions.find((inst) => inst.id === pinId);
        if (!instruction) continue;
        container.appendChild(
          btn(
            instruction.name || 'Untitled prompt',
            'quick-action-button pinned-action-item',
            () => chat.executeSelectedTextInstruction(instruction),
            { title: instruction.name, dataset: { instructionId: instruction.id } }
          )
        );
      }
    } catch (error) {
      console.error('Error rendering pinned actions:', error);
      loadingManager.showToast('Error loading pinned actions.', 'error');
    }
  }
  renderPinnedActions();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.pinnedQuickActions || changes.instructions))
      renderPinnedActions();
  });
  return { renderPinnedActions };
}
