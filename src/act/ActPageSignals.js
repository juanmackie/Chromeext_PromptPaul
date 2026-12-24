/**
 * @fileoverview Observable page-change signals for Act progress detection.
 * @module ActPageSignals
 */
import { buildIndexedPageRegions, diffPageActionSnapshots } from '../utils/pageActionScopeDiff.js';
import { hasObservedPageScrollMovement } from './ActScrollState.js';
import { makeActSnapshotStateKey } from './ActWorkingMemory.js';
export const pageFocusIdentity = (snapshot) => {
  const focused =
    snapshot?.focusedElement ||
    (Array.isArray(snapshot?.elements)
      ? snapshot.elements.find((element) => element?.focused === true)
      : null);
  const rawKey = String(focused?.elementKey || '');
  const separator = rawKey.lastIndexOf(':');
  const focusedKey =
    separator > 0 && /^(?:page|frames)-[^:]+$/u.test(rawKey.slice(0, separator))
      ? rawKey.slice(separator + 1)
      : rawKey;
  return {
    focusedIndex: Number.isInteger(focused?.index) ? focused.index : null,
    focusedLabel: String(focused?.label || focused?.name || '').trim(),
    focusedKey,
  };
};
export const pageRegionSignature = (snapshot) => {
  if (!snapshot) return '';
  const regions =
    Array.isArray(snapshot.regions) && snapshot.regions.length > 0
      ? snapshot.regions
      : buildIndexedPageRegions(snapshot);
  return JSON.stringify(
    regions.map((region) => ({
      id: String(region?.id || ''),
      indices: Array.isArray(region?.indices) ? region.indices : [],
      elementCount: Number(region?.elementCount) || 0,
    }))
  );
};
const EMPTY_SIGNALS = {
  fingerprintChanged: false,
  urlChanged: false,
  scopeChanged: false,
  focusChanged: false,
  scrollChanged: false,
  stateChanged: false,
};
const changedValue = (a, b) => Boolean(a && b && a !== b);
export const pageChangeSignals = (previousSnapshot, nextSnapshot, scopeDiff = null) => {
  if (!previousSnapshot || !nextSnapshot) return EMPTY_SIGNALS;
  const previousFocus = pageFocusIdentity(previousSnapshot);
  const nextFocus = pageFocusIdentity(nextSnapshot);
  const diff = scopeDiff || diffPageActionSnapshots(previousSnapshot, nextSnapshot);
  return {
    fingerprintChanged: changedValue(previousSnapshot.fingerprint, nextSnapshot.fingerprint),
    urlChanged: changedValue(previousSnapshot.url, nextSnapshot.url),
    scopeChanged:
      Number(diff?.changedCount || 0) > 0 ||
      pageRegionSignature(previousSnapshot) !== pageRegionSignature(nextSnapshot),
    focusChanged:
      previousFocus.focusedIndex !== nextFocus.focusedIndex ||
      previousFocus.focusedLabel !== nextFocus.focusedLabel ||
      previousFocus.focusedKey !== nextFocus.focusedKey,
    scrollChanged: hasObservedPageScrollMovement(previousSnapshot, nextSnapshot),
    stateChanged: changedValue(
      makeActSnapshotStateKey(previousSnapshot),
      makeActSnapshotStateKey(nextSnapshot)
    ),
  };
};
export const hasObservedPageChange = (signals) =>
  Boolean(signals && Object.values(signals).some(Boolean));
