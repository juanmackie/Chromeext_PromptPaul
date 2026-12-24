/**
 * @fileoverview Stable identities and movement checks for Act scrolling.
 * @module ActScrollState
 */
import { pageStateHash } from '../utils/pageDom.js';
const containerPositions = (snapshot) =>
  (snapshot.scrollContainers || []).map(({ key, index, top, left }) => ({
    key: key ?? index,
    index,
    top,
    left,
  }));
export const pageScrollPositionKey = (snapshot) => {
  if (!snapshot) return '';
  return JSON.stringify({
    window: { x: snapshot.scroll?.x ?? null, y: snapshot.scroll?.y ?? null },
    containers: containerPositions(snapshot),
  });
};
const scrollKey = (snapshot, includeFingerprint) =>
  snapshot
    ? pageStateHash(
        JSON.stringify([
          includeFingerprint ? snapshot.fingerprint || '' : null,
          snapshot.routeId || '',
          pageScrollPositionKey(snapshot),
        ])
      )
    : '';
export const pageScrollStateKey = (snapshot) => scrollKey(snapshot, true);
export const pageScrollVisitKey = (snapshot) => scrollKey(snapshot, false);
export const pageScrollLocationKey = (run) =>
  pageStateHash(
    JSON.stringify({
      documentUrl: run?.pageActions?.documentUrl || '',
      routeId: run?.pageActions?.snapshot?.routeId || '',
    })
  );
export const hasObservedPageScrollMovement = (previousSnapshot, nextSnapshot) => {
  if (!previousSnapshot || !nextSnapshot) return false;
  if (
    previousSnapshot.scroll?.x !== nextSnapshot.scroll?.x ||
    previousSnapshot.scroll?.y !== nextSnapshot.scroll?.y
  )
    return true;
  const nextPositions = new Map(
    (nextSnapshot.scrollContainers || []).map((entry) => [
      entry.key ?? entry.index,
      [entry.top, entry.left],
    ])
  );
  return (previousSnapshot.scrollContainers || []).some((entry) => {
    const next = nextPositions.get(entry.key ?? entry.index);
    return next && (entry.top !== next[0] || entry.left !== next[1]);
  });
};
