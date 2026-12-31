/** @fileoverview Durable, metadata-only Act mission records and uncertain page-action delivery checkpoints. Only compact execution metadata is stored; page snapshots, page text, credentials, and note text never enter a record.
 * @module pageActionCheckpoint */
import { storageGet, storageRemove, storageSet } from './chromeStorageAccess.js';
import { capPageText, nonNegativeInt, parsePageActionUrl } from './pageDom.js';
import { containsSecretValue } from './secretValueFilter.js';
export const PAGE_ACTION_CHECKPOINT_STORAGE_KEY = 'promptPaulActCheckpointsV1';
export const PAGE_ACTION_CHECKPOINT_INDEX_KEY = 'promptPaulActCheckpointsV2';
export const PAGE_ACTION_CHECKPOINT_RECORD_KEY_PREFIX = 'promptPaulActCheckpointsV2:';
export const PAGE_ACTION_CHECKPOINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHECKPOINT_LOCK_NAME = 'prompt-paul-act-checkpoints-v1';
const PAGE_ACTION_CHECKPOINT_CAPS = Object.freeze({
  maxRecords: 8,
  maxGoals: 12,
  maxGoalChars: 200,
  maxInstructionChars: 2_000,
  maxQuotaItems: 50,
  maxQuotaSkippedItems: 12,
  maxQuotaKeyChars: 64,
});
const CAPS = PAGE_ACTION_CHECKPOINT_CAPS;
const TTL_MS = PAGE_ACTION_CHECKPOINT_TTL_MS;
const STORAGE_KEY = PAGE_ACTION_CHECKPOINT_STORAGE_KEY;
const INDEX_KEY = PAGE_ACTION_CHECKPOINT_INDEX_KEY;
const CLEANUP_KEY = 'promptPaulActCheckpointsV2Cleanup';
const RECORD_KEY_PREFIX = PAGE_ACTION_CHECKPOINT_RECORD_KEY_PREFIX;
const recordStorageKey = (runId) => `${RECORD_KEY_PREFIX}${runId}`;
const isCheckpointStorageKey = (key) =>
  key === STORAGE_KEY || key === INDEX_KEY || key.startsWith(RECORD_KEY_PREFIX);
const PAGE_ACTION_CHECKPOINT_STATUSES = Object.freeze([
  'in_flight',
  'uncertain_delivery',
  'paused',
]);
export const UNCERTAIN_PAGE_ACTION_CHECKPOINT_STATUSES = Object.freeze([
  'in_flight',
  'uncertain_delivery',
]);
export const REDACTED_TASK_DETAIL = '[Sensitive task detail omitted.]';
export const GENERIC_ACT_CONTINUATION_INSTRUCTION =
  'The saved task detail was omitted because it contained sensitive information. Continue the interrupted Act task after inspecting the current page.';
function isRedactedInstruction(value) {
  return String(value ?? '')
    .trim()
    .startsWith(REDACTED_TASK_DETAIL);
}
export function resolveResumeInstruction(value) {
  const text = String(value ?? '').trim();
  return isRedactedInstruction(text) ? GENERIC_ACT_CONTINUATION_INSTRUCTION : text;
}
function safeCheckpointText(value, maxLength) {
  const text = capPageText(value, maxLength);
  return containsSecretValue(text) ? REDACTED_TASK_DETAIL : text;
}
export function safeTabOrigin(value) {
  const text = capPageText(value, 200).trim();
  if (!text) return null;
  const parsed = parsePageActionUrl(text);
  return parsed ? parsed.origin : null;
}
const memoryCheckpoints = new Map();
let sessionRecordsPromise = null;
let sessionCacheGeneration = 0;
let storageChangeEvent = null;
let storageChangeListener = null;
let storageQueue = Promise.resolve();
const pendingCleanupKeys = new Set();
const hasCheckpointStorage = () => typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
const invalidateSessionRecordCache = () => {
  sessionCacheGeneration += 1;
  sessionRecordsPromise = null;
};
function ensureStorageChangeListener() {
  const event = globalThis.chrome?.storage?.onChanged;
  if (storageChangeEvent === event || typeof event?.addListener !== 'function') return;
  storageChangeEvent?.removeListener?.(storageChangeListener);
  storageChangeEvent = event;
  storageChangeListener = (changes, areaName) => {
    if (areaName !== 'local') return;
    if (Object.keys(changes || {}).some(isCheckpointStorageKey)) invalidateSessionRecordCache();
  };
  event.addListener(storageChangeListener);
}
export function normalizeCheckpointQuotaEntries(entries) {
  const done = [];
  let doneCount = 0;
  let skippedCount = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const status = entry?.status === 'skipped' ? 'skipped' : 'done';
    const full =
      status === 'done'
        ? doneCount >= CAPS.maxQuotaItems
        : skippedCount >= CAPS.maxQuotaSkippedItems;
    if (full) continue;
    const key = capPageText(entry?.key, CAPS.maxQuotaKeyChars);
    if (!key) continue;
    if (status === 'done') doneCount += 1;
    else skippedCount += 1;
    done.push({ key, status, evidenceVersion: nonNegativeInt(entry?.evidenceVersion) });
  }
  return done;
}
function normalizeCheckpointQuota(quota) {
  if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return null;
  const target = Math.min(CAPS.maxQuotaItems, nonNegativeInt(quota.target));
  return target ? { target, done: normalizeCheckpointQuotaEntries(quota.done) } : null;
}
function normalizeGoal(goal) {
  const evidence = goal?.completionEvidence;
  return {
    description: safeCheckpointText(goal?.description, CAPS.maxGoalChars),
    status: capPageText(goal?.status, 24),
    blockReason: safeCheckpointText(goal?.blockReason, CAPS.maxGoalChars),
    attempts: Math.max(
      0,
      Math.floor(Number(goal?.attemptCount) || 0),
      Math.floor(Number(goal?.attempts) || 0)
    ),
    completionEvidence:
      evidence && typeof evidence === 'object'
        ? {
            subGoalIndex: Number.isInteger(evidence.subGoalIndex) ? evidence.subGoalIndex : null,
            disposition: capPageText(evidence.disposition, 32),
            actionName: capPageText(evidence.actionName, 64),
            evidenceKind: capPageText(evidence.evidenceKind, 64),
            receiptId: Number(evidence.receiptId) || null,
          }
        : null,
  };
}
function normalizeRecord(record = {}) {
  const runId = capPageText(record.runId, 128);
  if (!runId) return null;
  if (!PAGE_ACTION_CHECKPOINT_STATUSES.includes(capPageText(record.status, 32))) return null;
  const planner = record.planner && typeof record.planner === 'object' ? record.planner : null;
  const subGoals = Array.isArray(planner?.subGoals)
    ? planner.subGoals.slice(0, CAPS.maxGoals).map(normalizeGoal)
    : [];
  return {
    runId,
    sourceTabId: Number.isInteger(record.sourceTabId) ? record.sourceTabId : null,
    targetTabId: Number.isInteger(record.targetTabId) ? record.targetTabId : null,
    sourceTabOrigin: safeTabOrigin(record.sourceTabOrigin),
    profileId: capPageText(record.profileId, 128),
    provider: capPageText(record.provider, 32),
    instruction: resolveResumeInstruction(
      safeCheckpointText(record.instruction, CAPS.maxInstructionChars)
    ),
    actionName: capPageText(record.actionName, 64),
    toolCallId: capPageText(record.toolCallId, 128),
    actionHash: capPageText(record.actionHash, 128),
    snapshotId: capPageText(record.snapshotId, 128),
    status: capPageText(record.status, 32),
    savedAt: Number.isFinite(Number(record.savedAt)) ? Number(record.savedAt) : Date.now(),
    planner: planner
      ? {
          active: planner.active === true,
          currentSubGoalIndex: nonNegativeInt(planner.currentSubGoalIndex),
          replanCount: nonNegativeInt(planner.replanCount),
          subGoals,
          notesCount: nonNegativeInt(planner.notesCount),
          quota: normalizeCheckpointQuota(planner.quota),
        }
      : null,
    budgets: {
      observation: nonNegativeInt(record.budgets?.observation),
      navigation: nonNegativeInt(record.budgets?.navigation),
      mutation: nonNegativeInt(record.budgets?.mutation),
    },
    receipt: record.receipt
      ? {
          disposition: capPageText(record.receipt.disposition, 32),
          evidenceKind: capPageText(record.receipt.evidence?.kind, 64),
        }
      : null,
    outcome:
      record.outcome && ['done', 'blocked', 'failed'].includes(record.outcome.status)
        ? {
            status: capPageText(record.outcome.status, 16),
            reason: record.outcome.reason ? capPageText(record.outcome.reason, 32) : null,
          }
        : null,
  };
}
const normalizeStoredRecords = (records, oldest) =>
  (Array.isArray(records) ? records : [])
    .map(normalizeRecord)
    .filter((record) => record && record.savedAt >= oldest)
    .slice(-CAPS.maxRecords);
function normalizeStoredIndex(value) {
  const runs = [];
  const seen = new Set();
  for (const entry of Array.isArray(value?.runs) ? value.runs : []) {
    const runId = capPageText(entry?.runId, 128);
    if (!runId || seen.has(runId)) continue;
    const savedAt = Number(entry?.savedAt);
    if (!Number.isFinite(savedAt) || savedAt <= 0) continue;
    seen.add(runId);
    runs.push({ runId, savedAt });
  }
  return runs.slice(-CAPS.maxRecords);
}
function normalizeCleanupKeys(value) {
  if (value?.version !== 1) return [];
  const keys = Array.isArray(value?.keys) ? value.keys : [];
  return keys
    .filter(
      (key) =>
        typeof key === 'string' &&
        (key === STORAGE_KEY ||
          (key.startsWith(RECORD_KEY_PREFIX) && key.length <= RECORD_KEY_PREFIX.length + 128))
    )
    .slice(0, 64);
}
async function loadStoredRecords() {
  const stored = await storageGet(chrome.storage.local, [STORAGE_KEY, INDEX_KEY]);
  const oldest = Date.now() - TTL_MS;
  const legacyRecords = normalizeStoredRecords(stored?.[STORAGE_KEY], oldest);
  const indexRuns = normalizeStoredIndex(stored?.[INDEX_KEY]).filter(
    (entry) => entry.savedAt >= oldest
  );
  let v2Values = {};
  if (indexRuns.length > 0) {
    v2Values = await storageGet(
      chrome.storage.local,
      indexRuns.map((entry) => recordStorageKey(entry.runId))
    );
  }
  const v2Records = [];
  for (const entry of indexRuns) {
    const record = normalizeRecord(v2Values?.[recordStorageKey(entry.runId)]);
    if (!record || record.runId !== entry.runId || record.savedAt < oldest) continue;
    v2Records.push(record);
  }
  const v2Ids = new Set(v2Records.map((record) => record.runId));
  return [...legacyRecords.filter((record) => !v2Ids.has(record.runId)), ...v2Records].slice(
    -CAPS.maxRecords
  );
}
async function readRecords({ fresh = false } = {}) {
  const oldest = Date.now() - TTL_MS;
  if (!hasCheckpointStorage()) {
    return Array.from(memoryCheckpoints.values()).filter((record) => record.savedAt >= oldest);
  }
  ensureStorageChangeListener();
  if (fresh) return loadStoredRecords();
  if (!sessionRecordsPromise) {
    let pending;
    pending = loadStoredRecords().catch((error) => {
      if (sessionRecordsPromise === pending) sessionRecordsPromise = null;
      throw error;
    });
    sessionRecordsPromise = pending;
  }
  const generation = sessionCacheGeneration;
  const records = await sessionRecordsPromise;
  if (generation !== sessionCacheGeneration) return readRecords();
  return normalizeStoredRecords(records, Date.now() - TTL_MS);
}
function writeMemoryRecords(records) {
  const bounded = normalizeStoredRecords(records, Date.now() - TTL_MS);
  memoryCheckpoints.clear();
  bounded.forEach((record) => memoryCheckpoints.set(record.runId, record));
}
async function commitStoredCheckpoint({ upsert = null, removeId = '' } = {}) {
  const generation = sessionCacheGeneration;
  let cachedRecords = null;
  if (sessionRecordsPromise) {
    try {
      const resolved = await sessionRecordsPromise;
      if (Array.isArray(resolved)) cachedRecords = resolved;
    } catch (_) {
      cachedRecords = null;
    }
  }
  const stored = await storageGet(chrome.storage.local, [STORAGE_KEY, INDEX_KEY, CLEANUP_KEY]);
  const oldest = Date.now() - TTL_MS;
  const storedCleanupKeys = normalizeCleanupKeys(stored?.[CLEANUP_KEY]);
  const hadStoredCleanupKey = Object.hasOwn(stored || {}, CLEANUP_KEY);
  const legacyPresent = Object.hasOwn(stored || {}, STORAGE_KEY);
  const legacyRecords = normalizeStoredRecords(stored?.[STORAGE_KEY], oldest);
  const rawIndexRuns = normalizeStoredIndex(stored?.[INDEX_KEY]);
  const liveIndexRuns = rawIndexRuns.filter((entry) => entry.savedAt >= oldest);
  let liveV2Ids = new Set(liveIndexRuns.map((entry) => entry.runId));
  if (legacyPresent && liveIndexRuns.length > 0) {
    const recordKeys = liveIndexRuns.map((entry) => recordStorageKey(entry.runId));
    const storedRecords = await storageGet(chrome.storage.local, recordKeys);
    liveV2Ids = new Set();
    for (const entry of liveIndexRuns) {
      const record = normalizeRecord(storedRecords?.[recordStorageKey(entry.runId)]);
      if (record && record.runId === entry.runId && record.savedAt >= oldest)
        liveV2Ids.add(entry.runId);
    }
  }
  const excludedIds = new Set();
  if (removeId) excludedIds.add(removeId);
  if (upsert) excludedIds.add(upsert.runId);
  const migratedById = new Map();
  const migratedEntries = [];
  for (const record of legacyRecords) {
    if (excludedIds.has(record.runId) || liveV2Ids.has(record.runId)) continue;
    if (migratedById.has(record.runId)) continue;
    migratedById.set(record.runId, record);
    migratedEntries.push({ runId: record.runId, savedAt: record.savedAt });
  }
  const retainedV2Entries = liveIndexRuns.filter(
    (entry) => !excludedIds.has(entry.runId) && (!legacyPresent || liveV2Ids.has(entry.runId))
  );
  const orderedEntries = [...migratedEntries, ...retainedV2Entries];
  const upsertLive = Boolean(upsert && upsert.savedAt >= oldest);
  if (upsertLive) orderedEntries.push({ runId: upsert.runId, savedAt: upsert.savedAt });
  const keptEntries = orderedEntries.slice(-CAPS.maxRecords);
  const keptIds = new Set(keptEntries.map((entry) => entry.runId));
  const writePayload = { [INDEX_KEY]: { version: 2, runs: keptEntries } };
  for (const entry of keptEntries) {
    const migrated = migratedById.get(entry.runId);
    if (migrated) writePayload[recordStorageKey(entry.runId)] = migrated;
  }
  if (upsertLive && keptIds.has(upsert.runId)) {
    writePayload[recordStorageKey(upsert.runId)] = upsert;
  }
  if (legacyPresent) writePayload[STORAGE_KEY] = [];
  for (const key of Object.keys(writePayload)) pendingCleanupKeys.delete(key);
  for (const entry of keptEntries) pendingCleanupKeys.delete(recordStorageKey(entry.runId));
  const cleanupKeys = new Set([...pendingCleanupKeys, ...storedCleanupKeys]);
  for (const key of Object.keys(writePayload)) cleanupKeys.delete(key);
  for (const entry of keptEntries) cleanupKeys.delete(recordStorageKey(entry.runId));
  for (const entry of rawIndexRuns) {
    if (!keptIds.has(entry.runId)) cleanupKeys.add(recordStorageKey(entry.runId));
  }
  if (legacyPresent) cleanupKeys.add(STORAGE_KEY);
  if (cleanupKeys.size > 0)
    writePayload[CLEANUP_KEY] = { version: 1, keys: [...cleanupKeys].slice(0, 64) };
  await storageSet(chrome.storage.local, writePayload);
  if (cleanupKeys.size > 0) {
    try {
      await storageRemove(chrome.storage.local, [...cleanupKeys, CLEANUP_KEY]);
      for (const key of cleanupKeys) pendingCleanupKeys.delete(key);
    } catch (_) {
      for (const key of cleanupKeys) pendingCleanupKeys.add(key);
    }
  } else if (hadStoredCleanupKey) {
    try {
      await storageRemove(chrome.storage.local, [CLEANUP_KEY]);
    } catch (_) {
      /* retried on a later write */
    }
  }
  const cachedById = new Map((cachedRecords || []).map((record) => [record.runId, record]));
  const nextRecords = [];
  let complete = true;
  for (const entry of keptEntries) {
    if (upsertLive && entry.runId === upsert.runId) {
      nextRecords.push(upsert);
      continue;
    }
    const migrated = migratedById.get(entry.runId);
    if (migrated) {
      nextRecords.push(migrated);
      continue;
    }
    const cached = cachedById.get(entry.runId);
    if (cached && cached.savedAt === entry.savedAt) {
      nextRecords.push(cached);
      continue;
    }
    complete = false;
    break;
  }
  if (generation === sessionCacheGeneration) {
    if (complete) sessionRecordsPromise = Promise.resolve(nextRecords);
    else invalidateSessionRecordCache();
  }
}
function enqueueStorage(operation) {
  const next = storageQueue.then(operation, operation);
  storageQueue = next.catch(() => {});
  return next;
}
function queueStorage(operation) {
  ensureStorageChangeListener();
  const locks = globalThis.navigator?.locks;
  if (locks && typeof locks.request === 'function') {
    return locks.request(CHECKPOINT_LOCK_NAME, () => enqueueStorage(operation));
  }
  return enqueueStorage(operation);
}
export function savePageActionCheckpoint(record) {
  const normalized = normalizeRecord(record);
  if (!normalized) return Promise.reject(new Error('A checkpoint run ID is required.'));
  return queueStorage(async () => {
    if (!hasCheckpointStorage()) {
      const records = await readRecords({ fresh: true });
      const next = records.filter((entry) => entry.runId !== normalized.runId);
      next.push(normalized);
      writeMemoryRecords(next);
      return normalized;
    }
    await commitStoredCheckpoint({ upsert: normalized });
    return normalized;
  });
}
export function clearPageActionCheckpoint(runId) {
  const id = capPageText(runId, 128);
  if (!id) return Promise.resolve();
  return queueStorage(async () => {
    if (!hasCheckpointStorage()) {
      const records = await readRecords({ fresh: true });
      writeMemoryRecords(records.filter((record) => record.runId !== id));
      return;
    }
    await commitStoredCheckpoint({ removeId: id });
  });
}
export const listPageActionCheckpoints = () => queueStorage(readRecords);
export async function getPageActionCheckpoint(runId) {
  const id = capPageText(runId, 128);
  if (!id) return null;
  const records = await listPageActionCheckpoints();
  return records.find((record) => record.runId === id) || null;
}
export function resetPageActionCheckpointsForTests() {
  memoryCheckpoints.clear();
  pendingCleanupKeys.clear();
  storageChangeEvent?.removeListener?.(storageChangeListener);
  storageChangeEvent = null;
  storageChangeListener = null;
  sessionCacheGeneration += 1;
  sessionRecordsPromise = null;
  storageQueue = Promise.resolve();
}
