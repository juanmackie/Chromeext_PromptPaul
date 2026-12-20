/**
 * @fileoverview Custom-skill storage planning: the bounded record cap and
 * skill-name identity rules shared by the Options editor and the background
 * save path.
 * @module skillStorage.test
 */

import { describe, expect, it } from 'vitest';
import { findBuiltInSkillNameConflict, planCustomSkillWrite } from '../src/utils/skillStorage.js';

const record = (name, body = 'Body.') => ({
  name,
  skillMd: `---\nname: ${name}\ndescription: Test\n---\n\n${body}`,
  lastUpdated: '2026-01-01T00:00:00.000Z',
});

describe('built-in skill identity', () => {
  it('matches exact and normalized built-in names', () => {
    const builtIns = [{ name: 'humanizer' }, 'weather-guide'];
    expect(findBuiltInSkillNameConflict(builtIns, 'humanizer')).toEqual({ name: 'humanizer' });
    expect(findBuiltInSkillNameConflict(builtIns, 'Human_Izer')).toEqual({ name: 'humanizer' });
    expect(findBuiltInSkillNameConflict(builtIns, 'weatherguide')).toEqual({
      name: 'weather-guide',
    });
    expect(findBuiltInSkillNameConflict(builtIns, 'summarizer')).toBeNull();
    expect(findBuiltInSkillNameConflict(null, 'humanizer')).toBeNull();
  });
});

describe('planCustomSkillWrite', () => {
  it('adds a new skill and keeps every unrelated record', () => {
    const existing = [record('alpha'), record('beta')];
    const plan = planCustomSkillWrite(existing, record('gamma'), { maxRecords: 5 });
    expect(plan.ok).toBe(true);
    expect(plan.updated).toBe(false);
    expect(plan.skills.map((skill) => skill.name)).toEqual(['alpha', 'beta', 'gamma']);
    expect(plan.skills[0]).toBe(existing[0]);
  });

  it('updates an existing record in place even at the cap', () => {
    const existing = [record('alpha', 'Old.'), record('beta')];
    const plan = planCustomSkillWrite(existing, record('alpha', 'New.'), {
      maxRecords: 2,
    });
    expect(plan.ok).toBe(true);
    expect(plan.updated).toBe(true);
    expect(plan.skills).toHaveLength(2);
    expect(plan.skills[0].skillMd).toContain('New.');
    expect(plan.skills[1]).toBe(existing[1]);
  });

  it('refuses a new record at the cap instead of dropping it after the write', () => {
    const plan = planCustomSkillWrite([record('alpha'), record('beta')], record('gamma'), {
      maxRecords: 2,
    });
    expect(plan).toMatchObject({ ok: false, code: 'full' });
    expect(plan.error).toContain('full (2)');
    expect(plan.skills).toBeUndefined();
  });

  it('refuses a new record that shadows a built-in identity', () => {
    const builtIns = [{ name: 'humanizer' }];
    expect(
      planCustomSkillWrite([], record('humanizer'), { builtInSkills: builtIns })
    ).toMatchObject({ ok: false, code: 'builtin_conflict' });
    expect(
      planCustomSkillWrite([], record('human-izer'), { builtInSkills: builtIns })
    ).toMatchObject({ ok: false, code: 'builtin_conflict' });
    expect(planCustomSkillWrite([], record('summarizer'), { builtInSkills: builtIns }).ok).toBe(
      true
    );
  });

  it('allows a legacy record that already shadows a built-in to be updated', () => {
    const existing = [record('humanizer', 'Legacy.')];
    const plan = planCustomSkillWrite(existing, record('humanizer', 'Revised.'), {
      builtInSkills: [{ name: 'humanizer' }],
      maxRecords: 1,
    });
    expect(plan.ok).toBe(true);
    expect(plan.updated).toBe(true);
    expect(plan.skills[0].skillMd).toContain('Revised.');
  });

  it('refuses a normalized collision with another custom skill', () => {
    const plan = planCustomSkillWrite([record('humanizer')], record('human-izer'));
    expect(plan).toMatchObject({ ok: false, code: 'conflict' });
    expect(plan.error).toContain("'humanizer'");
  });

  it('refuses an unnamed candidate', () => {
    expect(planCustomSkillWrite([], { skillMd: 'x' })).toMatchObject({
      ok: false,
      code: 'invalid',
    });
  });
});
