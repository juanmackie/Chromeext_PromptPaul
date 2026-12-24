/** @fileoverview Background-owned model discovery for API and Codex profiles.
 * @module modelDiscovery */
import { CODEX_API_ENDPOINT } from './codexAuth.js';
import { readBoundedResponseText } from './streamSafety.js';
export const OPENAI_MODELS_ENDPOINT = 'https://api.openai.com/v1/models';
export const CODEX_MODELS_ENDPOINT = CODEX_API_ENDPOINT.replace(/\/responses\/?$/, '/models');
const DEFAULT_CLIENT_VERSION = '0.0.0';
const NON_CHAT_MODEL_PATTERN =
  /(?:embedding|moderation|whisper|transcrib|tts|dall[-_]?e|realtime|audio|sora)/i;
function normalizeReasoningLevel(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}
function normalizeReasoningLevels(values) {
  if (!Array.isArray(values)) return [];
  const levels = [];
  const seen = new Set();
  for (const entry of values) {
    const value =
      typeof entry === 'string'
        ? entry
        : entry?.effort || entry?.level || entry?.value || entry?.id;
    const normalized = normalizeReasoningLevel(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    levels.push({
      value: normalized,
      label: String(entry?.display_name || entry?.displayName || entry?.label || normalized),
      description: String(entry?.description || ''),
    });
  }
  return levels;
}
const modelId = (model) => String(model?.id || model?.slug || model?.model || '').trim();
function hasImageModality(value, { inputSideOnly = false } = {}) {
  if (Array.isArray(value)) {
    return value.some(
      (entry) =>
        String(entry || '')
          .trim()
          .toLowerCase() === 'image'
    );
  }
  if (typeof value !== 'string') return false;
  let text = value.trim().toLowerCase();
  if (inputSideOnly && text.includes('->')) text = text.split('->')[0];
  return Boolean(text) && text.split(/[^a-z0-9]+/).includes('image');
}
function detectModelVisionSupport(model) {
  const modalityLists = [
    model?.architecture?.input_modalities,
    model?.architecture?.inputModalities,
    model?.input_modalities,
    model?.inputModalities,
    model?.modalities,
    model?.capabilities?.input_modalities,
    model?.capabilities?.inputModalities,
  ];
  for (const list of modalityLists) {
    if (Array.isArray(list) && list.length > 0) return hasImageModality(list);
  }
  for (const value of [
    model?.architecture?.modality,
    model?.modality,
    model?.capabilities?.modality,
  ]) {
    if (typeof value === 'string' && value.trim())
      return hasImageModality(value, { inputSideOnly: true });
  }
  for (const value of [
    model?.capabilities?.vision,
    model?.capabilities?.image,
    model?.capabilities?.multimodal,
  ]) {
    if (typeof value === 'boolean') return value;
  }
  return null;
}
function normalizeModel(model, provider) {
  const id = modelId(model);
  if (!id) return null;
  if (provider === 'codex') {
    const visibility = String(model?.visibility || '').toLowerCase();
    if (visibility === 'hide' || visibility === 'none') return null;
  } else if (NON_CHAT_MODEL_PATTERN.test(id)) return null;
  return {
    id,
    displayName: String(model?.display_name || model?.displayName || id),
    description: String(model?.description || ''),
    reasoningLevels: normalizeReasoningLevels(
      model?.supported_reasoning_levels || model?.supported_reasoning_efforts
    ),
    defaultReasoningLevel: normalizeReasoningLevel(
      model?.default_reasoning_level || model?.default_reasoning_effort
    ),
    priority: Number.isFinite(Number(model?.priority)) ? Number(model.priority) : 0,
    supportsTools:
      provider === 'codex'
        ? true
        : Array.isArray(model?.supported_parameters)
          ? model.supported_parameters.includes('tools')
          : null,
    supportsVision: detectModelVisionSupport(model),
  };
}
export function normalizeAvailableModels(payload, provider = 'api') {
  const records = Array.isArray(payload)
    ? payload
    : ['data', 'models', 'model_info'].map((key) => payload?.[key]).find(Array.isArray) || [];
  const models = records
    .map((model) => normalizeModel(model, provider))
    .filter(Boolean)
    .slice(0, 200);
  if (provider === 'codex') {
    return models.sort(
      (left, right) => left.priority - right.priority || left.id.localeCompare(right.id)
    );
  }
  return models.sort((left, right) => left.id.localeCompare(right.id));
}
export function deriveModelsEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    if (url.hostname === 'api.openai.com' && url.pathname === '/v1/chat/completions') {
      return OPENAI_MODELS_ENDPOINT;
    }
    if (/\/(chat\/completions|responses)\/?$/.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\/(chat\/completions|responses)\/?$/, '/models');
    } else if (!/\/models\/?$/.test(url.pathname)) {
      const path = url.pathname.replace(/\/+$/, '').split('/');
      path.pop();
      url.pathname = `${path.join('/') || ''}/models`;
    }
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch (_) {
    return '';
  }
}
function createCodexModelHeaders(auth, clientVersion = DEFAULT_CLIENT_VERSION) {
  return {
    Authorization: `Bearer ${auth.accessToken}`,
    'OpenAI-Beta': 'codex-1',
    originator: 'prompt_paul',
    version: String(clientVersion || DEFAULT_CLIENT_VERSION),
    'User-Agent': 'PromptPaul/6.1',
    ...(auth.accountId ? { 'ChatGPT-Account-Id': auth.accountId } : {}),
  };
}
function abortError() {
  const error = new Error('The model discovery request was aborted.');
  error.name = 'AbortError';
  return error;
}
async function readBoundedBody(response, maxBytes, signal) {
  if (signal?.aborted) throw abortError();
  const read = readBoundedResponseText(response, maxBytes);
  if (!signal) return read;
  let onAbort;
  const aborted = new Promise((_resolve, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([read, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
export async function fetchAvailableModels({
  profile,
  auth = null,
  clientVersion = DEFAULT_CLIENT_VERSION,
  fetchImpl = fetch,
  timeoutMs = 15_000,
}) {
  const provider = profile?.provider === 'codex' ? 'codex' : 'api';
  let endpoint =
    provider === 'codex' ? CODEX_MODELS_ENDPOINT : deriveModelsEndpoint(profile?.llmEndpoint);
  if (!endpoint) throw new Error('The configured endpoint does not expose a models route.');
  if (provider === 'codex' && !auth?.accessToken) {
    throw new Error('Connect this Codex profile before loading models.');
  }
  if (provider === 'codex') {
    endpoint = `${endpoint}?client_version=${encodeURIComponent(
      String(clientVersion || DEFAULT_CLIENT_VERSION)
    )}`;
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer =
    controller && Number(timeoutMs) > 0
      ? setTimeout(() => controller.abort(), Math.min(60_000, Number(timeoutMs)))
      : null;
  let raw;
  try {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      headers:
        provider === 'codex'
          ? createCodexModelHeaders(auth, clientVersion)
          : { Authorization: `Bearer ${profile.apiKey}` },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response.ok) throw new Error(`Model discovery failed with HTTP ${response.status}.`);
    raw = await readBoundedBody(response, 2_000_000, controller?.signal || null);
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error('Model discovery timed out.', { cause: error });
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (error) {
    throw new Error('Model discovery returned an unreadable response.', { cause: error });
  }
  const models = normalizeAvailableModels(payload, provider);
  if (provider === 'codex' && !models.length) {
    throw new Error('Codex returned no visible models for this account.');
  }
  return models;
}
