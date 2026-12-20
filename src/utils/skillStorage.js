/**
 * @fileoverview Bounded custom-skill storage decisions shared by the Options
 * editor and the background save path. One plan function keeps the record cap
 * and skill-name identity rules identical in both places, so a save never
 * reports success after silently dropping the record it just wrote.
 * @module skillStorage
 */

import { findNormalizedSkillNameConflict, normalizeSkillName } from './skillParser.js';

/**
 * Find a built-in skill whose identity a new custom record would shadow.
 * Exact names conflict too: a custom record with a built-in name replaces it
 * in the catalog instead of living beside it.
 * @param {Array<{name?: string}|string>} builtInSkills
 * @param {string} name
 * @returns {{name: string}|null}
 */
export function findBuiltInSkillNameConflict(builtInSkills, name) {
  const normalized = normalizeSkillName(name).replace(/-/g, '');
  if (!normalized) return null;
  for (const skill of Array.isArray(builtInSkills) ? builtInSkills : []) {
    const builtInName =
      typeof skill === 'string' ? skill : typeof skill?.name === 'string' ? skill.name : '';
    if (!builtInName) continue;
    if (normalizeSkillName(builtInName).replace(/-/g, '') === normalized) {
      return { name: builtInName };
    }
  }
  return null;
}

/**
 * Plan one custom-skill upsert without dropping an existing record.
 *
 * An existing record with the same name is a legitimate update: it is replaced
 * in place even at the cap or when a legacy record shadows a built-in name.
 * A new record is refused when its normalized identity collides with another
 * custom skill or a built-in, or when the bounded list is already full.
 * @param {Array<object>} customSkills Existing stored records.
 * @param {{name: string, skillMd: string, lastUpdated?: string}} candidate
 * @param {{builtInSkills?: Array<object|string>, maxRecords?: number}} [options]
 * @returns {{ok: true, skills: Array<object>, updated: boolean}|{ok: false, code: string, error: string}}
 */
export function planCustomSkillWrite(
  customSkills,
  candidate,
  { builtInSkills = [], maxRecords = 500 } = {}
) {
  const list = Array.isArray(customSkills) ? customSkills : [];
  const name = String(candidate?.name || '').trim();
  if (!name) return { ok: false, code: 'invalid', error: 'A skill name is required.' };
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
    return {
      ok: false,
      code: 'conflict',
      error: `A skill named '${customConflict.name}' already resolves to the same name.`,
    };
  }
  const builtInConflict = findBuiltInSkillNameConflict(builtInSkills, name);
  if (builtInConflict) {
    return {
      ok: false,
      code: 'builtin_conflict',
      error: `The built-in skill '${builtInConflict.name}' already uses that name. Choose another name.`,
    };
  }
  const limit = Math.max(0, Math.floor(Number(maxRecords) || 0));
  if (list.length >= limit) {
    return {
      ok: false,
      code: 'full',
      error: `The skill list is full (${limit}). Delete a skill before adding another.`,
    };
  }
  return { ok: true, skills: [...list, record], updated: false };
}
