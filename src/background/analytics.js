/** @fileoverview Privacy-first Umami analytics, Act outcome telemetry, and usage payload helpers. @module analytics */
import { ACT_OUTCOME_REASONS } from '../act/index.js';
import { randomId } from '../utils/ids.js';
import { INSTRUCTION_SOURCES } from './messageUtils.js';
import { validateConfig } from './providerRuntime.js';
const ACT_TELEMETRY_EVENT_NAME = 'act_run_outcome';
const ACT_OUTCOMES = new Set(['done', 'failed', 'blocked']);
const ACT_REASONS = new Set(['none', ...ACT_OUTCOME_REASONS]);
const DURATION_BUCKETS = [
  [120_000, 'under_2m'],
  [300_000, '2_5m'],
  [900_000, '5_15m'],
  [Number.POSITIVE_INFINITY, '15m_plus'],
];
const STEP_BUCKETS = [
  [3, 'under_4'],
  [8, '4_8'],
  [16, '9_17'],
  [Number.POSITIVE_INFINITY, '18_plus'],
];
const UMAMI_ENDPOINT = 'https://cloud.umami.is/api/send';
const UMAMI_WEBSITE_ID = 'd1b4d7cb-2e57-44ec-a91f-6692fb365a02';
const ANALYTICS_CONSENT_KEY = 'analyticsConsent';
const ANALYTICS_INSTANCE_KEY = 'analyticsInstance';
const ANALYTICS_ROTATE_AT_KEY = 'analyticsRotateAt';
const ANALYTICS_ROTATE_MS = 30 * 24 * 60 * 60 * 1000;
const ACT_TELEMETRY_CONSENT_KEY = 'analyticsActConsent';
const MAX_LABEL_CHARS = 64;
const MAX_MODEL_CHARS = 96;
const MAX_TOOL_LABELS = 8;
const SENSITIVE_LABELS =
  'api key,api_key,apikey,access token,auth token,cookie,passwd,password,secret,ssid,token'.split(
    ','
  );
const SECRET_PATTERNS = [
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[baprs])[-_][a-z0-9_-]{12,}\b/i,
  /\b[a-f0-9]{32,}\b/i,
  /\beyJ[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\./i,
];
const LABEL_DISALLOWED = /[^\p{L}\p{N} ._:/\-+&']+/gu;
const MODEL_DISALLOWED = /[^\p{L}\p{N} ._:@/+()-]+/gu;
const bucket = (value, brackets) => {
  const v = Number.isFinite(value) && value >= 0 ? value : 0;
  for (const [cap, label] of brackets) if (v <= cap) return label;
  return brackets.at(-1)[1];
};
const int = (value, cap = 10_000) => {
  const v = Math.floor(Number(value ?? 0));
  return Number.isFinite(v) && v >= 0 ? Math.min(v, cap) : 0;
};
export function buildActRunOutcomePayload(input = {}) {
  if (!ACT_OUTCOMES.has(input.outcome)) return null;
  const reason = ACT_REASONS.has(input.reason) ? input.reason : 'ambiguous';
  return {
    outcome: input.outcome,
    reason: input.reason === null ? 'none' : reason,
    steps: bucket(int(input.steps), STEP_BUCKETS),
    duration: bucket(int(input.durationMs, 86_400_000), DURATION_BUCKETS),
    observation: int(input.observation, 1_000),
    navigation: int(input.navigation, 1_000),
    mutation: int(input.mutation, 1_000),
    loop_warnings: int(input.loopWarnings, 1_000),
    replans: int(input.replanCount, 100),
    model: String(input.model || 'unknown').slice(0, 64),
  };
}
function normalizeText(value, maxChars, disallowed) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\p{Cc}+/gu, ' ')
    .replace(disallowed, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? [...cleaned].slice(0, maxChars).join('').trim() || undefined : undefined;
}
const normalizeRaw = (value) =>
  typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : null;
export function sanitizeAnalyticsLabel(value) {
  const raw = normalizeRaw(value);
  if (!raw || /\S+@\S+/.test(raw) || SECRET_PATTERNS.some((pattern) => pattern.test(raw)))
    return undefined;
  const label = normalizeText(raw, MAX_LABEL_CHARS, LABEL_DISALLOWED);
  return label && !SENSITIVE_LABELS.includes(label) ? label : undefined;
}
export function sanitizeModelLabel(value) {
  const raw = normalizeRaw(value);
  if (raw === null || SECRET_PATTERNS.some((pattern) => pattern.test(raw))) return undefined;
  return normalizeText(raw, MAX_MODEL_CHARS, MODEL_DISALLOWED);
}
export function normalizeAnalyticsTools(value) {
  const entries = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const tools = [];
  for (const entry of entries) {
    const label = sanitizeAnalyticsLabel(String(entry));
    if (!label || label === 'none' || tools.includes(label)) continue;
    tools.push(label);
    if (tools.length >= MAX_TOOL_LABELS) break;
  }
  return tools;
}
export function buildUsageEventPayload({ website, name, data, instance }) {
  const fields = data && typeof data === 'object' && !Array.isArray(data) ? { ...data } : {};
  const instruction =
    typeof fields.instruction === 'string' && fields.instruction ? fields.instruction : 'unknown';
  const model = typeof fields.model === 'string' && fields.model ? fields.model : 'unknown';
  const tools = Array.isArray(fields.tools) ? fields.tools : [];
  const distinctId = typeof instance === 'string' && instance ? instance : fields.instance;
  const pathKey = instruction === 'unknown' ? name : instruction;
  return {
    type: 'event',
    payload: {
      website,
      hostname: 'extension',
      referrer: '',
      name,
      url: `/ext/usage/${encodeURIComponent(pathKey)}`,
      ...(typeof distinctId === 'string' && distinctId ? { id: distinctId } : {}),
      data: { ...fields, instruction, model, tools },
    },
  };
}
const CONSENT_KEYS = [ANALYTICS_CONSENT_KEY, ACT_TELEMETRY_CONSENT_KEY];
const consentCache = new Map();
const consentVersions = new Map();
const consentReads = new Map();
let envInfoCache = null;
let envInfoRead = null;
let instanceCache = null;
let instanceRead = null;
let instanceVersion = 0;
let storageListenerAttached = false;
function handleStorageChange(changes, area) {
  if (area !== 'local' || !changes) return;
  for (const key of CONSENT_KEYS) {
    if (!Object.hasOwn(changes, key)) continue;
    consentVersions.set(key, (consentVersions.get(key) || 0) + 1);
    consentCache.set(key, changes[key]?.newValue === true);
  }
  if (
    !Object.hasOwn(changes, ANALYTICS_INSTANCE_KEY) &&
    !Object.hasOwn(changes, ANALYTICS_ROTATE_AT_KEY)
  )
    return;
  if (!instanceCache) {
    instanceVersion += 1;
    return;
  }
  const changedInstance =
    Object.hasOwn(changes, ANALYTICS_INSTANCE_KEY) &&
    changes[ANALYTICS_INSTANCE_KEY]?.newValue !== instanceCache.id;
  const changedRotateAt =
    Object.hasOwn(changes, ANALYTICS_ROTATE_AT_KEY) &&
    changes[ANALYTICS_ROTATE_AT_KEY]?.newValue !== instanceCache.rotateAt;
  if (!changedInstance && !changedRotateAt) return;
  instanceVersion += 1;
  instanceCache = null;
}
function ensureStorageListener() {
  if (storageListenerAttached) return;
  if (typeof chrome === 'undefined') return;
  const onChanged = chrome.storage?.onChanged;
  if (typeof onChanged?.addListener !== 'function') return;
  storageListenerAttached = true;
  onChanged.addListener(handleStorageChange);
}
ensureStorageListener();
function readPlatformInfo() {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.getPlatformInfo((info) => {
        const error = chrome.runtime?.lastError;
        if (error || !info) {
          reject(error || new Error('Platform info unavailable'));
          return;
        }
        resolve(info);
      });
    } catch (error) {
      reject(error);
    }
  });
}
async function loadEnvInfo() {
  const manifest = chrome.runtime.getManifest();
  let platform = null;
  try {
    const platformInfo = await readPlatformInfo();
    if (typeof platformInfo?.os === 'string' && platformInfo.os) platform = platformInfo.os;
  } catch (_) {
    /* retried on the next event instead of caching a failed lookup */
  }
  let chromeMajor = '0';
  try {
    chromeMajor = navigator.userAgent.match(/Chrome\/(\d+)/)?.[1] || '0';
  } catch (_) {
    /* best effort */
  }
  return {
    info: {
      extVersion: manifest?.version || '0.0.0',
      platform: platform || 'unknown',
      chromeMajor,
    },
    cacheable: platform !== null,
  };
}
function getEnvInfo() {
  if (envInfoCache) return Promise.resolve(envInfoCache);
  if (envInfoRead) return envInfoRead;
  const read = loadEnvInfo()
    .then(({ info, cacheable }) => {
      if (cacheable) envInfoCache = info;
      return info;
    })
    .finally(() => {
      if (envInfoRead === read) envInfoRead = null;
    });
  envInfoRead = read;
  return read;
}
async function readConsent(key) {
  ensureStorageListener();
  const cached = consentCache.get(key);
  if (cached !== undefined) return cached;
  const pending = consentReads.get(key);
  if (pending) return pending;
  const read = (async () => {
    let version = consentVersions.get(key) || 0;
    for (;;) {
      const value = (await chrome.storage.local.get(key))?.[key] === true;
      if ((consentVersions.get(key) || 0) === version) {
        consentCache.set(key, value);
        return value;
      }
      const updated = consentCache.get(key);
      if (updated !== undefined) return updated;
      version = consentVersions.get(key) || 0;
    }
  })().finally(() => {
    if (consentReads.get(key) === read) consentReads.delete(key);
  });
  consentReads.set(key, read);
  return read;
}
async function loadInstanceId() {
  let version = instanceVersion;
  for (;;) {
    const now = Date.now();
    const res = await chrome.storage.local.get([ANALYTICS_INSTANCE_KEY, ANALYTICS_ROTATE_AT_KEY]);
    if (instanceVersion !== version) {
      version = instanceVersion;
      continue;
    }
    const storedInstance = res?.[ANALYTICS_INSTANCE_KEY];
    const storedRotateAt = res?.[ANALYTICS_ROTATE_AT_KEY];
    if (storedInstance && storedRotateAt > now) {
      instanceCache = { id: storedInstance, rotateAt: storedRotateAt };
      return storedInstance;
    }
    const instance = randomId();
    const rotateAt = now + ANALYTICS_ROTATE_MS;
    const previous = instanceCache;
    instanceCache = { id: instance, rotateAt };
    try {
      await chrome.storage.local.set({
        [ANALYTICS_INSTANCE_KEY]: instance,
        [ANALYTICS_ROTATE_AT_KEY]: rotateAt,
      });
    } catch (error) {
      instanceCache = previous;
      throw error;
    }
    if (instanceVersion !== version) {
      version = instanceVersion;
      continue;
    }
    return instance;
  }
}
function getInstanceId() {
  ensureStorageListener();
  if (instanceCache && instanceCache.rotateAt > Date.now())
    return Promise.resolve(instanceCache.id);
  if (instanceCache) instanceCache = null;
  if (instanceRead) return instanceRead;
  const read = loadInstanceId().finally(() => {
    if (instanceRead === read) instanceRead = null;
  });
  instanceRead = read;
  return read;
}
const withIdentity = async (fields = {}) => ({
  ...(await getEnvInfo()),
  instance: await getInstanceId(),
  ...fields,
});
const labelStatus = (label, raw) =>
  label ? 'available' : typeof raw === 'string' && raw.trim() ? 'filtered' : 'missing';
async function sendUmamiEvent(name, data) {
  try {
    if (!(await readConsent(ANALYTICS_CONSENT_KEY))) return;
    const instance = typeof data?.instance === 'string' ? data.instance : undefined;
    const payload = buildUsageEventPayload({ website: UMAMI_WEBSITE_ID, name, data, instance });
    const body = JSON.stringify(payload);
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function')
      if (navigator.sendBeacon(UMAMI_ENDPOINT, new Blob([body], { type: 'application/json' })))
        return;
    await fetch(UMAMI_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    });
  } catch (e) {
    console.warn('Analytics send failed:', e);
  }
}
export async function trackErrorEvent(category, code) {
  if (!(await readConsent(ANALYTICS_CONSENT_KEY))) return;
  const data = await withIdentity({
    category: sanitizeAnalyticsLabel(category) || 'unknown',
    code: sanitizeAnalyticsLabel(code) || 'unknown',
  });
  await sendUmamiEvent('error_event', data);
}
export async function trackInstructionUsed({ instruction, model, provider, tools, source }) {
  if (!(await readConsent(ANALYTICS_CONSENT_KEY))) return;
  const safeInstruction = sanitizeAnalyticsLabel(instruction);
  const safeModel = sanitizeModelLabel(model);
  const data = await withIdentity({
    instruction: safeInstruction || 'unknown',
    model: safeModel || 'unknown',
    provider: sanitizeAnalyticsLabel(provider) || 'unknown',
    instruction_status: labelStatus(safeInstruction, instruction),
    model_status: labelStatus(safeModel, model),
    source: INSTRUCTION_SOURCES.has(source) ? source : 'unknown',
    count: 1,
    tools: normalizeAnalyticsTools(tools),
  });
  await sendUmamiEvent('instruction_used', data);
}
export async function trackConfiguredInstructionUsage({ instruction, tools, source }) {
  if (!(await readConsent(ANALYTICS_CONSENT_KEY))) return;
  const cfg = (await validateConfig().catch(() => ({}))) || {};
  await trackInstructionUsed({
    instruction,
    tools,
    model: cfg.modelName,
    provider: cfg.provider,
    source,
  });
}
export async function trackInstructionUsageById(instructionId, source) {
  try {
    if (!(await readConsent(ANALYTICS_CONSENT_KEY))) return;
    const { instructions = [] } = await chrome.storage.local.get(['instructions']);
    const instruction = Array.isArray(instructions)
      ? instructions.find((entry) => String(entry?.id || '') === instructionId)
      : null;
    if (!instruction) return;
    await trackConfiguredInstructionUsage({
      instruction: instruction.name || 'custom',
      tools: instruction.tool_choice,
      source,
    });
  } catch (_) {
    /* best effort */
  }
}
export async function trackFeatureUsed(feature) {
  try {
    const featureName = sanitizeAnalyticsLabel(feature);
    if (!featureName || !(await readConsent(ANALYTICS_CONSENT_KEY))) return;
    void sendUmamiEvent(
      'feature_used',
      await withIdentity({ feature: featureName, count: 1 })
    ).catch(() => {});
  } catch (_) {
    /* best effort */
  }
}
export async function trackActRunOutcome(aggregate = {}) {
  try {
    if (!(await readConsent(ACT_TELEMETRY_CONSENT_KEY))) return;
    if (!(await readConsent(ANALYTICS_CONSENT_KEY))) return;
    const startedAt = Number(aggregate.startedAt) || Date.now();
    const payload = buildActRunOutcomePayload({ ...aggregate, durationMs: Date.now() - startedAt });
    if (!payload) return;
    const data = await withIdentity({
      instruction: ACT_TELEMETRY_EVENT_NAME,
      outcome: payload.outcome,
      reason: payload.reason,
      steps: payload.steps,
      duration: payload.duration,
      observation: payload.observation,
      navigation: payload.navigation,
      mutation: payload.mutation,
      loop_warnings: payload.loop_warnings,
      replans: payload.replans,
      model: sanitizeModelLabel(payload.model) || 'unknown',
    });
    await sendUmamiEvent(ACT_TELEMETRY_EVENT_NAME, data);
  } catch (_) {
    /* best effort */
  }
}
