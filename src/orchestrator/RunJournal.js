/** @fileoverview Bounded run-event journal serialization and session persistence. @module RunJournal */
import { ACT_OUTCOME_REASONS, ACT_PROGRESS_CAPS } from '../act/index.js';
import { getPageActionSiteOrigin } from '../utils/pageActionSitePolicies.js';
import { redactProviderErrorMessage } from '../utils/runResilience.js';
import {
  getRunJournalKey,
  LEGACY_RUN_JOURNAL_STORAGE_KEY,
  normalizeRunJournalIndex,
  normalizeRunJournalRunId,
  readStoredRunJournal,
  RUN_JOURNAL_INDEX_KEY,
  RUN_JOURNAL_STORAGE_KEY,
} from '../utils/runJournalStorage.js';
export {
  getRunJournalKey,
  LEGACY_RUN_JOURNAL_STORAGE_KEY,
  readStoredRunJournal,
  RUN_JOURNAL_INDEX_KEY,
  RUN_JOURNAL_STORAGE_KEY,
};
export const RUN_JOURNAL_CAPS = Object.freeze({
  maxEvents: 128,
  maxBytes: 512 * 1024,
  maxRuns: 24,
  // Keeps the journal area well below chrome.storage.session QUOTA_BYTES (10 MB).
  maxTotalBytes: 4 * 1024 * 1024,
  coalesceMs: 25,
});
const EVENT_KEYS = [
  'state',
  'action',
  'code',
  'message',
  'summary',
  'risk',
  'confirmationId',
  'approved',
  'approveAll',
  'siteTrustAllowed',
  'timedOut',
  'actions',
  'limit',
  'toolName',
  'requestId',
  'approvalId',
];
const textEncoder = new TextEncoder();
const snapshotMeasurements = new WeakMap();
const isJournalObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const measureSnapshot = (snapshot) => {
  const cached = snapshotMeasurements.get(snapshot);
  if (cached) return cached;
  const serialized = JSON.stringify(snapshot);
  const measured = { serialized, bytes: textEncoder.encode(serialized).byteLength };
  snapshotMeasurements.set(snapshot, measured);
  return measured;
};
function prepareSnapshot(runId, snapshot) {
  if (!isJournalObject(snapshot)) return null;
  if (Array.isArray(snapshot.events) && snapshot.events.length > RUN_JOURNAL_CAPS.maxEvents) {
    snapshot.events = snapshot.events.slice(-RUN_JOURNAL_CAPS.maxEvents);
    snapshotMeasurements.delete(snapshot);
  }
  let measured = measureSnapshot(snapshot);
  if (measured.bytes > RUN_JOURNAL_CAPS.maxBytes && Array.isArray(snapshot.events)) {
    let keep = Math.min(32, snapshot.events.length);
    while (measured.bytes > RUN_JOURNAL_CAPS.maxBytes && snapshot.events.length > 0) {
      snapshot.events = snapshot.events.slice(-keep);
      snapshotMeasurements.delete(snapshot);
      measured = measureSnapshot(snapshot);
      if (keep === 0) break;
      keep = keep > 1 ? Math.floor(keep / 2) : 0;
    }
  }
  return {
    runId,
    key: getRunJournalKey(runId),
    snapshot,
    serialized: measured.serialized,
    bytes: measured.bytes,
    updatedAt: Number(snapshot.updatedAt) || 0,
  };
}
function compareRunJournalOrder(runs, left, right) {
  const leftAt = Number(runs[left]?.updatedAt || 0);
  const rightAt = Number(runs[right]?.updatedAt || 0);
  if (leftAt !== rightAt) return leftAt - rightAt;
  return left < right ? -1 : left > right ? 1 : 0;
}
function pruneJournalRuns(runs, protectedRunIds) {
  const ordered = Object.keys(runs).sort((left, right) =>
    compareRunJournalOrder(runs, left, right)
  );
  const pruned = [];
  let remaining = ordered.length;
  let totalBytes = Object.values(runs).reduce((sum, entry) => sum + Number(entry?.bytes || 0), 0);
  const overCaps = () =>
    remaining > RUN_JOURNAL_CAPS.maxRuns || totalBytes > RUN_JOURNAL_CAPS.maxTotalBytes;
  const drop = (runId) => {
    totalBytes -= Number(runs[runId]?.bytes || 0);
    remaining -= 1;
    delete runs[runId];
    pruned.push(runId);
  };
  for (const runId of ordered) {
    if (!overCaps()) break;
    if (protectedRunIds.has(runId)) continue;
    drop(runId);
  }
  if (overCaps()) {
    for (const runId of ordered) {
      if (!overCaps()) break;
      if (!Object.hasOwn(runs, runId)) continue;
      drop(runId);
    }
  }
  return pruned;
}
const capText = (value, max) => String(value || '').slice(0, max);
const capTrim = (value, max) =>
  String(value || '')
    .trim()
    .slice(0, max);
const GROUNDING_MAX_SOURCES = 8;
const GROUNDING_MAX_PAGES = 8;
const GROUNDING_OUTCOMES = ['idle', 'searching', 'succeeded', 'no_results', 'failed'];
function sanitizeGroundingEntry(entry, { includeTitle = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const safe = {};
  const id = capTrim(entry.id, 80);
  const url = capTrim(entry.url, 2048);
  const title = includeTitle ? capTrim(entry.title, 200) : '';
  const status = typeof entry.status === 'string' ? capTrim(entry.status, 32) : '';
  const error = typeof entry.error === 'string' ? capTrim(entry.error, 240) : '';
  const domain = typeof entry.domain === 'string' ? capTrim(entry.domain, 160) : '';
  if (id) safe.id = id;
  if (url) safe.url = url;
  if (title) safe.title = title;
  if (status) safe.status = status;
  if (error) safe.error = error;
  if (domain) safe.domain = domain;
  if (entry.truncated !== undefined) safe.truncated = entry.truncated === true;
  if (entry.chars !== undefined && Number.isFinite(Number(entry.chars)))
    safe.chars = Math.max(0, Math.floor(Number(entry.chars)));
  return Object.keys(safe).length ? safe : null;
}
function sanitizeGrounding(grounding) {
  if (!grounding || typeof grounding !== 'object' || Array.isArray(grounding)) return null;
  const safe = {};
  if (grounding.enabled !== undefined) safe.enabled = Boolean(grounding.enabled);
  if (grounding.attempts !== undefined)
    safe.attempts = Math.max(0, Math.floor(Number(grounding.attempts) || 0));
  if (GROUNDING_OUTCOMES.includes(grounding.outcome)) safe.outcome = grounding.outcome;
  if (Array.isArray(grounding.queries))
    safe.queries = grounding.queries
      .filter((query) => typeof query === 'string')
      .slice(0, GROUNDING_MAX_SOURCES)
      .map((query) => query.slice(0, 200));
  if (Array.isArray(grounding.sources))
    safe.sources = grounding.sources
      .slice(0, GROUNDING_MAX_SOURCES)
      .map((source) => {
        const url = capTrim(source?.url, 2048);
        if (!/^https?:\/\//i.test(url)) return null;
        return {
          id: capTrim(source?.id, 80) || url.slice(0, 80),
          title: capTrim(source?.title, 200),
          url,
        };
      })
      .filter(Boolean);
  if (Array.isArray(grounding.extractedPages))
    safe.extractedPages = grounding.extractedPages
      .slice(0, GROUNDING_MAX_PAGES)
      .map((page) => sanitizeGroundingEntry(page, { includeTitle: true }))
      .filter(Boolean);
  if (Array.isArray(grounding.extractionOutcomes))
    safe.extractionOutcomes = grounding.extractionOutcomes
      .slice(0, GROUNDING_MAX_PAGES)
      .map((outcome) => sanitizeGroundingEntry(outcome))
      .filter(Boolean);
  if (grounding.extraction && typeof grounding.extraction === 'object')
    safe.extraction = {
      successful: Math.max(0, Math.floor(Number(grounding.extraction.successful) || 0)),
      partial: grounding.extraction.partial === true,
      totalPages: Math.max(0, Math.floor(Number(grounding.extraction.totalPages) || 0)),
    };
  return Object.keys(safe).length ? safe : null;
}
const stepCount = (value) => Math.min(Number(value) || 0, ACT_PROGRESS_CAPS.maxSteps);
export class RunJournal {
  constructor() {
    Object.assign(
      this,
      {
        writePromise: Promise.resolve(),
        pendingSnapshots: new Map(),
        writtenSnapshots: new Map(),
        pendingCleanupKeys: new Set(),
      },
      { drainActive: false, drainTimer: null, drainResolve: null }
    );
  }
  recordEvent(run, event) {
    run.eventJournal = [...(run.eventJournal || []), this.sanitizeEvent(event)].slice(
      -RUN_JOURNAL_CAPS.maxEvents
    );
    this.persist(run);
  }
  sanitizeEvent(event) {
    const safe = { sequence: event.sequence, timestamp: event.timestamp, type: event.type };
    const o = event.actOutcome;
    if (o && ['done', 'blocked', 'failed'].includes(o.status))
      safe.actOutcome = {
        status: o.status,
        reason: ACT_OUTCOME_REASONS.includes(o.reason) ? o.reason : null,
      };
    for (const key of EVENT_KEYS)
      if (event[key] !== undefined)
        safe[key] = typeof event[key] === 'string' ? event[key].slice(0, 240) : event[key];
    if (event.type === 'complete') {
      const full = String(event.content || '');
      safe.content = full.slice(0, 8_000);
      if (full.length > 8_000) {
        safe.contentTruncated = true;
        safe.originalLength = full.length;
      }
      const grounding = sanitizeGrounding(event.grounding);
      if (grounding) safe.grounding = grounding;
      if (event.completion) safe.completion = event.completion;
    }
    if (event.type === 'error') safe.error = redactProviderErrorMessage(event.error, 240);
    if (event.siteOrigin) safe.siteOrigin = getPageActionSiteOrigin(event.siteOrigin);
    for (const key of ['title', 'origin', 'destination', 'reason'])
      if (typeof event[key] === 'string') safe[key] = event[key].slice(0, 240);
    if (event.target?.label) safe.target = { label: capText(event.target.label, 160) };
    if (
      event.type === 'page_user_input_request' ||
      event.type === 'page_manual_intervention_request'
    ) {
      if (typeof event.question === 'string') safe.question = event.question.slice(0, 600);
      if (Array.isArray(event.options))
        safe.options = event.options
          .slice(0, 8)
          .map((option) => (typeof option === 'string' ? option.slice(0, 120) : option));
      if (event.activeTab)
        safe.activeTab = {
          tabId: Number.isInteger(event.activeTab.tabId) ? event.activeTab.tabId : null,
          title: capTrim(event.activeTab.title, 120),
          origin: capTrim(event.activeTab.origin, 160),
        };
    }
    if (event.type === 'page_task_progress') {
      safe.status = String(event.status || 'running').slice(0, 32);
      safe.hasPlanner = Boolean(event.hasPlanner);
      if (event.errand === true) safe.errand = true;
      safe.taskComplete = Boolean(event.taskComplete);
      if (typeof event.currentStep === 'string') safe.currentStep = event.currentStep.slice(0, 240);
      if (typeof event.currentAction === 'string')
        safe.currentAction = event.currentAction.slice(0, 64);
      if (typeof event.title === 'string') safe.title = event.title.slice(0, 80);
      if (event.target?.label)
        safe.target = {
          label: capText(event.target.label, 160),
          origin: Boolean(event.target.origin),
        };
      if (event.waiting) safe.waiting = String(event.waiting).slice(0, 16);
      if (event.waitingRequestId)
        safe.waitingRequestId = String(event.waitingRequestId).slice(0, 64);
      if (event.receipt?.disposition)
        safe.receipt = {
          disposition: String(event.receipt.disposition).slice(0, 32),
          actionName: capText(event.receipt.actionName, 64),
        };
      if (event.outcome && typeof event.outcome === 'object') {
        const out = event.outcome;
        safe.outcome = {
          status: String(out.status || 'running').slice(0, 24),
          waiting: ['approval', 'answer', 'manual'].includes(out.waiting) ? out.waiting : null,
          taskComplete: Boolean(out.taskComplete),
          unverified: Boolean(out.unverified),
          notDelivered: Boolean(out.notDelivered),
          verified: Boolean(out.verified),
          declined: Boolean(out.declined),
          completedSteps: stepCount(out.completedSteps),
          blockedSteps: stepCount(out.blockedSteps),
          remainingSteps: stepCount(out.remainingSteps),
        };
      }
      if (Array.isArray(event.steps))
        safe.steps = event.steps.slice(0, ACT_PROGRESS_CAPS.maxSteps).map((step) => ({
          index: Number.isInteger(step?.index) ? step.index : null,
          label: capText(step?.label, ACT_PROGRESS_CAPS.maxStepLabelChars),
          status: ['pending', 'current', 'completed', 'blocked'].includes(step?.status)
            ? step.status
            : 'pending',
        }));
    }
    return safe;
  }
  getSnapshot(run) {
    const pa = run.pageActions;
    const rec = pa?.recoveryCheckpoint;
    const res = run.resilience;
    return {
      version: 1,
      runId: run.id,
      sourceTabId: run.sourceTabId || null,
      status: run.status,
      startedAt: run.startedAt || null,
      updatedAt: run.journalUpdatedAt || Date.now(),
      eventSequence: run.eventSequence || 0,
      objective: String(run.objective || '').slice(0, 4_000),
      resilience: res
        ? {
            apiCallCount: Number(res.apiCallCount || 0),
            maxIterations: Number(res.maxIterations || 0),
            runBudgetMs: Number(res.runBudgetMs || 0),
            wrapUp: Boolean(res.wrapUp),
            contextCompactions: Number(res.contextCompactions || 0),
            approvalWaitExtensions: Number(res.approvalWaitExtensions || 0),
          }
        : null,
      pageActions: pa
        ? {
            enabled: Boolean(pa.enabled),
            errand: pa.errand === true,
            actions: Number(pa.actions || 0),
            budgets: { ...(pa.budgets || {}) },
            noteCount: Array.isArray(pa.notes) ? pa.notes.length : 0,
            documentUrl: pa.documentUrl || null,
            fingerprint: pa.snapshot?.fingerprint || null,
            loopWarnings: Number(pa.loopWarnings || 0),
            lastDeniedAction: pa.lastDeniedAction
              ? { action: capText(pa.lastDeniedAction.action, 64) }
              : null,
            currentActionTitle: pa.currentActionTitle
              ? String(pa.currentActionTitle).slice(0, 80)
              : null,
            recovery: rec
              ? {
                  actionName: capText(rec.actionName, 64),
                  evidence: 'unknown_delivery_after_restart_or_task_change',
                }
              : null,
          }
        : null,
      events: run.eventJournal || [],
      terminal: Boolean(run.terminal),
    };
  }
  persist(run, immediate = false) {
    if (typeof chrome === 'undefined' || !chrome.storage?.session || !run) return;
    this.pendingSnapshots.set(run.id, this.getSnapshot(run));
    this._limitPendingSnapshots();
    this._startDrain(immediate || run.terminal === true);
  }
  _limitPendingSnapshots() {
    while (this.pendingSnapshots.size > RUN_JOURNAL_CAPS.maxRuns) {
      let oldestId = null;
      let oldest = Infinity;
      for (const [id, snapshot] of this.pendingSnapshots) {
        const at = Number(snapshot?.updatedAt || 0);
        if (at < oldest) {
          oldest = at;
          oldestId = id;
        }
      }
      if (oldestId === null) break;
      this.pendingSnapshots.delete(oldestId);
    }
  }
  _startDrain(force = false) {
    if (this.drainActive || this.pendingSnapshots.size === 0) return;
    if (this.drainTimer !== null) {
      if (!force) return;
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    if (!force) {
      this.writePromise = new Promise((resolve) => {
        this.drainResolve = resolve;
        this.drainTimer = setTimeout(() => {
          this.drainTimer = null;
          this._beginDrain();
        }, RUN_JOURNAL_CAPS.coalesceMs);
      });
      return;
    }
    this._beginDrain();
  }
  _beginDrain() {
    if (this.drainActive || this.pendingSnapshots.size === 0) return;
    this.drainActive = true;
    const scheduledResolve = this.drainResolve;
    this.drainResolve = null;
    this.writePromise = this._drainWrites().finally(() => scheduledResolve?.());
  }
  async _drainWrites() {
    let latestRetryAttempted = false;
    try {
      while (this.pendingSnapshots.size > 0) {
        const snapshots = new Map(this.pendingSnapshots);
        this.pendingSnapshots.clear();
        try {
          const pendingPrepared = new Map();
          let changed = false;
          for (const [runId, snapshot] of snapshots) {
            if (!normalizeRunJournalRunId(runId)) continue;
            const item = prepareSnapshot(runId, snapshot);
            if (!item?.key) continue;
            pendingPrepared.set(runId, item);
            if (this.writtenSnapshots.get(runId) !== item.serialized) changed = true;
          }
          if (!changed) {
            if (this.pendingCleanupKeys.size > 0) {
              try {
                await chrome.storage.session.remove([...this.pendingCleanupKeys]);
                this.pendingCleanupKeys.clear();
              } catch (_) {
                /* retried on the next drain */
              }
            }
            continue;
          }
          const stored = await chrome.storage.session.get([
            RUN_JOURNAL_INDEX_KEY,
            LEGACY_RUN_JOURNAL_STORAGE_KEY,
          ]);
          const storedIndex = normalizeRunJournalIndex(stored?.[RUN_JOURNAL_INDEX_KEY]);
          const legacyPresent = Object.hasOwn(stored || {}, LEGACY_RUN_JOURNAL_STORAGE_KEY);
          const legacyMap = isJournalObject(stored?.[LEGACY_RUN_JOURNAL_STORAGE_KEY])
            ? stored[LEGACY_RUN_JOURNAL_STORAGE_KEY]
            : null;
          const protectedRunIds = new Set(snapshots.keys());
          const prepared = new Map(pendingPrepared);
          if (legacyMap) {
            for (const [rawRunId, legacySnapshot] of Object.entries(legacyMap)) {
              const runId = normalizeRunJournalRunId(rawRunId);
              if (!runId || !isJournalObject(legacySnapshot)) continue;
              if (Object.hasOwn(storedIndex.runs, runId) || prepared.has(runId)) continue;
              const item = prepareSnapshot(runId, legacySnapshot);
              if (!item?.key) continue;
              prepared.set(runId, item);
              snapshots.set(runId, legacySnapshot);
            }
          }
          const nextRuns = { ...storedIndex.runs };
          for (const [runId, item] of prepared)
            nextRuns[runId] = { updatedAt: item.updatedAt, bytes: item.bytes };
          const prunedRunIds = pruneJournalRuns(nextRuns, protectedRunIds);
          const legacyPreparedRunIds = new Set(
            [...prepared.keys()].filter((runId) => !protectedRunIds.has(runId))
          );
          const writtenRuns = { ...nextRuns };
          const writePayload = { [RUN_JOURNAL_INDEX_KEY]: { version: 2, runs: writtenRuns } };
          for (const [runId, item] of prepared) {
            if (!Object.hasOwn(writtenRuns, runId)) continue;
            writePayload[item.key] = item.snapshot;
          }
          try {
            await chrome.storage.session.set(writePayload);
          } catch (writeError) {
            const isQuotaError = /quota/i.test(String(writeError?.message || writeError || ''));
            if (!isQuotaError) throw writeError;
            // Never delete the legacy map or stored keys before a successful write: shrink the
            // payload instead and leave unmigrated legacy runs in the V1 map for a later drain.
            const remainingLegacy = new Set(legacyPreparedRunIds);
            let quotaError = writeError;
            while (quotaError && remainingLegacy.size > 0) {
              const dropRunId = [...remainingLegacy].sort((left, right) =>
                compareRunJournalOrder(writtenRuns, left, right)
              )[0];
              remainingLegacy.delete(dropRunId);
              delete writtenRuns[dropRunId];
              const dropped = prepared.get(dropRunId);
              if (dropped) delete writePayload[dropped.key];
              writePayload[RUN_JOURNAL_INDEX_KEY] = { version: 2, runs: writtenRuns };
              try {
                await chrome.storage.session.set(writePayload);
                quotaError = null;
              } catch (retryError) {
                if (!/quota/i.test(String(retryError?.message || retryError || '')))
                  throw retryError;
                quotaError = retryError;
              }
            }
            if (quotaError) throw quotaError;
          }
          const legacyRunIds = Object.keys(legacyMap || {})
            .map((rawRunId) => normalizeRunJournalRunId(rawRunId))
            .filter(Boolean);
          const legacyFullyMigrated =
            !legacyPresent || legacyRunIds.every((runId) => Object.hasOwn(writtenRuns, runId));
          const cleanupKeys = new Set(this.pendingCleanupKeys);
          this.pendingCleanupKeys.clear();
          for (const runId of prunedRunIds) {
            if (!Object.hasOwn(storedIndex.runs, runId)) continue;
            const key = getRunJournalKey(runId);
            if (key) cleanupKeys.add(key);
          }
          if (legacyFullyMigrated && legacyPresent) cleanupKeys.add(LEGACY_RUN_JOURNAL_STORAGE_KEY);
          if (cleanupKeys.size > 0) {
            try {
              await chrome.storage.session.remove([...cleanupKeys]);
            } catch (_) {
              for (const key of cleanupKeys) this.pendingCleanupKeys.add(key);
            }
          }
          for (const [runId, item] of prepared) {
            if (Object.hasOwn(writtenRuns, runId))
              this.writtenSnapshots.set(runId, item.serialized);
            else if (!legacyPreparedRunIds.has(runId)) this.writtenSnapshots.delete(runId);
          }
          for (const runId of [...this.writtenSnapshots.keys()])
            if (!Object.hasOwn(writtenRuns, runId) && !legacyPreparedRunIds.has(runId))
              this.writtenSnapshots.delete(runId);
        } catch (_) {
          const hasNewerPendingSnapshots = this.pendingSnapshots.size > 0;
          for (const [runId, snapshot] of snapshots)
            if (!this.pendingSnapshots.has(runId)) this.pendingSnapshots.set(runId, snapshot);
          this._limitPendingSnapshots();
          if (hasNewerPendingSnapshots && !latestRetryAttempted) {
            latestRetryAttempted = true;
            continue;
          }
          return false;
        }
      }
    } finally {
      this.drainActive = false;
    }
  }
}
