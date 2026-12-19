/**
 * @fileoverview Bounded panel action identity tracking.
 * @module panelActionTracker.test
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PANEL_ACTION_HISTORY_LIMIT,
  PanelActionTracker,
} from '../src/chat/PanelActionTracker.js';

describe('PanelActionTracker', () => {
  it('ignores a redelivered older action after newer ones', () => {
    const tracker = new PanelActionTracker();
    expect(tracker.accept('A')).toBe(true);
    expect(tracker.accept('B')).toBe(true);
    expect(tracker.accept('A')).toBe(false);
    expect(tracker.accept('B')).toBe(false);
  });

  it('evicts the oldest ids past the limit', () => {
    const tracker = new PanelActionTracker(2);
    expect(tracker.accept('A')).toBe(true);
    expect(tracker.accept('B')).toBe(true);
    expect(tracker.accept('C')).toBe(true);
    expect(tracker.has('A')).toBe(false);
    expect(tracker.accept('A')).toBe(true);
    expect(tracker.has('B')).toBe(false);
    expect(tracker.has('C')).toBe(true);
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
    expect(tracker.accept(null)).toBe(true);
    expect(tracker.accept(undefined)).toBe(true);
    expect(tracker.accept('')).toBe(true);
    expect(tracker.has(null)).toBe(false);
    expect(tracker.has('')).toBe(false);
  });
});
