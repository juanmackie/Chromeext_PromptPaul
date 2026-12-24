/** @fileoverview Source-tab ownership rules for chat attachments. */
/** @module ChatTabOwnership */
// prettier-ignore
export const shouldReleaseSelectionTabId = ({ selectionOwnsTabId, pageAttached = false, mediaAttached = false, documentAttached = false } = {}) =>
  Boolean(selectionOwnsTabId) && !pageAttached && !mediaAttached && !documentAttached;
