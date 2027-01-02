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
    let out = '[';
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) out += ',';
      if (index in value) {
        const item = value[index];
        out += canonicalJson(item === undefined ? null : item);
      }
    }
    return `${out}]`;
  }
  const keys = [];
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined) keys.push(key);
  }
  keys.sort();
  let out = '{';
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (index > 0) out += ',';
    out += `${JSON.stringify(key)}:${canonicalJson(value[key])}`;
  }
  return `${out}}`;
}

function isNullToken(value) {
  return value === null || (typeof value === 'number' && !Number.isFinite(value));
}

function deepValuesEqual(a, b) {
  if (a === b) return true;
  if (isNullToken(a) || isNullToken(b)) return isNullToken(a) && isNullToken(b);
  const aIsObject = typeof a === 'object' && a !== null;
  const bIsObject = typeof b === 'object' && b !== null;
  if (!aIsObject || !bIsObject) {
    if (aIsObject !== bIsObject) return false;
    if (typeof a === 'number' || typeof b === 'number') return false;
    if (
      typeof a === 'string' ||
      typeof b === 'string' ||
      typeof a === 'boolean' ||
      typeof b === 'boolean'
    ) {
      return false;
    }
    return canonicalJson(a) === canonicalJson(b);
  }
  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;
  if (aIsArray) {
    const length = a.length;
    if (length !== b.length) return false;
    for (let index = 0; index < length; index += 1) {
      const aHas = index in a;
      const bHas = index in b;
      if (!aHas || !bHas) {
        if (aHas !== bHas) return false;
        continue;
      }
      const aValue = a[index] === undefined ? null : a[index];
      const bValue = b[index] === undefined ? null : b[index];
      if (!deepValuesEqual(aValue, bValue)) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  let aCount = 0;
  for (let index = 0; index < aKeys.length; index += 1) {
    if (a[aKeys[index]] !== undefined) aCount += 1;
  }
  const bKeys = Object.keys(b);
  let bCount = 0;
  for (let index = 0; index < bKeys.length; index += 1) {
    const key = bKeys[index];
    const bValue = b[key];
    if (bValue === undefined) continue;
    bCount += 1;
    if (!Object.hasOwn(a, key)) return false;
    const aValue = a[key];
    if (aValue === undefined || !deepValuesEqual(aValue, bValue)) return false;
  }
  return aCount === bCount;
}

export function valuesEqual(a, b) {
  if (a === undefined || b === undefined) return a === b;
  return deepValuesEqual(a, b);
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
  const ids = new Set(baseMap.keys());
  for (const id of localMap.keys()) ids.add(id);
  for (const id of remoteMap.keys()) ids.add(id);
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
  const result = [];
  for (const id of baseMap.keys()) {
    if (mergedById.has(id)) result.push(mergedById.get(id));
  }
  const newIds = [];
  for (const id of mergedById.keys()) {
    if (!baseMap.has(id)) newIds.push(id);
  }
  newIds.sort();
  for (const id of newIds) result.push(mergedById.get(id));
  return result;
}

function mergeStringSets(base, local, remote) {
  const baseSet = new Set(Array.isArray(base) ? base : undefined);
  const localSet = new Set(Array.isArray(local) ? local : undefined);
  const remoteSet = new Set(Array.isArray(remote) ? remote : undefined);
  const allValues = new Set(baseSet);
  for (const value of localSet) allValues.add(value);
  for (const value of remoteSet) allValues.add(value);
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
  const newValues = [];
  for (const value of included) {
    if (!baseSet.has(value)) newValues.push(value);
  }
  newValues.sort();
  for (const value of newValues) result.push(value);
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
