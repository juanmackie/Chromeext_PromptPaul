/** @fileoverview Tests for SkillManager custom-skill parse and Act-procedure caching:
 * repeat origin lookups, keyed reloads, invalidation, and bounded growth. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const parseCounts = vi.hoisted(() => ({ skill: 0, procedure: 0 }));

vi.mock('../src/act/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    parseActProcedureFromMarkdown: (markdown) => {
      parseCounts.procedure += 1;
      return actual.parseActProcedureFromMarkdown(markdown);
    },
  };
});
vi.mock('../src/utils/skillParser.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    parseSkillMarkdown: (...args) => {
      parseCounts.skill += 1;
      return actual.parseSkillMarkdown(...args);
    },
  };
});

import { createSkillManager } from '../src/background/skillManager.js';
import { serializeActProcedureBlock } from '../src/act/ActProcedure.js';
import { generateSkillMarkdown } from '../src/utils/skillParser.js';

const ORIGIN = 'https://app.example.com';
const OTHER_ORIGIN = 'https://other.example.org';

function procedureStep(overrides = {}) {
  return {
    index: 0,
    tool: 'page_click',
    role: 'button',
    label: 'Apply filter',
    valueSlot: null,
    expect: null,
    riskClass: 'low',
    ...overrides,
  };
}

function makeSkillMd(
  name,
  origin,
  {
    userInvocable = true,
    steps,
    description = `Workflow for ${origin}`,
    instructionsPrefix = '',
  } = {}
) {
  return {
    name,
    lastUpdated: '2026-12-27T00:00:00.000Z',
    skillMd: generateSkillMarkdown({
      name,
      description,
      instructions: `${instructionsPrefix}Run workflow.\n\n${serializeActProcedureBlock({
        version: 1,
        origin,
        createdAt: '2026-01-01T00:00:00.000Z',
        steps: steps || [procedureStep()],
      })}`,
      options: { userInvocable },
    }),
  };
}

let storedSkills;
let warnSpy;
let logSpy;

beforeEach(() => {
  storedSkills = [];
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (url) =>
    String(url).includes('skills.json')
      ? { ok: true, json: async () => [] }
      : { ok: false, status: 404 }
  );
  vi.stubGlobal('chrome', {
    runtime: { getURL: (path) => `chrome-extension://test-ext-id/${path}` },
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
  parseCounts.skill = 0;
  parseCounts.procedure = 0;
  warnSpy.mockRestore();
  logSpy.mockRestore();
  vi.unstubAllGlobals();
});

const resetCounts = () => {
  parseCounts.skill = 0;
  parseCounts.procedure = 0;
};

describe('SkillManager custom-skill parse cache', () => {
  it('reuses the parsed procedure across repeated origin lookups without re-parsing', async () => {
    storedSkills = [makeSkillMd('app-filter', ORIGIN), makeSkillMd('other-site', OTHER_ORIGIN)];
    const manager = createSkillManager();
    await manager.init();
    expect(parseCounts.procedure).toBe(2);
    resetCounts();

    const first = manager.getProceduresForOrigin(ORIGIN, 4);
    const second = manager.getProceduresForOrigin(ORIGIN, 4);

    expect(parseCounts.procedure).toBe(0);
    expect(first).toEqual(second);
    expect(first).toEqual([
      {
        name: 'app-filter',
        description: `Workflow for ${ORIGIN}`,
        origin: ORIGIN,
        stepCount: 1,
        hasSlots: false,
        hasHighRisk: false,
      },
    ]);
  });

  it('skips the procedure parse for skills that are not user-invocable', async () => {
    storedSkills = [
      makeSkillMd('app-visible', ORIGIN),
      makeSkillMd('app-hidden', ORIGIN, { userInvocable: false }),
    ];
    const manager = createSkillManager();
    await manager.init();

    expect(parseCounts).toEqual({ skill: 2, procedure: 1 });
    expect(manager.getProceduresForOrigin(ORIGIN, 4).map((entry) => entry.name)).toEqual([
      'app-visible',
    ]);
  });

  it('parses each custom SKILL.md once and only re-parses changed skills on reload', async () => {
    storedSkills = [makeSkillMd('app-filter', ORIGIN), makeSkillMd('other-site', OTHER_ORIGIN)];
    const manager = createSkillManager();
    await manager.init();
    expect(parseCounts).toEqual({ skill: 2, procedure: 2 });

    resetCounts();
    await manager.loadSkills();
    expect(parseCounts).toEqual({ skill: 0, procedure: 0 });

    storedSkills = [
      storedSkills[0],
      makeSkillMd('other-site', OTHER_ORIGIN, { steps: [procedureStep({ riskClass: 'high' })] }),
    ];
    await manager.loadSkills();
    expect(parseCounts).toEqual({ skill: 1, procedure: 1 });
    expect(manager.getProceduresForOrigin(OTHER_ORIGIN, 4)).toEqual([
      {
        name: 'other-site',
        description: `Workflow for ${OTHER_ORIGIN}`,
        origin: OTHER_ORIGIN,
        stepCount: 1,
        hasSlots: false,
        hasHighRisk: true,
      },
    ]);
  });

  it('invalidates deleted and updated skills and keeps the parse cache bounded', async () => {
    const appSkill = makeSkillMd('app-filter', ORIGIN);
    storedSkills = [appSkill];
    const manager = createSkillManager();
    await manager.init();
    expect(manager.getProceduresForOrigin(ORIGIN, 4).map((entry) => entry.name)).toEqual([
      'app-filter',
    ]);

    resetCounts();
    storedSkills = [];
    await manager.loadSkills();
    expect(manager.getProceduresForOrigin(ORIGIN, 4)).toEqual([]);
    expect(parseCounts).toEqual({ skill: 0, procedure: 0 });
    expect(manager._customSkillParseCache.size).toBe(0);

    storedSkills = [appSkill];
    await manager.loadSkills();
    expect(parseCounts).toEqual({ skill: 1, procedure: 1 });
    expect(manager._customSkillParseCache.size).toBe(1);

    resetCounts();
    storedSkills = [makeSkillMd('app-filter', OTHER_ORIGIN)];
    await manager.loadSkills();
    expect(parseCounts).toEqual({ skill: 1, procedure: 1 });
    expect(manager.getProceduresForOrigin(ORIGIN, 4)).toEqual([]);
    expect(manager.getProceduresForOrigin(OTHER_ORIGIN, 4).map((entry) => entry.name)).toEqual([
      'app-filter',
    ]);
  });

  it('does not cache a malformed skill permanently once it becomes valid', async () => {
    storedSkills = [
      { name: 'broken', skillMd: 'not a SKILL.md', lastUpdated: '2026-01-01T00:00:00.000Z' },
    ];
    const manager = createSkillManager();
    await manager.init();
    expect(parseCounts).toEqual({ skill: 1, procedure: 0 });
    expect(manager.getProceduresForOrigin(ORIGIN, 4)).toEqual([]);
    expect(manager._customSkillParseCache.size).toBe(0);

    resetCounts();
    storedSkills = [makeSkillMd('app-filter', ORIGIN)];
    await manager.loadSkills();
    expect(parseCounts).toEqual({ skill: 1, procedure: 1 });
    expect(manager.getProceduresForOrigin(ORIGIN, 4).map((entry) => entry.name)).toEqual([
      'app-filter',
    ]);
  });

  it('caps and filters origin procedures across a 500-skill catalog', async () => {
    storedSkills = Array.from({ length: 500 }, (_, index) =>
      index % 2 === 0
        ? makeSkillMd(`app-${String(index).padStart(3, '0')}`, ORIGIN)
        : makeSkillMd(`other-${String(index).padStart(3, '0')}`, OTHER_ORIGIN)
    );
    storedSkills.push(makeSkillMd('app-hidden', ORIGIN, { userInvocable: false }));
    const manager = createSkillManager();
    await manager.init();

    expect(manager.getSkillNames()).toHaveLength(501);
    expect(manager.getSkillsList()).toHaveLength(501);
    expect(manager.getEligibleSnapshot()).toHaveLength(501);
    expect(
      manager.getEligibleSnapshot().find((skill) => skill.name === 'app-hidden')
    ).toMatchObject({ userInvocable: false });
    expect(manager.getSlashCommands().map((skill) => skill.name)).toHaveLength(500);
    expect(manager.getProceduresForOrigin(ORIGIN, 4).map((entry) => entry.name)).toEqual([
      'app-000',
      'app-002',
      'app-004',
      'app-006',
    ]);
    expect(manager.getProceduresForOrigin(ORIGIN, 8)).toHaveLength(8);
    expect(manager.getProceduresForOrigin(ORIGIN, 100)).toHaveLength(8);
    expect(manager.getProceduresForOrigin(ORIGIN, 0)).toEqual([]);
    expect(manager.getProceduresForOrigin(ORIGIN, -1)).toEqual([]);
    expect(manager.getProceduresForOrigin('chrome://settings', 4)).toEqual([]);
    expect(manager.getProceduresForOrigin(null, 4)).toEqual([]);
    expect(manager.getProceduresForOrigin(OTHER_ORIGIN, 4).map((entry) => entry.name)).toEqual([
      'other-001',
      'other-003',
      'other-005',
      'other-007',
    ]);
  });

  it('reports step metadata and truncates descriptions without exposing the skill body', async () => {
    const description = `${'Detailed workflow description '.repeat(10)}end`;
    storedSkills = [
      makeSkillMd('app-risky', ORIGIN, {
        description,
        instructionsPrefix: 'SECRET_MARKER instructions.\n',
        steps: [
          procedureStep({ label: 'Delete account', riskClass: 'high' }),
          procedureStep({
            index: 1,
            tool: 'page_input',
            role: 'textbox',
            label: 'Search box',
            valueSlot: { key: 'input_1', label: 'Search query', sensitive: false },
            riskClass: 'medium',
          }),
        ],
      }),
    ];
    const manager = createSkillManager();
    await manager.init();

    const matches = manager.getProceduresForOrigin(ORIGIN, 4);

    expect(matches).toEqual([
      {
        name: 'app-risky',
        description: description.slice(0, 140),
        origin: ORIGIN,
        stepCount: 2,
        hasSlots: true,
        hasHighRisk: true,
      },
    ]);
    const serialized = JSON.stringify(matches);
    expect(serialized).not.toContain('SECRET_MARKER');
    expect(serialized).not.toContain('input_1');
    expect(serialized).not.toContain('Search query');
    expect(serialized).not.toContain('Delete account');
  });
});
