/**
 * @fileoverview Coordinates safe frame discovery, snapshot collection, and run-local frame routing.
 * @module PageFrameCoordinator
 */
import { ACT_FRAME_CAPS as FRAME_CAPS } from './ActLimits.js';
import { isPrivateDestinationBlocked as isPrivateDestination } from '../utils/pageActionPolicy.js';
import { createPageFrameSnapshots } from './PageFrameSnapshots.js';
export const createPageFrameCoordinator = ({
  chrome,
  getCurrentPageSupport,
  getPageActionSiteOrigin,
  sendPageActionMessage,
  injectPageActionFrameScriptsInFrames,
  messageTimeoutMs,
}) => {
  const snapshots = createPageFrameSnapshots();
  const getFrameDescriptors = async (tabId) => {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          const parsed = new URL(location.href);
          return {
            origin: /^https?:$/u.test(parsed.protocol) ? parsed.origin : '',
            title: String(document.title || '').slice(0, 120),
            frameTitle: String(window.frameElement?.getAttribute('title') || '').slice(0, 120),
            frameName: String(window.name || '').slice(0, 120),
            isTop: window === window.top,
          };
        },
      });
      return (Array.isArray(results) ? results : [])
        .filter((entry) => Number.isInteger(entry.frameId) && entry.result?.origin)
        .map(({ frameId, documentId, result }) => {
          const origin = String(result.origin).slice(0, 256);
          let hostname;
          try {
            hostname = new URL(origin).hostname;
          } catch (_) {
            return null;
          }
          const text = `${String(result.title || '')} ${String(result.frameTitle || '')} ${String(result.frameName || '')}`;
          const paymentFrame =
            /stripe|paypal|adyen|braintree|checkout\.com|worldpay|squareup/i.test(hostname) ||
            /payment|checkout|card|billing/i.test(text);
          return {
            frameId,
            documentId: typeof documentId === 'string' ? documentId : '',
            origin,
            isTop: frameId === 0,
            restricted: !getCurrentPageSupport(origin).available,
            paymentFrame,
          };
        })
        .filter(Boolean)
        .sort((a, b) => Number(b.isTop) - Number(a.isTop) || a.frameId - b.frameId);
    } catch (_) {
      return [];
    }
  };
  const collectSnapshots = async ({ tabId, runId, blockedOrigins, signal, topResponse = null }) => {
    const allDescriptors = await getFrameDescriptors(tabId);
    const descriptors = allDescriptors.slice(0, FRAME_CAPS.maxFrames);
    const frames = [];
    let omittedFrameCount = Math.max(0, allDescriptors.length - descriptors.length);
    const topOrigin =
      getPageActionSiteOrigin(topResponse?.snapshot?.url || '') ||
      descriptors.find((frame) => frame.isTop)?.origin ||
      '';
    const isUnsafeFrame = (frame) =>
      frame.restricted ||
      frame.paymentFrame ||
      blockedOrigins.includes(frame.origin) ||
      (!frame.isTop && isPrivateDestination(frame.origin, topOrigin));
    const eligibleFrames = descriptors.filter((frame) => {
      if (isUnsafeFrame(frame)) {
        omittedFrameCount += 1;
        return false;
      }
      if (frame.isTop && topResponse?.snapshot) {
        if (getPageActionSiteOrigin(topResponse.snapshot.url || '') === frame.origin)
          frames.push({ ...frame, snapshot: topResponse.snapshot });
        else omittedFrameCount += 1;
        return false;
      }
      return true;
    });
    const requestFrameState = (frame) =>
      sendPageActionMessage(
        tabId,
        { action: 'pageAction', runId, pageAction: 'page_get_state', args: {}, blockedOrigins },
        signal,
        messageTimeoutMs,
        frame.frameId
      );
    const childResponses = await Promise.all(
      eligibleFrames.map(async (frame) => {
        try {
          return { frame, response: await requestFrameState(frame), error: null };
        } catch (error) {
          return { frame, response: null, error };
        }
      })
    );
    const missing = childResponses.filter(
      ({ error }) => error?.code === 'PAGE_ACTION_MESSAGE_FAILED'
    );
    if (missing.length && !signal?.aborted) {
      const currentFrames = new Map(
        (await getFrameDescriptors(tabId)).map((frame) => [frame.frameId, frame])
      );
      const recoverable = missing.flatMap(({ frame }) => {
        const current = currentFrames.get(frame.frameId);
        return current &&
          current.origin === frame.origin &&
          current.documentId &&
          !isUnsafeFrame(current)
          ? [current]
          : [];
      });
      const injected = await injectPageActionFrameScriptsInFrames(tabId, recoverable);
      const toRecover = recoverable.filter((frame) => injected.has(frame.frameId));
      if (toRecover.length) {
        const recovered = await Promise.all(
          toRecover.map(async (frame) => {
            try {
              return { frame, response: await requestFrameState(frame) };
            } catch (_) {
              return { frame, response: null };
            }
          })
        );
        const byId = new Map(recovered.map((entry) => [entry.frame.frameId, entry]));
        childResponses.forEach((entry, index) => {
          const replacement = byId.get(entry.frame.frameId);
          if (replacement) childResponses[index] = replacement;
        });
      }
    }
    for (const { frame, response } of childResponses) {
      const origin = getPageActionSiteOrigin(response?.snapshot?.url || '');
      if (response?.snapshot && origin === frame.origin && !blockedOrigins.includes(origin))
        frames.push({ ...frame, snapshot: response.snapshot });
      else omittedFrameCount += 1;
    }
    if (!frames.some((frame) => frame.isTop) && topResponse?.snapshot) {
      const origin = getPageActionSiteOrigin(topResponse.snapshot.url || '');
      if (origin && !blockedOrigins.includes(origin))
        frames.unshift({ frameId: 0, origin, isTop: true, snapshot: topResponse.snapshot });
    }
    return snapshots.merge(runId, frames, omittedFrameCount);
  };
  return {
    getFrameDescriptors,
    collectSnapshots,
    resolveRoute: snapshots.resolveRoute,
    mapFindTextIndices: snapshots.mapFindTextIndices,
    deleteRun: snapshots.deleteRun,
  };
};
