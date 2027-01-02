/** @fileoverview Transport-agnostic encrypted sync engine over storage areas.
 * @module SyncEngine */

import { storageGet, storageRemove, storageSet } from '../utils/chromeStorageAccess.js';
import { randomId as defaultRandomId } from '../utils/ids.js';
import {
  createDekCipher,
  createKeyEnvelope,
  createKeyEnvelopeWithDek,
  decryptJson,
  defaultSyncCrypto,
  encryptJson,
  PASSPHRASE_MAX,
  PASSPHRASE_MIN,
  unwrapDek,
} from './SyncCrypto.js';
import {
  chunkItemsFor,
  chunkKeyName,
  isManifestWithinItemLimit,
  joinChunks,
  parseManifest,
  serializeManifest,
} from './SyncEnvelope.js';
import { firstConnectMerge, mergeSyncValues, valuesEqual } from './SyncMerge.js';
import {
  SYNC_BASELINE_KEY,
  SYNC_DEVICE_KEY,
  SYNC_FORMAT_VERSION,
  SYNC_ITEM_PREFIX,
  SYNC_MANIFEST_KEY,
  SYNCABLE_KEYS,
} from './SyncPolicy.js';

const SYNC_QUOTA_BYTES = 102_400;
const ERROR_STORAGE = 'Sync storage request failed.';
const ERROR_TOO_LARGE = 'Sync data is too large for browser sync.';
const ERROR_REMOTE_READ = 'Some synced keys could not be read.';
const ERROR_MISSING_ENVELOPE = 'Sync encryption key is missing.';
const ERROR_ENCRYPT = 'Sync encryption failed.';
const PASSPHRASE_LENGTH_ERROR = 'Passphrase must be 8 to 256 characters.';
const KNOWN_ERRORS = new Set([
  ERROR_STORAGE,
  ERROR_TOO_LARGE,
  ERROR_REMOTE_READ,
  ERROR_MISSING_ENVELOPE,
  ERROR_ENCRYPT,
]);

function emptyStatus() {
  return {
    enabled: false,
    lastSyncAt: 0,
    lastError: '',
    bytesUsed: null,
    conflictCount: 0,
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasValue(object, key) {
  return Object.hasOwn(object, key) && object[key] !== undefined;
}

function boundedErrorMessage(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  return KNOWN_ERRORS.has(message) ? message : ERROR_STORAGE;
}

function itemByteSize(key, value) {
  return key.length + JSON.stringify(value).length;
}

function estimateWriteBytes(writes, manifestJson) {
  let bytes = 0;
  for (const key of Object.keys(writes)) {
    if (key === SYNC_MANIFEST_KEY && manifestJson !== null) {
      bytes += key.length + manifestJson.length;
    } else {
      bytes += itemByteSize(key, writes[key]);
    }
  }
  return bytes;
}

async function createEnvelopeAndDek(crypto, passphrase, options) {
  if (typeof crypto.createKeyEnvelopeWithDek === 'function') {
    return crypto.createKeyEnvelopeWithDek(passphrase, options);
  }
  if (crypto.createKeyEnvelope === createKeyEnvelope && crypto.unwrapDek === unwrapDek) {
    return createKeyEnvelopeWithDek(passphrase, options);
  }
  const keyEnvelope = await crypto.createKeyEnvelope(passphrase, options);
  const dek = await crypto.unwrapDek(passphrase, keyEnvelope);
  return { keyEnvelope, dek };
}

function createValueCipher(crypto, dek) {
  if (typeof crypto.createDekCipher === 'function') return crypto.createDekCipher(dek);
  if (crypto.encryptJson === encryptJson && crypto.decryptJson === decryptJson) {
    return createDekCipher(dek);
  }
  return {
    encryptJson: (keyName, rev, value) => crypto.encryptJson(dek, keyName, rev, value),
    decryptJson: (keyName, rev, encrypted) => crypto.decryptJson(dek, keyName, rev, encrypted),
  };
}

function readBaseline(raw) {
  if (!isPlainObject(raw) || raw.version !== SYNC_FORMAT_VERSION || !isPlainObject(raw.values)) {
    return { valid: false, values: {} };
  }
  const values = {};
  for (const keyName of SYNCABLE_KEYS) {
    if (hasValue(raw.values, keyName)) values[keyName] = raw.values[keyName];
  }
  return { valid: true, values };
}

export function createSyncEngine({
  localArea,
  syncArea,
  crypto = defaultSyncCrypto,
  now = () => Date.now(),
  kdfIterations,
  randomId = defaultRandomId,
} = {}) {
  let inFlight = null;
  let queue = Promise.resolve();

  function enqueue(task) {
    const next = queue.then(task, task);
    queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async function removeOrphanChunks(keysMap, knownChunkKeys) {
    try {
      const referenced = new Set();
      for (const [keyName, entry] of Object.entries(keysMap || {})) {
        for (let index = 0; index < entry.chunks; index += 1) {
          referenced.add(chunkKeyName(keyName, index));
        }
      }
      const orphans = (knownChunkKeys || []).filter((key) => !referenced.has(key));
      if (orphans.length > 0) await storageRemove(syncArea, orphans);
    } catch (_) {
      // Stale-chunk cleanup is best-effort and never fails a sync cycle.
    }
  }

  function readSyncBytesInUse() {
    return new Promise((resolve) => {
      if (typeof syncArea?.getBytesInUse !== 'function') {
        resolve(null);
        return;
      }
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        const runtimeError = typeof chrome !== 'undefined' ? chrome.runtime?.lastError : null;
        if (runtimeError) {
          resolve(null);
          return;
        }
        resolve(typeof value === 'number' && Number.isFinite(value) ? value : null);
      };
      try {
        const maybe =
          syncArea.getBytesInUse.length === 1
            ? syncArea.getBytesInUse(done)
            : syncArea.getBytesInUse(null, done);
        if (maybe && typeof maybe.then === 'function') maybe.then(done, () => done(null));
      } catch (_) {
        done(null);
      }
    });
  }

  async function updateDeviceBestEffort(device, patch) {
    try {
      await storageSet(localArea, {
        [SYNC_DEVICE_KEY]: { ...device, ...patch },
      });
    } catch (_) {
      // Best-effort status update; engine methods must not throw on storage errors.
    }
  }

  async function getStatus() {
    try {
      const localData = await storageGet(localArea, SYNC_DEVICE_KEY);
      const state = localData[SYNC_DEVICE_KEY];
      if (!isPlainObject(state)) return emptyStatus();
      return {
        enabled: state.enabled === true,
        lastSyncAt:
          typeof state.lastSyncAt === 'number' && Number.isFinite(state.lastSyncAt)
            ? state.lastSyncAt
            : 0,
        lastError: typeof state.lastError === 'string' ? state.lastError : '',
        bytesUsed:
          typeof state.bytesUsed === 'number' && Number.isFinite(state.bytesUsed)
            ? state.bytesUsed
            : null,
        conflictCount:
          Number.isInteger(state.conflictCount) && state.conflictCount >= 0
            ? state.conflictCount
            : 0,
      };
    } catch (_) {
      return emptyStatus();
    }
  }

  async function enable(passphrase) {
    if (
      typeof passphrase !== 'string' ||
      passphrase.length < PASSPHRASE_MIN ||
      passphrase.length > PASSPHRASE_MAX
    ) {
      throw new Error(PASSPHRASE_LENGTH_ERROR);
    }
    return enqueue(() => runEnable(passphrase));
  }

  async function runEnable(passphrase) {
    let existing;
    let rawManifest;
    try {
      const [localData, syncData] = await Promise.all([
        storageGet(localArea, SYNC_DEVICE_KEY),
        storageGet(syncArea, SYNC_MANIFEST_KEY),
      ]);
      existing = localData[SYNC_DEVICE_KEY];
      rawManifest = syncData[SYNC_MANIFEST_KEY];
    } catch (_) {
      return { ok: false, uploaded: 0, downloaded: 0, conflicts: 0, error: ERROR_STORAGE };
    }
    const parsedManifest = parseManifest(rawManifest);
    let keyEnvelope;
    let dek;
    if (parsedManifest) {
      keyEnvelope = parsedManifest.keyEnvelope;
      dek = await crypto.unwrapDek(passphrase, keyEnvelope);
    } else {
      const options = kdfIterations === undefined ? {} : { iterations: kdfIterations };
      ({ keyEnvelope, dek } = await createEnvelopeAndDek(crypto, passphrase, options));
    }
    const previousDevice = isPlainObject(existing) ? existing : null;
    const envelopeChanged =
      !previousDevice ||
      previousDevice.dek !== dek ||
      previousDevice.keyEnvelope?.salt !== keyEnvelope.salt;
    const deviceId =
      typeof previousDevice?.deviceId === 'string' && previousDevice.deviceId
        ? previousDevice.deviceId
        : String(randomId());
    const deviceState = {
      version: SYNC_FORMAT_VERSION,
      deviceId,
      enabled: true,
      dek,
      keyEnvelope,
      lastSyncAt: typeof previousDevice?.lastSyncAt === 'number' ? previousDevice.lastSyncAt : 0,
      lastError: '',
      bytesUsed: null,
      conflictCount: 0,
    };
    try {
      if (envelopeChanged) await storageRemove(localArea, SYNC_BASELINE_KEY);
      await storageSet(localArea, { [SYNC_DEVICE_KEY]: deviceState });
    } catch (_) {
      return { ok: false, uploaded: 0, downloaded: 0, conflicts: 0, error: ERROR_STORAGE };
    }
    return runSync({ deviceState, rawManifest, manifest: parsedManifest });
  }

  function disable() {
    return enqueue(async () => {
      try {
        const localData = await storageGet(localArea, SYNC_DEVICE_KEY);
        const state = localData[SYNC_DEVICE_KEY];
        if (isPlainObject(state)) {
          await storageSet(localArea, {
            [SYNC_DEVICE_KEY]: { ...state, enabled: false },
          });
        }
      } catch (_) {
        // Engine methods report status instead of throwing on storage errors.
      }
      return getStatus();
    });
  }

  function clearRemote() {
    return enqueue(async () => {
      try {
        const syncAll = await storageGet(syncArea, null);
        const keysToRemove = new Set([SYNC_MANIFEST_KEY]);
        for (const key of Object.keys(syncAll || {})) {
          if (key.startsWith(SYNC_ITEM_PREFIX)) keysToRemove.add(key);
        }
        await storageRemove(syncArea, [...keysToRemove]);
      } catch (_) {
        try {
          const localData = await storageGet(localArea, SYNC_DEVICE_KEY);
          const state = localData[SYNC_DEVICE_KEY];
          if (isPlainObject(state)) {
            await storageSet(localArea, {
              [SYNC_DEVICE_KEY]: { ...state, lastError: ERROR_STORAGE },
            });
          }
        } catch (_) {
          // Reporting the reset failure is best-effort.
        }
        return getStatus();
      }
      try {
        const localData = await storageGet(localArea, SYNC_DEVICE_KEY);
        const state = localData[SYNC_DEVICE_KEY];
        await storageRemove(localArea, SYNC_BASELINE_KEY);
        if (isPlainObject(state)) {
          const nextState = { ...state };
          delete nextState.dek;
          delete nextState.keyEnvelope;
          await storageSet(localArea, {
            [SYNC_DEVICE_KEY]: {
              ...nextState,
              version: SYNC_FORMAT_VERSION,
              enabled: false,
              lastError: '',
              bytesUsed: null,
              conflictCount: 0,
            },
          });
        }
      } catch (_) {
        // Best-effort local cleanup; clearRemote returns status only.
      }
      return getStatus();
    });
  }

  async function runSync(prefetched = null) {
    let downloaded = 0;
    let uploaded = 0;
    let conflicts = 0;
    let deviceState = null;
    try {
      let rawDevice;
      let rawManifest;
      let manifest = prefetched?.manifest ?? null;
      if (prefetched) {
        rawDevice = prefetched.deviceState;
        rawManifest = prefetched.rawManifest;
      } else {
        const deviceResult = await storageGet(localArea, SYNC_DEVICE_KEY);
        rawDevice = deviceResult[SYNC_DEVICE_KEY];
      }
      if (!isPlainObject(rawDevice) || rawDevice.enabled !== true || !rawDevice.dek) {
        return { ok: false, skipped: true, uploaded: 0, downloaded: 0, conflicts: 0 };
      }
      deviceState = rawDevice;
      const timestamp = now();
      const localPromise = storageGet(localArea, [...SYNCABLE_KEYS, SYNC_BASELINE_KEY]);
      localPromise.catch(() => {});
      if (!prefetched) {
        const manifestResult = await storageGet(syncArea, SYNC_MANIFEST_KEY);
        rawManifest = manifestResult[SYNC_MANIFEST_KEY];
      }
      if (!manifest) manifest = parseManifest(rawManifest);
      let manifestRecreated = false;
      if (!manifest) {
        const candidate = {
          version: SYNC_FORMAT_VERSION,
          updatedAt: timestamp,
          keyEnvelope: deviceState.keyEnvelope,
          keys: {},
        };
        manifest = parseManifest(candidate);
        if (!manifest) {
          const message = ERROR_MISSING_ENVELOPE;
          await updateDeviceBestEffort(deviceState, {
            lastSyncAt: now(),
            lastError: message,
            conflictCount: 0,
          });
          return { ok: false, uploaded: 0, downloaded: 0, conflicts: 0, error: message };
        }
        manifestRecreated = true;
      }

      const manifestKeyNames = Object.keys(manifest.keys);
      const chunkKeysToRead = [];
      for (const keyName of manifestKeyNames) {
        const entry = manifest.keys[keyName];
        for (let index = 0; index < entry.chunks; index += 1) {
          chunkKeysToRead.push(chunkKeyName(keyName, index));
        }
      }
      const [remoteStorage, localResult] = await Promise.all([
        chunkKeysToRead.length > 0 ? storageGet(syncArea, chunkKeysToRead) : {},
        localPromise,
      ]);
      const remote = {};
      const skippedKeys = new Set();
      const cipher = createValueCipher(crypto, deviceState.dek);
      await Promise.all(
        manifestKeyNames.map(async (keyName) => {
          const entry = manifest.keys[keyName];
          const chunks = [];
          for (let index = 0; index < entry.chunks; index += 1) {
            chunks.push(remoteStorage[chunkKeyName(keyName, index)]);
          }
          try {
            const joined = joinChunks(chunks);
            if (joined === null) throw new Error('Missing sync chunk.');
            const encrypted = JSON.parse(joined);
            remote[keyName] = await cipher.decryptJson(keyName, entry.rev, encrypted);
          } catch (_) {
            skippedKeys.add(keyName);
          }
        })
      );

      const local = {};
      for (const keyName of SYNCABLE_KEYS) {
        if (hasValue(localResult, keyName)) local[keyName] = localResult[keyName];
      }
      const storedBaseline = readBaseline(localResult[SYNC_BASELINE_KEY]);
      const storedBaseValues = storedBaseline.values;
      const baseForMerge = manifestRecreated ? {} : storedBaseValues;
      const hasBaseline = !manifestRecreated && storedBaseline.valid;
      const mergeKeys = SYNCABLE_KEYS.filter((keyName) => !skippedKeys.has(keyName));
      let merged;
      if (!hasBaseline && Object.keys(remote).length > 0) {
        merged = firstConnectMerge({ local, remote }).values;
      } else {
        const mergedResult = mergeSyncValues({
          base: baseForMerge,
          local,
          remote,
          keys: mergeKeys,
        });
        merged = mergedResult.values;
        conflicts = mergedResult.conflicts.length;
      }
      for (const keyName of skippedKeys) delete merged[keyName];

      const localSet = {};
      const localRemove = [];
      for (const keyName of SYNCABLE_KEYS) {
        if (skippedKeys.has(keyName)) continue;
        const mergedValue = hasValue(merged, keyName) ? merged[keyName] : undefined;
        const localValue = hasValue(local, keyName) ? local[keyName] : undefined;
        if (valuesEqual(mergedValue, localValue)) continue;
        if (mergedValue === undefined) localRemove.push(keyName);
        else localSet[keyName] = mergedValue;
      }
      const localSetKeys = Object.keys(localSet);
      if (localSetKeys.length > 0 || localRemove.length > 0) {
        const localWrites = [];
        if (localSetKeys.length > 0) localWrites.push(storageSet(localArea, localSet));
        if (localRemove.length > 0) localWrites.push(storageRemove(localArea, localRemove));
        await Promise.all(localWrites);
        downloaded += localSetKeys.length + localRemove.length;
      }

      let manifestChanged = manifestRecreated;
      const nextKeys = { ...manifest.keys };
      const chunkWrites = {};
      let chunkWriteCount = 0;
      const staleKeys = new Set();
      const pendingRemoteKeys = new Set();
      const pendingUploads = [];
      for (const keyName of SYNCABLE_KEYS) {
        if (skippedKeys.has(keyName)) continue;
        const hasMerged = hasValue(merged, keyName);
        const hasRemote = hasValue(remote, keyName);
        const previousEntry = nextKeys[keyName];
        if (!hasMerged) {
          if (Object.hasOwn(nextKeys, keyName)) {
            const previousChunks =
              Number.isInteger(previousEntry?.chunks) && previousEntry.chunks >= 0
                ? previousEntry.chunks
                : 0;
            delete nextKeys[keyName];
            for (let index = 0; index < previousChunks; index += 1) {
              staleKeys.add(chunkKeyName(keyName, index));
            }
            pendingRemoteKeys.add(keyName);
            manifestChanged = true;
          }
          continue;
        }
        const mergedValue = merged[keyName];
        if (hasRemote && valuesEqual(remote[keyName], mergedValue)) continue;
        const previousRev =
          Number.isInteger(previousEntry?.rev) && previousEntry.rev >= 1 ? previousEntry.rev : 0;
        pendingUploads.push({
          keyName,
          rev: previousRev + 1,
          value: mergedValue,
          previousEntry,
        });
      }
      const encryptedUploads = await Promise.all(
        pendingUploads.map(async ({ keyName, rev, value, previousEntry }) => {
          let encrypted;
          try {
            encrypted = await cipher.encryptJson(keyName, rev, value);
          } catch (error) {
            throw new Error(ERROR_ENCRYPT, { cause: error });
          }
          return { keyName, rev, previousEntry, encrypted };
        })
      );
      for (const { keyName, rev, previousEntry, encrypted } of encryptedUploads) {
        const { items, count } = chunkItemsFor(keyName, encrypted);
        for (const itemKey of Object.keys(items)) {
          chunkWrites[itemKey] = items[itemKey];
          chunkWriteCount += 1;
        }
        const previousChunks =
          Number.isInteger(previousEntry?.chunks) && previousEntry.chunks >= 0
            ? previousEntry.chunks
            : 0;
        for (let index = count; index < previousChunks; index += 1) {
          staleKeys.add(chunkKeyName(keyName, index));
        }
        nextKeys[keyName] = { rev, chunks: count };
        pendingRemoteKeys.add(keyName);
        manifestChanged = true;
      }

      let manifestForWrite = null;
      let manifestJson = null;
      if (manifestChanged) {
        manifestForWrite = serializeManifest({
          version: SYNC_FORMAT_VERSION,
          updatedAt: timestamp,
          keyEnvelope: manifest.keyEnvelope,
          keys: nextKeys,
        });
        manifestJson = JSON.stringify(manifestForWrite);
      }
      const hasChunkWrites = chunkWriteCount > 0;
      let tooLarge = false;
      if (manifestChanged || hasChunkWrites) {
        if (manifestJson !== null && !isManifestWithinItemLimit(manifestJson)) {
          tooLarge = true;
        } else {
          const writes = { ...chunkWrites };
          if (manifestChanged) writes[SYNC_MANIFEST_KEY] = manifestForWrite;
          const usage = await readSyncBytesInUse();
          let projected = estimateWriteBytes(writes, manifestJson);
          if (usage !== null) {
            const existing = new Map();
            for (const [key, value] of Object.entries(remoteStorage || {})) {
              if (value !== undefined) existing.set(key, itemByteSize(key, value));
            }
            if (rawManifest !== undefined) {
              existing.set(SYNC_MANIFEST_KEY, itemByteSize(SYNC_MANIFEST_KEY, rawManifest));
            }
            let replacedBytes = 0;
            for (const key of Object.keys(writes)) replacedBytes += existing.get(key) ?? 0;
            projected = usage - replacedBytes + projected;
          }
          if (projected > SYNC_QUOTA_BYTES) tooLarge = true;
        }
      }

      if (!tooLarge && (manifestChanged || hasChunkWrites)) {
        if (hasChunkWrites) await storageSet(syncArea, chunkWrites);
        if (manifestChanged) {
          await storageSet(syncArea, { [SYNC_MANIFEST_KEY]: manifestForWrite });
        }
        if (staleKeys.size > 0) await storageRemove(syncArea, [...staleKeys]);
        uploaded = pendingRemoteKeys.size;
        if (manifestChanged) {
          await removeOrphanChunks(nextKeys, Object.keys(remoteStorage || {}));
        }
      }

      let errorMessage = '';
      if (tooLarge) errorMessage = ERROR_TOO_LARGE;
      else if (skippedKeys.size > 0) errorMessage = ERROR_REMOTE_READ;

      const nextBaselineValues = {};
      for (const keyName of SYNCABLE_KEYS) {
        if (skippedKeys.has(keyName) || (tooLarge && pendingRemoteKeys.has(keyName))) {
          if (hasValue(storedBaseValues, keyName)) {
            nextBaselineValues[keyName] = storedBaseValues[keyName];
          }
          continue;
        }
        if (hasValue(merged, keyName)) nextBaselineValues[keyName] = merged[keyName];
      }
      const bytesUsed = await readSyncBytesInUse();
      await storageSet(localArea, {
        [SYNC_BASELINE_KEY]: {
          version: SYNC_FORMAT_VERSION,
          values: nextBaselineValues,
        },
        [SYNC_DEVICE_KEY]: {
          ...deviceState,
          version: SYNC_FORMAT_VERSION,
          enabled: true,
          dek: deviceState.dek,
          keyEnvelope: deviceState.keyEnvelope || manifest.keyEnvelope,
          lastSyncAt: now(),
          lastError: errorMessage,
          bytesUsed,
          conflictCount: conflicts,
        },
      });

      const result = { ok: !errorMessage, uploaded, downloaded, conflicts };
      if (errorMessage) result.error = errorMessage;
      return result;
    } catch (error) {
      const message = boundedErrorMessage(error);
      if (deviceState) {
        await updateDeviceBestEffort(deviceState, {
          lastSyncAt: now(),
          lastError: message,
          conflictCount: conflicts,
        });
      }
      return { ok: false, uploaded, downloaded, conflicts, error: message };
    }
  }

  function syncNow() {
    if (inFlight) return inFlight;
    const pending = enqueue(runSync);
    inFlight = pending;
    pending.then(
      () => {
        if (inFlight === pending) inFlight = null;
      },
      () => {
        if (inFlight === pending) inFlight = null;
      }
    );
    return pending;
  }

  return { getStatus, enable, disable, clearRemote, syncNow };
}
