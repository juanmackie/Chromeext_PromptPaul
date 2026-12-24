import { describe, expect, it } from 'vitest';
import {
  createActWorkingMemory,
  makeActSnapshotStateKey,
  makeActTargetKey,
  recordActAction,
} from '../src/act/ActWorkingMemory.js';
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
