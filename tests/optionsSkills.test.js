import { describe, expect, it } from 'vitest';
import { findNormalizedSkillNameConflict } from '../src/options/OptionsSkills.js';
import { same as assertSame } from './helpers/assertions.js';
describe('findNormalizedSkillNameConflict', () => {
  const skills = [{ name: 'humanizer' }, { name: 'weather-guide' }];
  it('rejects a name that normalizes onto an existing skill', () => {
    expect(findNormalizedSkillNameConflict(skills, 'human-izer')).toEqual({ name: 'humanizer' });
    expect(findNormalizedSkillNameConflict(skills, 'Human_Izer')).toEqual({ name: 'humanizer' });
    assertSame(findNormalizedSkillNameConflict(skills, 'weatherguide'), { name: 'weather-guide' });
  });
  it('allows the same record (an update) and unrelated names', () => {
    expect(findNormalizedSkillNameConflict(skills, 'humanizer')).toBeNull();
    expect(findNormalizedSkillNameConflict(skills, 'summarizer')).toBeNull();
  });
  it('handles empty or malformed lists', () => {
    expect(findNormalizedSkillNameConflict([], 'humanizer')).toBeNull();
    expect(findNormalizedSkillNameConflict(null, 'humanizer')).toBeNull();
    expect(findNormalizedSkillNameConflict([{ name: 'humanizer' }, null], 'humanizer')).toBeNull();
  });
});
