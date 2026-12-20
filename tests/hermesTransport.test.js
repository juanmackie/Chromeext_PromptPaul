/**
 * @fileoverview Hermes gateway transport, credentials, and context preparation.
 * @module hermesTransport.test
 */

import { describe, expect, it } from 'vitest';
import {
  buildHermesUrl,
  extractHermesOutputText,
  getMissingHermesCapabilities,
  HermesTransport,
  mapHermesRemoteRunStatus,
  normalizeHermesEndpoint,
  normalizeHermesEvent,
  parseHermesEventData,
  supportsHermesClientTools,
} from '../src/orchestrator/HermesTransport.js';
import {
  HERMES_API_KEYS_KEY,
  HERMES_SESSIONS_KEY,
  HERMES_SESSION_KEYS_KEY,
  removeProfileHermesState,
  validateHermesKey,
} from '../src/utils/hermesKeys.js';
import { buildHermesTurn, resolveHistoryBudget } from '../src/utils/hermesContext.js';

const localProfile = { id: 'p1', hermesEndpoint: 'http://127.0.0.1:8642' };
const requiredFeatures = {
  run_submission: true,
  run_status: true,
  run_events_sse: true,
  run_stop: true,
  run_approval: true,
};

describe('Hermes endpoint trust', () => {
  it('accepts loopback and confirmed remote gateways, rejecting untrusted hosts and credentials', () => {
    expect(normalizeHermesEndpoint('http://127.0.0.1:8642/')).toBe('http://127.0.0.1:8642');
    expect(buildHermesUrl('http://127.0.0.1:8642', '/v1/runs', 'work')).toBe(
      'http://127.0.0.1:8642/p/work/v1/runs'
    );
    expect(() => normalizeHermesEndpoint('http://example.test')).toThrow(/trust confirmation/i);
    expect(() => normalizeHermesEndpoint('https://user:pass@example.test')).toThrow(/credentials/i);
    expect(normalizeHermesEndpoint('https://example.test', { allowRemoteNetwork: true })).toBe(
      'https://example.test'
    );
    expect(
      normalizeHermesEndpoint('http://100.126.237.111:30433', { allowRemoteNetwork: true })
    ).toBe('http://100.126.237.111:30433');
  });
});

describe('Hermes capability contract', () => {
  it('detects missing run features and the documented client-tool contract', () => {
    expect(getMissingHermesCapabilities({ features: requiredFeatures })).toEqual([]);
    expect(
      getMissingHermesCapabilities({
        features: { ...requiredFeatures, run_approval: undefined, run_approval_response: true },
      })
    ).toEqual([]);
    expect(getMissingHermesCapabilities({ features: { run_submission: true } })).toContain(
      'run_events_sse'
    );
    expect(getMissingHermesCapabilities({})).toHaveLength(5);

    const capabilities = {
      features: { run_client_tools: true },
      endpoints: {
        run_tool_result: { method: 'POST', path: '/v1/runs/{run_id}/tool-result' },
      },
    };
    expect(supportsHermesClientTools(capabilities)).toBe(true);
    expect(
      supportsHermesClientTools({
        ...capabilities,
        endpoints: { run_tool_result: { method: 'POST', path: '/wrong' } },
      })
    ).toBe(false);
  });
});

describe('Hermes event normalization', () => {
  it('maps documented events and rejects invalid event data', () => {
    expect(normalizeHermesEvent({ type: 'message.delta', delta: 'Hello' })).toEqual({
      type: 'content',
      data: 'Hello',
    });
    expect(
      normalizeHermesEvent({
        type: 'client_tool.request',
        tool_call_id: 'call-1',
        name: 'page_get_state',
        arguments: {},
      })
    ).toEqual({
      type: 'hermes_client_tool_call',
      toolCall: {
        id: 'call-1',
        type: 'function',
        function: { name: 'page_get_state', arguments: '{}' },
      },
    });
    expect(
      normalizeHermesEvent({ type: 'approval.request', approval_id: 'a1', summary: 'Run' })
    ).toMatchObject({
      type: 'hermes_approval_required',
      choices: ['once', 'session', 'always', 'deny'],
    });
    expect(normalizeHermesEvent({ type: 'run.cancelled' })).toEqual({
      type: 'hermes_terminal',
      status: 'stopped',
    });
    // SSE and poll paths share one remote-status map: `stopped` is terminal
    // on both (previously the SSE path ignored run.stopped entirely).
    expect(normalizeHermesEvent({ type: 'run.stopped' })).toEqual({
      type: 'hermes_terminal',
      status: 'stopped',
    });
    expect(normalizeHermesEvent({ type: 'run.running' })).toBeNull();
    expect(mapHermesRemoteRunStatus('completed')).toBe('complete');
    expect(mapHermesRemoteRunStatus('FAILED')).toBe('error');
    expect(mapHermesRemoteRunStatus('cancelled')).toBe('stopped');
    expect(mapHermesRemoteRunStatus('stopped')).toBe('stopped');
    expect(mapHermesRemoteRunStatus('running')).toBeNull();
    expect(
      normalizeHermesEvent({ type: 'run.completed', output: 'Done.', usage: { input_tokens: 4 } })
    ).toMatchObject({ status: 'complete', output: 'Done.' });

    expect(parseHermesEventData('{"type":"run.completed"}')).toEqual({ type: 'run.completed' });
    expect(parseHermesEventData('[DONE]')).toBeNull();
    expect(() => parseHermesEventData('{')).toThrow(/invalid/i);
  });

  it('extracts text from recovered Hermes output shapes', () => {
    expect(extractHermesOutputText('Done')).toBe('Done');
    expect(
      extractHermesOutputText([
        { type: 'function_call', name: 'terminal' },
        { type: 'message', content: [{ type: 'output_text', text: 'Done.' }] },
      ])
    ).toBe('Done.');
    expect(extractHermesOutputText({ message: { content: 'Recovered.' } })).toBe('Recovered.');
  });
});

describe('HermesTransport request contracts', () => {
  it('submits a run and consumes bounded SSE events without exposing the key', async () => {
    const calls = [];
    const encoder = new TextEncoder();
    const response = (payload, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    });
    const streamResponse = {
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"type":"message.delta","delta":"Hi"}\n\n'));
          controller.enqueue(encoder.encode('data: {"type":"run.completed"}\n\n'));
          controller.close();
        },
      }),
      text: async () => '',
    };
    const transport = new HermesTransport({
      credentialProvider: async () => 'secret-key',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        if (url.endsWith('/api/sessions')) {
          return response({ object: 'hermes.session', session: { id: 'session-1' } }, 201);
        }
        if (url.endsWith('/v1/runs'))
          return response({ run_id: 'run-1', session_id: 'session-1' }, 202);
        if (url.endsWith('/events')) return streamResponse;
        return response({});
      },
    });
    const profile = { id: 'p1', hermesEndpoint: 'http://127.0.0.1:8642', hermesProfile: '' };

    const session = await transport.ensureSession(profile);
    const run = await transport.startRun(profile, {
      input: 'Hello',
      conversationHistory: [{ role: 'user', content: 'Earlier context' }],
      sessionId: session,
      sessionKey: 'memory-key',
    });
    const events = [];
    await transport.streamRun(profile, run.runId, {
      sessionKey: 'memory-key',
      onEvent: (event) => events.push(event),
    });

    expect(session).toBe('session-1');
    expect(run.runId).toBe('run-1');
    const runRequest = calls.find(({ url }) => url.endsWith('/v1/runs'));
    expect(JSON.parse(runRequest.init.body).conversation_history).toEqual([
      { role: 'user', content: 'Earlier context' },
    ]);
    expect(events.map((event) => event.type)).toEqual(['message.delta', 'run.completed']);
    expect(
      calls.every(
        ({ url, init }) =>
          !url.includes('secret-key') && !String(init.body || '').includes('secret-key')
      )
    ).toBe(true);
    expect(calls[0].init.headers.Authorization).toBe('Bearer secret-key');
    expect(calls[0].init.headers['X-Hermes-Session-Key']).toBeUndefined();
  });

  it('submits a bounded client-tool result scoped by the memory session key', async () => {
    let request;
    const transport = new HermesTransport({
      credentialProvider: async () => 'secret-key',
      fetchImpl: async (url, init) => {
        request = { url, init };
        return { ok: true, status: 200, json: async () => ({ accepted: true }) };
      },
    });

    await expect(
      transport.submitToolResult(
        localProfile,
        'run-1',
        'call-1',
        { success: true, result: { snapshot: 'bounded' } },
        { sessionKey: 'memory-key' }
      )
    ).resolves.toEqual({ accepted: true });
    expect(request.url).toBe('http://127.0.0.1:8642/v1/runs/run-1/tool-result');
    expect(JSON.parse(request.init.body)).toEqual({
      tool_call_id: 'call-1',
      result: { success: true, result: { snapshot: 'bounded' } },
    });
    expect(request.init.headers.Authorization).toBe('Bearer secret-key');
    expect(request.init.headers['X-Hermes-Session-Key']).toBe('memory-key');
  });

  it('includes a bounded gateway error detail without exposing credentials', async () => {
    const transport = new HermesTransport({
      credentialProvider: async () => 'secret-key',
      fetchImpl: async () => ({
        ok: false,
        status: 403,
        json: async () => ({ error: { message: 'Invalid API key: secret-key' } }),
      }),
    });

    await expect(transport.ensureSession(localProfile)).rejects.toThrow(
      'Hermes session creation failed (HTTP 403): Invalid API key: [redacted]'
    );
  });

  it('requires advertised run support but tolerates degraded provider health', async () => {
    const unsupported = new HermesTransport({
      credentialProvider: async () => '',
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        json: async () => (url.endsWith('/health') ? { status: 'ok' } : { features: {} }),
      }),
    });
    await expect(unsupported.checkConnection(localProfile)).rejects.toMatchObject({
      code: 'unsupported_gateway',
    });

    const degraded = new HermesTransport({
      credentialProvider: async () => '',
      fetchImpl: async (url) => {
        if (url.endsWith('/health')) {
          return {
            ok: false,
            status: 503,
            json: async () => ({ error: { message: "Auth provider 'nous' unreachable" } }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ features: requiredFeatures }) };
      },
    });
    await expect(degraded.checkConnection(localProfile)).resolves.toMatchObject({
      healthWarning: {
        status: 503,
        message: expect.stringContaining("Auth provider 'nous' unreachable"),
      },
    });

    const rejected = new HermesTransport({
      credentialProvider: async () => '',
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        json: async () => ({ error: { message: 'Invalid API key' } }),
      }),
    });
    await expect(rejected.checkConnection(localProfile)).rejects.toMatchObject({ status: 401 });
  });

  it('ends a session and clears only the session pointer, preserving the memory key', async () => {
    let request;
    const transport = new HermesTransport({
      credentialProvider: async () => 'secret-key',
      sessionKeyProvider: async () => 'prompt-paul-memory-key',
      sessionStore: {
        get: async () => 'session/1',
        delete: async () => {},
      },
      fetchImpl: async (url, init) => {
        request = { url, init };
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });

    await expect(transport.endSession(localProfile, 'session/1')).resolves.toBe(true);
    expect(request.url).toBe('http://127.0.0.1:8642/api/sessions/session%2F1');
    expect(request.init.method).toBe('PATCH');
    expect(JSON.parse(request.init.body)).toEqual({ end_reason: 'new_conversation' });
    expect(request.init.headers.Authorization).toBe('Bearer secret-key');

    const clearCalls = [];
    const clearing = new HermesTransport({
      credentialProvider: async () => '',
      sessionKeyProvider: async () => 'prompt-paul-memory-key',
      sessionStore: {
        get: async () => 'session-1',
        delete: async () => clearCalls.push('deleted'),
      },
    });
    await clearing.clearStoredSession('p1');
    expect(clearCalls).toEqual(['deleted']);
    await expect(clearing.getSessionKey('p1')).resolves.toBe('prompt-paul-memory-key');
  });

  it('only treats the documented missing-session error as already ended', async () => {
    const missingSession = new HermesTransport({
      credentialProvider: async () => '',
      fetchImpl: async () => ({
        ok: false,
        status: 404,
        json: async () => ({ error: { code: 'session_not_found' } }),
      }),
    });
    await expect(missingSession.endSession(localProfile, 'session-1')).resolves.toBe(false);

    const otherNotFound = new HermesTransport({
      credentialProvider: async () => '',
      fetchImpl: async () => ({
        ok: false,
        status: 404,
        json: async () => ({ error: { code: 'route_not_found' } }),
      }),
    });
    await expect(otherNotFound.endSession(localProfile, 'session-1')).rejects.toMatchObject({
      status: 404,
    });
  });

  it('normalizes legacy sessions, polls run status, and sends only the supported approval choice', async () => {
    let stored = 'legacy-session';
    const requests = [];
    const transport = new HermesTransport({
      credentialProvider: async () => 'secret-key',
      sessionStore: {
        get: async () => stored,
        set: async (_profileId, value) => {
          stored = value;
        },
      },
      fetchImpl: async (url, init) => {
        requests.push({ url, init });
        return {
          ok: true,
          status: 200,
          json: async () => ({ run_id: 'run-1', status: 'completed', output: 'Done' }),
        };
      },
    });

    await expect(transport.getStoredSessionRecord('p1')).resolves.toEqual({
      sessionId: 'legacy-session',
      conversationId: '',
    });
    await transport.storeSession('p1', 'session-2', 'conversation-2');
    expect(stored).toEqual({ sessionId: 'session-2', conversationId: 'conversation-2' });

    await expect(
      transport.getRunStatus(localProfile, 'run-1', { sessionKey: 'memory-key' })
    ).resolves.toMatchObject({ status: 'completed', output: 'Done' });
    expect(requests[0].url).toBe('http://127.0.0.1:8642/v1/runs/run-1');
    expect(requests[0].init.headers['X-Hermes-Session-Key']).toBe('memory-key');

    await transport.respondToApproval(localProfile, 'run-1', 'once', {});
    expect(JSON.parse(requests[1].init.body)).toEqual({ choice: 'once' });
  });

  it('omits authorization for a keyless gateway and uses the global fetch by default', async () => {
    const originalFetch = globalThis.fetch;
    let request;
    globalThis.fetch = async (url, init) => {
      request = { url, init };
      return { ok: true, status: 200, json: async () => ({}) };
    };

    try {
      const transport = new HermesTransport({ credentialProvider: async () => '' });
      await transport.getCapabilities({
        id: 'default-fetch',
        hermesEndpoint: 'http://127.0.0.1:8642',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(request.url).toBe('http://127.0.0.1:8642/v1/capabilities');
    expect(request.init.headers.Authorization).toBeUndefined();
  });
});

describe('Hermes credential storage', () => {
  function makeChrome(seed = {}) {
    const store = structuredClone(seed);
    return {
      storage: {
        local: {
          async get(key) {
            if (typeof key === 'string') return { [key]: store[key] };
            throw new Error('unsupported get');
          },
          async set(obj) {
            Object.assign(store, obj);
          },
        },
      },
      readAll: () => store,
    };
  }

  it('validates key shape and drops only the deleted profile state', async () => {
    expect(validateHermesKey('  sk-prompt-paul-1234567890  ')).toEqual({
      ok: true,
      value: 'sk-prompt-paul-1234567890',
    });
    for (const invalid of [
      undefined,
      42,
      '',
      '   ',
      'short',
      'x'.repeat(600),
      'key with space',
      'key\nnewline',
      'key\u0000null',
    ]) {
      expect(validateHermesKey(invalid).ok).toBe(false);
    }
    expect(validateHermesKey('x'.repeat(8)).ok).toBe(true);

    const chrome = makeChrome({
      [HERMES_API_KEYS_KEY]: { p1: 'secret-value', p2: 'other-value' },
      [HERMES_SESSIONS_KEY]: { p1: { sessionId: 's1' }, p2: { sessionId: 's2' } },
      [HERMES_SESSION_KEYS_KEY]: { p1: 'k1', p2: 'k2' },
    });
    await removeProfileHermesState('p1', chrome);
    const all = chrome.readAll();
    expect(all[HERMES_API_KEYS_KEY]).toEqual({ p2: 'other-value' });
    expect(all[HERMES_SESSIONS_KEY]).toEqual({ p2: { sessionId: 's2' } });
    expect(all[HERMES_SESSION_KEYS_KEY]).toEqual({ p2: 'k2' });
  });
});

describe('Hermes context preparation', () => {
  it('replays earlier turns without the current question or stale images, within budget', () => {
    const result = buildHermesTurn([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this image.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,secret' } },
        ],
        _promptPaulContext: { type: 'page_content' },
      },
      { role: 'assistant', content: 'It shows a chart.' },
      { role: 'user', content: 'What trend did you see?' },
    ]);

    expect(result.input).toBe('What trend did you see?');
    expect(result.conversationHistory).toEqual([
      { role: 'user', content: 'Describe this image.' },
      { role: 'assistant', content: 'It shows a chart.' },
    ]);
    expect(JSON.stringify(result.conversationHistory)).not.toContain('data:image');

    const bounded = buildHermesTurn([
      { role: 'user', content: 'x'.repeat(220_000), _promptPaulContext: { type: 'page_content' } },
      { role: 'assistant', content: 'Earlier answer.' },
      { role: 'user', content: 'Follow up.' },
    ]);
    expect(resolveHistoryBudget()).toBe(49000);
    expect(resolveHistoryBudget({ modelId: 'gpt-5.2' })).toBe(113000);
    expect(resolveHistoryBudget({ modelId: 'gpt-4' })).toBe(113000);
    expect(resolveHistoryBudget({ modelId: 'mini-fast' })).toBe(49000);
    expect(resolveHistoryBudget({ modelId: 'gpt-5-mini' })).toBe(49000);
    expect(bounded.conversationHistory[0].content.length).toBeLessThan(220_000);
  });

  it('needs a fresh user turn after a prior assistant answer and keeps that history', () => {
    const history = [
      { role: 'user', content: 'Check the newest release notes.' },
      { role: 'assistant', content: 'The newest notes are summarized.' },
    ];
    // An assistant-last history is not a request: Hermes has no user message to
    // answer, so the caller must supply a fresh instruction.
    expect(() => buildHermesTurn(history)).toThrow('Hermes requires a user message.');

    const neutral = 'Apply the saved skill to this conversation.';
    const result = buildHermesTurn([...history, { role: 'user', content: neutral }]);
    expect(result.input).toBe(neutral);
    expect(result.conversationHistory).toEqual(history);
  });
});
