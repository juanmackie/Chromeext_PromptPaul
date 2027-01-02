/** @fileoverview Sync manifest validation and chunked ciphertext item helpers.
 * @module SyncEnvelope */

import { MAX_KDF_ITERATIONS, MIN_KDF_ITERATIONS } from './SyncCrypto.js';
import {
  SYNC_FORMAT_VERSION,
  SYNC_ITEM_PREFIX,
  SYNC_MANIFEST_KEY,
  isSyncableKey,
} from './SyncPolicy.js';

export { SYNC_ITEM_PREFIX, SYNC_MANIFEST_KEY };

export const CHUNK_CHARS = 7000;

const CHUNK_PREFIX = `${SYNC_ITEM_PREFIX}c.`;
const MAX_MANIFEST_ITEM_CHARS = 8192;
const MAX_TOTAL_CHUNKS = 512;
const MAX_ENVELOPE_FIELD_CHARS = 1024;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBoundedNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ENVELOPE_FIELD_CHARS;
}

function parseKeyEnvelope(raw) {
  if (!isPlainObject(raw) || raw.version !== SYNC_FORMAT_VERSION) return null;
  if (!isBoundedNonEmptyString(raw.salt)) return null;
  if (!isBoundedNonEmptyString(raw.iv)) return null;
  if (!isBoundedNonEmptyString(raw.wrappedDek)) return null;
  if (
    !Number.isInteger(raw.iterations) ||
    raw.iterations < MIN_KDF_ITERATIONS ||
    raw.iterations > MAX_KDF_ITERATIONS
  ) {
    return null;
  }
  return {
    version: SYNC_FORMAT_VERSION,
    salt: raw.salt,
    iterations: raw.iterations,
    iv: raw.iv,
    wrappedDek: raw.wrappedDek,
  };
}

export function chunkKeyName(keyName, index) {
  return `${CHUNK_PREFIX}${keyName}.${index}`;
}

export function chunkItemsFor(keyName, encrypted) {
  const text = typeof encrypted === 'string' ? encrypted : JSON.stringify(encrypted);
  const items = {};
  let count = 0;
  if (typeof text === 'string' && text.length > 0) {
    for (let offset = 0; offset < text.length; offset += CHUNK_CHARS) {
      items[chunkKeyName(keyName, count)] = text.slice(offset, offset + CHUNK_CHARS);
      count += 1;
    }
  }
  return { items, count };
}

export function joinChunks(chunks) {
  if (!Array.isArray(chunks)) return null;
  let joined = '';
  for (const chunk of chunks) {
    if (typeof chunk !== 'string') return null;
    joined += chunk;
  }
  return joined;
}

export function parseManifest(raw) {
  let candidate = raw;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch (_) {
      return null;
    }
  }
  if (!isPlainObject(candidate)) return null;
  if (candidate.version !== SYNC_FORMAT_VERSION) return null;
  if (typeof candidate.updatedAt !== 'number' || !Number.isFinite(candidate.updatedAt)) return null;
  if (candidate.updatedAt < 0) return null;
  const keyEnvelope = parseKeyEnvelope(candidate.keyEnvelope);
  if (!keyEnvelope) return null;
  if (!isPlainObject(candidate.keys)) return null;
  const keys = {};
  let totalChunks = 0;
  for (const keyName of Object.keys(candidate.keys)) {
    const entry = candidate.keys[keyName];
    if (!isSyncableKey(keyName)) return null;
    if (!isPlainObject(entry)) return null;
    if (!Number.isInteger(entry.rev) || entry.rev < 1) return null;
    if (!Number.isInteger(entry.chunks) || entry.chunks < 0) return null;
    totalChunks += entry.chunks;
    if (totalChunks > MAX_TOTAL_CHUNKS) return null;
    keys[keyName] = { rev: entry.rev, chunks: entry.chunks };
  }
  return {
    version: SYNC_FORMAT_VERSION,
    updatedAt: candidate.updatedAt,
    keyEnvelope,
    keys,
  };
}

export function serializeManifest(manifest) {
  const keyEnvelope = manifest.keyEnvelope;
  const keys = {};
  const manifestKeys = manifest.keys || {};
  for (const keyName of Object.keys(manifestKeys)) {
    const entry = manifestKeys[keyName];
    keys[keyName] = { rev: entry.rev, chunks: entry.chunks };
  }
  return {
    version: SYNC_FORMAT_VERSION,
    updatedAt: manifest.updatedAt,
    keyEnvelope: {
      version: keyEnvelope.version,
      salt: keyEnvelope.salt,
      iterations: keyEnvelope.iterations,
      iv: keyEnvelope.iv,
      wrappedDek: keyEnvelope.wrappedDek,
    },
    keys,
  };
}

export function isManifestWithinItemLimit(manifest) {
  const json = typeof manifest === 'string' ? manifest : JSON.stringify(manifest);
  return json.length <= MAX_MANIFEST_ITEM_CHARS;
}
