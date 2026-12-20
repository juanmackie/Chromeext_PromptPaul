/**
 * @fileoverview Background-owned model discovery for API and Codex profiles.
 * @module modelDiscovery
 */

import { CODEX_API_ENDPOINT } from './codexAuth.js';
import { readBoundedResponseText } from './streamSafety.js';

export const OPENAI_MODELS_ENDPOINT = 'https://api.openai.com/v1/models';
export const CODEX_MODELS_ENDPOINT = CODEX_API_ENDPOINT.replace(/\/responses\/?$/, '/models');
const DEFAULT_CODEX_CLIENT_VERSION = '0.0.0';
const MAX_MODELS = 200;
const MAX_MODELS_RESPONSE_BYTES = 2_000_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
const NON_CHAT_MODEL_PATTERNS = [
  /embedding/i,
  /moderation/i,
  /whisper/i,
  /transcrib/i,
  /tts/i,
  /dall[-_]?e/i,
  /realtime/i,
  /audio/i,
  /sora/i,
];

function normalizeReasoningLevel(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase();
  return normalized || '';
}

function normalizeReasoningLevels(values) {
  if (!Array.isArray(values)) return [];
  return values
    .map((entry) => {
      const value =
        typeof entry === 'string'
          ? entry
          : entry?.effort || entry?.level || entry?.value || entry?.id;
      const normalized = normalizeReasoningLevel(value);
      if (!normalized) return null;
      return {
        value: normalized,
        label: String(entry?.display_name || entry?.displayName || entry?.label || normalized),
        description: String(entry?.description || ''),
      };
    })
    .filter(Boolean)
    .filter(
      (entry, index, values) => values.findIndex((item) => item.value === entry.value) === index
    );
}

function extractModelRecords(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.models)) return payload.models;
  if (Array.isArray(payload?.model_info)) return payload.model_info;
  return [];
}

function modelId(model) {
  return String(model?.id || model?.slug || model?.model || '').trim();
}

function isVisibleCodexModel(model) {
  const visibility = String(model?.visibility || '').toLowerCase();
  return visibility !== 'hide' && visibility !== 'none';
}

function isChatModel(model) {
  const id = modelId(model);
  return id && !NON_CHAT_MODEL_PATTERNS.some((pattern) => pattern.test(id));
}

function normalizeModel(model, provider) {
  const id = modelId(model);
  if (!id || (provider === 'codex' ? !isVisibleCodexModel(model) : !isChatModel(model))) {
    return null;
  }

  const reasoningLevels = normalizeReasoningLevels(
    model?.supported_reasoning_levels || model?.supported_reasoning_efforts
  );
  const defaultReasoningLevel = normalizeReasoningLevel(
    model?.default_reasoning_level || model?.default_reasoning_effort
  );

  return {
    id,
    displayName: String(model?.display_name || model?.displayName || id),
    description: String(model?.description || ''),
    reasoningLevels,
    defaultReasoningLevel,
    priority: Number.isFinite(Number(model?.priority)) ? Number(model.priority) : 0,
    supportsTools:
      provider === 'codex'
        ? true
        : Array.isArray(model?.supported_parameters)
          ? model.supported_parameters.includes('tools')
          : null,
    // Endpoint-advertised modality is the source of truth for vision support.
    // null means the endpoint did not declare it; callers may fall back to a
    // name heuristic for compatibility with endpoints that omit modality.
    supportsVision: detectModelVisionSupport(model, provider),
  };
}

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
  if (!text) return false;
  // "text+image->text" encodes input and output; keep only the input side when
  // the caller passes a combined modality string.
  if (inputSideOnly && text.includes('->')) text = text.split('->')[0];
  return text
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .includes('image');
}

function detectModelVisionSupport(model, provider) {
  // Only report what the endpoint declares. A missing declaration returns null
  // so callers can fall back to a name heuristic for endpoints that omit
  // modality metadata (common on OpenAI-compatible /models responses).
  void provider;
  const architecture =
    model?.architecture && typeof model.architecture === 'object' ? model.architecture : null;
  const capabilities =
    model?.capabilities && typeof model.capabilities === 'object' ? model.capabilities : null;

  const modalityLists = [
    architecture?.input_modalities,
    architecture?.inputModalities,
    model?.input_modalities,
    model?.inputModalities,
    model?.modalities,
    capabilities?.input_modalities,
    capabilities?.inputModalities,
  ];
  for (const list of modalityLists) {
    if (Array.isArray(list) && list.length > 0) return hasImageModality(list);
  }

  const modalityStrings = [architecture?.modality, model?.modality, capabilities?.modality];
  for (const value of modalityStrings) {
    if (typeof value === 'string' && value.trim()) {
      return hasImageModality(value, { inputSideOnly: true });
    }
  }

  for (const value of [capabilities?.vision, capabilities?.image, capabilities?.multimodal]) {
    if (typeof value === 'boolean') return value;
  }

  return null;
}

/**
 * Normalize a provider model response into the small shape used by Options.
 * @param {object|Array} payload - Provider response body.
 * @param {'api'|'codex'} provider - Profile provider.
 * @returns {Array<object>}
 */
export function normalizeAvailableModels(payload, provider = 'api') {
  const models = extractModelRecords(payload)
    .map((model) => normalizeModel(model, provider))
    .filter(Boolean)
    .slice(0, MAX_MODELS);

  if (provider === 'codex') {
    return models.sort(
      (left, right) => left.priority - right.priority || left.id.localeCompare(right.id)
    );
  }
  return models.sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Resolve the OpenAI-compatible models endpoint for an API profile.
 * @param {string} endpoint - Configured chat or responses endpoint.
 * @returns {string}
 */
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

function createCodexModelHeaders(auth, clientVersion = DEFAULT_CODEX_CLIENT_VERSION) {
  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    'OpenAI-Beta': 'codex-1',
    originator: 'prompt_paul',
    version: String(clientVersion || DEFAULT_CODEX_CLIENT_VERSION),
    'User-Agent': 'PromptPaul/6.1',
  };
  if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;
  return headers;
}

/**
 * Read a bounded response body while the discovery timeout can still abort it.
 * A stalled body settles on abort instead of outliving the request timer, and
 * the stream is cancelled when the signal fires.
 * @param {object} response
 * @param {number} maxBytes
 * @param {AbortSignal|null} signal
 * @returns {Promise<string>}
 */
async function readBoundedBody(response, maxBytes, signal) {
  const abortError = () => {
    const error = new Error('The model discovery request was aborted.');
    error.name = 'AbortError';
    return error;
  };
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

/**
 * Fetch and normalize the models visible to a profile.
 * @param {object} params - Discovery options.
 * @param {object} params.profile - Stored profile record.
 * @param {object|null} [params.auth] - Valid Codex auth record.
 * @param {Function} [params.fetchImpl=fetch] - Fetch implementation.
 * @param {number} [params.timeoutMs] - Bounded request timeout in ms (0 disables).
 * @returns {Promise<Array<object>>}
 */
export async function fetchAvailableModels({
  profile,
  auth = null,
  clientVersion = DEFAULT_CODEX_CLIENT_VERSION,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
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
      String(clientVersion || DEFAULT_CODEX_CLIENT_VERSION)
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
    if (!response.ok) {
      throw new Error(`Model discovery failed with HTTP ${response.status}.`);
    }
    raw = await readBoundedBody(response, MAX_MODELS_RESPONSE_BYTES, controller?.signal || null);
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
