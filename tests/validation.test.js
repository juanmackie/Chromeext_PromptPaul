import { afterEach, describe, expect, it } from 'vitest';
import { sanitizeHtml } from '../src/utils/domSanitizer.js';
import { sanitizeDevDiagnostic } from '../src/utils/devDiagnostics.js';
import {
  isValidHttpUrl as isHttp,
  formatToolRequestError as toolError,
  BACKUP_LOCAL_KEYS as LOCAL_KEYS,
  BACKUP_SYNC_KEYS as SYNC_KEYS,
  normalizeBackupPayload as backup,
  normalizeProfileRecord as profileRec,
  normalizeToolDefinition as toolDef,
  normalizeToolHttpMethod as httpMethod,
} from '../src/utils/validation.js';
import { eq, match } from './helpers/assertions.js';
it('allows only HTTP(S) request URLs', () => {
  expect(isHttp('https://api.example.com/v1')).toBe(true);
  expect(isHttp('http://localhost:3000/tool')).toBe(true);
  expect([isHttp('javascript:alert(1)'), isHttp('file:///tmp/secret')]).toEqual([false, false]);
  expect(isHttp('https://user:pass@example.com')).toBe(false);
  expect(isHttp('https://:pass@example.com')).toBe(false);
});
it('normalizes and bounds tool definitions', () => {
  const result = toolDef({
    name: ' lookup_weather ',
    description: ' Look up the weather ',
    parameters: { type: 'object', properties: {} },
    endpointUrl: 'https://example.com/tool',
    httpMethod: 'post',
  });
  expect(result.valid).toBe(true);
  expect(result.value).toMatchObject({
    name: 'lookup_weather',
    description: 'Look up the weather',
    endpointUrl: 'https://example.com/tool',
    httpMethod: 'POST',
    parameters: '{"type":"object","properties":{}}',
  });
});
it('rejects reserved, malformed, and unsupported tool records', () => {
  expect(toolDef({ name: 'web_search', description: 'x' }).valid).toBe(false);
  for (const reserved of ['page_find_text', 'page_wait', 'page_batch']) {
    expect(toolDef({ name: reserved, description: 'x' }).valid).toBe(false);
  }
  expect(toolDef({ name: 'bad name', description: 'x' }).valid).toBe(false);
  expect(
    toolDef({ name: 'lookup', description: 'x', endpointUrl: 'javascript:alert(1)' }).valid
  ).toBe(false);
  expect(toolDef({ name: 'lookup', description: 'x', httpMethod: 'CONNECT' }).valid).toBe(false);
});
it('normalizes automatic and explicit methods', () => {
  expect([httpMethod(''), httpMethod(' patch ')]).toEqual(['', 'PATCH']);
  expect(httpMethod('OPTIONS')).toBe(null);
});
it('formats tool failures without leaking endpoint or response data', () => {
  expect(toolError(502)).toBe('User tool request failed with HTTP 502.');
  expect(toolError()).toBe('User tool request failed.');
  expect(toolError(502)).not.toContain('https://');
});
it('allows incomplete profiles for setup but rejects unsafe endpoints', () => {
  expect(
    profileRec({
      id: 'default',
      name: 'Default',
      llmEndpoint: 'https://api.example.com/chat',
      apiKey: '',
      modelName: 'model',
    }).valid
  ).toBe(true);
  eq(profileRec({ id: 'default', name: 'Default', llmEndpoint: 'file:///tmp/key' }).valid, false);
});
it('filters unknown backup keys and validates nested profiles/tools', () => {
  const result = backup({
    local: {
      profiles: [
        {
          id: 'default',
          name: 'Default',
          llmEndpoint: 'https://api.example.com/chat',
          apiKey: 'demo',
          modelName: 'model',
        },
      ],
      braveSearchApiKey: 'secret',
      promptPaulTools: [
        { name: 'lookup', description: 'Lookup', endpointUrl: 'https://example.com/tool' },
      ],
      unknownInjectedKey: 'ignored',
    },
    sync: { darkTheme: true },
  });
  expect([result.valid, result.value.local.unknownInjectedKey]).toEqual([true, undefined]);
  expect(result.value.local.braveSearchApiKey).toBeUndefined();
  expect(result.value.local.profiles[0].apiKey).toBe('');
  expect(result.value.local.promptPaulTools[0].httpMethod).toBe('');
  expect(result.warnings).toHaveLength(2);
});
it('validates the Light, Dark, and System theme preference', () => {
  expect(SYNC_KEYS).toContain('themePreference');
  expect(backup({ sync: { themePreference: 'system' } }).valid).toBe(true);
  expect(backup({ sync: { themePreference: 'sepia' } }).valid).toBe(false);
});
it('preserves the search provider preference in backups', () => {
  expect(LOCAL_KEYS).toContain('searchProvider');
  expect(LOCAL_KEYS).not.toContain('exaSearchApiKey');
  expect(LOCAL_KEYS).not.toContain('braveSearchApiKey');
  expect(backup({ local: { searchProvider: 'exa' } }).valid).toBe(true);
  expect(backup({ local: { searchProvider: 'brave' } }).valid).toBe(true);
  const legacy = backup({ local: { searchProvider: 'duckduckgo' } });
  expect([legacy.valid, legacy.value.local.searchProvider]).toEqual([true, 'exa']);
  expect(backup({ local: { searchProvider: 'yahoo' } }).valid).toBe(false);
});
it('preserves the opt-in precise-input preference in backups', () => {
  expect(LOCAL_KEYS).toContain('pageActionsPreciseInput');
  const enabled = backup({ local: { pageActionsPreciseInput: true } });
  const invalid = backup({ local: { pageActionsPreciseInput: 'yes' } });
  expect([enabled.valid, enabled.value.local.pageActionsPreciseInput]).toEqual([true, true]);
  expect(invalid.valid).toBe(false);
});
it('preserves the persistent notch preference and position in backups', () => {
  expect(LOCAL_KEYS).toContain('notchEnabled');
  expect(LOCAL_KEYS).toContain('notchPosition');
  expect(LOCAL_KEYS).toContain('notchPlacement');
  const result = backup({
    local: { notchEnabled: true, notchPosition: 72.5, notchPlacement: 'right' },
  });
  expect([result.valid, result.value.local.notchEnabled]).toEqual([true, true]);
  expect(result.value.local.notchPosition).toBe(72.5);
  expect(result.value.local.notchPlacement).toBe('right');
  expect(backup({ local: { notchPosition: 101 } }).valid).toBe(false);
  expect(backup({ local: { notchPlacement: 'diagonal' } }).valid).toBe(false);
});
it('does not restore the transient Act permission from a backup', () => {
  const result = backup({ local: { pageActionsEnabled: true } });
  expect([result.valid, result.value.local.pageActionsEnabled]).toEqual([true, undefined]);
  expect(result.warnings).toEqual(["Skipped unsupported local key 'pageActionsEnabled'."]);
});
it('rejects malformed backup records before storage writes', () => {
  const result = backup({
    local: {
      promptPaulTools: [{ name: 'lookup', description: 'Lookup', endpointUrl: 'file:///bad' }],
    },
  });
  expect(result.valid).toBe(false);
});
it('does not retain API credentials or endpoints on Codex profiles', () => {
  const result = profileRec({
    id: 'codex',
    name: 'Codex',
    provider: 'codex',
    llmEndpoint: 'https://example.com/ignored',
    apiKey: 'ignored-api-key',
    modelName: 'gpt-5.4',
    reasoningLevel: 'high',
  });
  match(result.value, { provider: 'codex', llmEndpoint: '', apiKey: '', reasoningLevel: 'high' });
});
it('migrates a legacy Hermes endpoint into the dedicated field', () => {
  const result = profileRec({
    id: 'hermes',
    name: 'Hermes',
    provider: 'hermes',
    llmEndpoint: 'https://100.126.237.111:30433',
    hermesEndpoint: '',
    modelName: '',
  });
  expect(result).toMatchObject({ valid: true });
  expect(result.value).toMatchObject({
    provider: 'hermes',
    hermesEndpoint: 'https://100.126.237.111:30433',
    llmEndpoint: '',
  });
});
it('round-trips a populated pin list of string instruction IDs', () => {
  const result = backup({ local: { pinnedQuickActions: ['instruction_123', 'instruction_456'] } });
  expect(result.valid).toBe(true);
  expect(result.value.local.pinnedQuickActions).toEqual(['instruction_123', 'instruction_456']);
});
it('accepts an empty pin list and deduplicates repeated IDs', () => {
  const empty = backup({ local: { pinnedQuickActions: [] } });
  expect([empty.valid, empty.value.local.pinnedQuickActions]).toEqual([true, []]);
  const dupes = backup({ local: { pinnedQuickActions: ['a', 'a', 'b', 'b'] } });
  expect([dupes.valid, dupes.value.local.pinnedQuickActions]).toEqual([true, ['a', 'b']]);
});
it('does not treat pin ID strings as object records (regression for pinning blocking backups)', () => {
  const result = backup({ local: { pinnedQuickActions: ['instruction_123'] } });
  expect(result.valid).toBe(true);
});
it('round-trips profiles, instructions, skills, tools, pins, and theme together', () => {
  const result = backup({
    local: {
      profiles: [
        {
          id: 'default',
          name: 'Default',
          provider: 'api',
          llmEndpoint: 'https://api.example.com/chat',
          apiKey: 'secret-key',
          modelName: 'openrouter/free',
        },
      ],
      instructions: [{ id: 'instruction_123', title: 'Summary', text: 'Summarize this.' }],
      customSkills: [{ id: 'skill_1', name: 'writer' }],
      promptPaulTools: [
        { name: 'lookup', description: 'Lookup', endpointUrl: 'https://example.com/tool' },
      ],
      pinnedQuickActions: ['instruction_123'],
    },
    sync: { themePreference: 'dark' },
  });
  expect([result.valid, result.value.local.profiles[0].apiKey]).toEqual([true, '']);
  expect(result.value.local.pinnedQuickActions).toEqual(['instruction_123']);
  expect(result.value.local.instructions).toHaveLength(1);
  expect(result.value.local.customSkills).toHaveLength(1);
  expect(result.value.local.promptPaulTools).toHaveLength(1);
  expect(result.value.sync.themePreference).toBe('dark');
});
it('skips removed legacy customSiteSuggestions key with a warning on restore', () => {
  const result = backup({
    local: {
      pinnedQuickActions: ['instruction_123'],
      customSiteSuggestions: [{ url: 'https://example.com', label: 'Example' }],
    },
  });
  expect(result.valid).toBe(true);
  expect(result.value.local.customSiteSuggestions).toBeUndefined();
  expect(result.value.local.pinnedQuickActions).toEqual(['instruction_123']);
  expect(result.warnings).toContain("Skipped unsupported local key 'customSiteSuggestions'.");
});
it('restores a boundary file (exactly MAX_BACKUP_ARRAY_ITEMS records) fully', () => {
  const records = Array.from({ length: 500 }, (_, i) => ({
    id: `skill_${i}`,
    name: `writer_${i}`,
  }));
  const result = backup({ local: { customSkills: records } });
  expect(result.valid).toBe(true);
  expect(result.value.local.customSkills).toHaveLength(500);
});
it('rejects restore inputs exceeding the bounded record count (P2-07)', () => {
  const manyProfiles = Array.from({ length: 501 }, (_, i) => ({
    id: `profile_${i}`,
    name: `Profile ${i}`,
    provider: 'api',
  }));
  const manyTools = Array.from({ length: 501 }, (_, i) => ({
    name: `tool_${i}`,
    description: `Tool ${i}`,
    endpointUrl: 'https://example.com/tool',
    httpMethod: 'POST',
  }));
  expect(backup({ local: { profiles: manyProfiles } }).valid).toBe(false);
  expect(backup({ local: { promptPaulTools: manyTools } }).valid).toBe(false);
});
describe('untrusted content sanitization', () => {
  const originalPurify = globalThis.DOMPurify;
  afterEach(() => {
    globalThis.DOMPurify = originalPurify;
  });
  it('escapes all HTML when DOMPurify is unavailable', () => {
    globalThis.DOMPurify = undefined;
    const result = sanitizeHtml(
      '<img src="x" onerror="alert(1)"><a href="javascript:alert(2)">x</a>'
    );
    for (const expected3 of ['&lt;img', '&lt;a href=']) expect(result).toContain(expected3);
    expect(result).not.toContain('<img');
    expect(result).toContain('javascript:alert(2)');
  });
  it('redacts credential-shaped fields and values in diagnostics', () => {
    const result = sanitizeDevDiagnostic({
      apiKey: 'secret-key',
      headers: { authorization: 'Bearer abc123', 'x-api-key': 'header-key' },
      nested: { password: 'password-value', token: 'token-value' },
      message: 'request failed; token=secret-value',
      targetUrl: 'https://example.test/path?token=secret#fragment',
    });
    expect(result).toEqual({
      apiKey: '[REDACTED]',
      headers: { authorization: '[REDACTED]', 'x-api-key': '[REDACTED]' },
      nested: { password: '[REDACTED]', token: '[REDACTED]' },
      message: 'request failed; token=[REDACTED]',
      targetUrl: 'https://example.test/path',
    });
  });
});
