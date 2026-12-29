import { expect, it, vi } from 'vitest';
import {
  extractCodexAccountId,
  parseJwtClaims,
  sanitizeCodexAuth,
} from '../src/utils/codexAuth.js';
import {
  CodexExecutionMethods,
  buildCodexRequest,
  buildCodexTools,
  streamCodexResponse,
} from '../src/orchestrator/CodexTransport.js';
import { makeToolCall as makeCall } from './helpers/runOrchestrator.js';
function jwtWithClaims(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(claims)}.signature`;
}
it('parses the account id from the Codex JWT claim', () => {
  const token = jwtWithClaims({ chatgpt_account_id: 'account-123', email: 'user@example.com' });
  expect(parseJwtClaims(token)).toMatchObject({ chatgpt_account_id: 'account-123' });
  expect(extractCodexAccountId({ id_token: token })).toBe('account-123');
});
it('returns a secret-free connection status', () => {
  const status = sanitizeCodexAuth({
    accessToken: 'access-secret',
    refreshToken: 'refresh-secret',
    accountId: 'account-123',
    email: 'user@example.com',
    planType: 'plus',
    expiresAt: 123,
  });
  expect(status).toMatchObject({ connected: true, email: 'user@example.com', planType: 'plus' });
  expect([status.accessToken, status.refreshToken]).toEqual([undefined, undefined]);
});
it('converts chat history and tools to the Responses wire shape', () => {
  const tools = [
    {
      type: 'function',
      function: { name: 'lookup', description: 'Look up data', parameters: { type: 'object' } },
    },
  ];
  const body = buildCodexRequest({
    modelName: 'gpt-5.4',
    systemPrompt: 'Be concise.',
    messages: [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: null, tool_calls: [makeCall('call-1', 'lookup', '{"q":"x"}')] },
      { role: 'tool', tool_call_id: 'call-1', content: '{"ok":true}' },
    ],
    tools,
    toolChoice: 'auto',
    reasoningLevel: 'high',
  });
  expect(body.input).toEqual([
    { role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
    { type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '{"q":"x"}' },
    { type: 'function_call_output', call_id: 'call-1', output: '{"ok":true}' },
  ]);
  expect(buildCodexTools(tools)).toEqual([
    {
      type: 'function',
      name: 'lookup',
      description: 'Look up data',
      parameters: { type: 'object' },
    },
  ]);
  expect([body.tool_choice, body.reasoning]).toEqual(['auto', { effort: 'high' }]);
});
it('warns on a malformed complete SSE frame and still yields valid frames', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const chunks = [
    new TextEncoder().encode('data: {bad json}\n'),
    new TextEncoder().encode('data: {"ok":true}\n'),
  ];
  let index = 0;
  const fetchImpl = async () => ({
    ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            const value = chunks[index++];
            return { done: false, value };
          },
        };
      },
    },
  });
  try {
    const events = [];
    for await (const event of streamCodexResponse({
      accessToken: 'test-token',
      sessionId: 'test-session',
      body: {},
      fetchImpl,
    })) {
      events.push(event);
    }
    expect(events).toEqual([{ ok: true }]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[Orchestrator] Failed to parse Codex event:',
      expect.any(String)
    );
  } finally {
    warn.mockRestore();
  }
});
it('uses clientVersion for User-Agent header instead of stale hardcoded version', async () => {
  let capturedHeaders;
  const fetchImpl = async (_url, options) => {
    capturedHeaders = options.headers;
    return {
      ok: true,
      body: {
        getReader: () => ({ read: async () => ({ done: true, value: undefined }) }),
      },
    };
  };
  for await (const chunk of streamCodexResponse({
    accessToken: 'test-token',
    sessionId: 'test-session',
    body: {},
    fetchImpl,
  })) {
    void chunk;
  }
  expect(capturedHeaders['User-Agent']).toBe(`PromptPaul/${capturedHeaders.version}`);
  expect(capturedHeaders['User-Agent']).not.toBe('PromptPaul/6.1');
});
it('routes eval dry-run tool-markup recovery through _executeCodex', async () => {
  const host = new CodexExecutionMethods();
  const codexCalls = [];
  const openaiCalls = [];
  host.codexAuthProvider = async () => ({ accessToken: 'tok', accountId: 'acc' });
  host.skillManager = { getEligibleSnapshot: () => [] };
  host.runResilience = { requestTimeoutMs: 5000 };
  host._buildSystemPrompt = () => 'sys';
  host._compactProviderHistory = () => false;
  host._getEffectiveToolChoice = () => 'auto';
  host._markProviderError = (e) => e;
  host._shouldRecoverEvalDryRunToolMarkup = () => true;
  host._executeEmptyResponseRecovery = async (_run, recover) => recover();
  host._executeOpenAI = async () => {
    openaiCalls.push(1);
  };
  const origExecute = host._executeCodex.bind(host);
  let calls = 0;
  host._executeCodex = async (...args) => {
    calls += 1;
    if (calls === 1) return origExecute(...args);
    codexCalls.push(args);
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    body: {
      getReader: () => ({ read: async () => ({ done: true, value: undefined }) }),
    },
  });
  try {
    await host._executeCodex(
      {
        id: 'run-codex-dryrun',
        config: { profileId: 'p1', modelName: 'gpt-5.4' },
        conversationHistory: [],
        accumulatedText: '<tool_call>{"name":"page_click","arguments":{}}</tool_call>',
        abortController: new AbortController(),
      },
      [{ type: 'function', function: { name: 'page_click' } }]
    );
  } finally {
    globalThis.fetch = origFetch;
  }
  expect(codexCalls).toHaveLength(1);
  expect(codexCalls[0][1]).toEqual([]);
  expect(codexCalls[0][2]).toEqual({ allowRecovery: false, recovery: true });
  expect(openaiCalls).toHaveLength(0);
});
