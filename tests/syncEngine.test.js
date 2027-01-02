import { describe, expect, it } from 'vitest';
import { createSyncEngine } from '../src/sync/SyncEngine.js';
import { defaultSyncCrypto } from '../src/sync/SyncCrypto.js';
import { CHUNK_CHARS, chunkKeyName, parseManifest } from '../src/sync/SyncEnvelope.js';
import { SYNC_BASELINE_KEY, SYNC_DEVICE_KEY, SYNC_MANIFEST_KEY } from '../src/sync/SyncPolicy.js';

const KDF_ITERATIONS = 1000;
const PASSPHRASE = 'correct horse battery staple';
const NOW = 1700000000000;

const BASE_SEED = {
  profiles: [
    {
      id: 'p1',
      name: 'Default',
      provider: 'openai',
      apiKey: 'sk-profile-secret-999',
      systemPrompt: 'Be concise.',
    },
  ],
  instructions: [{ id: 'i1', name: 'One', content: 'hello', tags: [] }],
  exaSearchApiKey: 'exa-secret-value-123',
  braveSearchApiKey: 'brave-secret-value-456',
  hermesApiKeys: { work: 'hermes-secret-value-789' },
  pinnedQuickActions: ['i1'],
  pageActionSitePolicies: { 'example.com': { mode: 'trusted' } },
  searchProvider: 'exa',
};

function clone(value) {
  return structuredClone(value);
}

function createFakeArea(initial = {}, { withBytesInUse = false } = {}) {
  const data = new Map(Object.entries(initial).map(([key, value]) => [key, clone(value)]));
  const calls = { get: [], set: [], remove: [], getBytesInUse: [] };
  let failGet = false;
  let failSet = false;
  let failRemove = false;
  const area = {
    get(keys, callback) {
      calls.get.push(keys);
      if (failGet) {
        failGet = false;
        throw new Error('Storage read failed.');
      }
      const list =
        keys === null || keys === undefined
          ? Array.from(data.keys())
          : Array.isArray(keys)
            ? keys
            : [keys];
      const result = {};
      for (const key of list) {
        if (data.has(key)) result[key] = clone(data.get(key));
      }
      callback?.(result);
    },
    set(values, callback) {
      calls.set.push(clone(values));
      if (failSet) {
        failSet = false;
        throw new Error('Storage write failed.');
      }
      for (const [key, value] of Object.entries(values)) data.set(key, clone(value));
      callback?.();
    },
    remove(keys, callback) {
      calls.remove.push(keys);
      if (failRemove) {
        failRemove = false;
        throw new Error('Storage remove failed.');
      }
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) data.delete(key);
      callback?.();
    },
  };
  if (withBytesInUse) {
    area.getBytesInUse = (keys, callback) => {
      let actualCallback = callback;
      let actualKeys = keys;
      if (typeof keys === 'function') {
        actualCallback = keys;
        actualKeys = null;
      }
      calls.getBytesInUse.push(actualKeys);
      const list =
        actualKeys === null || actualKeys === undefined
          ? Array.from(data.keys())
          : Array.isArray(actualKeys)
            ? actualKeys
            : [actualKeys];
      let bytes = 0;
      for (const key of list) {
        if (!data.has(key)) continue;
        bytes += key.length + JSON.stringify(data.get(key)).length;
      }
      actualCallback?.(bytes);
    };
  }
  return {
    area,
    data,
    calls,
    failNextGet() {
      failGet = true;
    },
    failNextSet() {
      failSet = true;
    },
    failNextRemove() {
      failRemove = true;
    },
    snapshot() {
      return Object.fromEntries([...data.entries()].map(([key, value]) => [key, clone(value)]));
    },
  };
}

function createDevice(syncFake, initialLocal = {}, options = {}) {
  const local = createFakeArea(initialLocal, {
    withBytesInUse: options.withBytesInUse ?? false,
  });
  const engine = createSyncEngine({
    localArea: local.area,
    syncArea: syncFake.area,
    kdfIterations: KDF_ITERATIONS,
    now: () => NOW,
    randomId: options.randomId,
  });
  return { local, engine };
}

function remoteItemKeys(syncFake) {
  return [...syncFake.data.keys()].filter((key) => key.startsWith('ppSync.v1.'));
}

describe('SyncEngine', () => {
  it('pushes encrypted data on enable and keeps secrets out of sync and status', async () => {
    const syncFake = createFakeArea();
    const device = createDevice(syncFake, BASE_SEED);
    const result = await device.engine.enable(PASSPHRASE);
    expect(result).toEqual({
      ok: true,
      uploaded: Object.keys(BASE_SEED).length,
      downloaded: 0,
      conflicts: 0,
    });
    const manifest = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    expect(manifest).not.toBeNull();
    expect(manifest.version).toBe(1);
    expect(manifest.keyEnvelope.version).toBe(1);
    for (const keyName of Object.keys(BASE_SEED)) {
      expect(manifest.keys[keyName]).toEqual({ rev: 1, chunks: expect.any(Number) });
    }
    const syncDump = JSON.stringify(syncFake.snapshot());
    expect(syncDump).not.toContain(PASSPHRASE);
    for (const secret of [
      'exa-secret-value-123',
      'brave-secret-value-456',
      'hermes-secret-value-789',
      'sk-profile-secret-999',
    ]) {
      expect(syncDump).not.toContain(secret);
    }
    const deviceState = device.local.data.get(SYNC_DEVICE_KEY);
    expect(typeof deviceState.dek).toBe('string');
    expect(syncDump).not.toContain(deviceState.dek);
    expect(JSON.stringify(deviceState)).not.toContain(PASSPHRASE);

    const status = await device.engine.getStatus();
    expect(status).toEqual({
      enabled: true,
      lastSyncAt: NOW,
      lastError: '',
      bytesUsed: null,
      conflictCount: 0,
    });
    const statusDump = JSON.stringify(status);
    expect(statusDump).not.toContain(PASSPHRASE);
    expect(statusDump).not.toContain('exa-secret-value-123');
    expect(statusDump).not.toContain(deviceState.dek);
  });

  it('keeps analytics consent choices per device and out of sync', async () => {
    const syncFake = createFakeArea();
    const device = createDevice(syncFake, {
      profiles: BASE_SEED.profiles,
      analyticsConsent: true,
      analyticsActConsent: true,
      searchProvider: 'exa',
    });
    await device.engine.enable(PASSPHRASE);
    const manifest = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    expect(manifest.keys.searchProvider).toBeDefined();
    expect(manifest.keys.analyticsConsent).toBeUndefined();
    expect(manifest.keys.analyticsActConsent).toBeUndefined();
  });

  it('lets a second device adopt remote state and keeps local-only keys on first connect', async () => {
    const syncFake = createFakeArea();
    const first = createDevice(syncFake, BASE_SEED);
    await first.engine.enable(PASSPHRASE);

    const second = createDevice(syncFake, {
      searchProvider: 'brave',
      memoryEnabled: true,
    });
    const result = await second.engine.enable(PASSPHRASE);
    expect(result.ok).toBe(true);
    expect(result.downloaded).toBeGreaterThan(0);
    expect(result.uploaded).toBe(1);
    expect(second.local.data.get('searchProvider')).toBe('exa');
    expect(second.local.data.get('exaSearchApiKey')).toBe(BASE_SEED.exaSearchApiKey);
    expect(second.local.data.get('profiles')).toEqual(BASE_SEED.profiles);
    expect(second.local.data.get('memoryEnabled')).toBe(true);

    const manifest = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    expect(manifest.keys.memoryEnabled).toEqual({ rev: 1, chunks: expect.any(Number) });
    expect(manifest.keys.exaSearchApiKey.rev).toBe(1);

    const firstResult = await first.engine.syncNow();
    expect(firstResult).toMatchObject({ ok: true, uploaded: 0, downloaded: 1 });
    expect(first.local.data.get('memoryEnabled')).toBe(true);

    const syncSetCount = syncFake.calls.set.length;
    const echoResult = await second.engine.syncNow();
    expect(echoResult).toMatchObject({ ok: true, uploaded: 0, downloaded: 0 });
    expect(syncFake.calls.set.length).toBe(syncSetCount);
  });

  it('rejects a wrong passphrase without mutating remote or local state', async () => {
    const syncFake = createFakeArea();
    const first = createDevice(syncFake, BASE_SEED);
    await first.engine.enable(PASSPHRASE);
    const before = JSON.stringify(syncFake.snapshot());
    const second = createDevice(syncFake, {});

    let thrown;
    try {
      await second.engine.enable('wrong-passphrase-123');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.message).toBe('Incorrect sync passphrase.');
    expect(thrown.message).not.toContain('wrong-passphrase-123');
    expect(JSON.stringify(syncFake.snapshot())).toBe(before);
    expect(second.local.data.has(SYNC_DEVICE_KEY)).toBe(false);

    await expect(second.engine.enable('short')).rejects.toThrow(
      'Passphrase must be 8 to 256 characters.'
    );
    expect(JSON.stringify(syncFake.snapshot())).toBe(before);
  });

  it('propagates edits and deletions in both directions', async () => {
    const syncFake = createFakeArea();
    const first = createDevice(syncFake, BASE_SEED);
    const second = createDevice(syncFake, {});
    await first.engine.enable(PASSPHRASE);
    await second.engine.enable(PASSPHRASE);

    const editedInstructions = [{ ...BASE_SEED.instructions[0], content: 'edited on first' }];
    first.local.data.set('instructions', clone(editedInstructions));
    let result = await first.engine.syncNow();
    expect(result).toMatchObject({ ok: true, uploaded: 1, downloaded: 0 });
    result = await second.engine.syncNow();
    expect(result).toMatchObject({ ok: true, uploaded: 0, downloaded: 1 });
    expect(second.local.data.get('instructions')).toEqual(editedInstructions);

    second.local.data.set('exaSearchApiKey', 'exa-edited-on-second');
    result = await second.engine.syncNow();
    expect(result).toMatchObject({ ok: true, uploaded: 1, downloaded: 0 });
    result = await first.engine.syncNow();
    expect(result).toMatchObject({ ok: true, uploaded: 0, downloaded: 1 });
    expect(first.local.data.get('exaSearchApiKey')).toBe('exa-edited-on-second');

    second.local.data.delete('braveSearchApiKey');
    result = await second.engine.syncNow();
    expect(result).toMatchObject({ ok: true, uploaded: 1, downloaded: 0 });
    let manifest = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    expect(manifest.keys.braveSearchApiKey).toBeUndefined();
    expect(remoteItemKeys(syncFake).some((key) => key.includes('.braveSearchApiKey.'))).toBe(false);
    result = await first.engine.syncNow();
    expect(result).toMatchObject({ ok: true, uploaded: 0, downloaded: 1 });
    expect(first.local.data.has('braveSearchApiKey')).toBe(false);

    first.local.data.delete('hermesApiKeys');
    result = await first.engine.syncNow();
    expect(result).toMatchObject({ ok: true, uploaded: 1, downloaded: 0 });
    result = await second.engine.syncNow();
    expect(result).toMatchObject({ ok: true, uploaded: 0, downloaded: 1 });
    expect(second.local.data.has('hermesApiKeys')).toBe(false);
  });

  it('chunks ciphertext larger than the per-item limit using a long system prompt', async () => {
    const longPrompt = 'P'.repeat(12000);
    const syncFake = createFakeArea();
    const seed = { profiles: [{ id: 'p1', name: 'Default', systemPrompt: longPrompt }] };
    const first = createDevice(syncFake, seed);
    const result = await first.engine.enable(PASSPHRASE);
    expect(result.ok).toBe(true);
    const manifest = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    expect(manifest.keys.profiles.chunks).toBeGreaterThan(1);
    const profileChunks = remoteItemKeys(syncFake).filter((key) =>
      key.startsWith('ppSync.v1.c.profiles.')
    );
    expect(profileChunks).toHaveLength(manifest.keys.profiles.chunks);
    for (const key of profileChunks) {
      const value = syncFake.data.get(key);
      expect(typeof value).toBe('string');
      expect(value.length).toBeLessThanOrEqual(CHUNK_CHARS);
      expect(JSON.stringify({ [key]: value }).length).toBeLessThanOrEqual(8192);
    }
    const second = createDevice(syncFake, {});
    const adopted = await second.engine.enable(PASSPHRASE);
    expect(adopted.ok).toBe(true);
    expect(second.local.data.get('profiles')).toEqual(seed.profiles);
    expect(second.local.data.get('profiles')[0].systemPrompt).toBe(longPrompt);
  });

  it('skips corrupt or missing remote keys without deleting local values', async () => {
    const syncFake = createFakeArea();
    const device = createDevice(syncFake, BASE_SEED);
    await device.engine.enable(PASSPHRASE);
    const manifestBefore = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    const exaChunkKey = chunkKeyName('exaSearchApiKey', 0);
    const braveChunkKey = chunkKeyName('braveSearchApiKey', 0);
    expect(manifestBefore.keys.exaSearchApiKey.chunks).toBe(1);
    expect(manifestBefore.keys.braveSearchApiKey.chunks).toBe(1);
    const corruptExa = JSON.stringify({ iv: 'AAAA', ct: 'AAAA' });
    syncFake.data.set(exaChunkKey, corruptExa);
    syncFake.data.delete(braveChunkKey);

    const result = await device.engine.syncNow();
    expect(result.ok).toBe(false);
    expect(result.error).toBe('Some synced keys could not be read.');
    expect(result.uploaded).toBe(0);
    expect(result.downloaded).toBe(0);
    expect(device.local.data.get('exaSearchApiKey')).toBe(BASE_SEED.exaSearchApiKey);
    expect(device.local.data.get('braveSearchApiKey')).toBe(BASE_SEED.braveSearchApiKey);
    expect(syncFake.data.get(exaChunkKey)).toBe(corruptExa);
    expect(syncFake.data.has(braveChunkKey)).toBe(false);
    const manifestAfter = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    expect(manifestAfter.keys.exaSearchApiKey).toEqual(manifestBefore.keys.exaSearchApiKey);
    expect(manifestAfter.keys.braveSearchApiKey).toEqual(manifestBefore.keys.braveSearchApiKey);
    const baseline = device.local.data.get(SYNC_BASELINE_KEY);
    expect(baseline.values.exaSearchApiKey).toBe(BASE_SEED.exaSearchApiKey);
    expect(baseline.values.braveSearchApiKey).toBe(BASE_SEED.braveSearchApiKey);

    const status = await device.engine.getStatus();
    expect(status.lastError).toBe('Some synced keys could not be read.');
    const statusDump = JSON.stringify(status);
    expect(statusDump).not.toContain(PASSPHRASE);
    expect(statusDump).not.toContain(BASE_SEED.exaSearchApiKey);
    expect(statusDump).not.toContain(BASE_SEED.braveSearchApiKey);
    expect(JSON.stringify(result)).not.toContain(BASE_SEED.exaSearchApiKey);

    device.local.data.set('instructions', [
      { ...BASE_SEED.instructions[0], content: 'updated despite corrupt peer' },
    ]);
    const result2 = await device.engine.syncNow();
    expect(result2.ok).toBe(false);
    expect(result2.uploaded).toBe(1);
    const manifestAfter2 = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    expect(manifestAfter2.keys.instructions.rev).toBe(2);
    expect(manifestAfter2.keys.exaSearchApiKey.rev).toBe(1);
    expect(manifestAfter2.keys.braveSearchApiKey.rev).toBe(1);
    expect(syncFake.data.get(exaChunkKey)).toBe(corruptExa);
    expect(syncFake.data.has(braveChunkKey)).toBe(false);
  });

  it('reports overlarge data without truncating or deleting local values', async () => {
    const hugePrompt = 'X'.repeat(200000);
    const syncFake = createFakeArea();
    const device = createDevice(syncFake, {
      profiles: [{ id: 'p1', name: 'Huge', systemPrompt: hugePrompt }],
    });
    const result = await device.engine.enable(PASSPHRASE);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('Sync data is too large for browser sync.');
    expect(result.uploaded).toBe(0);
    expect(device.local.data.get('profiles')[0].systemPrompt).toBe(hugePrompt);
    expect(remoteItemKeys(syncFake)).toEqual([]);
    const status = await device.engine.getStatus();
    expect(status.enabled).toBe(true);
    expect(status.lastError).toBe('Sync data is too large for browser sync.');

    const retry = await device.engine.syncNow();
    expect(retry.ok).toBe(false);
    expect(retry.error).toBe('Sync data is too large for browser sync.');
    expect(device.local.data.get('profiles')[0].systemPrompt).toBe(hugePrompt);
    expect(remoteItemKeys(syncFake)).toEqual([]);
  });

  it('disables, clears remote and baseline, and re-enables with a fresh envelope', async () => {
    const syncFake = createFakeArea();
    const device = createDevice(syncFake, BASE_SEED);
    await device.engine.enable(PASSPHRASE);
    const originalSalt = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY)).keyEnvelope.salt;

    const disabledStatus = await device.engine.disable();
    expect(disabledStatus.enabled).toBe(false);
    expect(device.local.data.get('exaSearchApiKey')).toBe(BASE_SEED.exaSearchApiKey);
    expect(syncFake.data.get(SYNC_MANIFEST_KEY)).toBeDefined();
    const disabledDevice = device.local.data.get(SYNC_DEVICE_KEY);
    expect(disabledDevice.dek).toBeTruthy();
    expect(disabledDevice.keyEnvelope).toBeTruthy();
    expect(device.local.data.get(SYNC_BASELINE_KEY)).toBeDefined();

    const skipped = await device.engine.syncNow();
    expect(skipped).toEqual({
      ok: false,
      skipped: true,
      uploaded: 0,
      downloaded: 0,
      conflicts: 0,
    });
    expect(syncFake.data.get(SYNC_MANIFEST_KEY)).toBeDefined();

    const clearedStatus = await device.engine.clearRemote();
    expect(clearedStatus.enabled).toBe(false);
    expect(remoteItemKeys(syncFake)).toEqual([]);
    expect(device.local.data.has(SYNC_BASELINE_KEY)).toBe(false);
    const clearedDevice = device.local.data.get(SYNC_DEVICE_KEY);
    expect(clearedDevice.enabled).toBe(false);
    expect(clearedDevice.dek).toBeUndefined();
    expect(clearedDevice.keyEnvelope).toBeUndefined();
    expect(clearedDevice.deviceId).toBe(disabledDevice.deviceId);
    expect(device.local.data.get('exaSearchApiKey')).toBe(BASE_SEED.exaSearchApiKey);

    const reenabled = await device.engine.enable(PASSPHRASE);
    expect(reenabled.ok).toBe(true);
    expect(reenabled.uploaded).toBe(Object.keys(BASE_SEED).length);
    const status = await device.engine.getStatus();
    expect(status.enabled).toBe(true);
    const newSalt = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY)).keyEnvelope.salt;
    expect(newSalt).not.toBe(originalSalt);
    expect(device.local.data.get(SYNC_BASELINE_KEY)).toBeDefined();
  });

  it('returns bounded errors instead of throwing on storage failures and retries', async () => {
    const syncFake = createFakeArea({}, { withBytesInUse: true });
    const device = createDevice(syncFake, BASE_SEED, { withBytesInUse: true });
    await device.engine.enable(PASSPHRASE);
    const statusWithBytes = await device.engine.getStatus();
    expect(typeof statusWithBytes.bytesUsed).toBe('number');

    device.local.data.set('instructions', [
      { ...BASE_SEED.instructions[0], content: 'will retry' },
    ]);
    syncFake.failNextSet();
    const failed = await device.engine.syncNow();
    expect(failed.ok).toBe(false);
    expect(failed.error).toBe('Sync storage request failed.');
    expect(device.local.data.get('instructions')[0].content).toBe('will retry');
    const statusAfterFailure = await device.engine.getStatus();
    expect(statusAfterFailure.lastError).toBe('Sync storage request failed.');
    expect(JSON.stringify(statusAfterFailure)).not.toContain(PASSPHRASE);

    const retried = await device.engine.syncNow();
    expect(retried).toMatchObject({ ok: true, uploaded: 1, downloaded: 0 });
  });

  it('returns the same promise for concurrent syncNow calls', async () => {
    const syncFake = createFakeArea();
    const device = createDevice(syncFake, BASE_SEED);
    await device.engine.enable(PASSPHRASE);
    device.local.data.set('searchProvider', 'brave');
    const first = device.engine.syncNow();
    const second = device.engine.syncNow();
    expect(first).toBe(second);
    const result = await first;
    expect(result.ok).toBe(true);
    expect(result.uploaded).toBe(1);
  });

  it('serializes disable and clearRemote behind an in-flight sync', async () => {
    const syncFake = createFakeArea();
    const device = createDevice(syncFake, BASE_SEED);
    await device.engine.enable(PASSPHRASE);
    device.local.data.set('searchProvider', 'brave');
    const syncing = device.engine.syncNow();
    const disabling = device.engine.disable();
    await Promise.all([syncing, disabling]);
    const disabled = device.local.data.get(SYNC_DEVICE_KEY);
    expect(disabled.enabled).toBe(false);
    expect(syncFake.data.get(SYNC_MANIFEST_KEY)).toBeDefined();

    await device.engine.enable(PASSPHRASE);
    device.local.data.set('searchProvider', 'exa');
    const syncing2 = device.engine.syncNow();
    const clearing = device.engine.clearRemote();
    await Promise.all([syncing2, clearing]);
    expect(remoteItemKeys(syncFake)).toEqual([]);
    expect(device.local.data.has(SYNC_BASELINE_KEY)).toBe(false);
    const cleared = device.local.data.get(SYNC_DEVICE_KEY);
    expect(cleared.enabled).toBe(false);
    expect(cleared.dek).toBeUndefined();
  });

  it('accepts a near-limit overwrite without double-counting replaced chunks', async () => {
    const syncFake = createFakeArea({}, { withBytesInUse: true });
    const systemPrompt = 'X'.repeat(55000);
    const device = createDevice(
      syncFake,
      {
        profiles: [
          {
            id: 'p1',
            name: 'Big',
            provider: 'api',
            apiKey: '',
            llmEndpoint: 'https://example.com',
            modelName: 'model',
            systemPrompt,
          },
        ],
      },
      { withBytesInUse: true }
    );
    const enabled = await device.engine.enable(PASSPHRASE);
    expect(enabled.ok).toBe(true);
    const before = await device.engine.getStatus();
    expect(before.bytesUsed).toBeGreaterThan(50000);
    device.local.data.set('profiles', [
      { ...device.local.data.get('profiles')[0], systemPrompt: 'Y'.repeat(55000) },
    ]);
    const updated = await device.engine.syncNow();
    expect(updated).toMatchObject({ ok: true, uploaded: 1 });
    const after = await device.engine.getStatus();
    expect(after.bytesUsed).toBeLessThanOrEqual(102400);
  });

  it('keeps local key state and reports an error when remote reset fails', async () => {
    const syncFake = createFakeArea();
    const device = createDevice(syncFake, BASE_SEED);
    await device.engine.enable(PASSPHRASE);
    syncFake.failNextRemove();
    const failed = await device.engine.clearRemote();
    expect(failed.enabled).toBe(true);
    expect(failed.lastError).toBe('Sync storage request failed.');
    expect(device.local.data.get(SYNC_DEVICE_KEY).dek).toBeTruthy();
    expect(device.local.data.has(SYNC_BASELINE_KEY)).toBe(true);
    expect(syncFake.data.get(SYNC_MANIFEST_KEY)).toBeDefined();

    const recovered = await device.engine.clearRemote();
    expect(recovered.enabled).toBe(false);
    expect(recovered.lastError).toBe('');
    expect(remoteItemKeys(syncFake)).toEqual([]);
    expect(device.local.data.get(SYNC_DEVICE_KEY).dek).toBeUndefined();
  });

  it('counts stale chunks still present during a grow while another key shrinks', async () => {
    const syncFake = createFakeArea({}, { withBytesInUse: true });
    const profileWith = (size) => [
      {
        id: 'p1',
        name: 'Big',
        provider: 'api',
        apiKey: '',
        llmEndpoint: 'https://example.com',
        modelName: 'model',
        systemPrompt: 'X'.repeat(size),
      },
    ];
    const instructionsWith = (size) => [
      { id: 'i1', name: 'Instr', content: 'Z'.repeat(size), tags: [] },
    ];
    const device = createDevice(
      syncFake,
      { profiles: profileWith(30000), instructions: instructionsWith(14000) },
      { withBytesInUse: true }
    );
    await device.engine.enable(PASSPHRASE);
    const before = await device.engine.getStatus();

    device.local.data.set('instructions', instructionsWith(10));
    device.local.data.set('profiles', profileWith(73000));
    const rejected = await device.engine.syncNow();
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toBe('Sync data is too large for browser sync.');
    expect(syncFake.data.has('ppSync.v1.c.instructions.1')).toBe(true);
    expect((await device.engine.getStatus()).bytesUsed).toBe(before.bytesUsed);

    device.local.data.set('profiles', profileWith(30000));
    const shrunk = await device.engine.syncNow();
    expect(shrunk).toMatchObject({ ok: true, uploaded: 1 });
    const after = await device.engine.getStatus();
    expect(after.bytesUsed).toBeLessThan(before.bytesUsed);
    expect(syncFake.data.has('ppSync.v1.c.instructions.1')).toBe(false);
  });

  it('falls back for injected crypto objects without the reusable helpers', async () => {
    const syncFake = createFakeArea();
    const local = createFakeArea(BASE_SEED);
    const calls = { created: 0, unwrapped: 0, encrypted: 0, decrypted: 0 };
    const legacyCrypto = {
      async createKeyEnvelope(passphrase, options) {
        calls.created += 1;
        return defaultSyncCrypto.createKeyEnvelope(passphrase, options);
      },
      async unwrapDek(passphrase, keyEnvelope) {
        calls.unwrapped += 1;
        return defaultSyncCrypto.unwrapDek(passphrase, keyEnvelope);
      },
      async encryptJson(dek, keyName, rev, value) {
        calls.encrypted += 1;
        return defaultSyncCrypto.encryptJson(dek, keyName, rev, value);
      },
      async decryptJson(dek, keyName, rev, encrypted) {
        calls.decrypted += 1;
        return defaultSyncCrypto.decryptJson(dek, keyName, rev, encrypted);
      },
    };
    const engine = createSyncEngine({
      localArea: local.area,
      syncArea: syncFake.area,
      crypto: legacyCrypto,
      kdfIterations: KDF_ITERATIONS,
      now: () => NOW,
    });
    const enabled = await engine.enable(PASSPHRASE);
    expect(enabled).toEqual({
      ok: true,
      uploaded: Object.keys(BASE_SEED).length,
      downloaded: 0,
      conflicts: 0,
    });
    expect(calls.created).toBe(1);
    expect(calls.unwrapped).toBe(1);
    expect(calls.encrypted).toBe(Object.keys(BASE_SEED).length);
    local.data.set('searchProvider', 'brave');
    const synced = await engine.syncNow();
    expect(synced).toMatchObject({ ok: true, uploaded: 1, downloaded: 0 });
    expect(calls.decrypted).toBe(Object.keys(BASE_SEED).length);
    expect(calls.encrypted).toBe(Object.keys(BASE_SEED).length + 1);
  });

  it('removes only its own stale chunks and leaves another device fresh chunks alone', async () => {
    const syncFake = createFakeArea();
    const bigInstructions = [{ id: 'i1', name: 'Long', content: 'Z'.repeat(14000), tags: [] }];
    const device = createDevice(syncFake, { instructions: bigInstructions });
    await device.engine.enable(PASSPHRASE);
    const manifestBefore = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    expect(manifestBefore.keys.instructions.chunks).toBeGreaterThan(1);
    const freshPeerChunk = 'ppSync.v1.c.instructions.99';
    syncFake.data.set(freshPeerChunk, 'fresh from another device');
    device.local.data.set('instructions', [{ ...bigInstructions[0], content: 'short' }]);
    const result = await device.engine.syncNow();
    expect(result.ok).toBe(true);
    const manifestAfter = parseManifest(syncFake.data.get(SYNC_MANIFEST_KEY));
    expect(manifestAfter.keys.instructions.chunks).toBe(1);
    expect(syncFake.data.has('ppSync.v1.c.instructions.1')).toBe(false);
    expect(syncFake.data.has(freshPeerChunk)).toBe(true);
  });

  it('does not read sync storage when sync is disabled', async () => {
    const syncFake = createFakeArea();
    const device = createDevice(syncFake, BASE_SEED);
    const result = await device.engine.syncNow();
    expect(result).toEqual({
      ok: false,
      skipped: true,
      uploaded: 0,
      downloaded: 0,
      conflicts: 0,
    });
    expect(syncFake.calls.get).toEqual([]);
  });
});
