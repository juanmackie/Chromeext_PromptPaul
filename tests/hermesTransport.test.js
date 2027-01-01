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
import { createMemoryStorage } from './helpers/storage.js';
import { eq, match as matches, same } from './helpers/assertions.js';
const contains = (actual, item) => expect(actual).toContain(item);
const hasLength = (actual, length) => expect(actual).toHaveLength(length);
const throws = (fn, expected) => expect(fn).toThrow(expected);
const rejectsMatch = (promise, expected) => expect(promise).rejects.toMatchObject(expected);
const rejectsThrow = (promise, expected) => expect(promise).rejects.toThrow(expected);
const resolvesSame = (promise, expected) => expect(promise).resolves.toEqual(expected);
const resolvesMatch = (promise, expected) => expect(promise).resolves.toMatchObject(expected);
const resolvesBe = (promise, expected) => expect(promise).resolves.toBe(expected);
const LOOPBACK = 'http://127.0.0.1:8642';
const localProfile = { id: 'p1', hermesEndpoint: LOOPBACK };
const remote = { allowRemoteNetwork: true };
const requiredFeatures = {
  run_submission: true,
  run_status: true,
  run_events_sse: true,
  run_stop: true,
  run_approval: true,
};
const jsonResponse = (payload, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => payload,
  text: async () => JSON.stringify(payload),
});
const makeTransport = (overrides = {}) =>
  new HermesTransport({ credentialProvider: async () => 'secret-key', ...overrides });
const keylessTransport = (overrides = {}) =>
  makeTransport({ credentialProvider: async () => '', ...overrides });
function captureTransport(respond = async () => jsonResponse({}), overrides = {}) {
  const requests = [];
  const transport = makeTransport({
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return respond(url, init);
    },
    ...overrides,
  });
  return { transport, requests };
}
describe('Hermes endpoint trust', () => {
  it('accepts loopback and confirmed remote gateways, rejecting untrusted hosts and credentials', () => {
    eq(normalizeHermesEndpoint(`${LOOPBACK}/`), LOOPBACK);
    eq(buildHermesUrl(LOOPBACK, '/v1/runs', 'work'), `${LOOPBACK}/p/work/v1/runs`);
    throws(() => normalizeHermesEndpoint('http://example.test'), /trust confirmation/i);
    throws(() => normalizeHermesEndpoint('https://user:pass@example.test'), /credentials/i);
    eq(normalizeHermesEndpoint('https://example.test', remote), 'https://example.test');
    eq(
      normalizeHermesEndpoint('http://100.126.237.111:30433', remote),
      'http://100.126.237.111:30433'
    );
  });
});
describe('Hermes capability contract', () => {
  it('detects missing run features and the documented client-tool contract', () => {
    same(getMissingHermesCapabilities({ features: requiredFeatures }), []);
    same(
      getMissingHermesCapabilities({
        features: { ...requiredFeatures, run_approval: undefined, run_approval_response: true },
      }),
      []
    );
    contains(
      getMissingHermesCapabilities({ features: { run_submission: true } }),
      'run_events_sse'
    );
    hasLength(getMissingHermesCapabilities({}), 5);
    const capabilities = {
      features: { run_client_tools: true },
      endpoints: { run_tool_result: { method: 'POST', path: '/v1/runs/{run_id}/tool-result' } },
    };
    eq(supportsHermesClientTools(capabilities), true);
    eq(
      supportsHermesClientTools({
        ...capabilities,
        endpoints: { run_tool_result: { method: 'POST', path: '/wrong' } },
      }),
      false
    );
  });
});
describe('Hermes event normalization', () => {
  it('maps documented events and rejects invalid event data', () => {
    same(normalizeHermesEvent({ type: 'message.delta', delta: 'Hello' }), {
      type: 'content',
      data: 'Hello',
    });
    const toolEvent = normalizeHermesEvent({
      type: 'client_tool.request',
      tool_call_id: 'call-1',
      name: 'page_get_state',
      arguments: {},
    });
    same(toolEvent, {
      type: 'hermes_client_tool_call',
      toolCall: {
        id: 'call-1',
        type: 'function',
        function: { name: 'page_get_state', arguments: '{}' },
      },
    });
    matches(normalizeHermesEvent({ type: 'approval.request', approval_id: 'a1', summary: 'Run' }), {
      type: 'hermes_approval_required',
      choices: ['once', 'session', 'always', 'deny'],
    });
    const completed = normalizeHermesEvent({
      type: 'tool.completed',
      name: 'page_get_state',
      success: true,
      summary: `password=hunter2 ${'x'.repeat(2_000)}`,
    });
    eq(completed.result.success, true);
    expect(completed.result.summary.length).toBeLessThanOrEqual(240);
    expect(completed.result.summary).not.toContain('hunter2');
    const bearer = normalizeHermesEvent({
      type: 'tool.completed',
      name: 'page_get_state',
      success: true,
      summary: 'Authorization: Bearer abcdefghijklmnop',
    });
    eq(bearer.result.summary, '[redacted]');
    const key = normalizeHermesEvent({
      type: 'tool.completed',
      name: 'page_get_state',
      success: true,
      summary: 'sk-abcdefgh12345678',
    });
    eq(key.result.summary, '[redacted]');
    const multibyte = normalizeHermesEvent({
      type: 'tool.completed',
      name: 'page_get_state',
      success: true,
      summary: '中'.repeat(500),
    });
    expect(
      new TextEncoder().encode(JSON.stringify(multibyte.result)).byteLength
    ).toBeLessThanOrEqual(512);
    same(normalizeHermesEvent({ type: 'run.cancelled' }), {
      type: 'hermes_terminal',
      status: 'stopped',
    });
    // SSE and poll paths share one remote-status map: `stopped` is terminal
    // on both (previously the SSE path ignored run.stopped entirely).
    same(normalizeHermesEvent({ type: 'run.stopped' }), {
      type: 'hermes_terminal',
      status: 'stopped',
    });
    eq(normalizeHermesEvent({ type: 'run.running' }), null);
    for (const [status, expected] of [
      ['completed', 'complete'],
      ['FAILED', 'error'],
      ['cancelled', 'stopped'],
      ['stopped', 'stopped'],
      ['running', null],
    ]) {
      eq(mapHermesRemoteRunStatus(status), expected);
    }
    matches(
      normalizeHermesEvent({ type: 'run.completed', output: 'Done.', usage: { input_tokens: 4 } }),
      { status: 'complete', output: 'Done.' }
    );
    same(parseHermesEventData('{"type":"run.completed"}'), { type: 'run.completed' });
    eq(parseHermesEventData('[DONE]'), null);
    throws(() => parseHermesEventData('{'), /invalid/i);
  });
  it('extracts text from recovered Hermes output shapes', () => {
    eq(extractHermesOutputText('Done'), 'Done');
    eq(
      extractHermesOutputText([
        { type: 'function_call', name: 'terminal' },
        { type: 'message', content: [{ type: 'output_text', text: 'Done.' }] },
      ]),
      'Done.'
    );
    eq(extractHermesOutputText({ message: { content: 'Recovered.' } }), 'Recovered.');
  });
});
describe('HermesTransport request contracts', () => {
  it('submits a run and consumes bounded SSE events without exposing the key', async () => {
    const calls = [];
    const encoder = new TextEncoder();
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
    const transport = makeTransport({
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        if (url.endsWith('/api/sessions')) {
          return jsonResponse({ object: 'hermes.session', session: { id: 'session-1' } }, 201);
        }
        if (url.endsWith('/v1/runs'))
          return jsonResponse({ run_id: 'run-1', session_id: 'session-1' }, 202);
        if (url.endsWith('/events')) return streamResponse;
        return jsonResponse({});
      },
    });
    const profile = { ...localProfile, hermesProfile: '' };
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
    eq(session, 'session-1');
    eq(run.runId, 'run-1');
    const runRequest = calls.find(({ url }) => url.endsWith('/v1/runs'));
    same(JSON.parse(runRequest.init.body).conversation_history, [
      { role: 'user', content: 'Earlier context' },
    ]);
    same(
      events.map((event) => event.type),
      ['message.delta', 'run.completed']
    );
    eq(
      calls.every(
        ({ url, init }) =>
          !url.includes('secret-key') && !String(init.body || '').includes('secret-key')
      ),
      true
    );
    eq(calls[0].init.headers.Authorization, 'Bearer secret-key');
    eq(calls[0].init.headers['X-Hermes-Session-Key'], undefined);
  });
  it('streams CRLF Hermes events split across chunks and flushes a trailing data line', async () => {
    const encoder = new TextEncoder();
    const streamResponse = {
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"type":"message.delta","delta":"Hi"}\r'));
          controller.enqueue(encoder.encode('\n\n'));
          controller.enqueue(encoder.encode('data: {"type":"message.delta","delta":" "}\n'));
          controller.enqueue(encoder.encode('\n'));
          controller.enqueue(encoder.encode('data: {"type":"run.completed"}'));
          controller.close();
        },
      }),
      text: async () => '',
    };
    const transport = makeTransport({
      fetchImpl: async (url) => {
        if (url.endsWith('/events')) return streamResponse;
        return jsonResponse({});
      },
    });
    const events = [];
    await transport.streamRun(localProfile, 'run-1', { onEvent: (event) => events.push(event) });
    same(events, [
      { type: 'message.delta', delta: 'Hi' },
      { type: 'message.delta', delta: ' ' },
      { type: 'run.completed' },
    ]);
  });
  it('submits a bounded client-tool result scoped by the memory session key', async () => {
    const { transport, requests } = captureTransport(async () => jsonResponse({ accepted: true }));
    await resolvesSame(
      transport.submitToolResult(
        localProfile,
        'run-1',
        'call-1',
        { success: true, result: { snapshot: 'bounded' } },
        { sessionKey: 'memory-key' }
      ),
      { accepted: true }
    );
    const request = requests[0];
    eq(request.url, `${LOOPBACK}/v1/runs/run-1/tool-result`);
    same(JSON.parse(request.init.body), {
      tool_call_id: 'call-1',
      result: { success: true, result: { snapshot: 'bounded' } },
    });
    eq(request.init.headers.Authorization, 'Bearer secret-key');
    eq(request.init.headers['X-Hermes-Session-Key'], 'memory-key');
  });
  it('includes a bounded gateway error detail without exposing credentials', async () => {
    const transport = makeTransport({
      fetchImpl: async () =>
        jsonResponse({ error: { message: 'Invalid API key: secret-key' } }, 403),
    });
    await rejectsThrow(
      transport.ensureSession(localProfile),
      'Hermes session creation failed (HTTP 403): Invalid API key: [redacted]'
    );
  });
  it('requires advertised run support but tolerates degraded provider health', async () => {
    const unsupported = keylessTransport({
      fetchImpl: async (url) =>
        jsonResponse(url.endsWith('/health') ? { status: 'ok' } : { features: {} }),
    });
    await rejectsMatch(unsupported.checkConnection(localProfile), {
      code: 'unsupported_gateway',
    });
    const degraded = keylessTransport({
      fetchImpl: async (url) => {
        if (url.endsWith('/health')) {
          return jsonResponse({ error: { message: "Auth provider 'nous' unreachable" } }, 503);
        }
        return jsonResponse({ features: requiredFeatures });
      },
    });
    await resolvesMatch(degraded.checkConnection(localProfile), {
      healthWarning: {
        status: 503,
        message: expect.stringContaining("Auth provider 'nous' unreachable"),
      },
    });
    const rejected = keylessTransport({
      fetchImpl: async () => jsonResponse({ error: { message: 'Invalid API key' } }, 401),
    });
    await rejectsMatch(rejected.checkConnection(localProfile), { status: 401 });
  });
  it('ends a session and clears only the session pointer, preserving the memory key', async () => {
    const { transport, requests } = captureTransport(undefined, {
      sessionKeyProvider: async () => 'prompt-paul-memory-key',
      sessionStore: { get: async () => 'session/1', delete: async () => {} },
    });
    await resolvesBe(transport.endSession(localProfile, 'session/1'), true);
    const request = requests[0];
    eq(request.url, `${LOOPBACK}/api/sessions/session%2F1`);
    eq(request.init.method, 'PATCH');
    same(JSON.parse(request.init.body), { end_reason: 'new_conversation' });
    eq(request.init.headers.Authorization, 'Bearer secret-key');
    const clearCalls = [];
    const clearing = keylessTransport({
      sessionKeyProvider: async () => 'prompt-paul-memory-key',
      sessionStore: {
        get: async () => 'session-1',
        delete: async () => clearCalls.push('deleted'),
      },
    });
    await clearing.clearStoredSession('p1');
    same(clearCalls, ['deleted']);
    await resolvesBe(clearing.getSessionKey('p1'), 'prompt-paul-memory-key');
  });
  it('only treats the documented missing-session error as already ended', async () => {
    const missingSession = keylessTransport({
      fetchImpl: async () => jsonResponse({ error: { code: 'session_not_found' } }, 404),
    });
    await resolvesBe(missingSession.endSession(localProfile, 'session-1'), false);
    const otherNotFound = keylessTransport({
      fetchImpl: async () => jsonResponse({ error: { code: 'route_not_found' } }, 404),
    });
    await rejectsMatch(otherNotFound.endSession(localProfile, 'session-1'), { status: 404 });
  });
  it('normalizes legacy sessions, polls run status, and sends only the supported approval choice', async () => {
    let stored = 'legacy-session';
    const { transport, requests } = captureTransport(
      async () => jsonResponse({ run_id: 'run-1', status: 'completed', output: 'Done' }),
      {
        sessionStore: {
          get: async () => stored,
          set: async (_profileId, value) => {
            stored = value;
          },
        },
      }
    );
    await resolvesSame(transport.getStoredSessionRecord('p1'), {
      sessionId: 'legacy-session',
      conversationId: '',
    });
    await transport.storeSession('p1', 'session-2', 'conversation-2');
    same(stored, { sessionId: 'session-2', conversationId: 'conversation-2' });
    await resolvesMatch(
      transport.getRunStatus(localProfile, 'run-1', { sessionKey: 'memory-key' }),
      { status: 'completed', output: 'Done' }
    );
    eq(requests[0].url, `${LOOPBACK}/v1/runs/run-1`);
    eq(requests[0].init.headers['X-Hermes-Session-Key'], 'memory-key');
    await transport.respondToApproval(localProfile, 'run-1', 'once', {});
    same(JSON.parse(requests[1].init.body), { choice: 'once' });
  });
  it('omits authorization for a keyless gateway and uses the global fetch by default', async () => {
    const originalFetch = globalThis.fetch;
    let request;
    globalThis.fetch = async (url, init) => {
      request = { url, init };
      return jsonResponse({});
    };
    try {
      const transport = keylessTransport();
      await transport.getCapabilities({ id: 'default-fetch', hermesEndpoint: LOOPBACK });
    } finally {
      globalThis.fetch = originalFetch;
    }
    eq(request.url, `${LOOPBACK}/v1/capabilities`);
    eq(request.init.headers.Authorization, undefined);
  });
});
describe('Hermes credential storage', () => {
  it('validates key shape and drops only the deleted profile state', async () => {
    same(validateHermesKey('  sk-prompt-paul-1234567890  '), {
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
      eq(validateHermesKey(invalid).ok, false);
    }
    eq(validateHermesKey('x'.repeat(8)).ok, true);
    const store = createMemoryStorage({
      [HERMES_API_KEYS_KEY]: { p1: 'secret-value', p2: 'other-value' },
      [HERMES_SESSIONS_KEY]: { p1: { sessionId: 's1' }, p2: { sessionId: 's2' } },
      [HERMES_SESSION_KEYS_KEY]: { p1: 'k1', p2: 'k2' },
    });
    await removeProfileHermesState('p1', { storage: { local: store } });
    same(store.data[HERMES_API_KEYS_KEY], { p2: 'other-value' });
    same(store.data[HERMES_SESSIONS_KEY], { p2: { sessionId: 's2' } });
    same(store.data[HERMES_SESSION_KEYS_KEY], { p2: 'k2' });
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
    eq(result.input, 'What trend did you see?');
    same(result.conversationHistory, [
      { role: 'user', content: 'Describe this image.' },
      { role: 'assistant', content: 'It shows a chart.' },
    ]);
    expect(JSON.stringify(result.conversationHistory)).not.toContain('data:image');
    const bounded = buildHermesTurn([
      { role: 'user', content: 'x'.repeat(220_000), _promptPaulContext: { type: 'page_content' } },
      { role: 'assistant', content: 'Earlier answer.' },
      { role: 'user', content: 'Follow up.' },
    ]);
    eq(resolveHistoryBudget(), 49000);
    eq(resolveHistoryBudget({ modelId: 'gpt-5.2' }), 113000);
    eq(resolveHistoryBudget({ modelId: 'gpt-4' }), 113000);
    eq(resolveHistoryBudget({ modelId: 'mini-fast' }), 49000);
    eq(resolveHistoryBudget({ modelId: 'gpt-5-mini' }), 49000);
    expect(bounded.conversationHistory[0].content.length).toBeLessThan(220_000);
  });
  it('needs a fresh user turn after a prior assistant answer and keeps that history', () => {
    const history = [
      { role: 'user', content: 'Check the newest release notes.' },
      { role: 'assistant', content: 'The newest notes are summarized.' },
    ];
    // An assistant-last history is not a request: Hermes has no user message to
    // answer, so the caller must supply a fresh instruction.
    throws(() => buildHermesTurn(history), 'Hermes requires a user message.');
    const neutral = 'Apply the saved skill to this conversation.';
    const result = buildHermesTurn([...history, { role: 'user', content: neutral }]);
    eq(result.input, neutral);
    same(result.conversationHistory, history);
  });
});
