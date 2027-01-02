/** @fileoverview Deterministic three-way merge helpers for synced plain values.
 * @module SyncMerge */

import { hashString } from '../utils/ids.js';
import { RECORD_LIST_KEYS, SET_MERGE_KEYS, SYNCABLE_KEYS } from './SyncPolicy.js';

const RECORD_LIST_KEY_SET = new Set(RECORD_LIST_KEYS);
const SET_MERGE_KEY_SET = new Set(SET_MERGE_KEYS);

export function canonicalJson(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function valuesEqual(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return canonicalJson(a) === canonicalJson(b);
}

function recordIdentity(record) {
  if (
    record &&
    typeof record === 'object' &&
    typeof record.id === 'string' &&
    record.id.length > 0
  ) {
    return record.id;
  }
  return `h:${hashString(canonicalJson(record))}`;
}

function toRecordMap(value) {
  const map = new Map();
  if (Array.isArray(value)) {
    for (const record of value) map.set(recordIdentity(record), record);
  }
  return map;
}

function mergeRecordLists(base, local, remote) {
  const baseMap = toRecordMap(base);
  const localMap = toRecordMap(local);
  const remoteMap = toRecordMap(remote);
  const ids = new Set([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);
  const mergedById = new Map();
  for (const id of ids) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    let merged;
    if (valuesEqual(l, r)) merged = l;
    else if (valuesEqual(l, b)) merged = r;
    else if (valuesEqual(r, b)) merged = l;
    else if (l === undefined) merged = r;
    else if (r === undefined) merged = l;
    else merged = canonicalJson(l) > canonicalJson(r) ? l : r;
    if (merged !== undefined) mergedById.set(id, merged);
  }
  const orderedIds = [];
  for (const id of baseMap.keys()) {
    if (mergedById.has(id)) orderedIds.push(id);
  }
  const newIds = [...mergedById.keys()].filter((id) => !baseMap.has(id)).sort();
  orderedIds.push(...newIds);
  return orderedIds.map((id) => mergedById.get(id));
}

function mergeStringSets(base, local, remote) {
  const baseSet = new Set(Array.isArray(base) ? base : []);
  const localSet = new Set(Array.isArray(local) ? local : []);
  const remoteSet = new Set(Array.isArray(remote) ? remote : []);
  const allValues = new Set([...baseSet, ...localSet, ...remoteSet]);
  const included = new Set();
  for (const value of allValues) {
    const b = baseSet.has(value);
    const l = localSet.has(value);
    const r = remoteSet.has(value);
    let keep;
    if (l === r) keep = l;
    else if (l === b) keep = r;
    else if (r === b) keep = l;
    else keep = l || r;
    if (keep) included.add(value);
  }
  const result = [];
  for (const value of baseSet) {
    if (included.has(value)) result.push(value);
  }
  const newValues = [...included].filter((value) => !baseSet.has(value)).sort();
  result.push(...newValues);
  return result;
}

function isArrayOrAbsent(value) {
  return value === undefined || Array.isArray(value);
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function mergeSyncValues({ base = {}, local = {}, remote = {}, keys = SYNCABLE_KEYS } = {}) {
  const baseValues = plainObject(base);
  const localValues = plainObject(local);
  const remoteValues = plainObject(remote);
  const values = {};
  const conflicts = [];
  for (const keyName of keys) {
    const b = baseValues[keyName];
    const l = localValues[keyName];
    const r = remoteValues[keyName];
    if (l === undefined && r === undefined) continue;
    let merged;
    if (valuesEqual(l, b)) {
      merged = r;
    } else if (valuesEqual(r, b)) {
      merged = l;
    } else if (valuesEqual(l, r)) {
      merged = l;
    } else {
      if (RECORD_LIST_KEY_SET.has(keyName) && isArrayOrAbsent(l) && isArrayOrAbsent(r)) {
        merged = mergeRecordLists(b, l, r);
      } else if (SET_MERGE_KEY_SET.has(keyName) && isArrayOrAbsent(l) && isArrayOrAbsent(r)) {
        merged = mergeStringSets(b, l, r);
      } else if (l === undefined) {
        merged = r;
      } else if (r === undefined) {
        merged = l;
      } else {
        merged = canonicalJson(l) > canonicalJson(r) ? l : r;
      }
      conflicts.push(keyName);
    }
    if (merged !== undefined) values[keyName] = merged;
  }
  return { values, conflicts };
}

export function firstConnectMerge({ local = {}, remote = {} } = {}) {
  const localValues = plainObject(local);
  const remoteValues = plainObject(remote);
  const values = {};
  for (const keyName of SYNCABLE_KEYS) {
    const remoteValue = remoteValues[keyName];
    const localValue = localValues[keyName];
    if (remoteValue !== undefined) values[keyName] = remoteValue;
    else if (localValue !== undefined) values[keyName] = localValue;
  }
  return { values };
}
