/**
 * @fileoverview Codex account authentication and Responses wire transport.
 * @module codex.test
 */

import { describe, expect, it } from 'vitest';
import {
  extractCodexAccountId,
  parseJwtClaims,
  sanitizeCodexAuth,
} from '../src/utils/codexAuth.js';
import { buildCodexRequest, buildCodexTools } from '../src/orchestrator/CodexTransport.js';

function jwtWithClaims(claims) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(claims)}.signature`;
}

describe('Codex authentication helpers', () => {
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
    expect(status.accessToken).toBeUndefined();
    expect(status.refreshToken).toBeUndefined();
  });
});

describe('Codex Responses transport', () => {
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
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call-1', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
        },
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
    expect(body.tool_choice).toBe('auto');
    expect(body.reasoning).toEqual({ effort: 'high' });
  });
});
