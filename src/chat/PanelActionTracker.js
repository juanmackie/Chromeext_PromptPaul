/** @fileoverview Bounded identity memory for side-panel commands. */
/** @module PanelActionTracker */
export const DEFAULT_PANEL_ACTION_HISTORY_LIMIT = 32;
export class PanelActionTracker {
  constructor(limit = DEFAULT_PANEL_ACTION_HISTORY_LIMIT) {
    this.limit = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_PANEL_ACTION_HISTORY_LIMIT;
    this.order = [];
    this.seen = new Set();
  }
  has = (actionId) => Boolean(actionId) && this.seen.has(actionId);
  record(actionId) {
    if (!actionId || this.seen.has(actionId)) return;
    this.seen.add(actionId);
    this.order.push(actionId);
    while (this.order.length > this.limit) this.seen.delete(this.order.shift());
  }
  accept(actionId) {
    if (this.has(actionId)) return false;
    this.record(actionId);
    return true;
  }
}
