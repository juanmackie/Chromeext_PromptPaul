/** @fileoverview Opt-in development diagnostics for extension troubleshooting. Records are session-scoped, bounded, and redacted before storage or console output.
 * @module devDiagnostics */
export const DEV_DIAGNOSTICS_CONFIG_KEY = 'promptPaulDevDiagnosticsConfigV1';
const CONFIG_KEY = DEV_DIAGNOSTICS_CONFIG_KEY;
export const DEV_DIAGNOSTICS_STORAGE_KEY = 'promptPaulDevDiagnosticsV1';
const STORAGE_KEY = DEV_DIAGNOSTICS_STORAGE_KEY;
const MAX_ENTRIES = 2_000;
const MAX_ENTRY_CHARS = 96 * 1024;
const MAX_TOTAL_CHARS = 2 * 1024 * 1024;
const WRITE_BATCH_MS = 250;
const OWN_WRITE_HISTORY = 10_000;
const DEFAULT_TTL_MS = 60 * 60 * 1_000;
const MAX_TTL_MS = 24 * 60 * 60 * 1_000;
const SECRET_KEY_PATTERN =
  /^(?:api[_-]?key|x-api-key|access[_-]?token|refresh[_-]?token|session[_-]?(?:key|id)|authorization|cookie|password|passcode|otp|credential|client[_-]?secret|secret|private[_-]?key|token)$/i;
const URL_KEY_PATTERN = /(?:url|href)$/i;
const SECRET_VALUE_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[A-Za-z0-9_-]{20,}\b/g,
  /((?:api[_-]?key|x-api-key|client[_-]?secret|access[_-]?token|refresh[_-]?token|session[_-]?(?:key|id)|authorization|password|otp|secret|token)\s*[:=]\s*["']?)[^\s"',}]+/gi,
];
let context = 'unknown';
let enabled = false;
let expiresAt = 0;
let initialized = false;
let sequence = 0;
let storageChangeEvent = null;
let storageChangeListener = null;
class DiagnosticRing {
  constructor() {
    this.entries = [];
    this.charLengths = [];
    this.head = 0;
    this.totalChars = 0;
  }
  get size() {
    return this.entries.length - this.head;
  }
  serializedChars() {
    const size = this.size;
    return size === 0 ? 2 : this.totalChars + size + 1;
  }
  push(entry, chars) {
    this.entries.push(entry);
    this.charLengths.push(chars);
    this.totalChars += chars;
  }
  evictOldest() {
    if (this.head >= this.entries.length) return;
    this.totalChars -= this.charLengths[this.head];
    this.entries[this.head] = undefined;
    this.charLengths[this.head] = 0;
    this.head += 1;
  }
  trim() {
    while (this.size > MAX_ENTRIES) this.evictOldest();
    while (this.serializedChars() > MAX_TOTAL_CHARS && this.size > 1) this.evictOldest();
    this.compact();
  }
  compact() {
    if (this.head === 0) return;
    if (this.head < 1_024 && this.head * 2 < this.entries.length) return;
    this.entries = this.entries.slice(this.head);
    this.charLengths = this.charLengths.slice(this.head);
    this.head = 0;
  }
  toArray() {
    this.compact();
    return this.entries.slice(this.head);
  }
  snapshot() {
    this.compact();
    return {
      entries: this.entries.slice(this.head),
      charLengths: this.charLengths.slice(this.head),
    };
  }
}
let ring = new DiagnosticRing();
let pending = [];
let loaded = false;
let loadPromise = null;
let stateEpoch = 0;
let externalClearEpoch = -1;
let flushTimer = null;
let flushPromise = null;
let lastWrittenUpdatedAt = 0;
const ownWriteTimestamps = new Set();
const sessionStorage = () =>
  typeof chrome !== 'undefined' && chrome.storage?.session ? chrome.storage.session : null;
function applyConfig(config) {
  expiresAt = Number(config?.expiresAt || 0);
  enabled = config?.enabled === true && expiresAt > Date.now();
  if (!enabled && config?.enabled === true && expiresAt > 0) {
    void sessionStorage()?.set({ [CONFIG_KEY]: { enabled: false, expiresAt: 0 } });
  }
}
export async function initializeDevDiagnostics(nextContext = 'unknown') {
  context = String(nextContext || 'unknown').slice(0, 40);
  if (initialized) return enabled;
  initialized = true;
  const storage = sessionStorage();
  if (!storage) return false;
  try {
    const result = await storage.get(CONFIG_KEY);
    applyConfig(result?.[CONFIG_KEY]);
    attachStorageChangeListener();
  } catch (_) {
    enabled = false;
  }
  return enabled;
}
function attachStorageChangeListener() {
  const event = typeof chrome !== 'undefined' ? chrome.storage?.onChanged : null;
  if (storageChangeEvent === event || typeof event?.addListener !== 'function') return;
  if (storageChangeEvent && storageChangeListener) {
    storageChangeEvent.removeListener?.(storageChangeListener);
  }
  storageChangeEvent = event;
  storageChangeListener = (changes, areaName) => {
    if (areaName !== 'session' || !changes) return;
    if (changes[CONFIG_KEY]) applyConfig(changes[CONFIG_KEY].newValue);
    if (changes[STORAGE_KEY] && context === 'background') handleStoredChange(changes[STORAGE_KEY]);
  };
  event.addListener(storageChangeListener);
}
export async function enableDevDiagnostics(ttlMs = DEFAULT_TTL_MS) {
  const storage = sessionStorage();
  if (!storage) return false;
  const boundedTtl = Math.min(MAX_TTL_MS, Math.max(1_000, Number(ttlMs) || DEFAULT_TTL_MS));
  const config = { enabled: true, expiresAt: Date.now() + boundedTtl };
  enabled = true;
  expiresAt = config.expiresAt;
  await storage.set({ [CONFIG_KEY]: config });
  return true;
}
function tracingIsActive() {
  if (!enabled) return false;
  if (expiresAt <= Date.now()) {
    enabled = false;
    return false;
  }
  return true;
}
export const isDevDiagnosticsEnabled = () => tracingIsActive();
export const getDevDiagnosticsStatus = () => ({
  enabled: tracingIsActive(),
  expiresAt: enabled ? expiresAt : 0,
});
export async function disableDevDiagnostics() {
  const storage = sessionStorage();
  enabled = false;
  expiresAt = 0;
  await flushPending().catch(() => {});
  if (!storage) return false;
  await storage.set({ [CONFIG_KEY]: { enabled: false, expiresAt: 0 } });
  return true;
}
function redactString(value) {
  let result = String(value);
  for (const pattern of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, (match, prefix) => {
      if (/^Bearer/i.test(match)) return 'Bearer [REDACTED]';
      return prefix ? `${prefix}[REDACTED]` : '[REDACTED]';
    });
  }
  return result.length > 32_000 ? `${result.slice(0, 32_000)}…[truncated]` : result;
}
function sanitizedString(value, key) {
  if (!URL_KEY_PATTERN.test(String(key))) return redactString(value);
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`.slice(0, 2_000);
  } catch (_) {
    return redactString(value);
  }
}
function sanitizeValue(value, key = '', depth = 0, seen = new WeakSet()) {
  if (SECRET_KEY_PATTERN.test(String(key))) return '[REDACTED]';
  if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return sanitizedString(value, key);
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Error) {
    return {
      name: redactString(value.name),
      message: redactString(value.message),
      stack: redactString(value.stack || ''),
      code: redactString(value.code || ''),
    };
  }
  if (typeof value === 'function') return `[function ${value.name || 'anonymous'}]`;
  if (depth >= 6) return '[depth limit]';
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeValue(item, '', depth + 1, seen));
  }
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 100)
      .map(([childKey, childValue]) => [
        childKey,
        sanitizeValue(childValue, childKey, depth + 1, seen),
      ])
  );
}
function boundEntry(entry) {
  const serialized = JSON.stringify(entry);
  if (serialized.length <= MAX_ENTRY_CHARS) return entry;
  const data = entry?.data;
  const summary = Array.isArray(data)
    ? { type: 'array', length: data.length }
    : data && typeof data === 'object'
      ? { type: 'object', keys: Object.keys(data).slice(0, 40) }
      : { type: typeof data, preview: String(data || '').slice(0, 2_000) };
  return {
    ...entry,
    data: { truncated: true, originalChars: serialized.length, summary },
  };
}
function entryCharLength(entry) {
  return JSON.stringify(entry).length;
}
function trimPending() {
  if (pending.length > ring.size) pending = pending.slice(pending.length - ring.size);
}
function cancelScheduledFlush() {
  if (flushTimer == null) return;
  clearTimeout(flushTimer);
  flushTimer = null;
}
function scheduleFlush(delay = WRITE_BATCH_MS) {
  if (flushTimer != null || flushPromise) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushPending({ exhaustive: false });
  }, delay);
}
function rememberOwnWrite(updatedAt) {
  ownWriteTimestamps.add(updatedAt);
  while (ownWriteTimestamps.size > OWN_WRITE_HISTORY) {
    ownWriteTimestamps.delete(ownWriteTimestamps.values().next().value);
  }
}
function mergeStoredEntries(storedEntries) {
  if (storedEntries.length === 0) return;
  const merged = new DiagnosticRing();
  for (const entry of storedEntries) {
    merged.push(entry, entryCharLength(entry));
    merged.trim();
  }
  const local = ring.snapshot();
  for (let index = 0; index < local.entries.length; index += 1) {
    merged.push(local.entries[index], local.charLengths[index]);
    merged.trim();
  }
  ring = merged;
  trimPending();
}
function ensureLoaded(storage) {
  if (loaded) return Promise.resolve(true);
  if (loadPromise) return loadPromise;
  const epoch = stateEpoch;
  const current = (async () => {
    try {
      const result = await storage.get(STORAGE_KEY);
      if (epoch !== stateEpoch) return loaded;
      const storedEntries = Array.isArray(result?.[STORAGE_KEY]?.entries)
        ? result[STORAGE_KEY].entries
        : [];
      mergeStoredEntries(storedEntries);
      loaded = true;
      return true;
    } catch (_) {
      return false;
    } finally {
      if (loadPromise === current) loadPromise = null;
    }
  })();
  loadPromise = current;
  return current;
}
function replaceRingFromStored(storedEntries, preservePending) {
  const merged = new DiagnosticRing();
  for (const entry of storedEntries) {
    merged.push(entry, entryCharLength(entry));
    merged.trim();
  }
  if (preservePending) {
    for (const entry of pending) {
      merged.push(entry, entryCharLength(entry));
      merged.trim();
    }
  }
  ring = merged;
  trimPending();
}
function handleStoredChange(change) {
  const next = change?.newValue;
  const incomingUpdatedAt = Number(next?.updatedAt) || 0;
  if (next && lastWrittenUpdatedAt > 0 && incomingUpdatedAt === lastWrittenUpdatedAt) {
    ownWriteTimestamps.delete(incomingUpdatedAt);
    return;
  }
  if (next && ownWriteTimestamps.has(Number(next.updatedAt))) {
    ownWriteTimestamps.delete(Number(next.updatedAt));
    return;
  }
  stateEpoch += 1;
  loadPromise = null;
  if (next === undefined) {
    ring = new DiagnosticRing();
    pending = [];
    loaded = true;
    externalClearEpoch = stateEpoch;
    cancelScheduledFlush();
    return;
  }
  const storedEntries = Array.isArray(next?.entries) ? next.entries : [];
  replaceRingFromStored(storedEntries, pending.length > 0);
  loaded = true;
  if (pending.length > 0) scheduleFlush();
}
async function performFlush(storage) {
  if (!(await ensureLoaded(storage))) return { ok: false, retry: false };
  const snapshot = ring.toArray();
  const epoch = stateEpoch;
  const now = Date.now();
  const previousUpdatedAt = lastWrittenUpdatedAt;
  const updatedAt = previousUpdatedAt >= now ? previousUpdatedAt + 1 : now;
  lastWrittenUpdatedAt = updatedAt;
  rememberOwnWrite(updatedAt);
  const batchLength = pending.length;
  try {
    await storage.set({
      [STORAGE_KEY]: { schemaVersion: 1, updatedAt, entries: snapshot },
    });
  } catch (_) {
    ownWriteTimestamps.delete(updatedAt);
    lastWrittenUpdatedAt = previousUpdatedAt;
    return { ok: false, retry: false };
  }
  if (epoch !== stateEpoch) {
    if (externalClearEpoch === stateEpoch && pending.length === 0 && ring.size === 0) {
      try {
        await storage.remove?.([STORAGE_KEY]);
      } catch (_) {
        /* external clear already removed it */
      }
      return { ok: true, retry: false };
    }
    return { ok: true, retry: true };
  }
  if (batchLength > 0) pending.splice(0, Math.min(batchLength, pending.length));
  return { ok: true, retry: false };
}
async function flushPending({ exhaustive = true } = {}) {
  cancelScheduledFlush();
  let retry = false;
  let retries = 0;
  while (pending.length > 0 || retry) {
    if (flushPromise) {
      await flushPromise.catch(() => {});
      cancelScheduledFlush();
      if (!exhaustive) return pending.length === 0;
      if (pending.length === 0 && !retry) break;
      if (flushPromise) continue;
    }
    const storage = sessionStorage();
    if (!storage) return false;
    const run = performFlush(storage);
    flushPromise = run;
    let result;
    try {
      result = await run;
    } catch (_) {
      result = { ok: false, retry: false };
    } finally {
      if (flushPromise === run) flushPromise = null;
    }
    if (!result.ok) {
      scheduleFlush(1_000);
      return false;
    }
    retry = result.retry;
    if (retry && ++retries > 2) {
      scheduleFlush(1_000);
      return false;
    }
    if (!exhaustive) {
      if (pending.length > 0 || retry) scheduleFlush();
      return true;
    }
  }
  return true;
}
function appendEntry(entry) {
  const storage = sessionStorage();
  if (!storage) return;
  ring.push(entry, entryCharLength(entry));
  ring.trim();
  pending.push(entry);
  trimPending();
  scheduleFlush();
}
export const sanitizeDevDiagnostic = (value) => sanitizeValue(value);
export function recordDevDiagnostic(event, details = {}, options = {}) {
  if (!enabled) return null;
  const entry = boundEntry({
    schemaVersion: 1,
    sequence: ++sequence,
    timestamp: Date.now(),
    context,
    event: redactString(event).slice(0, 100),
    data: sanitizeValue(details),
  });
  console.debug('[PromptPaul][diagnostic]', entry);
  if (options.persist === false) return entry;
  if (context === 'background') {
    void appendEntry(entry);
  } else if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    chrome.runtime.sendMessage({ action: 'devDiagnostic', entry }).catch(() => {});
  }
  return entry;
}
export function recordRemoteDevDiagnostic(entry) {
  if (!enabled || !entry || typeof entry !== 'object') return false;
  const safeEntry = boundEntry(sanitizeValue(entry));
  console.debug('[PromptPaul][diagnostic]', safeEntry);
  void appendEntry(safeEntry);
  return true;
}
export function installDevErrorHandlers(sourceContext = context) {
  const scope = typeof window !== 'undefined' ? window : typeof self !== 'undefined' ? self : null;
  if (!scope || scope.__PROMPT_PAUL_DEV_ERRORS__) return;
  scope.__PROMPT_PAUL_DEV_ERRORS__ = true;
  scope.addEventListener('error', (event) => {
    recordDevDiagnostic('uncaught_error', {
      sourceContext,
      message: event.message,
      filename: event.filename,
      line: event.lineno,
      column: event.colno,
      error: event.error,
    });
  });
  scope.addEventListener('unhandledrejection', (event) => {
    recordDevDiagnostic('unhandled_rejection', { sourceContext, reason: event.reason });
  });
}
export async function getDevDiagnostics() {
  const storage = sessionStorage();
  if (!storage) return { schemaVersion: 1, entries: [] };
  await flushPending().catch(() => {});
  const result = await storage.get(STORAGE_KEY);
  return result?.[STORAGE_KEY] || { schemaVersion: 1, entries: [] };
}
export async function clearDevDiagnostics() {
  const storage = sessionStorage();
  enabled = false;
  expiresAt = 0;
  await flushPending().catch(() => {});
  cancelScheduledFlush();
  stateEpoch += 1;
  loadPromise = null;
  ring = new DiagnosticRing();
  pending = [];
  loaded = false;
  if (flushPromise) await flushPromise.catch(() => {});
  if (!storage) return false;
  await storage.remove([STORAGE_KEY, CONFIG_KEY]);
  return true;
}
export function resetDevDiagnosticsForTests() {
  cancelScheduledFlush();
  storageChangeEvent?.removeListener?.(storageChangeListener);
  storageChangeEvent = null;
  storageChangeListener = null;
  context = 'unknown';
  enabled = false;
  expiresAt = 0;
  initialized = false;
  sequence = 0;
  ring = new DiagnosticRing();
  pending = [];
  loaded = false;
  loadPromise = null;
  stateEpoch += 1;
  externalClearEpoch = -1;
  flushPromise = null;
  lastWrittenUpdatedAt = 0;
  ownWriteTimestamps.clear();
}
