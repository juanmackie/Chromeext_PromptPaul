/**
 * @fileoverview Source-tab ownership when the selection chip is cleared.
 * @module chatTabOwnership.test
 */

import { describe, expect, it } from 'vitest';
import { shouldReleaseSelectionTabId } from '../src/chat/ChatTabOwnership.js';

describe('shouldReleaseSelectionTabId', () => {
  it('releases the tab when the selection is the only attachment', () => {
    expect(shouldReleaseSelectionTabId({ selectionOwnsTabId: true })).toBe(true);
  });

  it.each(['pageAttached', 'mediaAttached', 'documentAttached'])(
    'keeps the tab while %s still needs it',
    (attachment) => {
      expect(shouldReleaseSelectionTabId({ selectionOwnsTabId: true, [attachment]: true })).toBe(
        false
      );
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
    expect(shouldReleaseSelectionTabId({ selectionOwnsTabId: false, pageAttached: true })).toBe(
      false
    );
    expect(shouldReleaseSelectionTabId()).toBe(false);
  });
});
