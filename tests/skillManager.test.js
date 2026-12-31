/** @fileoverview Tests the skill catalog revision contract that keeps the slash-menu cache fresh. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSkillManager } from '../src/background/skillManager.js';

describe('skill manager catalog revision', () => {
  let storedSkills;

  beforeEach(() => {
    storedSkills = [];
    vi.stubGlobal('fetch', async (url) =>
      String(url).includes('skills.json')
        ? { ok: true, json: async () => [] }
        : { ok: false, status: 404 }
    );
    vi.stubGlobal('chrome', {
      runtime: { getURL: (path) => `chrome-extension://test/${path}` },
      storage: {
        local: {
          get: async (keys) =>
            Array.isArray(keys) && keys.includes('customSkills')
              ? { customSkills: storedSkills }
              : {},
          set: async () => {},
        },
        onChanged: { addListener: vi.fn() },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('increments the revision on every completed skill reload', async () => {
    const manager = createSkillManager();
    await manager.init();
    expect(manager.getSkillsRevision()).toBe(1);
    await manager.loadSkills();
    expect(manager.getSkillsRevision()).toBe(2);
  });
});
