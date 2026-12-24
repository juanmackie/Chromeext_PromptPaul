/** @fileoverview Opt-in development diagnostics for extension troubleshooting. Records are session-scoped, bounded, and redacted before storage or console output.
 * @module devDiagnostics */
export const DEV_DIAGNOSTICS_CONFIG_KEY = 'promptPaulDevDiagnosticsConfigV1';
const CONFIG_KEY = DEV_DIAGNOSTICS_CONFIG_KEY;
export const DEV_DIAGNOSTICS_STORAGE_KEY = 'promptPaulDevDiagnosticsV1';
const STORAGE_KEY = DEV_DIAGNOSTICS_STORAGE_KEY;
const MAX_ENTRY_CHARS = 96 * 1024;
const MAX_TOTAL_CHARS = 2 * 1024 * 1024;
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
let writeQueue = Promise.resolve();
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
    chrome.storage.onChanged?.addListener((changes, areaName) => {
      if (areaName !== 'session' || !changes[CONFIG_KEY]) return;
      applyConfig(changes[CONFIG_KEY].newValue);
    });
  } catch (_) {
    enabled = false;
  }
  return enabled;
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
async function appendEntry(entry) {
  const storage = sessionStorage();
  const boundedEntry = boundEntry(entry);
  if (!storage) return;
  writeQueue = writeQueue
    .catch(() => {})
    .then(async () => {
      const result = await storage.get(STORAGE_KEY);
      const entries = Array.isArray(result?.[STORAGE_KEY]?.entries)
        ? result[STORAGE_KEY].entries
        : [];
      entries.push(boundedEntry);
      while (entries.length > 2_000) entries.shift();
      while (JSON.stringify(entries).length > MAX_TOTAL_CHARS && entries.length > 1)
        entries.shift();
      await storage.set({
        [STORAGE_KEY]: { schemaVersion: 1, updatedAt: Date.now(), entries },
      });
    });
  await writeQueue;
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
  const result = await storage.get(STORAGE_KEY);
  return result?.[STORAGE_KEY] || { schemaVersion: 1, entries: [] };
}
export async function clearDevDiagnostics() {
  const storage = sessionStorage();
  enabled = false;
  expiresAt = 0;
  if (!storage) return false;
  await storage.remove([STORAGE_KEY, CONFIG_KEY]);
  return true;
}
