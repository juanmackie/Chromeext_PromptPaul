/**
 * @fileoverview Stable identities and movement checks for Act scrolling.
 * @module ActScrollState
 */
import { pageStateHash } from '../utils/pageDom.js';
const containerPositions = (snapshot) =>
  (snapshot.scrollContainers || []).map((entry) => ({
    key: entry.key ?? entry.index,
    index: entry.index,
    top: entry.top,
    left: entry.left,
  }));
export function pageScrollPositionKey(snapshot) {
  if (!snapshot) return '';
  return JSON.stringify({
    window: { x: snapshot.scroll?.x ?? null, y: snapshot.scroll?.y ?? null },
    containers: containerPositions(snapshot),
  });
}
export const pageScrollStateKey = (snapshot) =>
  snapshot
    ? pageStateHash(
        JSON.stringify({
          fingerprint: snapshot.fingerprint || '',
          routeId: snapshot.routeId || '',
          position: pageScrollPositionKey(snapshot),
        })
      )
    : '';
export const pageScrollVisitKey = (snapshot) =>
  snapshot
    ? pageStateHash(
        JSON.stringify({
          routeId: snapshot.routeId || '',
          position: pageScrollPositionKey(snapshot),
        })
      )
    : '';
export const pageScrollLocationKey = (run) =>
  pageStateHash(
    JSON.stringify({
      documentUrl: run?.pageActions?.documentUrl || '',
      routeId: run?.pageActions?.snapshot?.routeId || '',
    })
  );
// prettier-ignore
export function hasObservedPageScrollMovement(previousSnapshot, nextSnapshot) {
  if (!previousSnapshot || !nextSnapshot) return false;
  if (previousSnapshot.scroll?.x !== nextSnapshot.scroll?.x || previousSnapshot.scroll?.y !== nextSnapshot.scroll?.y) {
    return true;
  }
  const nextPositions = new Map((nextSnapshot.scrollContainers || []).map((entry) => [entry.key ?? entry.index, [entry.top, entry.left]]));
  return (previousSnapshot.scrollContainers || []).some((entry) => {
    const next = nextPositions.get(entry.key ?? entry.index);
    return next && (entry.top !== next[0] || entry.left !== next[1]);
  });
}
