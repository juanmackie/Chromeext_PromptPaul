/**
 * @fileoverview Bounded identity memory for side-panel commands.
 *
 * The background delivery chain gives one action id to a command and all of
 * its retries/queued fallbacks. The panel must remember the most recent ids as
 * a set, not a single scalar: after A then B, a redelivered A is still a
 * duplicate and must not run twice.
 *
 * @module PanelActionTracker
 */

// Enough recent ids to cover retries and queued redelivery without unbounded
// growth in a long-lived side panel.
export const DEFAULT_PANEL_ACTION_HISTORY_LIMIT = 32;

export class PanelActionTracker {
  /**
   * @param {number} [limit] - Maximum remembered action ids (FIFO eviction).
   */
  constructor(limit = DEFAULT_PANEL_ACTION_HISTORY_LIMIT) {
    this.limit = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_PANEL_ACTION_HISTORY_LIMIT;
    this.order = [];
    this.seen = new Set();
  }

  /**
   * @param {string|null|undefined} actionId
   * @returns {boolean} True when this id was already accepted.
   */
  has(actionId) {
    return Boolean(actionId) && this.seen.has(actionId);
  }

  /**
   * Remember one id, evicting the oldest entries past the limit.
   * @param {string|null|undefined} actionId
   */
  record(actionId) {
    if (!actionId || this.seen.has(actionId)) return;
    this.seen.add(actionId);
    this.order.push(actionId);
    while (this.order.length > this.limit) {
      this.seen.delete(this.order.shift());
    }
  }

  /**
   * Accept an id at most once. Requests without an id are always accepted, so
   * callers that never had id-based dedupe keep their behavior.
   * @param {string|null|undefined} actionId
   * @returns {boolean} False for a duplicate, true otherwise.
   */
  accept(actionId) {
    if (this.has(actionId)) return false;
    this.record(actionId);
    return true;
  }
}
