/** @fileoverview Tests for origin-matched procedure discovery and Notch routing. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSkillManager } from '../src/background/skillManager.js';
import { createNotchService, notchActionHandlers } from '../src/background/notch.js';
import { serializeActProcedureBlock } from '../src/act/ActProcedure.js';
import { generateSkillMarkdown } from '../src/utils/skillParser.js';
import { makeProcedure } from './helpers/runOrchestrator.js';

function makeSkillMd(name, origin, { userInvocable = true, withSlot = false } = {}) {
  const procedure = {
    ...makeProcedure(),
    origin,
    steps: [
      withSlot
        ? {
            index: 0,
            tool: 'page_input',
            role: 'textbox',
            label: 'Search query',
            valueSlot: { key: 'input_1', label: 'Search query', sensitive: false },
            expect: { type: 'value_set' },
            riskClass: 'medium',
          }
        : {
            index: 0,
            tool: 'page_click',
            role: 'button',
            label: 'Apply filter',
            valueSlot: null,
            expect: { type: 'state_change' },
            riskClass: 'low',
          },
    ],
  };
  return {
    name,
    lastUpdated: '2026-12-27T00:00:00.000Z',
    skillMd: generateSkillMarkdown({
      name,
      description: `Workflow for ${origin}`,
      instructions: `Run workflow.\n\n${serializeActProcedureBlock(procedure)}`,
      options: { userInvocable },
    }),
  };
}

describe('origin-matched procedure discovery and Notch routing', () => {
  let storedSkills;
  let sendMessage;
  let openPanel;

  beforeEach(() => {
    storedSkills = [
      makeSkillMd('example-filter', 'https://example.com', { withSlot: true }),
      makeSkillMd('example-apply', 'https://example.com'),
      makeSkillMd('hidden-workflow', 'https://example.com', { userInvocable: false }),
      makeSkillMd('other-site', 'https://other.example.org'),
    ];
    sendMessage = vi.fn((message, cb) => {
      cb?.({ success: true });
      return Promise.resolve({ success: true });
    });
    openPanel = vi.fn(async () => {});
    vi.stubGlobal('fetch', async (url) =>
      String(url).includes('skills.json')
        ? { ok: true, json: async () => [] }
        : { ok: false, status: 404 }
    );
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'test-ext-id',
        lastError: null,
        getURL: (path) => `chrome-extension://test-ext-id/${path}`,
        sendMessage,
      },
      storage: {
        local: {
          get: async (keys) => {
            if (Array.isArray(keys) && keys.includes('customSkills'))
              return { customSkills: storedSkills };
            return {};
          },
          set: async () => {},
        },
        session: {
          get: async () => ({}),
          set: async () => {},
        },
        onChanged: { addListener: vi.fn() },
      },
      tabs: {
        get: async (tabId) => ({
          id: tabId,
          windowId: 1,
          url: 'https://example.com/reports?tab=1#top',
          title: 'Reports',
        }),
      },
      sidePanel: { open: openPanel },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns only invocable custom procedures matching the exact origin', async () => {
    const manager = createSkillManager();
    await manager.init();
    const matches = manager.getProceduresForOrigin('https://example.com', 4);
    expect(matches.map((entry) => entry.name)).toEqual(['example-filter', 'example-apply']);
    expect(matches[0]).toMatchObject({
      origin: 'https://example.com',
      stepCount: 1,
      hasSlots: true,
      hasHighRisk: false,
    });
    expect(manager.getProceduresForOrigin('https://sub.example.com', 4)).toEqual([]);
    expect(manager.getProceduresForOrigin('http://example.com', 4)).toEqual([]);
    expect(manager.getProceduresForOrigin('chrome://settings', 4)).toEqual([]);
    expect(manager.getProceduresForOrigin('https://example.com', 0)).toEqual([]);
  });

  it('handles listOriginProcedures without opening side panel or tracking usage', async () => {
    const manager = createSkillManager();
    await manager.init();
    const service = createNotchService({
      executeTabContentExtraction: vi.fn(),
      getRunOrchestrator: () => null,
      skillManager: manager,
    });
    const sender = {
      id: 'test-ext-id',
      url: 'https://example.com/reports',
      tab: { id: 42, windowId: 1, url: 'https://example.com/reports' },
    };
    const trackFeatureUsed = vi.fn();
    const sendResponse = vi.fn();
    notchActionHandlers.notchAction(
      { action: 'notchAction', notchAction: 'listOriginProcedures', tabId: 42 },
      sender,
      {
        handleNotchAction: service.handleNotchAction,
        trackFeatureUsed,
        sendResponse,
      }
    );
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(1));
    expect(sendResponse.mock.calls[0][0]).toMatchObject({
      success: true,
      origin: 'https://example.com',
      procedures: [
        expect.objectContaining({ name: 'example-filter' }),
        expect.objectContaining({ name: 'example-apply' }),
      ],
    });
    expect(openPanel).not.toHaveBeenCalled();
    expect(trackFeatureUsed).not.toHaveBeenCalled();
  });

  it('refuses runOriginProcedure when skill origin does not match sender tab', async () => {
    const manager = createSkillManager();
    await manager.init();
    const service = createNotchService({
      executeTabContentExtraction: vi.fn(),
      getRunOrchestrator: () => null,
      skillManager: manager,
    });
    const sender = {
      id: 'test-ext-id',
      url: 'https://example.com/reports',
      tab: { id: 42, windowId: 1, url: 'https://example.com/reports' },
    };
    const blocked = await service.handleNotchAction(
      {
        action: 'notchAction',
        notchAction: 'runOriginProcedure',
        skillName: 'other-site',
        tabId: 42,
      },
      sender
    );
    expect(blocked).toEqual({
      success: false,
      error: 'Saved workflow does not match this site.',
    });
    expect(sendMessage).not.toHaveBeenCalled();
    openPanel.mockClear();
    const allowed = await service.handleNotchAction(
      {
        action: 'notchAction',
        notchAction: 'runOriginProcedure',
        skillName: 'example-filter',
        tabId: 42,
      },
      sender
    );
    expect(allowed.success).toBe(true);
    expect(openPanel).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'notchProcedureAction',
        skillName: 'example-filter',
        tabId: 42,
      }),
      expect.any(Function)
    );
  });
});
