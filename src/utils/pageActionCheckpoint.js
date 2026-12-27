/** @fileoverview Durable, metadata-only Act mission records and uncertain page-action delivery checkpoints. Only compact execution metadata is stored; page snapshots, page text, credentials, and note text never enter a record.
 * @module pageActionCheckpoint */
import { storageGet, storageSet } from './chromeStorageAccess.js';
import { capPageText, parsePageActionUrl } from './pageDom.js';
import { containsSecretValue } from './secretValueFilter.js';
export const PAGE_ACTION_CHECKPOINT_STORAGE_KEY = 'promptPaulActCheckpointsV1';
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
    if (areaName === 'local' && Object.hasOwn(changes || {}, STORAGE_KEY)) {
      invalidateSessionRecordCache();
    }
  };
  event.addListener(storageChangeListener);
}
const nonNegativeInt = (value) => Math.max(0, Math.floor(Number(value) || 0));
const boundedText = (value, maxLength) => capPageText(value, maxLength);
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
    const key = boundedText(entry?.key, CAPS.maxQuotaKeyChars);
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
    status: boundedText(goal?.status, 24),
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
            disposition: boundedText(evidence.disposition, 32),
            actionName: boundedText(evidence.actionName, 64),
            evidenceKind: boundedText(evidence.evidenceKind, 64),
            receiptId: Number(evidence.receiptId) || null,
          }
        : null,
  };
}
function normalizeRecord(record = {}) {
  const runId = boundedText(record.runId, 128);
  if (!runId) return null;
  if (!PAGE_ACTION_CHECKPOINT_STATUSES.includes(boundedText(record.status, 32))) return null;
  const planner = record.planner && typeof record.planner === 'object' ? record.planner : null;
  const subGoals = Array.isArray(planner?.subGoals)
    ? planner.subGoals.slice(0, CAPS.maxGoals).map(normalizeGoal)
    : [];
  return {
    runId,
    sourceTabId: Number.isInteger(record.sourceTabId) ? record.sourceTabId : null,
    targetTabId: Number.isInteger(record.targetTabId) ? record.targetTabId : null,
    sourceTabOrigin: safeTabOrigin(record.sourceTabOrigin),
    profileId: boundedText(record.profileId, 128),
    provider: boundedText(record.provider, 32),
    instruction: resolveResumeInstruction(
      safeCheckpointText(record.instruction, CAPS.maxInstructionChars)
    ),
    actionName: boundedText(record.actionName, 64),
    toolCallId: boundedText(record.toolCallId, 128),
    actionHash: boundedText(record.actionHash, 128),
    snapshotId: boundedText(record.snapshotId, 128),
    status: boundedText(record.status, 32),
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
          disposition: boundedText(record.receipt.disposition, 32),
          evidenceKind: boundedText(record.receipt.evidence?.kind, 64),
        }
      : null,
    outcome:
      record.outcome && ['done', 'blocked', 'failed'].includes(record.outcome.status)
        ? {
            status: boundedText(record.outcome.status, 16),
            reason: record.outcome.reason ? boundedText(record.outcome.reason, 32) : null,
          }
        : null,
  };
}
const normalizeStoredRecords = (records, oldest) =>
  (Array.isArray(records) ? records : [])
    .map(normalizeRecord)
    .filter((record) => record && record.savedAt >= oldest)
    .slice(-CAPS.maxRecords);
async function readRecords({ fresh = false } = {}) {
  const oldest = Date.now() - TTL_MS;
  if (!hasCheckpointStorage()) {
    return Array.from(memoryCheckpoints.values()).filter((record) => record.savedAt >= oldest);
  }
  ensureStorageChangeListener();
  if (fresh) {
    const stored = await storageGet(chrome.storage.local, [STORAGE_KEY]);
    return normalizeStoredRecords(stored?.[STORAGE_KEY], Date.now() - TTL_MS);
  }
  if (!sessionRecordsPromise) {
    let pending;
    pending = storageGet(chrome.storage.local, [STORAGE_KEY])
      .then((result) => normalizeStoredRecords(result?.[STORAGE_KEY], oldest))
      .catch((error) => {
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
async function writeRecords(records) {
  const bounded = normalizeStoredRecords(records, Date.now() - TTL_MS);
  if (!hasCheckpointStorage()) {
    memoryCheckpoints.clear();
    bounded.forEach((record) => memoryCheckpoints.set(record.runId, record));
    return;
  }
  const generation = sessionCacheGeneration;
  await storageSet(chrome.storage.local, { [STORAGE_KEY]: bounded });
  if (generation === sessionCacheGeneration) {
    sessionRecordsPromise = Promise.resolve(bounded);
  }
}
function enqueueStorage(operation) {
  const next = storageQueue.then(operation, operation);
  storageQueue = next.catch(() => {});
  return next;
}
function queueStorage(operation) {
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
    const records = await readRecords({ fresh: true });
    const next = records.filter((entry) => entry.runId !== normalized.runId);
    next.push(normalized);
    await writeRecords(next);
    return normalized;
  });
}
export function clearPageActionCheckpoint(runId) {
  const id = boundedText(runId, 128);
  if (!id) return Promise.resolve();
  return queueStorage(async () => {
    const records = await readRecords({ fresh: true });
    await writeRecords(records.filter((record) => record.runId !== id));
  });
}
export const listPageActionCheckpoints = () => queueStorage(readRecords);
export async function getPageActionCheckpoint(runId) {
  const id = boundedText(runId, 128);
  if (!id) return null;
  const records = await listPageActionCheckpoints();
  return records.find((record) => record.runId === id) || null;
}
export function resetPageActionCheckpointsForTests() {
  memoryCheckpoints.clear();
  storageChangeEvent?.removeListener?.(storageChangeListener);
  storageChangeEvent = null;
  storageChangeListener = null;
  sessionCacheGeneration += 1;
  sessionRecordsPromise = null;
  storageQueue = Promise.resolve();
}
