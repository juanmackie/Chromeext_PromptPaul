/**
 * @fileoverview Durable, metadata-only Act mission records and uncertain
 * page-action delivery checkpoints.
 * @module pageActionCheckpoint
 *
 * Only compact execution metadata is stored. Page snapshots, page text,
 * credentials, and note text never enter a record. Records live in extension
 * local storage so a long task can survive the side panel and the browser
 * session, expire after a bounded time, and never resume without the user's
 * explicit choice.
 */

import { capPageText } from './pageDom.js';

export const PAGE_ACTION_CHECKPOINT_STORAGE_KEY = 'promptPaulActCheckpointsV1';
export const PAGE_ACTION_CHECKPOINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PAGE_ACTION_CHECKPOINT_CAPS = Object.freeze({
  maxRecords: 8,
  maxGoals: 12,
  maxGoalChars: 200,
  maxInstructionChars: 2_000,
  // Keep maxQuotaItems/maxQuotaSkippedItems in sync with
  // ACT_PLANNER_LIMITS.maxQuotaItems/maxSubGoals in src/act/ActLimits.js.
  maxQuotaItems: 50,
  maxQuotaSkippedItems: 12,
  maxQuotaKeyChars: 64,
});

/**
 * The only checkpoint phases writers may persist. `in_flight` = mutation
 * dispatched, verdict unknown; `uncertain_delivery` = delivered but
 * unverified; `paused` = finished run kept as a resumable mission.
 * Records with any other status are dropped at the normalize boundary
 * (same precedent as missing runId / expired TTL): they were never
 * visible to recovery, yet `getPageActionCheckpoint` would return them
 * to the resume path.
 */
export const PAGE_ACTION_CHECKPOINT_STATUSES = Object.freeze([
  'in_flight',
  'uncertain_delivery',
  'paused',
]);

/** Phases where a page mutation may have applied unverified. */
export const UNCERTAIN_PAGE_ACTION_CHECKPOINT_STATUSES = Object.freeze([
  'in_flight',
  'uncertain_delivery',
]);

const SENSITIVE_CHECKPOINT_TEXT =
  /password|passcode|one[-_ ]?time|otp|2fa|secret|api[-_ ]?key|access[-_ ]?token|credential|payment|credit\s+card|debit\s+card|card\s+number|cvv|cvc|ssn|social security|recovery\s+(?:code|key)|backup\s+code/i;

/** Placeholder written when a saved instruction matched the sensitive-text guard. */
export const REDACTED_TASK_DETAIL = '[Sensitive task detail omitted.]';

/** Generic continuation used when the original instruction was redacted. */
export const GENERIC_ACT_CONTINUATION_INSTRUCTION =
  'The saved task detail was omitted because it contained sensitive information. Continue the interrupted Act task after inspecting the current page.';

/**
 * True when a saved instruction is the redaction placeholder (legacy records)
 * instead of a usable task description.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isRedactedInstruction(value) {
  return String(value ?? '')
    .trim()
    .startsWith(REDACTED_TASK_DETAIL);
}

/**
 * Instruction safe to show or resume: the saved text, or the generic
 * continuation when the original detail was redacted. Never restores a secret.
 * @param {unknown} value
 * @returns {string}
 */
export function resolveResumeInstruction(value) {
  const text = String(value ?? '').trim();
  return isRedactedInstruction(text) ? GENERIC_ACT_CONTINUATION_INSTRUCTION : text;
}

function safeCheckpointText(value, maxLength) {
  const text = capPageText(value, maxLength);
  return SENSITIVE_CHECKPOINT_TEXT.test(text) ? REDACTED_TASK_DETAIL : text;
}

/**
 * Keep only a bounded http(s) origin from a URL-like value.
 * @param {unknown} value
 * @returns {string|null}
 */
export function safeTabOrigin(value) {
  const text = capPageText(value, 200).trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch (_) {
    return null;
  }
}

const memoryCheckpoints = new Map();
let sessionRecordsPromise = null;
let sessionCacheGeneration = 0;
let storageChangeEvent = null;
let storageChangeListener = null;
let storageQueue = Promise.resolve();

function hasCheckpointStorage() {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

function getCheckpointStorage() {
  return chrome.storage.local;
}

function invalidateSessionRecordCache() {
  sessionCacheGeneration += 1;
  sessionRecordsPromise = null;
}

function ensureStorageChangeListener() {
  const event = globalThis.chrome?.storage?.onChanged;
  if (storageChangeEvent === event || typeof event?.addListener !== 'function') return;
  storageChangeEvent?.removeListener?.(storageChangeListener);
  storageChangeEvent = event;
  storageChangeListener = (changes, areaName) => {
    if (areaName === 'local' && Object.hasOwn(changes || {}, PAGE_ACTION_CHECKPOINT_STORAGE_KEY)) {
      invalidateSessionRecordCache();
    }
  };
  event.addListener(storageChangeListener);
}

function storageGet(key) {
  if (!hasCheckpointStorage()) return Promise.resolve({});
  return new Promise((resolve, reject) => {
    try {
      getCheckpointStorage().get([key], (result) => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(result || {});
      });
    } catch (error) {
      reject(error);
    }
  });
}

function storageSet(value) {
  if (!hasCheckpointStorage()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    try {
      getCheckpointStorage().set(value, () => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}

/**
 * Normalize and bound quota entries, capping done and skipped entries
 * separately so a skipped entry cannot evict counted progress. Preserves order.
 * @param {unknown} entries
 * @returns {Array<{key: string, status: 'done'|'skipped', evidenceVersion: number}>}
 */
export function normalizeCheckpointQuotaEntries(entries) {
  const done = [];
  let doneCount = 0;
  let skippedCount = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const status = entry?.status === 'skipped' ? 'skipped' : 'done';
    if (status === 'done' && doneCount >= PAGE_ACTION_CHECKPOINT_CAPS.maxQuotaItems) continue;
    if (status === 'skipped' && skippedCount >= PAGE_ACTION_CHECKPOINT_CAPS.maxQuotaSkippedItems)
      continue;
    const key = capPageText(entry?.key, PAGE_ACTION_CHECKPOINT_CAPS.maxQuotaKeyChars);
    if (!key) continue;
    if (status === 'done') doneCount += 1;
    else skippedCount += 1;
    done.push({
      key,
      status,
      evidenceVersion: Math.max(0, Math.floor(Number(entry?.evidenceVersion) || 0)),
    });
  }
  return done;
}

function normalizeCheckpointQuota(quota) {
  if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return null;
  const target = Math.min(
    PAGE_ACTION_CHECKPOINT_CAPS.maxQuotaItems,
    Math.max(0, Math.floor(Number(quota.target) || 0))
  );
  if (!target) return null;
  // Labels, item IDs and note text never enter a checkpoint.
  return { target, done: normalizeCheckpointQuotaEntries(quota.done) };
}

function normalizeRecord(record = {}) {
  const runId = capPageText(record.runId, 128);
  if (!runId) return null;
  if (!PAGE_ACTION_CHECKPOINT_STATUSES.includes(capPageText(record.status, 32))) return null;
  const planner = record.planner && typeof record.planner === 'object' ? record.planner : null;
  // The instruction is resumed as the next run's user message. A redacted
  // instruction is replaced with the generic continuation here, once, so no
  // consumer can echo the placeholder back as the task. Other fields keep the
  // placeholder behavior.
  const subGoals = Array.isArray(planner?.subGoals)
    ? planner.subGoals.slice(0, PAGE_ACTION_CHECKPOINT_CAPS.maxGoals).map((goal) => ({
        description: safeCheckpointText(
          goal?.description,
          PAGE_ACTION_CHECKPOINT_CAPS.maxGoalChars
        ),
        status: capPageText(goal?.status, 24),
        blockReason: safeCheckpointText(
          goal?.blockReason,
          PAGE_ACTION_CHECKPOINT_CAPS.maxGoalChars
        ),
        // Accept both field names (live writers used attemptCount, stored
        // records write attempts); when both are present keep the larger
        // count rather than discarding one field's data.
        attempts: Math.max(
          0,
          Math.floor(Number(goal?.attemptCount) || 0),
          Math.floor(Number(goal?.attempts) || 0)
        ),
        completionEvidence:
          goal?.completionEvidence && typeof goal.completionEvidence === 'object'
            ? {
                subGoalIndex: Number.isInteger(goal.completionEvidence.subGoalIndex)
                  ? goal.completionEvidence.subGoalIndex
                  : null,
                disposition: capPageText(goal.completionEvidence.disposition, 32),
                actionName: capPageText(goal.completionEvidence.actionName, 64),
                evidenceKind: capPageText(goal.completionEvidence.evidenceKind, 64),
                receiptId: Number(goal.completionEvidence.receiptId) || null,
              }
            : null,
      }))
    : [];
  return {
    runId,
    sourceTabId: Number.isInteger(record.sourceTabId) ? record.sourceTabId : null,
    targetTabId: Number.isInteger(record.targetTabId) ? record.targetTabId : null,
    // Bounded origin of the page the mission was saved on. Used only to
    // notice a changed destination before resuming; never page content.
    sourceTabOrigin: safeTabOrigin(record.sourceTabOrigin),
    profileId: capPageText(record.profileId, 128),
    provider: capPageText(record.provider, 32),
    instruction: resolveResumeInstruction(
      safeCheckpointText(record.instruction, PAGE_ACTION_CHECKPOINT_CAPS.maxInstructionChars)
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
          currentSubGoalIndex: Math.max(0, Math.floor(Number(planner.currentSubGoalIndex) || 0)),
          replanCount: Math.max(0, Math.floor(Number(planner.replanCount) || 0)),
          subGoals,
          notesCount: Math.max(0, Math.floor(Number(planner.notesCount) || 0)),
          quota: normalizeCheckpointQuota(planner.quota),
        }
      : null,
    budgets: {
      observation: Math.max(0, Math.floor(Number(record.budgets?.observation) || 0)),
      navigation: Math.max(0, Math.floor(Number(record.budgets?.navigation) || 0)),
      mutation: Math.max(0, Math.floor(Number(record.budgets?.mutation) || 0)),
    },
    receipt: record.receipt
      ? {
          disposition: capPageText(record.receipt.disposition, 32),
          evidenceKind: capPageText(record.receipt.evidence?.kind, 64),
        }
      : null,
    // Terminal outcome facts for a paused mission. Derived from runtime
    // evidence by the orchestrator; never model prose.
    outcome:
      record.outcome && ['done', 'blocked', 'failed'].includes(record.outcome.status)
        ? {
            status: capPageText(record.outcome.status, 16),
            reason: record.outcome.reason ? capPageText(record.outcome.reason, 32) : null,
          }
        : null,
  };
}

async function readRecords() {
  const oldest = Date.now() - PAGE_ACTION_CHECKPOINT_TTL_MS;
  if (!hasCheckpointStorage()) {
    return Array.from(memoryCheckpoints.values()).filter((record) => record.savedAt >= oldest);
  }
  ensureStorageChangeListener();
  if (!sessionRecordsPromise) {
    let pending;
    pending = storageGet(PAGE_ACTION_CHECKPOINT_STORAGE_KEY)
      .then((result) => {
        const records = result?.[PAGE_ACTION_CHECKPOINT_STORAGE_KEY];
        const normalized = Array.isArray(records)
          ? records
              .map(normalizeRecord)
              .filter((record) => record && record.savedAt >= oldest)
              .slice(-PAGE_ACTION_CHECKPOINT_CAPS.maxRecords)
          : [];
        return normalized;
      })
      .catch((error) => {
        if (sessionRecordsPromise === pending) sessionRecordsPromise = null;
        throw error;
      });
    sessionRecordsPromise = pending;
  }
  const generation = sessionCacheGeneration;
  const pending = sessionRecordsPromise;
  const records = await pending;
  if (generation !== sessionCacheGeneration) return readRecords();
  // Re-filter on every read: a cached (warm) result must not outlive the TTL.
  const currentOldest = Date.now() - PAGE_ACTION_CHECKPOINT_TTL_MS;
  return records.map(normalizeRecord).filter((record) => record && record.savedAt >= currentOldest);
}

async function writeRecords(records) {
  const oldest = Date.now() - PAGE_ACTION_CHECKPOINT_TTL_MS;
  const bounded = records
    .map(normalizeRecord)
    .filter((record) => record && record.savedAt >= oldest)
    .slice(-PAGE_ACTION_CHECKPOINT_CAPS.maxRecords);
  if (!hasCheckpointStorage()) {
    memoryCheckpoints.clear();
    bounded.forEach((record) => memoryCheckpoints.set(record.runId, record));
    return;
  }
  const generation = sessionCacheGeneration;
  await storageSet({ [PAGE_ACTION_CHECKPOINT_STORAGE_KEY]: bounded });
  if (generation === sessionCacheGeneration) {
    sessionRecordsPromise = Promise.resolve(bounded);
  }
}

function queueStorage(operation) {
  const next = storageQueue.then(operation, operation);
  storageQueue = next.catch(() => {});
  return next;
}

/**
 * Save or replace one bounded checkpoint.
 * @param {object} record
 * @returns {Promise<object>} Normalized saved record.
 */
export function savePageActionCheckpoint(record) {
  const normalized = normalizeRecord(record);
  if (!normalized) return Promise.reject(new Error('A checkpoint run ID is required.'));
  return queueStorage(async () => {
    const records = await readRecords();
    const next = records.filter((entry) => entry.runId !== normalized.runId);
    next.push(normalized);
    await writeRecords(next);
    return normalized;
  });
}

/**
 * Remove checkpoints for a completed or explicitly discarded run.
 * @param {string} runId
 * @returns {Promise<void>}
 */
export function clearPageActionCheckpoint(runId) {
  const id = capPageText(runId, 128);
  if (!id) return Promise.resolve();
  return queueStorage(async () => {
    const records = await readRecords();
    await writeRecords(records.filter((record) => record.runId !== id));
  });
}

/**
 * Read checkpoints without resuming any run.
 * @returns {Promise<object[]>}
 */
export function listPageActionCheckpoints() {
  return queueStorage(readRecords);
}

/**
 * Read one checkpoint without resuming it.
 * @param {string} runId
 * @returns {Promise<object|null>}
 */
export async function getPageActionCheckpoint(runId) {
  const id = capPageText(runId, 128);
  if (!id) return null;
  const records = await listPageActionCheckpoints();
  return records.find((record) => record.runId === id) || null;
}

/**
 * Clear the in-memory fallback between unit tests.
 * @returns {void}
 */
export function resetPageActionCheckpointsForTests() {
  memoryCheckpoints.clear();
  storageChangeEvent?.removeListener?.(storageChangeListener);
  storageChangeEvent = null;
  storageChangeListener = null;
  sessionCacheGeneration += 1;
  sessionRecordsPromise = null;
  storageQueue = Promise.resolve();
}
