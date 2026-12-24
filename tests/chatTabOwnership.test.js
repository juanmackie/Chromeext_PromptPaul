import { expect, it } from 'vitest';
import { shouldReleaseSelectionTabId } from '../src/chat/ChatTabOwnership.js';
import { eq } from './helpers/assertions.js';
it('releases the tab when the selection is the only attachment', () => {
  expect(shouldReleaseSelectionTabId({ selectionOwnsTabId: true })).toBe(true);
});
it.each(['pageAttached', 'mediaAttached', 'documentAttached'])(
  'keeps the tab while %s still needs it',
  (attachment) => {
    eq(shouldReleaseSelectionTabId({ selectionOwnsTabId: true, [attachment]: true }), false);
  }
);
it('keeps the tab with several other attachments', () => {
  expect(
    shouldReleaseSelectionTabId({
      selectionOwnsTabId: true,
      pageAttached: true,
      mediaAttached: true,
      documentAttached: true,
    })
  ).toBe(false);
});
it('does nothing when the selection did not own the tab', () => {
  expect(shouldReleaseSelectionTabId({ selectionOwnsTabId: false })).toBe(false);
  eq(shouldReleaseSelectionTabId({ selectionOwnsTabId: false, pageAttached: true }), false);
  expect(shouldReleaseSelectionTabId()).toBe(false);
});
