import { expect, it } from 'vitest';
import {
  formatPageElement,
  normalizePageActionHttpUrl,
  normalizePageElement,
  normalizePageSnapshot,
  parsePageActionUrl,
  sanitizePageActionUrl,
} from '../src/utils/pageDom.js';
import { diffPageActionSnapshots } from '../src/utils/pageActionScopeDiff.js';
import {
  makeActSnapshotMutationStateKey,
  makeActSnapshotStateKey,
} from '../src/act/ActWorkingMemory.js';
import {
  ACT_SCOPE_DIFF_CASES,
  ACT_STATE_KEY_CASES,
  PAGE_ACTION_URL_CASES,
  PAGE_DOM_ELEMENT_CASES,
  PAGE_DOM_SNAPSHOT_CASES,
} from './fixtures/pageDomParityCases.js';
import parityFixture from './fixtures/pageDomParity.json';
const parseView = (parsed) =>
  parsed
    ? {
        href: parsed.href,
        origin: parsed.origin,
        protocol: parsed.protocol,
        username: parsed.username,
        password: parsed.password,
        pathname: parsed.pathname,
        search: parsed.search,
        hash: parsed.hash,
        host: parsed.host,
      }
    : null;
const json = (value) => JSON.stringify(value);
// Expected values were generated from the pre-optimization implementation at 4a8f164. Comparing
// serialized output keeps the exact property order and undefined/omitted distinction.
it('normalizes and formats every element case byte-for-byte like the pre-optimization code', () => {
  for (const testCase of PAGE_DOM_ELEMENT_CASES) {
    const expected = parityFixture.element[testCase.id];
    expect(json(normalizePageElement(testCase.raw, testCase.index)), testCase.id).toBe(
      expected.normalized
    );
    expect(json(formatPageElement(normalizePageElement(testCase.raw, testCase.index)))).toBe(
      expected.formatted
    );
  }
});
it('normalizes every snapshot case byte-for-byte like the pre-optimization code', () => {
  for (const testCase of PAGE_DOM_SNAPSHOT_CASES) {
    expect(json(normalizePageSnapshot(testCase.input)), testCase.id).toBe(
      parityFixture.snapshot[testCase.id]
    );
  }
});
it('keeps URL parsing, sanitizing, and HTTP normalization byte-for-byte', () => {
  for (const testCase of PAGE_ACTION_URL_CASES) {
    const expected = parityFixture.url[testCase.id];
    expect(json(parseView(parsePageActionUrl(testCase.value, testCase.options))), testCase.id).toBe(
      expected.parsed
    );
    expect(json(sanitizePageActionUrl(testCase.value)), testCase.id).toBe(expected.sanitized);
    expect(json(normalizePageActionHttpUrl(testCase.value)), testCase.id).toBe(expected.http);
  }
});
it('keeps the full and targeted-mutation snapshot state keys byte-for-byte', () => {
  for (const testCase of ACT_STATE_KEY_CASES) {
    const expected = parityFixture.state[testCase.id];
    expect(makeActSnapshotStateKey(testCase.snapshot), testCase.id).toBe(expected.full);
    expect(makeActSnapshotMutationStateKey(testCase.snapshot), testCase.id).toBe(expected.mutation);
    expect(makeActSnapshotMutationStateKey(testCase.snapshot), `${testCase.id} mutation view`).toBe(
      makeActSnapshotStateKey({
        ...testCase.snapshot,
        focusedElement: null,
        scroll: null,
        scrollContainers: [],
      })
    );
  }
});
it('reuses the cached full state key and recomputes the mutation key', () => {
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
    scrollContainers: [],
    elements: [element],
    formNotices: [],
  };
  const full = makeActSnapshotStateKey(snapshot);
  const readsAfterFull = elementReads;
  expect(readsAfterFull).toBeGreaterThan(0);
  const mutation = makeActSnapshotMutationStateKey(snapshot);
  const readsAfterMutation = elementReads;
  expect(readsAfterMutation).toBeGreaterThan(readsAfterFull);
  for (let call = 0; call < 4; call += 1) {
    expect(makeActSnapshotStateKey(snapshot)).toBe(full);
  }
  // The full key reuses its cached serialization; the mutation key must not.
  expect(elementReads).toBe(readsAfterMutation);
  expect(makeActSnapshotMutationStateKey(snapshot)).toBe(mutation);
  expect(elementReads).toBeGreaterThan(readsAfterMutation);
});
it('reflects in-place snapshot content changes in the mutation key', () => {
  const snapshot = {
    url: 'https://example.test/list',
    fingerprint: 'fp-1',
    scroll: { x: 0, y: 0 },
    scrollContainers: [],
    elements: [{ index: 0, tag: 'button', label: 'A' }],
    formNotices: [{ index: 0, text: 'note' }],
  };
  const before = makeActSnapshotMutationStateKey(snapshot);
  snapshot.elements[0].label = 'B';
  const afterElement = makeActSnapshotMutationStateKey(snapshot);
  expect(afterElement).not.toBe(before);
  snapshot.formNotices[0].text = 'changed note';
  expect(makeActSnapshotMutationStateKey(snapshot)).not.toBe(afterElement);
});
it('normalizes non-boolean sensitive flags in scope diffs', () => {
  const before = {
    snapshotId: 's1',
    elements: [{ index: 0, tag: 'input', label: 'A', sensitive: 'false' }],
  };
  const after = {
    snapshotId: 's1',
    elements: [{ index: 0, tag: 'input', label: 'B', sensitive: 'false' }],
  };
  const diff = diffPageActionSnapshots(before, after);
  expect(diff.changes).toHaveLength(1);
  expect(diff.changes[0].sensitive).toBe(false);
});
it('invalidates the mutation key on fingerprint and element collection changes only', () => {
  const snapshot = {
    snapshotId: 's',
    url: 'https://example.test/list',
    routeId: 'abcdef01',
    fingerprint: 'fp-1',
    scroll: { x: 0, y: 0 },
    scrollContainers: [{ key: 'k', index: 0, top: 1, left: 2 }],
    focusedElement: { index: 2, tag: 'input', label: 'F' },
    elements: [{ index: 0, tag: 'button', label: 'A', value: '' }],
    formNotices: [],
  };
  const full = makeActSnapshotStateKey(snapshot);
  const mutation = makeActSnapshotMutationStateKey(snapshot);
  snapshot.scroll.y = 240;
  snapshot.focusedElement = { index: 3, tag: 'input', label: 'G' };
  snapshot.scrollContainers = [];
  const fullAfterViewFields = makeActSnapshotStateKey(snapshot);
  expect(fullAfterViewFields).not.toBe(full);
  expect(makeActSnapshotMutationStateKey(snapshot)).toBe(mutation);
  snapshot.fingerprint = 'fp-2';
  expect(makeActSnapshotStateKey(snapshot)).not.toBe(fullAfterViewFields);
  expect(makeActSnapshotMutationStateKey(snapshot)).not.toBe(mutation);
  snapshot.fingerprint = 'fp-1';
  expect(makeActSnapshotStateKey(snapshot)).toBe(fullAfterViewFields);
  expect(makeActSnapshotMutationStateKey(snapshot)).toBe(mutation);
  const elements = snapshot.elements;
  snapshot.elements = [...elements, { index: 1, tag: 'button', label: 'B', value: '' }];
  expect(makeActSnapshotMutationStateKey(snapshot)).not.toBe(mutation);
  snapshot.elements = elements;
  expect(makeActSnapshotMutationStateKey(snapshot)).toBe(mutation);
});
it('diffs every scope case byte-for-byte like the pre-optimization code', () => {
  for (const testCase of ACT_SCOPE_DIFF_CASES) {
    expect(
      json(diffPageActionSnapshots(testCase.before, testCase.after, testCase.limits)),
      testCase.id
    ).toBe(parityFixture.diff[testCase.id]);
  }
});
