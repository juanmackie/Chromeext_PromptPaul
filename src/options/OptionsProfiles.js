/**
 * @fileoverview Profile record writes bounded by the persisted record limit.
 * @module OptionsProfiles
 */

import { MAX_IMPORTED_RECORDS } from './OptionsLimits.js';

/**
 * Upsert one profile without exceeding the persisted record cap. A profile
 * that the cap would cut is reported as not stored, so a caller never selects
 * an id that was silently dropped.
 * @param {Array} profiles - Existing profile records.
 * @param {Object} profile - Profile to add or replace by id.
 * @param {number} [maxRecords] - Persisted record limit.
 * @returns {{ok: boolean, profiles: Array}} Whether the profile survived the cap.
 */
export function prepareProfileWrite(profiles, profile, maxRecords = MAX_IMPORTED_RECORDS) {
  const list = Array.isArray(profiles) ? profiles : [];
  const index = list.findIndex((entry) => entry.id === profile?.id);
  const uncapped =
    index === -1
      ? [...list, profile]
      : list.map((entry, entryIndex) => (entryIndex === index ? profile : entry));
  const capped = uncapped.slice(0, maxRecords);
  return { ok: capped.some((entry) => entry.id === profile?.id), profiles: capped };
}
