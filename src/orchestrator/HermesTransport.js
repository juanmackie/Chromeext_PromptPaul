/** @fileoverview Hermes Agent API transport with bounded SSE handling. @module HermesTransport */
import { appendBoundedSseBuffer, readBoundedResponseText } from '../utils/streamSafety.js';
import { createTimeoutSignal, redactProviderErrorMessage } from '../utils/runResilience.js';
import { summarizeHermesServerToolResult } from './ToolCompleteEvent.js';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const MAX_EVENT_BYTES = 512 * 1024;
const HERMES_REQUEST_TIMEOUT_MS = 30_000;
const MAX_CLIENT_TOOL_RESULT_BYTES = 512 * 1024;
const HERMES_APPROVAL_CHOICES = Object.freeze(['once', 'session', 'always', 'deny']);
const REQUIRED_CAPABILITIES =
  'run_submission,run_status,run_events_sse,run_stop,run_approval'.split(',');
const CAPABILITY_ADVERTISED_NAMES = { run_approval: ['run_approval', 'run_approval_response'] };
const HERMES_CLIENT_TOOL_FEATURE = 'run_client_tools';
const CLIENT_TOOL_ROUTE = '/v1/runs/{run_id}/tool-result';
const REMOTE_STATUS = new Map([
  ['completed', 'complete'],
  ['failed', 'error'],
  ['cancelled', 'stopped'],
  ['stopped', 'stopped'],
]);
const textEncoder = new TextEncoder();
const defaultFetch = (...args) => globalThis.fetch(...args);
const asString = (v) => (typeof v === 'string' ? v.trim() : '');
export function getMissingHermesCapabilities(capabilities) {
  const features = capabilities?.features;
  if (!features || typeof features !== 'object') return [...REQUIRED_CAPABILITIES];
  return REQUIRED_CAPABILITIES.filter(
    (name) =>
      !(CAPABILITY_ADVERTISED_NAMES[name] || [name]).some(
        (candidate) => features[candidate] === true
      )
  );
}
export function supportsHermesClientTools(capabilities) {
  const f = capabilities?.features;
  const e = capabilities?.endpoints?.run_tool_result;
  return Boolean(
    f &&
    typeof f === 'object' &&
    f[HERMES_CLIENT_TOOL_FEATURE] === true &&
    e &&
    String(e.method || '').toUpperCase() === 'POST' &&
    e.path === CLIENT_TOOL_ROUTE
  );
}
export function extractHermesOutputText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) return output.map(extractHermesOutputText).filter(Boolean).join('');
  if (!output || typeof output !== 'object') return '';
  for (const key of ['text', 'output_text', 'content'])
    if (typeof output[key] === 'string') return output[key];
  for (const key of ['content', 'message', 'output'])
    if (output[key] && typeof output[key] === 'object') return extractHermesOutputText(output[key]);
  return '';
}
export function normalizeHermesEndpoint(value, options = {}) {
  const raw = asString(value);
  if (!raw || raw.length > 2048) throw new Error('Hermes endpoint is required.');
  let url;
  try {
    url = new URL(raw);
  } catch (error) {
    throw new Error('Hermes endpoint must be a valid HTTP(S) URL.', { cause: error });
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Hermes endpoint must use HTTP(S) without URL credentials.');
  if (url.search || url.hash)
    throw new Error('Hermes endpoint must not contain a query string or fragment.');
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) && options.allowRemoteNetwork !== true)
    throw new Error(
      'Hermes uses loopback by default. Remote HTTP(S) endpoints require trust confirmation.'
    );
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}
export function buildHermesUrl(endpoint, route, profileSlug = '') {
  const base = normalizeHermesEndpoint(endpoint, { allowRemoteNetwork: true });
  const path = String(route || '').startsWith('/') ? route : `/${route}`;
  const slug = asString(profileSlug);
  if (slug && !/^[A-Za-z0-9._-]{1,64}$/.test(slug))
    throw new Error('Hermes profile name is invalid.');
  return `${base}${slug ? `/p/${encodeURIComponent(slug)}` : ''}${path}`;
}
export function parseHermesEventData(data) {
  const text = String(data || '').trim();
  if (!text || text === '[DONE]') return null;
  if (textEncoder.encode(text).byteLength > MAX_EVENT_BYTES)
    throw new Error('Hermes event is too large.');
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    throw new Error('Hermes returned invalid event data.', { cause: error });
  }
}
export function mapHermesRemoteRunStatus(status) {
  return REMOTE_STATUS.get(String(status || '').toLowerCase()) || null;
}
export function normalizeHermesEvent(event) {
  const type = asString(event?.type || event?.event || event?.name);
  const p = event?.data && typeof event.data === 'object' ? event.data : event;
  if (!type) return null;
  const id = () => asString(p?.tool_call_id || p?.toolCallId || p?.id);
  const name = (fallback = '') => asString(p?.name || p?.tool_name || fallback);
  const approvalId = () => asString(p?.approval_id || p?.approvalId || p?.id);
  if (type === 'message.delta') {
    const delta = p?.delta ?? p?.content ?? p?.text;
    return typeof delta === 'string' && delta ? { type: 'content', data: delta } : null;
  }
  if (type === 'reasoning.available') {
    const r = p?.reasoning ?? p?.summary ?? p?.content;
    return typeof r === 'string' && r ? { type: 'reasoning', data: r } : null;
  }
  if (type === 'client_tool.request') {
    const raw = p?.arguments ?? p?.args ?? {};
    const args = typeof raw === 'string' ? raw : JSON.stringify(raw);
    return {
      type: 'hermes_client_tool_call',
      toolCall: { id: id(), type: 'function', function: { name: name(), arguments: args || '{}' } },
    };
  }
  if (type === 'tool.started' || type === 'tool.completed') {
    const toolCall = { id: id(), type: 'server_tool', function: { name: name('Hermes tool') } };
    if (type === 'tool.started') return { type: 'tool_start', capability: 'hermes', toolCall };
    return {
      type: 'tool_complete',
      capability: 'hermes',
      toolCall,
      result: summarizeHermesServerToolResult({
        success: p?.success !== false,
        summary: typeof p?.summary === 'string' ? p.summary : '',
      }),
    };
  }
  if (type === 'approval.request') {
    const choices = Array.isArray(p?.choices)
      ? p.choices.filter((c) => HERMES_APPROVAL_CHOICES.includes(c))
      : [];
    return {
      type: 'hermes_approval_required',
      approvalId: approvalId(),
      summary: asString(p?.summary || p?.description || 'Hermes requires approval.'),
      choices: choices.length > 0 ? choices : [...HERMES_APPROVAL_CHOICES],
    };
  }
  if (type === 'approval.responded')
    return {
      type: 'hermes_approval_updated',
      approvalId: approvalId(),
      choice: asString(p?.choice),
    };
  if (!type.startsWith('run.')) return null;
  const localStatus = mapHermesRemoteRunStatus(type.slice(4));
  if (!localStatus) return null;
  const terminal = { type: 'hermes_terminal', status: localStatus };
  if (localStatus === 'complete') {
    if (p?.output !== undefined) terminal.output = p.output;
    if (p?.usage !== undefined) terminal.usage = p.usage;
  } else if (localStatus === 'error') terminal.error = asString(p?.error || p?.message);
  return terminal;
}
export class HermesTransport {
  constructor({
    credentialProvider,
    fetchImpl = defaultFetch,
    sessionStore = null,
    sessionKeyProvider = null,
  } = {}) {
    if (typeof credentialProvider !== 'function')
      throw new Error('Hermes credential provider is required.');
    Object.assign(this, { credentialProvider, fetchImpl, sessionStore, sessionKeyProvider });
  }
  async _headers(profileId, sessionKey = '') {
    const apiKey = asString(await this.credentialProvider(profileId));
    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (sessionKey) headers['X-Hermes-Session-Key'] = sessionKey.slice(0, 256);
    return headers;
  }
  async _request({ profile, route, method = 'GET', body = undefined, signal, sessionKey = '' }) {
    const endpoint = normalizeHermesEndpoint(profile.hermesEndpoint, {
      allowRemoteNetwork: profile.hermesRemoteConfirmed === true,
    });
    return this.fetchImpl(buildHermesUrl(endpoint, route, profile.hermesProfile), {
      method,
      headers: {
        ...(await this._headers(profile.id, sessionKey)),
        Accept: route.endsWith('/events') ? 'text/event-stream' : 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  }
  async _requestWithTimeout(options, timeoutMs = HERMES_REQUEST_TIMEOUT_MS) {
    const requestTimeout = createTimeoutSignal(options.signal, timeoutMs);
    try {
      return await this._request({ ...options, signal: requestTimeout.signal });
    } catch (error) {
      if (requestTimeout.timedOut && !options.signal?.aborted)
        throw Object.assign(new Error('Hermes request timed out.'), { code: 'provider_timeout' });
      throw error;
    } finally {
      requestTimeout.cleanup();
    }
  }
  async _json(profile, route, opts, fallback, timeoutMs = HERMES_REQUEST_TIMEOUT_MS) {
    const req = { profile, route, ...opts };
    const res =
      timeoutMs === null
        ? await this._request(req)
        : await this._requestWithTimeout(req, timeoutMs);
    if (!res.ok) throw await this._safeError(res, fallback);
    return res.json();
  }
  async _readErrorPayload(response) {
    let payload = '';
    try {
      const raw = await readBoundedResponseText(
        typeof response?.clone === 'function' ? response.clone() : response
      );
      try {
        payload = raw ? JSON.parse(raw) : '';
      } catch (_) {
        payload = raw;
      }
    } catch (_) {
      /* ignore */
    }
    if (typeof payload === 'string') return { detail: payload, errorCode: '' };
    if (!payload || typeof payload !== 'object') return { detail: '', errorCode: '' };
    const err = payload.error;
    return {
      detail:
        (typeof err === 'string' ? err : '') ||
        err?.message ||
        err?.detail ||
        payload.message ||
        payload.detail ||
        '',
      errorCode: asString(err?.code || payload.code || payload.error_code),
    };
  }
  async _safeError(response, fallback) {
    const { detail, errorCode } = await this._readErrorPayload(response);
    const safe = redactProviderErrorMessage(detail);
    const error = Object.assign(
      new Error(`${fallback} (HTTP ${response.status})${safe ? `: ${safe}` : '.'}`),
      { status: response.status }
    );
    if (errorCode) error.code = errorCode;
    return error;
  }
  async getCapabilities(profile) {
    return this._json(profile, '/v1/capabilities', {}, 'Hermes capability discovery failed');
  }
  async checkConnection(profile) {
    const res = await this._requestWithTimeout({ profile, route: '/health' });
    if (!res.ok && res.status !== 503)
      throw await this._safeError(res, 'Hermes health check failed');
    let health;
    let healthWarning = null;
    if (res.ok) health = await res.json().catch(() => ({}));
    else {
      const err = await this._safeError(
        res,
        'Hermes health check reported degraded provider health'
      );
      health = { status: 'degraded', httpStatus: res.status };
      healthWarning = { status: err.status, code: err.code || '', message: err.message };
    }
    const capabilities = await this.getCapabilities(profile);
    const missing = getMissingHermesCapabilities(capabilities);
    if (missing.length > 0)
      throw Object.assign(
        new Error(
          `Hermes gateway does not support the required run features: ${missing.join(', ')}.`
        ),
        { code: 'unsupported_gateway' }
      );
    return { health, healthWarning, capabilities };
  }
  async ensureSession(profile) {
    const payload = await this._json(
      profile,
      '/api/sessions',
      { method: 'POST', body: {} },
      'Hermes session creation failed'
    );
    const sid = payload?.session || {};
    const sessionId = asString(
      payload?.id ||
        payload?.session_id ||
        payload?.sessionId ||
        sid.id ||
        sid.session_id ||
        sid.sessionId
    );
    if (!sessionId) throw new Error('Hermes did not return a session ID.');
    return sessionId;
  }
  async getSessionKey(profileId) {
    return typeof this.sessionKeyProvider === 'function'
      ? asString(await this.sessionKeyProvider(profileId))
      : '';
  }
  async getStoredSessionRecord(profileId) {
    const get = this.sessionStore?.get;
    if (typeof get !== 'function') return { sessionId: '', conversationId: '' };
    const stored = await get.call(this.sessionStore, profileId);
    if (typeof stored === 'string') return { sessionId: asString(stored), conversationId: '' };
    return {
      sessionId: asString(stored?.sessionId || stored?.id),
      conversationId: asString(stored?.conversationId),
    };
  }
  async getStoredSession(profileId) {
    return (await this.getStoredSessionRecord(profileId)).sessionId;
  }
  async storeSession(profileId, sessionId, conversationId = '') {
    if (typeof this.sessionStore?.set === 'function' && sessionId)
      await this.sessionStore.set(profileId, {
        sessionId,
        conversationId: asString(conversationId),
      });
  }
  async clearStoredSession(profileId) {
    if (typeof this.sessionStore?.delete === 'function') await this.sessionStore.delete(profileId);
    else if (typeof this.sessionStore?.set === 'function')
      await this.sessionStore.set(profileId, '');
  }
  async endSession(profile, sessionId) {
    const sid = asString(sessionId);
    if (!sid) return false;
    const res = await this._requestWithTimeout({
      profile,
      route: `/api/sessions/${encodeURIComponent(sid)}`,
      method: 'PATCH',
      body: { end_reason: 'new_conversation' },
    });
    if (res.ok) return true;
    let errorCode = '';
    try {
      const raw = await readBoundedResponseText(
        typeof res?.clone === 'function' ? res.clone() : res
      );
      const payload = raw ? JSON.parse(raw) : null;
      errorCode = asString(payload?.error?.code || payload?.code);
    } catch (_) {
      /* ignore */
    }
    if (res.status === 404 && errorCode === 'session_not_found') return false;
    throw await this._safeError(res, 'Hermes session end failed');
  }
  async startRun(
    profile,
    {
      input,
      conversationHistory = [],
      sessionId,
      instructions = '',
      model = '',
      clientTools = [],
      sessionKey = '',
      signal,
    }
  ) {
    const body = {
      input,
      ...(Array.isArray(conversationHistory) && conversationHistory.length > 0
        ? { conversation_history: conversationHistory }
        : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(instructions ? { instructions } : {}),
      ...(model ? { model } : {}),
      ...(Array.isArray(clientTools) && clientTools.length > 0
        ? { client_tools: clientTools }
        : {}),
    };
    const payload = await this._json(
      profile,
      '/v1/runs',
      { method: 'POST', body, sessionKey, signal },
      'Hermes run submission failed'
    );
    const runId = asString(payload?.run_id || payload?.runId || payload?.id);
    if (!runId) throw new Error('Hermes did not return a run ID.');
    return { runId, sessionId: asString(payload?.session_id || payload?.sessionId || sessionId) };
  }
  async getRunStatus(profile, runId, { sessionKey = '', signal } = {}) {
    return this._json(
      profile,
      `/v1/runs/${encodeURIComponent(runId)}`,
      { sessionKey, signal },
      'Hermes run status request failed'
    );
  }
  async streamRun(profile, runId, { sessionKey = '', signal, onEvent }) {
    const res = await this._request({
      profile,
      route: `/v1/runs/${encodeURIComponent(runId)}/events`,
      sessionKey,
      signal,
    });
    if (!res.ok) throw await this._safeError(res, 'Hermes event stream failed');
    if (!res.body?.getReader) throw new Error('Hermes did not return a readable event stream.');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines = [];
    let dataBytes = 0;
    const flush = async () => {
      if (!dataLines.length) return;
      const parsed = parseHermesEventData(dataLines.join('\n'));
      dataLines = [];
      dataBytes = 0;
      if (parsed && typeof onEvent === 'function') await onEvent(parsed);
    };
    const pushData = (line) => {
      const data = line.slice(5).trimStart();
      dataBytes += textEncoder.encode(data).byteLength;
      if (dataBytes > MAX_EVENT_BYTES) throw new Error('Hermes event is too large.');
      dataLines.push(data);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer = appendBoundedSseBuffer(
        buffer,
        decoder.decode(value, { stream: true }),
        MAX_EVENT_BYTES * 2
      );
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (!line) await flush();
        else if (line.startsWith('data:')) pushData(line);
      }
    }
    if (buffer.trim().startsWith('data:')) pushData(buffer.trim());
    await flush();
  }
  async stopRun(profile, runId, { sessionKey = '' } = {}) {
    const timeout = createTimeoutSignal(null, 15_000);
    try {
      const res = await this._request({
        profile,
        route: `/v1/runs/${encodeURIComponent(runId)}/stop`,
        method: 'POST',
        body: {},
        sessionKey,
        signal: timeout.signal,
      });
      if (!res.ok && res.status !== 404)
        throw await this._safeError(res, 'Hermes stop request failed');
      return true;
    } catch (error) {
      if (timeout.timedOut) throw new Error('Hermes stop request timed out.', { cause: error });
      throw error;
    } finally {
      timeout.cleanup();
    }
  }
  async respondToApproval(profile, runId, choice, { sessionKey = '' } = {}) {
    if (!HERMES_APPROVAL_CHOICES.includes(choice))
      throw new Error('Hermes approval choice is invalid.');
    await this._json(
      profile,
      `/v1/runs/${encodeURIComponent(runId)}/approval`,
      { method: 'POST', body: { choice }, sessionKey },
      'Hermes approval response failed',
      15_000
    );
    return true;
  }
  async submitToolResult(profile, runId, toolCallId, result, { sessionKey = '' } = {}) {
    const rid = asString(runId);
    const tid = asString(toolCallId);
    if (!rid || !tid) throw new Error('Hermes client-tool result requires run and tool-call IDs.');
    const body = { tool_call_id: tid, result };
    if (textEncoder.encode(JSON.stringify(body)).byteLength > MAX_CLIENT_TOOL_RESULT_BYTES)
      throw new Error('Hermes client-tool result is too large.');
    return this._json(
      profile,
      `/v1/runs/${encodeURIComponent(rid)}/tool-result`,
      { method: 'POST', body, sessionKey },
      'Hermes client-tool result failed',
      null
    );
  }
}
