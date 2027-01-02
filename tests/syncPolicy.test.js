import { describe, expect, it } from 'vitest';
import {
  EXCLUDED_LOCAL_KEYS,
  RECORD_LIST_KEYS,
  SET_MERGE_KEYS,
  SYNCABLE_KEYS,
  SYNC_BASELINE_KEY,
  SYNC_DEVICE_KEY,
  SYNC_FORMAT_VERSION,
  SYNC_ITEM_PREFIX,
  SYNC_MANIFEST_KEY,
  isSyncItemKey,
  isSyncableKey,
} from '../src/sync/SyncPolicy.js';
import {
  CHUNK_CHARS,
  chunkItemsFor,
  chunkKeyName,
  isManifestWithinItemLimit,
  joinChunks,
  parseManifest,
  serializeManifest,
} from '../src/sync/SyncEnvelope.js';

const EXPECTED_SYNCABLE_KEYS = [
  'profiles',
  'lastSelectedProfileId',
  'instructions',
  'customSkills',
  'promptPaulTools',
  'exaSearchApiKey',
  'braveSearchApiKey',
  'hermesApiKeys',
  'voiceInputEnabled',
  'handsFreeVoiceEnabled',
  'webSearchEnabled',
  'searchProvider',
  'pageActionsTrustedMode',
  'pageActionsStrictMode',
  'pageActionsPreciseInput',
  'pageActionsMultiTabEnabled',
  'pageActionSitePolicies',
  'notchEnabled',
  'pinnedQuickActions',
  'memoryEntries',
  'memoryEnabled',
  'recentWorkEnabled',
];

function validManifest() {
  return {
    version: 1,
    updatedAt: 1700000000000,
    keyEnvelope: {
      version: 1,
      salt: 'c2FsdA==',
      iterations: 600000,
      iv: 'aXY=',
      wrappedDek: 'd3JhcA==',
    },
    keys: {
      instructions: { rev: 1, chunks: 2 },
      profiles: { rev: 3, chunks: 0 },
    },
  };
}

describe('SyncPolicy', () => {
  it('exports the canonical sync constants and frozen key lists', () => {
    expect(SYNC_FORMAT_VERSION).toBe(1);
    expect(SYNC_MANIFEST_KEY).toBe('ppSync.v1.manifest');
    expect(SYNC_ITEM_PREFIX).toBe('ppSync.v1.');
    expect(SYNC_DEVICE_KEY).toBe('ppSyncDevice');
    expect(SYNC_BASELINE_KEY).toBe('ppSyncBaseline');
    expect(SYNCABLE_KEYS).toEqual(EXPECTED_SYNCABLE_KEYS);
    expect(Object.isFrozen(SYNCABLE_KEYS)).toBe(true);
    expect(RECORD_LIST_KEYS).toEqual([
      'profiles',
      'instructions',
      'customSkills',
      'promptPaulTools',
      'memoryEntries',
    ]);
    expect(Object.isFrozen(RECORD_LIST_KEYS)).toBe(true);
    expect(SET_MERGE_KEYS).toEqual(['pinnedQuickActions']);
    expect(Object.isFrozen(SET_MERGE_KEYS)).toBe(true);
    expect(Object.isFrozen(EXCLUDED_LOCAL_KEYS)).toBe(true);
  });

  it('documents excluded device-bound keys with non-empty reasons', () => {
    const required = [
      'analyticsConsent',
      'analyticsActConsent',
      'analyticsInstance',
      'analyticsRotateAt',
      'voiceInputPermissionState',
      'voiceInputPermissionLastChecked',
      'notchPosition',
      'notchPlacement',
      'recentWorkEntries',
      'pageActionsEnabled',
      'codexAuthByProfile',
      'codexPendingLoginByProfile',
      'hermesSessions',
      'hermesSessionKeys',
    ];
    for (const key of required) {
      expect(typeof EXCLUDED_LOCAL_KEYS[key]).toBe('string');
      expect(EXCLUDED_LOCAL_KEYS[key].length).toBeGreaterThan(0);
      expect(isSyncableKey(key)).toBe(false);
    }
    for (const key of SYNCABLE_KEYS) expect(EXCLUDED_LOCAL_KEYS[key]).toBeUndefined();
    expect(isSyncableKey('analyticsConsent')).toBe(false);
    expect(isSyncableKey('analyticsActConsent')).toBe(false);
  });

  it('recognizes syncable keys and sync item keys only', () => {
    expect(isSyncableKey('profiles')).toBe(true);
    expect(isSyncableKey('exaSearchApiKey')).toBe(true);
    expect(isSyncableKey('unknownKey')).toBe(false);
    expect(isSyncableKey('darkTheme')).toBe(false);
    expect(isSyncableKey(null)).toBe(false);

    expect(isSyncItemKey(SYNC_MANIFEST_KEY)).toBe(true);
    expect(isSyncItemKey(chunkKeyName('instructions', 0))).toBe(true);
    expect(isSyncItemKey(chunkKeyName('exaSearchApiKey', 12))).toBe(true);
    expect(isSyncItemKey('ppSync.v1.c.profiles.0')).toBe(true);
    expect(isSyncItemKey('darkTheme')).toBe(false);
    expect(isSyncItemKey('ppSync.v1')).toBe(false);
    expect(isSyncItemKey('ppSync.v1.c.instructions')).toBe(false);
    expect(isSyncItemKey('ppSync.v1.c.instructions.-1')).toBe(false);
    expect(isSyncItemKey('ppSync.v1.c.instructions.01')).toBe(false);
    expect(isSyncItemKey('ppSync.v1.c.unknownKey.0')).toBe(false);
    expect(isSyncItemKey('ppSync.v1.other')).toBe(false);
    expect(isSyncItemKey(null)).toBe(false);
  });
});

describe('SyncEnvelope', () => {
  it('chunks serialized ciphertext and joins it back', () => {
    expect(CHUNK_CHARS).toBe(7000);
    expect(chunkKeyName('profiles', 0)).toBe('ppSync.v1.c.profiles.0');
    const encrypted = { iv: 'aXY=', ct: 'A'.repeat(15000) };
    const serialized = JSON.stringify(encrypted);
    const { items, count } = chunkItemsFor('profiles', encrypted);
    expect(count).toBe(Math.ceil(serialized.length / CHUNK_CHARS));
    expect(count).toBeGreaterThan(1);
    expect(Object.keys(items)).toHaveLength(count);
    const chunks = [];
    for (let index = 0; index < count; index += 1) {
      const key = chunkKeyName('profiles', index);
      expect(typeof items[key]).toBe('string');
      expect(items[key].length).toBeLessThanOrEqual(CHUNK_CHARS);
      chunks.push(items[key]);
    }
    const joined = joinChunks(chunks);
    expect(joined).toBe(serialized);
    expect(JSON.parse(joined)).toEqual(encrypted);
  });

  it('rejects missing or non-string chunks when joining', () => {
    expect(joinChunks(['a', 'b'])).toBe('ab');
    expect(joinChunks([])).toBe('');
    expect(joinChunks(['a', null])).toBeNull();
    expect(joinChunks(['a', 42])).toBeNull();
    expect(joinChunks(['a', undefined])).toBeNull();
    expect(joinChunks('ab')).toBeNull();
  });

  it('validates and serializes manifests', () => {
    const manifest = validManifest();
    expect(parseManifest(manifest)).toEqual(manifest);
    expect(parseManifest(JSON.stringify(manifest))).toEqual(manifest);
    expect(serializeManifest(manifest)).toEqual(manifest);

    expect(parseManifest(null)).toBeNull();
    expect(parseManifest('not json')).toBeNull();
    expect(parseManifest({ ...manifest, version: 2 })).toBeNull();
    expect(parseManifest({ ...manifest, updatedAt: -1 })).toBeNull();
    expect(parseManifest({ ...manifest, updatedAt: Number.NaN })).toBeNull();
    expect(parseManifest({ ...manifest, keyEnvelope: null })).toBeNull();
    expect(
      parseManifest({ ...manifest, keyEnvelope: { ...manifest.keyEnvelope, version: 2 } })
    ).toBeNull();
    expect(
      parseManifest({ ...manifest, keyEnvelope: { ...manifest.keyEnvelope, salt: '' } })
    ).toBeNull();
    expect(
      parseManifest({
        ...manifest,
        keyEnvelope: { ...manifest.keyEnvelope, wrappedDek: 'x'.repeat(2000) },
      })
    ).toBeNull();
    expect(
      parseManifest({
        ...manifest,
        keyEnvelope: { ...manifest.keyEnvelope, iterations: 0 },
      })
    ).toBeNull();
    expect(
      parseManifest({
        ...manifest,
        keyEnvelope: { ...manifest.keyEnvelope, iterations: 999 },
      })
    ).toBeNull();
    expect(
      parseManifest({
        ...manifest,
        keyEnvelope: { ...manifest.keyEnvelope, iterations: 2000001 },
      })
    ).toBeNull();
    expect(
      parseManifest({
        ...manifest,
        keyEnvelope: { ...manifest.keyEnvelope, iterations: 4294967296 },
      })
    ).toBeNull();
    expect(
      parseManifest({
        ...manifest,
        keyEnvelope: { ...manifest.keyEnvelope, iterations: 1.5 },
      })
    ).toBeNull();
    expect(parseManifest({ ...manifest, keys: { notSyncable: { rev: 1, chunks: 1 } } })).toBeNull();
    expect(
      parseManifest({ ...manifest, keys: { instructions: { rev: 0, chunks: 1 } } })
    ).toBeNull();
    expect(
      parseManifest({ ...manifest, keys: { instructions: { rev: 1, chunks: -1 } } })
    ).toBeNull();
    expect(
      parseManifest({ ...manifest, keys: { instructions: { rev: 1, chunks: 1.5 } } })
    ).toBeNull();
    expect(parseManifest({ ...manifest, keys: { profiles: { rev: 1, chunks: 513 } } })).toBeNull();
    const normalized = parseManifest({ ...manifest, extra: 'ignored' });
    expect(normalized).toEqual(manifest);
  });

  it('checks the manifest item size limit', () => {
    const manifest = validManifest();
    expect(isManifestWithinItemLimit(manifest)).toBe(true);
    expect(isManifestWithinItemLimit({ ...manifest, pad: 'x'.repeat(9000) })).toBe(false);
  });
});
