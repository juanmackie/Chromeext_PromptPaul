/**
 * @fileoverview Observable page-change signals for Act progress detection.
 * @module ActPageSignals
 */
import { buildIndexedPageRegions, diffPageActionSnapshots } from '../utils/pageActionScopeDiff.js';
import { hasObservedPageScrollMovement } from './ActScrollState.js';
// prettier-ignore
export function pageFocusIdentity(snapshot) {
  const focused = snapshot?.focusedElement || (Array.isArray(snapshot?.elements) ? snapshot.elements.find((element) => element?.focused === true) : null);
  const rawKey = String(focused?.elementKey || '');
  const separator = rawKey.lastIndexOf(':');
  return {
    focusedIndex: Number.isInteger(focused?.index) ? focused.index : null,
    focusedLabel: String(focused?.label || focused?.name || '').trim(),
    focusedKey: separator > 0 && /^(?:page|frames)-[^:]+$/u.test(rawKey.slice(0, separator)) ? rawKey.slice(separator + 1) : rawKey,
  };
}
// prettier-ignore
export function pageRegionSignature(snapshot) {
  if (!snapshot) return '';
  const regions = Array.isArray(snapshot.regions) && snapshot.regions.length > 0 ? snapshot.regions : buildIndexedPageRegions(snapshot);
  return JSON.stringify(
    regions.map((region) => ({
      id: String(region?.id || ''),
      indices: Array.isArray(region?.indices) ? region.indices : [],
      elementCount: Number(region?.elementCount) || 0,
    }))
  );
}
const EMPTY_SIGNALS = {
  fingerprintChanged: false,
  urlChanged: false,
  scopeChanged: false,
  focusChanged: false,
  scrollChanged: false,
};
// prettier-ignore
export function pageChangeSignals(previousSnapshot, nextSnapshot, scopeDiff = null) {
  if (!previousSnapshot || !nextSnapshot) return EMPTY_SIGNALS;
  const previousFocus = pageFocusIdentity(previousSnapshot);
  const nextFocus = pageFocusIdentity(nextSnapshot);
  const diff = scopeDiff || diffPageActionSnapshots(previousSnapshot, nextSnapshot);
  return {
    fingerprintChanged: Boolean(previousSnapshot.fingerprint && nextSnapshot.fingerprint && previousSnapshot.fingerprint !== nextSnapshot.fingerprint),
    urlChanged: Boolean(previousSnapshot.url && nextSnapshot.url && previousSnapshot.url !== nextSnapshot.url),
    scopeChanged: Number(diff?.changedCount || 0) > 0 || pageRegionSignature(previousSnapshot) !== pageRegionSignature(nextSnapshot),
    focusChanged:
      previousFocus.focusedIndex !== nextFocus.focusedIndex || previousFocus.focusedLabel !== nextFocus.focusedLabel || previousFocus.focusedKey !== nextFocus.focusedKey,
    scrollChanged: hasObservedPageScrollMovement(previousSnapshot, nextSnapshot),
  };
}
// prettier-ignore
export const hasObservedPageChange = (signals) =>
  Boolean(signals && (signals.fingerprintChanged || signals.urlChanged || signals.scopeChanged || signals.focusChanged || signals.scrollChanged));
