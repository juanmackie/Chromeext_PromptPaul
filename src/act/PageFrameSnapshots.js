/**
 * @fileoverview Merges bounded frame snapshots and routes merged indices back to their source frame.
 * @module PageFrameSnapshots
 */
import { ACT_PAGE_DOM_CAPS as CAPS } from './ActLimits.js';
export const createPageFrameSnapshots = () => {
  const snapshotsByRun = new Map();
  const merge = (runId, frameSnapshots, omittedFrameCount = 0) => {
    const topFrame = frameSnapshots.find((frame) => frame.isTop) || frameSnapshots[0];
    if (!topFrame?.snapshot) return null;
    const snapshotId = `frames-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const elements = [];
    const routes = Object.create(null);
    const contentParts = [];
    let contentChars = 0;
    let valueBudget = CAPS.maxTotalValueChars;
    let topFrameRemap = null;
    const remapsByFrame = new Map();
    for (const [frameIndex, frame] of frameSnapshots.entries()) {
      const local = frame.snapshot;
      if (!local) continue;
      const markerRemap = new Map();
      for (const element of Array.isArray(local.elements) ? local.elements : []) {
        if (elements.length >= CAPS.maxElements) break;
        const index = elements.length;
        if (Number.isInteger(element?.index) && !markerRemap.has(element.index))
          markerRemap.set(element.index, index);
        const mapped = {
          ...element,
          index,
          elementKey: `${snapshotId}:${index}`.slice(0, 64),
          frameOrigin: frame.origin,
        };
        if (typeof mapped.value === 'string') {
          mapped.value = mapped.value.slice(0, valueBudget);
          valueBudget -= mapped.value.length;
        }
        elements.push(mapped);
        routes[index] = {
          frameId: frame.frameId,
          snapshotId: local.snapshotId,
          index: element.index,
          elementKey: element.elementKey,
        };
      }
      remapsByFrame.set(frame.frameId, markerRemap);
      if (frame.isTop) topFrameRemap = markerRemap;
      const frameContent = String(local.content || '').replace(
        /^(\s*)\[(\d+)\](?=\s<)/gm,
        (match, indent, digits) => {
          const remapped = markerRemap.get(Number(digits));
          return remapped === undefined ? match : `${indent}[${remapped}]`;
        }
      );
      const section = `Frame ${frameIndex + 1} — ${frame.isTop ? 'main page' : frame.origin}\n${frameContent}`;
      contentParts.push(section);
      contentChars += section.length;
    }
    if (omittedFrameCount > 0) {
      const omitted = `${omittedFrameCount} embedded frame${omittedFrameCount === 1 ? '' : 's'} omitted by safety policy.`;
      contentParts.push(omitted);
      contentChars += omitted.length;
    }
    let content = '';
    for (const part of contentParts) {
      content += `${content ? '\n\n' : ''}${part}`.slice(
        0,
        Math.max(0, CAPS.maxOutlineChars - content.length)
      );
      if (content.length >= CAPS.maxOutlineChars) break;
    }
    const focusedFrame = frameSnapshots.find((frame) => frame.snapshot?.focusedElement);
    const focusedIndex = remapsByFrame
      .get(focusedFrame?.frameId)
      ?.get(Number(focusedFrame?.snapshot?.focusedElement?.index));
    const focusedElement = focusedFrame
      ? {
          ...focusedFrame.snapshot.focusedElement,
          ...(Number.isInteger(focusedIndex) ? { index: focusedIndex } : {}),
          elementKey: `${snapshotId}:focus`.slice(0, 64),
          frameOrigin: focusedFrame.origin,
        }
      : undefined;
    if (focusedFrame) {
      const snap = focusedFrame.snapshot;
      routes.focused = {
        frameId: focusedFrame.frameId,
        snapshotId: snap.snapshotId,
        index: snap.focusedElement.index,
        elementKey: snap.focusedElement.elementKey,
      };
    }
    const mergedRegions = (
      Array.isArray(topFrame.snapshot.regions) ? topFrame.snapshot.regions : []
    )
      .map((region) => ({
        ...region,
        indices: (Array.isArray(region?.indices) ? region.indices : [])
          .map((value) => topFrameRemap?.get(Number(value)))
          .filter((value) => Number.isInteger(value)),
      }))
      .filter((region) => region.indices.length > 0);
    const merged = {
      ...topFrame.snapshot,
      snapshotId,
      content,
      elements,
      focusedElement,
      regions: mergedRegions,
      truncated: contentChars > content.length || elements.length >= CAPS.maxElements,
    };
    snapshotsByRun.set(runId, { snapshotId, routes });
    return merged;
  };
  const resolveRoute = (runId, args = {}) => {
    const frameMap = snapshotsByRun.get(runId);
    const isCurrentSnapshot = args.snapshotId === frameMap?.snapshotId;
    const route = !isCurrentSnapshot
      ? null
      : Number.isInteger(args.index)
        ? frameMap.routes[args.index] || null
        : args.focused === true
          ? frameMap.routes.focused || null
          : null;
    return { isCurrentSnapshot, route };
  };
  const mapFindTextIndices = (runId, result) => {
    if (!result || typeof result !== 'object') return result;
    const map = snapshotsByRun.get(runId);
    const sourceIndices = Array.isArray(result.elementIndices) ? result.elementIndices : [];
    const localId = result.snapshotId;
    const topIndices = new Map();
    if (localId && map?.routes) {
      for (const [mergedIndex, route] of Object.entries(map.routes)) {
        if (route.frameId === 0 && route.snapshotId === localId)
          topIndices.set(route.index, Number(mergedIndex));
      }
    }
    const mappedIndices = sourceIndices
      .map((localIndex) => topIndices.get(localIndex))
      .filter((mergedIndex) => mergedIndex !== undefined);
    const safeResult = { ...result };
    delete safeResult.snapshotId;
    const message = !sourceIndices.length
      ? result.message
      : mappedIndices.length
        ? String(result.message || '').replace(
            /Matching control indices: [^.]+/,
            `Matching control indices: ${mappedIndices.join(', ')}`
          )
        : 'Found page text without a matching control index in the current snapshot.';
    return {
      ...safeResult,
      ...(map?.snapshotId ? { snapshotId: map.snapshotId } : {}),
      ...(Array.isArray(result.elementIndices) ? { elementIndices: mappedIndices } : {}),
      ...(sourceIndices.length ? { message } : {}),
    };
  };
  return {
    merge,
    resolveRoute,
    mapFindTextIndices,
    deleteRun: (runId) => snapshotsByRun.delete(runId),
  };
};
