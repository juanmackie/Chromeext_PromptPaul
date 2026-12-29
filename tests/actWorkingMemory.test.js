import { describe, expect, it } from 'vitest';
import {
  createActWorkingMemory,
  makeActSnapshotStateKey,
  makeActTargetKey,
  recordActAction,
} from '../src/act/ActWorkingMemory.js';
import { recordPageTaskNote } from '../src/act/PageTaskMemory.js';
it('separates same-label controls by their stable hint', () => {
  const rowA = makeActTargetKey({ tag: 'button', role: 'button', label: 'Toggle', domId: 'row-a' });
  const rowB = makeActTargetKey({ tag: 'button', role: 'button', label: 'Toggle', domId: 'row-b' });
  expect(rowA).not.toBe(rowB);
});
it('keeps the key when only the label changes', () => {
  const before = makeActTargetKey({ tag: 'button', role: 'button', label: 'Open', domId: 'row-a' });
  const after = makeActTargetKey({ tag: 'button', role: 'button', label: 'Close', domId: 'row-a' });
  expect(after).toBe(before);
});
it('falls back to the label when no stable hint exists', () => {
  const open = makeActTargetKey({ tag: 'button', label: 'Open' });
  const close = makeActTargetKey({ tag: 'button', label: 'Close' });
  expect(open).not.toBe(close);
});
it('separates radio controls sharing a name by their label', () => {
  const monthly = makeActTargetKey({
    tag: 'input',
    type: 'radio',
    role: 'radio',
    name: 'plan',
    label: 'Monthly',
  });
  const annual = makeActTargetKey({
    tag: 'input',
    type: 'radio',
    role: 'radio',
    name: 'plan',
    label: 'Annual',
  });
  expect(monthly).not.toBe(annual);
});
describe('makeActSnapshotStateKey', () => {
  it('changes for control, value, and scroll deltas with a constant fingerprint', () => {
    const base = {
      snapshotId: 'snap-1',
      url: 'https://example.test/form',
      fingerprint: 'constant-top-frame',
      scroll: { x: 0, y: 0 },
      elements: [{ index: 0, tag: 'button', label: 'Details', value: '' }],
      formNotices: [],
    };
    const key = makeActSnapshotStateKey(base);
    expect(key).toBeTruthy();
    expect(makeActSnapshotStateKey({ ...base })).toBe(key);
    expect(
      makeActSnapshotStateKey({
        ...base,
        elements: [{ ...base.elements[0], value: 'Cedar' }],
      })
    ).not.toBe(key);
    expect(makeActSnapshotStateKey({ ...base, scroll: { x: 0, y: 240 } })).not.toBe(key);
    expect(
      makeActSnapshotStateKey({
        ...base,
        elements: [...base.elements, { index: 1, tag: 'button', label: 'Next', value: '' }],
      })
    ).not.toBe(key);
  });
  it('reuses the cached key for the same snapshot object', () => {
    let elementReads = 0;
    const element = { index: 0, tag: 'button', label: 'Details' };
    Object.defineProperty(element, 'value', {
      enumerable: true,
      get() {
        elementReads += 1;
        return '';
      },
    });
    const snapshot = {
      url: 'https://example.test/form',
      fingerprint: 'constant-top-frame',
      scroll: { x: 0, y: 0 },
      elements: [element],
      formNotices: [],
    };
    const key = makeActSnapshotStateKey(snapshot);
    const readsAfterFirst = elementReads;
    expect(readsAfterFirst).toBeGreaterThan(0);
    expect(makeActSnapshotStateKey(snapshot)).toBe(key);
    expect(elementReads).toBe(readsAfterFirst);
  });
  it('recomputes after in-place snapshot mutation and restores on revert', () => {
    const snapshot = {
      url: 'https://example.test/form',
      routeId: 'route-1',
      fingerprint: 'constant-top-frame',
      scroll: { x: 0, y: 0 },
      elements: [{ index: 0, tag: 'button', label: 'Details', value: '' }],
      formNotices: [],
    };
    const key = makeActSnapshotStateKey(snapshot);
    snapshot.fingerprint = 'changed-top-frame';
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
    snapshot.fingerprint = 'constant-top-frame';
    expect(makeActSnapshotStateKey(snapshot)).toBe(key);
    snapshot.routeId = 'route-2';
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
    snapshot.routeId = 'route-1';
    snapshot.url = 'https://example.test/next';
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
    snapshot.url = 'https://example.test/form';
    snapshot.scroll.y = 240;
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
    snapshot.scroll.y = 0;
    snapshot.elements.push({ index: 1, tag: 'button', label: 'Next', value: '' });
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
    snapshot.elements.pop();
    expect(makeActSnapshotStateKey(snapshot)).toBe(key);
    const elements = snapshot.elements;
    snapshot.elements = [...elements];
    expect(makeActSnapshotStateKey(snapshot)).toBe(key);
    snapshot.elements = [...elements, { index: 1, tag: 'button', label: 'Next', value: '' }];
    expect(makeActSnapshotStateKey(snapshot)).not.toBe(key);
  });
});

describe('recordActAction toggle detection', () => {
  const click = (memory, overrides = {}) =>
    recordActAction(memory, {
      action: 'page_click',
      targetKey: 'target-1',
      target: { tag: 'button', label: 'Toggle' },
      receipt: { disposition: 'delivered_verified' },
      ...overrides,
    });
  it('does not block a target from toast-only effects', () => {
    const memory = createActWorkingMemory();
    click(memory, {
      beforeFingerprint: 'aaaa',
      afterFingerprint: 'bbbb',
      scopeDiff: { changes: [{ kind: 'added' }] },
    });
    click(memory, {
      beforeFingerprint: 'bbbb',
      afterFingerprint: 'cccc',
      scopeDiff: { changes: [{ kind: 'added' }] },
    });
    const third = click(memory, {
      beforeFingerprint: 'cccc',
      afterFingerprint: 'dddd',
      scopeDiff: { changes: [{ kind: 'added' }] },
    });
    expect([third.toggleDetected, memory.toggleBlockedTargetKey]).toEqual([false, '']);
  });
  it('blocks a real toggle that returns to the prior state', () => {
    const memory = createActWorkingMemory();
    click(memory, { beforeFingerprint: 'aaaa', afterFingerprint: 'bbbb' });
    const second = click(memory, { beforeFingerprint: 'bbbb', afterFingerprint: 'aaaa' });
    expect([second.toggleDetected, memory.toggleBlockedTargetKey]).toEqual([true, 'target-1']);
  });
  it('blocks a before/after pair repeated three times', () => {
    const memory = createActWorkingMemory();
    click(memory, { beforeFingerprint: 'aaaa', afterFingerprint: 'bbbb' });
    click(memory, { beforeFingerprint: 'aaaa', afterFingerprint: 'bbbb' });
    const third = click(memory, { beforeFingerprint: 'aaaa', afterFingerprint: 'bbbb' });
    expect(third.toggleDetected).toBe(true);
  });
});

describe('recordPageTaskNote tabId normalization', () => {
  it('preserves null and undefined tabId instead of coercing to 0', () => {
    const run = { pageActions: { notes: [] } };
    expect(recordPageTaskNote(run, 'first note', null).note.tabId).toBeNull();
    expect(recordPageTaskNote(run, 'second note', undefined).note.tabId).toBeNull();
    expect(recordPageTaskNote(run, 'third note', 7).note.tabId).toBe(7);
    expect(recordPageTaskNote(run, 'fourth note', 0).note.tabId).toBe(0);
    expect(recordPageTaskNote(run, 'fifth note', 'invalid').note.tabId).toBeNull();
  });
});
