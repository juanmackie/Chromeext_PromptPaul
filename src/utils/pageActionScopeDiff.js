/** @fileoverview Bounded indexed page-region and snapshot-diff measurements.
 * @module pageActionScopeDiff */
const PAGE_SCOPE_DIFF_CAPS = Object.freeze({
  maxRegions: 12,
  maxElementsPerRegion: 32,
  maxChanges: 64,
});
const PAGE_SCOPE_TEXT_NEEDS_CLEANUP = /[\u0000\u0008\u000b\u000c\u000e-\u001f]/u; // eslint-disable-line no-control-regex
function boundedText(value, maxLength = 120) {
  if (value == null || value === '') return '';
  const text = typeof value === 'string' ? value : String(value);
  if (text === '') return '';
  if (maxLength >= 0 && !PAGE_SCOPE_TEXT_NEEDS_CLEANUP.test(text) && text === text.trim())
    return text.length > maxLength ? text.slice(0, maxLength) : text;
  return text
    .replace(/[\u0000\u0008\u000b\u000c\u000e-\u001f]/gu, '') // eslint-disable-line no-control-regex
    .trim()
    .slice(0, maxLength);
}
const boundedNumber = (value, fallback = 0) =>
  Number.isInteger(value) && value >= 0 ? value : fallback;
const boundedLimit = (value, fallback) =>
  Math.min(fallback, Math.max(1, Number(value) || fallback));
const elementIndex = (element, index) => boundedNumber(element?.index, index);
export function buildIndexedPageRegions(snapshot = {}, limits = {}) {
  const maxRegions = boundedLimit(limits.maxRegions, PAGE_SCOPE_DIFF_CAPS.maxRegions);
  const maxElementsPerRegion = boundedLimit(
    limits.maxElementsPerRegion,
    PAGE_SCOPE_DIFF_CAPS.maxElementsPerRegion
  );
  const groups = new Map();
  const elements = Array.isArray(snapshot.elements) ? snapshot.elements : [];
  const scanLimit = Math.min(elements.length, maxRegions * maxElementsPerRegion);
  for (let index = 0; index < scanLimit; index += 1) {
    if (!(index in elements)) continue;
    const element = elements[index];
    const region = boundedText(element?.region || element?.section || '', 80);
    const key = region || `band-${Math.floor(index / maxElementsPerRegion)}`;
    if (!groups.has(key) && groups.size < maxRegions) groups.set(key, []);
    const group = groups.get(key);
    if (group && group.length < maxElementsPerRegion) group.push(elementIndex(element, index));
  }
  const regions = [];
  let regionIndex = 0;
  for (const indices of groups.values()) {
    regions.push({
      id: `region-${regionIndex}`,
      indices: [...new Set(indices)].slice(0, maxElementsPerRegion),
      elementCount: Math.min(indices.length, maxElementsPerRegion),
    });
    regionIndex += 1;
  }
  return regions;
}
function comparableChecked(element) {
  return typeof element?.checked === 'boolean' || element?.checked === 'mixed'
    ? element.checked
    : null;
}
function comparableBoolean(element, key) {
  return typeof element?.[key] === 'boolean' ? element[key] : null;
}
function elementsComparableEqual(left, right, index) {
  if (left === right) return true;
  return (
    elementIndex(left, index) === elementIndex(right, index) &&
    boundedText(left?.tag, 32) === boundedText(right?.tag, 32) &&
    boundedText(left?.role, 48) === boundedText(right?.role, 48) &&
    boundedText(left?.label || left?.name || left?.tag, 120) ===
      boundedText(right?.label || right?.name || right?.tag, 120) &&
    boundedText(left?.region || left?.section || '', 80) ===
      boundedText(right?.region || right?.section || '', 80) &&
    (left?.disabled === true) === (right?.disabled === true) &&
    comparableChecked(left) === comparableChecked(right) &&
    comparableBoolean(left, 'expanded') === comparableBoolean(right, 'expanded') &&
    boundedText(left?.haspopup, 16) === boundedText(right?.haspopup, 16) &&
    comparableBoolean(left, 'selected') === comparableBoolean(right, 'selected') &&
    comparableBoolean(left, 'pressed') === comparableBoolean(right, 'pressed') &&
    boundedText(left?.current, 16) === boundedText(right?.current, 16) &&
    (left?.valuePresent === true) === (right?.valuePresent === true) &&
    (left?.sensitive === true ? undefined : boundedText(left?.value, 160)) ===
      (right?.sensitive === true ? undefined : boundedText(right?.value, 160)) &&
    (left?.sensitive === true) === (right?.sensitive === true)
  );
}
function elementMap(elements) {
  const map = new Map();
  for (let index = 0; index < elements.length; index += 1) {
    if (!(index in elements)) continue;
    map.set(elementIndex(elements[index], index), elements[index]);
  }
  return map;
}
export function diffPageActionSnapshots(before = {}, after = {}, limits = {}) {
  const maxChanges = boundedLimit(limits.maxChanges, PAGE_SCOPE_DIFF_CAPS.maxChanges);
  const beforeByIndex = elementMap(Array.isArray(before.elements) ? before.elements : []);
  const afterByIndex = elementMap(Array.isArray(after.elements) ? after.elements : []);
  const indexSet = new Set(beforeByIndex.keys());
  for (const index of afterByIndex.keys()) indexSet.add(index);
  const indices = [...indexSet].sort((left, right) => left - right);
  const changes = [];
  for (const index of indices) {
    const hasPrevious = beforeByIndex.has(index);
    const hasCurrent = afterByIndex.has(index);
    if (hasPrevious && hasCurrent) {
      const previous = beforeByIndex.get(index);
      const current = afterByIndex.get(index);
      if (elementsComparableEqual(previous, current, index)) continue;
      changes.push({
        index,
        kind: 'changed',
        sensitive: previous?.sensitive === true || current?.sensitive === true,
      });
      continue;
    }
    const previous = hasPrevious ? beforeByIndex.get(index) : null;
    const current = hasCurrent ? afterByIndex.get(index) : null;
    changes.push({
      index,
      kind: hasPrevious ? 'removed' : 'added',
      sensitive: previous?.sensitive === true || current?.sensitive === true,
    });
  }
  return {
    requiresFreshSnapshot: String(before.snapshotId || '') !== String(after.snapshotId || ''),
    fingerprintChanged: String(before.fingerprint || '') !== String(after.fingerprint || ''),
    changedCount: changes.length,
    changes: changes.slice(0, maxChanges),
    truncated: changes.length > maxChanges,
  };
}
