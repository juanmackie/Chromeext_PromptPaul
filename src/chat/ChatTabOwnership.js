/**
 * @fileoverview Source-tab ownership rules for chat attachments.
 *
 * One `tabId` is shared by selection, loaded page, media, and pinned-action
 * handoffs. Clearing the selection chip may only release it when the selection
 * was the attachment that established it and nothing else still needs it.
 *
 * @module ChatTabOwnership
 */

/**
 * Whether clearing the selection must also release the source tab id.
 * @param {Object} options
 * @param {boolean} options.selectionOwnsTabId - The tab came from a selection handoff.
 * @param {boolean} [options.pageAttached] - A loaded page still holds the tab.
 * @param {boolean} [options.mediaAttached] - Media analysis still holds the tab.
 * @param {boolean} [options.documentAttached] - A pending document still holds the tab.
 * @returns {boolean}
 */
export function shouldReleaseSelectionTabId({
  selectionOwnsTabId,
  pageAttached = false,
  mediaAttached = false,
  documentAttached = false,
} = {}) {
  if (!selectionOwnsTabId) return false;
  return !pageAttached && !mediaAttached && !documentAttached;
}
