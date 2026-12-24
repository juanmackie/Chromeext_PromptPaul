/** @fileoverview Bounded indexed page-region and snapshot-diff measurements.
 * @module pageActionScopeDiff */
import { utf8ByteLength } from './pageDom.js';
export const PAGE_SCOPE_DIFF_CAPS = Object.freeze({
  maxRegions: 12,
  maxElementsPerRegion: 32,
  maxChanges: 64,
});
const COMPARABLE_ELEMENT_KEYS = Object.freeze(
  (
    'index tag role label region disabled checked expanded haspopup selected pressed current ' +
    'valuePresent value sensitive'
  ).split(' ')
);
function boundedText(value, maxLength = 120) {
  return String(value ?? '')
    .replace(/[\u0000\u0008\u000b\u000c\u000e-\u001f]/gu, '') // eslint-disable-line no-control-regex
    .trim()
    .slice(0, maxLength);
}
const boundedNumber = (value, fallback = 0) =>
  Number.isInteger(value) && value >= 0 ? value : fallback;
const boundedLimit = (value, fallback) =>
  Math.min(fallback, Math.max(1, Number(value) || fallback));
const elementIndex = (element, index) => boundedNumber(element?.index, index);
function safeElementMetadata(element, index) {
  return {
    index: elementIndex(element, index),
    tag: boundedText(element?.tag, 32),
    role: boundedText(element?.role, 48),
    label: boundedText(element?.label || element?.name || element?.tag, 120),
    region: boundedText(element?.region || element?.section || '', 80),
  };
}
export function buildIndexedPageRegions(snapshot = {}, limits = {}) {
  const maxRegions = boundedLimit(limits.maxRegions, PAGE_SCOPE_DIFF_CAPS.maxRegions);
  const maxElementsPerRegion = boundedLimit(
    limits.maxElementsPerRegion,
    PAGE_SCOPE_DIFF_CAPS.maxElementsPerRegion
  );
  const groups = new Map();
  const elements = Array.isArray(snapshot.elements) ? snapshot.elements : [];
  elements.slice(0, maxRegions * maxElementsPerRegion).forEach((element, index) => {
    const metadata = safeElementMetadata(element, index);
    const key = metadata.region || `band-${Math.floor(index / maxElementsPerRegion)}`;
    if (!groups.has(key) && groups.size < maxRegions) groups.set(key, []);
    const group = groups.get(key);
    if (group && group.length < maxElementsPerRegion) group.push(metadata.index);
  });
  return Array.from(groups.values()).map((indices, index) => ({
    id: `region-${index}`,
    indices: [...new Set(indices)].slice(0, maxElementsPerRegion),
    elementCount: Math.min(indices.length, maxElementsPerRegion),
  }));
}
function comparableElementsEqual(left, right) {
  if (left === right) return true;
  if (!left || !right) return false;
  return COMPARABLE_ELEMENT_KEYS.every((key) => left[key] === right[key]);
}
function comparableElement(element, index) {
  return {
    ...safeElementMetadata(element, index),
    disabled: element?.disabled === true,
    checked:
      typeof element?.checked === 'boolean' || element?.checked === 'mixed'
        ? element.checked
        : null,
    expanded: typeof element?.expanded === 'boolean' ? element.expanded : null,
    haspopup: boundedText(element?.haspopup, 16),
    selected: typeof element?.selected === 'boolean' ? element.selected : null,
    pressed: typeof element?.pressed === 'boolean' ? element.pressed : null,
    current: boundedText(element?.current, 16),
    valuePresent: element?.valuePresent === true,
    value: element?.sensitive === true ? undefined : boundedText(element?.value, 160),
    sensitive: element?.sensitive === true,
  };
}
function elementMap(elements) {
  const map = new Map();
  elements.forEach((element, index) => {
    map.set(elementIndex(element, index), comparableElement(element, index));
  });
  return map;
}
export function diffPageActionSnapshots(before = {}, after = {}, limits = {}) {
  const maxChanges = boundedLimit(limits.maxChanges, PAGE_SCOPE_DIFF_CAPS.maxChanges);
  const beforeByIndex = elementMap(Array.isArray(before.elements) ? before.elements : []);
  const afterByIndex = elementMap(Array.isArray(after.elements) ? after.elements : []);
  const indices = [...new Set([...beforeByIndex.keys(), ...afterByIndex.keys()])].sort(
    (left, right) => left - right
  );
  const changes = [];
  for (const index of indices) {
    const previous = beforeByIndex.get(index) || null;
    const current = afterByIndex.get(index) || null;
    if (comparableElementsEqual(previous, current)) continue;
    changes.push({
      index,
      kind: !previous ? 'added' : !current ? 'removed' : 'changed',
      sensitive: Boolean(previous?.sensitive || current?.sensitive),
    });
  }
  return {
    beforeSnapshotId: boundedText(before.snapshotId, 128),
    afterSnapshotId: boundedText(after.snapshotId, 128),
    requiresFreshSnapshot: String(before.snapshotId || '') !== String(after.snapshotId || ''),
    fingerprintChanged: String(before.fingerprint || '') !== String(after.fingerprint || ''),
    changedCount: changes.length,
    changes: changes.slice(0, maxChanges),
    truncated: changes.length > maxChanges,
  };
}
export function measurePageActionScopeDiff(snapshot = {}, diff = {}) {
  const regions = buildIndexedPageRegions(snapshot);
  return {
    fullSnapshotBytes: utf8ByteLength(JSON.stringify(snapshot)),
    regionBytes: utf8ByteLength(JSON.stringify(regions)),
    diffBytes: utf8ByteLength(JSON.stringify(diff)),
  };
}
