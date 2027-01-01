import { expect, it, vi } from 'vitest';
import {
  TOOL_PAYLOAD_MAX_PARSE_ATTEMPTS,
  TOOL_PAYLOAD_MAX_PARSE_CHARS,
  tryParseToolPayload,
} from '../src/chat/ToolPayload.js';

function legacyTryParseToolPayload(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'object') return value;
  const normalized = String(value).trim();
  if (!normalized) return {};
  try {
    return JSON.parse(normalized);
  } catch (error) {
    for (let i = normalized.length - 1; i >= 0; i--) {
      const char = normalized[i];
      if (char !== '{' && char !== '[') continue;
      try {
        return JSON.parse(normalized.slice(i));
      } catch {
        /* ignore */
      }
    }
    throw error;
  }
}

function capture(parser, input) {
  try {
    return { ok: true, value: parser(input) };
  } catch (error) {
    return { ok: false, error };
  }
}

function expectLegacyParity(input) {
  const legacy = capture(legacyTryParseToolPayload, input);
  const current = capture(tryParseToolPayload, input);
  expect(current.ok).toBe(legacy.ok);
  if (legacy.ok) expect(current.value).toEqual(legacy.value);
  else expect(current.error.message).toBe(legacy.error.message);
}

it('parses valid tool payloads and preserves empty and non-string handling', () => {
  const payloadObject = { success: true, result: { ok: true } };
  const cases = [
    ['{"success":true,"result":{"ok":true}}', { success: true, result: { ok: true } }],
    ['  {"padded": true}  ', { padded: true }],
    ['[1,2,{"a":3}]', [1, 2, { a: 3 }]],
    ['{"nested":{"a":[{"b":1}]}}', { nested: { a: [{ b: 1 }] } }],
    [
      '{"text":"braces { and } and escaped \\"quote\\"","ok":true}',
      { text: 'braces { and } and escaped "quote"', ok: true },
    ],
    ['true', true],
    ['null', null],
    ['42', 42],
    ['"{"', '{'],
    [null, {}],
    [undefined, {}],
    ['', {}],
    ['   ', {}],
    [payloadObject, payloadObject],
  ];
  for (const [input, expected] of cases) {
    expect(tryParseToolPayload(input)).toEqual(expected);
    expectLegacyParity(input);
  }
  expect(tryParseToolPayload(payloadObject)).toBe(payloadObject);
});

it('matches legacy suffix recovery for prose, nested braces, brace strings, and multiple objects', () => {
  const manyBraces = '{{{'.repeat(80) + '}}}'.repeat(80);
  const cases = [
    'Here is the call: {"name":"x","arguments":{"a":1}}',
    'blah {unclosed then {"name":"x","arguments":{}}',
    '{' + 'x'.repeat(5000) + ' {"name":"x","arguments":{}}',
    'Result: {"a":{"b":{"c":[1,2,{"d":true}]}}}',
    'Output: {"text":"a { brace } and \\"quotes\\"","ok":true}',
    `Output: {"text":"${manyBraces}","ok":true}`,
    '{"a":1}{"b":{"c":2}}',
    'prefix [1,2] {"a":1}',
    'prefix {"a":1} [1,2]',
    'Result: [{"id":1},{"id":2}]',
    'he said "oops {"a":1}',
    'he said "use { here" {"a":1}',
    'He said "oops\n{"a":1}',
    'prefix {{"a":1}',
    'prefix {bad} {"ok":true}',
  ];
  for (const input of cases) expectLegacyParity(input);
});

it('keeps the legacy parse error when no JSON value is recoverable', () => {
  const cases = [
    'not json at all',
    '{"a":',
    '{"a":1',
    '{"a":1}}',
    'prefix {"a":1}}',
    'prefix {bad}',
    'Result: 42',
    'prefix `{"a":1}`',
    '{"a":1} trailing',
  ];
  for (const input of cases) {
    expect(() => tryParseToolPayload(input)).toThrow(SyntaxError);
    expectLegacyParity(input);
  }
});

it('bounds malformed deep JSON parsing work at 3, 9, 18, and 50 KB', () => {
  for (const depth of [512, 1536, 3072, 8533]) {
    const payload = '{"a":'.repeat(depth) + '1' + '}'.repeat(depth) + '}';
    const parseSpy = vi.spyOn(JSON, 'parse');
    let caught;
    try {
      tryParseToolPayload(payload);
    } catch (error) {
      caught = error;
    }
    const calls = parseSpy.mock.calls.length;
    const parsedChars = parseSpy.mock.calls.reduce(
      (total, [input]) => total + String(input).length,
      0
    );
    parseSpy.mockRestore();
    expect(caught).toBeInstanceOf(SyntaxError);
    expect(calls).toBeLessThanOrEqual(TOOL_PAYLOAD_MAX_PARSE_ATTEMPTS + 10);
    expect(parsedChars).toBeLessThanOrEqual(TOOL_PAYLOAD_MAX_PARSE_CHARS * 5 + payload.length * 2);
  }
});

it('skips brace strings and nested starts when recovering a prose-prefixed payload', () => {
  const payload = 'Output: {"text":"' + '{'.repeat(80) + '}'.repeat(80) + '","ok":true}';
  expect(tryParseToolPayload(payload)).toEqual({
    text: '{'.repeat(80) + '}'.repeat(80),
    ok: true,
  });
  const deep = '{"a":'.repeat(100) + '1' + '}'.repeat(100);
  const deepInput = `He said "oops ${deep}`;
  expectLegacyParity(deepInput);
  expect(tryParseToolPayload(deepInput)).toEqual(JSON.parse(deep));
  const parseSpy = vi.spyOn(JSON, 'parse');
  tryParseToolPayload(payload);
  tryParseToolPayload(deepInput);
  const calls = parseSpy.mock.calls.length;
  parseSpy.mockRestore();
  expect(calls).toBeLessThanOrEqual(4);
});

it('recovers payloads behind corrupting single-line preambles with many inner braces or large suffixes', () => {
  const cases = [
    'A { B " C' + '{"text":"' + '{'.repeat(100) + '","ok":true}',
    'Error { "x' + JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => ({ i })) }),
    'oops { " ' + JSON.stringify({ text: 'a'.repeat(1_000_100), ok: true }),
  ];
  for (const input of cases) {
    expectLegacyParity(input);
    const parsed = tryParseToolPayload(input);
    expect(parsed).toEqual(JSON.parse(input.slice(input.indexOf('{', input.indexOf('{') + 1))));
  }
});
it('recovers realistic tool results behind prose and large preambles like legacy', () => {
  const skillResult = JSON.stringify({
    success: true,
    result: {
      success: true,
      skill: { name: 'humanizer', instructions: 'Use plain language. '.repeat(20) },
    },
  });
  const pageActionResult = JSON.stringify({
    success: true,
    result: {
      actionReceipt: { disposition: 'delivered_verified' },
      message: 'Clicked the button.',
    },
  });
  const deniedResult = JSON.stringify({
    success: false,
    result: { error: 'PAGE_ACTION_DENIED', message: 'Approval denied.' },
  });
  const fixtures = [
    `Loaded skill: ${skillResult}`,
    `Action result: ${pageActionResult}`,
    `Action failed: ${deniedResult}`,
  ];
  for (const input of fixtures) {
    expectLegacyParity(input);
  }
  expect(tryParseToolPayload(fixtures[0])).toEqual(JSON.parse(skillResult));
  expect(tryParseToolPayload(fixtures[1])).toEqual(JSON.parse(pageActionResult));
  expect(tryParseToolPayload(fixtures[2])).toEqual(JSON.parse(deniedResult));

  const objectPayload = '{"name":"x","arguments":{"a":1,"items":[{"id":1},{"id":2}]}}';
  const expected = JSON.parse(objectPayload);
  for (const size of [0, 64, 512, 4096, 16384, 65536]) {
    const preamble = 'Tool result: ' + 'preamble '.repeat(Math.ceil(size / 9));
    for (const input of [preamble + objectPayload, preamble + '{unclosed ' + objectPayload]) {
      expectLegacyParity(input);
      expect(tryParseToolPayload(input)).toEqual(expected);
    }
  }
});
