/** @fileoverview Bounded custom-skill storage decisions shared by Options and the background save path.
 * @module skillStorage */
import { findNormalizedSkillNameConflict, normalizeSkillName } from './skillParser.js';
const flattenedSkillName = (name) => normalizeSkillName(name).replace(/-/g, '');
export function findBuiltInSkillNameConflict(builtInSkills, name) {
  const normalized = flattenedSkillName(name);
  if (!normalized) return null;
  for (const skill of Array.isArray(builtInSkills) ? builtInSkills : []) {
    const builtInName =
      typeof skill === 'string' ? skill : typeof skill?.name === 'string' ? skill.name : '';
    if (!builtInName) continue;
    if (flattenedSkillName(builtInName) === normalized) return { name: builtInName };
  }
  return null;
}
const refusal = (code, error) => ({ ok: false, code, error });
export function planCustomSkillWrite(
  customSkills,
  candidate,
  { builtInSkills = [], maxRecords = 500 } = {}
) {
  const list = Array.isArray(customSkills) ? customSkills : [];
  const name = String(candidate?.name || '').trim();
  if (!name) return refusal('invalid', 'A skill name is required.');
  const record = { ...candidate, name };
  const index = list.findIndex((skill) => skill?.name === name);
  if (index > -1) {
    return {
      ok: true,
      skills: list.map((skill, entryIndex) => (entryIndex === index ? record : skill)),
      updated: true,
    };
  }
  const customConflict = findNormalizedSkillNameConflict(list, name);
  if (customConflict) {
    return refusal(
      'conflict',
      `A skill named '${customConflict.name}' already resolves to the same name.`
    );
  }
  const builtInConflict = findBuiltInSkillNameConflict(builtInSkills, name);
  if (builtInConflict) {
    return refusal(
      'builtin_conflict',
      `The built-in skill '${builtInConflict.name}' already uses that name. Choose another name.`
    );
  }
  const limit = Math.max(0, Math.floor(Number(maxRecords) || 0));
  if (list.length >= limit) {
    return refusal(
      'full',
      `The skill list is full (${limit}). Delete a skill before adding another.`
    );
  }
  return { ok: true, skills: [...list, record], updated: false };
}
