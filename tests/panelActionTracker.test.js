import { expect, it } from 'vitest';
import {
  DEFAULT_PANEL_ACTION_HISTORY_LIMIT,
  PanelActionTracker,
} from '../src/chat/PanelActionTracker.js';
it('ignores a redelivered older action after newer ones', () => {
  const tracker = new PanelActionTracker();
  expect([tracker.accept('A'), tracker.accept('B')]).toEqual([true, true]);
  expect([tracker.accept('A'), tracker.accept('B')]).toEqual([false, false]);
});
it('evicts the oldest ids past the limit', () => {
  const tracker = new PanelActionTracker(2);
  expect([tracker.accept('A'), tracker.accept('B')]).toEqual([true, true]);
  expect([tracker.accept('C'), tracker.has('A')]).toEqual([true, false]);
  expect([tracker.accept('A'), tracker.has('B'), tracker.has('C')]).toEqual([true, false, true]);
});
it('defaults to the bounded history limit', () => {
  const tracker = new PanelActionTracker();
  for (let i = 0; i < DEFAULT_PANEL_ACTION_HISTORY_LIMIT + 1; i += 1) {
    expect(tracker.accept(`action-${i}`)).toBe(true);
  }
  expect(tracker.has('action-0')).toBe(false);
  expect(tracker.has(`action-${DEFAULT_PANEL_ACTION_HISTORY_LIMIT}`)).toBe(true);
});
it('keeps requests without an action id unchanged', () => {
  const tracker = new PanelActionTracker();
  expect([tracker.accept(null), tracker.accept(undefined)]).toEqual([true, true]);
  expect([tracker.accept(''), tracker.has(null), tracker.has('')]).toEqual([true, false, false]);
});
