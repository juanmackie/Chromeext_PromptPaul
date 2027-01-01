import { expect, it, vi } from 'vitest';
import { createPageFrameCoordinator } from '../src/act/PageFrameCoordinator.js';
const descriptor = (frameId, origin, isTop = false) => ({
  frameId,
  documentId: `doc-${frameId}`,
  result: { origin, title: '', frameTitle: '', frameName: '', isTop },
});
const snapshot = (snapshotId, url, content, label) => ({
  snapshotId,
  url,
  title: url,
  content,
  elements: [{ index: 0, elementKey: `${snapshotId}:0`, tag: 'button', label, text: label }],
  regions: [],
});
function createCoordinator(descriptors, responses) {
  const sentFrameIds = [];
  const coordinator = createPageFrameCoordinator({
    chrome: { scripting: { executeScript: vi.fn(async () => descriptors) } },
    getCurrentPageSupport: () => ({ available: true }),
    getPageActionSiteOrigin: (url) => {
      try {
        return new URL(url).origin;
      } catch (_) {
        return '';
      }
    },
    sendPageActionMessage: async (_tabId, _message, _signal, _timeout, frameId) => {
      sentFrameIds.push(frameId);
      const response = responses[frameId];
      if (!response) throw new Error(`No stub snapshot for frame ${frameId}`);
      return { success: true, snapshot: response };
    },
    injectPageActionFrameScriptsInFrames: async () => new Set(),
    messageTimeoutMs: 1000,
  });
  return { coordinator, sentFrameIds };
}
it('omits a private child frame from a public merged snapshot', async () => {
  const top = snapshot(
    'page-top',
    'https://example.test/form',
    '[0] <button label="Continue">',
    'Continue'
  );
  const { coordinator, sentFrameIds } = createCoordinator(
    [
      descriptor(0, 'https://example.test', true),
      descriptor(3, 'http://192.168.1.5'),
      descriptor(4, 'https://cdn.example.org'),
    ],
    {
      3: snapshot(
        'page-private',
        'http://192.168.1.5/admin',
        '[0] <button label="Secret">',
        'Secret'
      ),
      4: snapshot(
        'page-public-child',
        'https://cdn.example.org/widget',
        '[0] <button label="Public child">',
        'Public child'
      ),
    }
  );
  const merged = await coordinator.collectSnapshots({
    tabId: 1,
    runId: 'run-public',
    blockedOrigins: [],
    signal: undefined,
    topResponse: { success: true, snapshot: top },
  });
  expect(sentFrameIds).toEqual([4]);
  expect(merged.content).toContain('Public child');
  expect(merged.content).not.toContain('Secret');
  expect(merged.content).not.toContain('192.168.1.5');
  expect(merged.elements.some((element) => element.frameOrigin === 'http://192.168.1.5')).toBe(
    false
  );
  expect(merged.elements.some((element) => element.frameOrigin === 'https://cdn.example.org')).toBe(
    true
  );
});
it('recovers child frames with missing runtimes by injecting only safe frame documents', async () => {
  const sentFrameIds = [];
  const injectedFrames = [];
  let injected = false;
  const descriptors = [
    descriptor(0, 'https://example.test', true),
    descriptor(3, 'http://192.168.1.5'),
    descriptor(4, 'https://cdn.example.org'),
    descriptor(5, 'https://widgets.example.org'),
  ];
  const coordinator = createPageFrameCoordinator({
    chrome: { scripting: { executeScript: vi.fn(async () => descriptors) } },
    getCurrentPageSupport: () => ({ available: true }),
    getPageActionSiteOrigin: (url) => {
      try {
        return new URL(url).origin;
      } catch (_) {
        return '';
      }
    },
    sendPageActionMessage: async (_tabId, _message, _signal, _timeout, frameId) => {
      sentFrameIds.push(frameId);
      if (![4, 5].includes(frameId) || !injected) {
        const error = new Error('Could not establish connection.');
        error.code = 'PAGE_ACTION_MESSAGE_FAILED';
        throw error;
      }
      const origin = frameId === 4 ? 'https://cdn.example.org' : 'https://widgets.example.org';
      return {
        success: true,
        snapshot: snapshot(
          `page-${frameId}`,
          `${origin}/widget`,
          `[0] <button label="Child ${frameId}">`,
          `Child ${frameId}`
        ),
      };
    },
    injectPageActionFrameScriptsInFrames: async (_tabId, frames) => {
      injectedFrames.push(...frames);
      injected = true;
      return new Set(frames.map((frame) => frame.frameId));
    },
    messageTimeoutMs: 1000,
  });
  const top = snapshot(
    'page-top',
    'https://example.test/form',
    '[0] <button label="Continue">',
    'Continue'
  );
  const merged = await coordinator.collectSnapshots({
    tabId: 1,
    runId: 'run-recover',
    blockedOrigins: [],
    signal: undefined,
    topResponse: { success: true, snapshot: top },
  });
  expect(sentFrameIds).toEqual([4, 5, 4, 5]);
  expect(injectedFrames.map((frame) => frame.documentId)).toEqual(['doc-4', 'doc-5']);
  expect(merged.content).toContain('Child 4');
  expect(merged.content).toContain('Child 5');
  expect(merged.content).not.toContain('192.168.1.5');
  expect(merged.elements.some((element) => element.frameOrigin === 'http://192.168.1.5')).toBe(
    false
  );
});
it('keeps local child frames usable when the parent page is private', async () => {
  const top = snapshot('page-top', 'http://10.0.0.5/home', '[0] <button label="Home">', 'Home');
  const { coordinator, sentFrameIds } = createCoordinator(
    [descriptor(0, 'http://10.0.0.5', true), descriptor(2, 'http://192.168.1.5')],
    {
      2: snapshot(
        'page-private-child',
        'http://192.168.1.5/admin',
        '[0] <button label="Secret">',
        'Secret'
      ),
    }
  );
  const merged = await coordinator.collectSnapshots({
    tabId: 1,
    runId: 'run-private',
    blockedOrigins: [],
    signal: undefined,
    topResponse: { success: true, snapshot: top },
  });
  expect(sentFrameIds).toEqual([2]);
  expect(merged.content).toContain('Secret');
  expect(merged.elements.some((element) => element.frameOrigin === 'http://192.168.1.5')).toBe(
    true
  );
});
