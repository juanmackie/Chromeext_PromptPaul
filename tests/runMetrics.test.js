import { describe, expect, it, vi } from 'vitest';
import { RunMetricsMethods } from '../src/orchestrator/RunMetrics.js';

function createMetrics() {
  const metrics = new RunMetricsMethods();
  metrics._tryParseJson = (value) => {
    try {
      return { ok: true, value: JSON.parse(value) };
    } catch (error) {
      return { ok: false, error };
    }
  };
  return metrics;
}

function legacyIsInsideFencedCode(text, index) {
  const fences = text.slice(0, index).match(/^[ \t]*(?:`{3,}|~{3,})/gm);
  return Boolean(fences && fences.length % 2 === 1);
}

function legacyHasRecoverableToolMarkup(text, metrics) {
  for (const match of text.matchAll(/<tool_call>([\s\S]{0,4000}?)<\/tool_call>/gi)) {
    if (legacyIsInsideFencedCode(text, match.index)) continue;
    if (!text.slice(match.index + match[0].length).trim()) return true;
    if (metrics._toolMarkupPayloadIsCall(match[1])) return true;
  }
  return false;
}

const callMarkup = '<tool_call>{"name":"page_click","arguments":{}}</tool_call>';
const trailingOnlyMarkup = '<tool_call>{"name":"page_click"}</tool_call>';
const functionMarkup = '<tool_call><function=page_click></function></tool_call>';
const nonCallMarkup = '<tool_call>{"name":"page_click"}</tool_call>';
const prose = 'Use <tool_call> as a literal example.';

const explicitCases = [
  ['backtick fence hides example', `Before\n\`\`\`html\n${callMarkup}\n\`\`\`\nAfter`, false],
  ['tilde fence hides example', `Before\n~~~js\n${callMarkup}\n~~~\nAfter`, false],
  [
    'long backtick fence hides example',
    `Before\n\`\`\`\`\`\n${callMarkup}\n\`\`\`\`\`\nAfter`,
    false,
  ],
  ['one-space indented fence hides example', `  \`\`\`\n${callMarkup}\n  \`\`\`\nAfter`, false],
  ['two-space indented fence hides example', ` \`\`\`\n${callMarkup}\n \`\`\`\nAfter`, false],
  ['three-space indented fence hides example', `   \`\`\`\n${callMarkup}\n   \`\`\`\nAfter`, false],
  [
    'four-space indent still counts as a fence',
    `    \`\`\`\n${callMarkup}\n    \`\`\`\nAfter`,
    false,
  ],
  ['tab indent still counts as a fence', `\t\`\`\`\n${callMarkup}\n\t\`\`\`\nAfter`, false],
  [
    'nested fence line parity toggles',
    `\`\`\`\`\n\`\`\`js\n${callMarkup}\n\`\`\`\n\`\`\`\`\nAfter`,
    true,
  ],
  ['inline ticks are not a line fence', `Before \`\`\`\n${callMarkup}\nAfter`, true],
  ['inline triple mid-line is not a fence', `Before \`\`\` ${callMarkup}\nAfter`, true],
  ['unclosed fence hides example', `Before\n\`\`\`\n${callMarkup}\nAfter`, false],
  ['CRLF fences hide example', `Before\r\n\`\`\`js\r\n${callMarkup}\r\n\`\`\`\r\nAfter`, false],
  ['CR-only fences hide example', `Before\r~~~\r${callMarkup}\r~~~\rAfter`, false],
  ['two fences make markup visible', `Before\n\`\`\`\na\n\`\`\`\n${callMarkup}\nAfter`, true],
  ['three fences hide markup again', `Before\n\`\`\`\n~~~\n\`\`\`\n${callMarkup}\nAfter`, false],
  ['mixed fence characters still toggle', `Before\n\`\`\`\n~~~\n${callMarkup}\nAfter`, true],
  ['markup touching opening fence on same line is inside', `\`\`\`${callMarkup}\n\`\`\``, false],
  ['markup touching closing fence newline is inside', `\`\`\`\n${callMarkup}\n\`\`\``, false],
  ['markup immediately before fence is outside', `${callMarkup}\n\`\`\``, true],
  ['terminal function markup recovers', `Before\n${functionMarkup}`, true],
  ['terminal JSON call recovers', `Before\n${callMarkup}`, true],
  ['trailing non-call markup recovers when terminal', `Before\n${trailingOnlyMarkup}  `, true],
  ['non-terminal non-call markup does not recover', `Before ${nonCallMarkup} After`, false],
  ['non-terminal call markup recovers', `Before ${callMarkup} After`, true],
  [
    'case-insensitive tags recover',
    `Before <TOOL_CALL>{"name":"x","arguments":{}}</TOOL_CALL>`,
    true,
  ],
  ['unclosed tool tag does not recover', `Before <tool_call>{"name":"x","arguments":{}}`, false],
  ['plain prose does not recover', prose, false],
];

describe('RunMetrics tool markup parity', () => {
  it.each(explicitCases)('matches legacy for %s', (_name, text, expected) => {
    const metrics = createMetrics();
    const legacy = legacyHasRecoverableToolMarkup(text, metrics);
    expect(legacy).toBe(expected);
    expect(metrics._hasRecoverableToolMarkup(text)).toBe(expected);
  });

  it('matches legacy fence classification at every text boundary', () => {
    const metrics = createMetrics();
    const fenceLines = [
      '```',
      '````',
      '`````',
      '~~~',
      '~~~~',
      ' ```',
      '  ```',
      '   ```',
      '    ```',
      '\t```',
      ' \t~~~',
      '```js',
      '~~~md',
      '``',
      '`',
      '```~',
      '~~~`',
      'inline ```',
      'x ~~~',
    ];
    const wrappers = [
      (fence) => `${fence}\n${callMarkup}\n${fence}`,
      (fence) => `${fence}${callMarkup}${fence}`,
      (fence) => `${fence}\r\n${nonCallMarkup} tail\r\n${fence}\r\n`,
      (fence) => `before\n${fence}\n${callMarkup}\n\n${fence}\nafter`,
      (fence) => `${fence}\n\`\`\`\n${callMarkup}\n~~~\n${fence}`,
      (fence) => `${fence}`,
    ];
    for (const fence of fenceLines) {
      for (const wrap of wrappers) {
        const text = wrap(fence);
        expect(metrics._hasRecoverableToolMarkup(text), JSON.stringify(text)).toBe(
          legacyHasRecoverableToolMarkup(text, metrics)
        );
        for (let index = 0; index <= text.length; index += 1) {
          expect(
            metrics._isInsideFencedCode(text, index),
            `${JSON.stringify(text)} @${index}`
          ).toBe(legacyIsInsideFencedCode(text, index));
        }
      }
    }
  });

  it('matches legacy for 577KB unique and repetitive non-call markup', () => {
    const metrics = createMetrics();
    const unique = `intro text ${Array.from(
      { length: 10_000 },
      (_, index) =>
        `<tool_call>note ${index} varies ${(index * 7919) % 100_000}</tool_call> filler ${index} `
    ).join('')}`;
    expect(unique.length).toBeGreaterThan(570_000);
    expect(legacyHasRecoverableToolMarkup(unique, metrics)).toBe(false);
    expect(metrics._hasRecoverableToolMarkup(unique)).toBe(false);

    const block = '<tool_call>note</tool_call> filler ';
    const repetitive = block.repeat(Math.ceil(577_000 / block.length));
    expect(repetitive.length).toBeGreaterThan(570_000);
    expect(legacyHasRecoverableToolMarkup(repetitive, metrics)).toBe(false);
    expect(metrics._hasRecoverableToolMarkup(repetitive)).toBe(false);
  }, 30_000);

  it('precomputes fence starts once and avoids per-occurrence slice/match rescans', () => {
    const metrics = createMetrics();
    const occurrences = 1_000;
    const blocks = Array.from(
      { length: occurrences },
      (_, index) => `<tool_call>note ${index}</tool_call> filler ${index} `
    ).join('');
    const text = `lead\n\`\`\`\ncode\n\`\`\`\n${blocks}tail`;
    const fenceSpy = vi.spyOn(metrics, '_fenceTokenStarts');
    const sliceSpy = vi.spyOn(String.prototype, 'slice');
    const matchSpy = vi.spyOn(String.prototype, 'match');
    let result;
    let fenceCalls;
    let sliceCalls;
    let matchCalls;
    try {
      result = metrics._hasRecoverableToolMarkup(text);
      fenceCalls = fenceSpy.mock.calls.length;
      sliceCalls = sliceSpy.mock.calls.length;
      matchCalls = matchSpy.mock.calls.length;
    } finally {
      fenceSpy.mockRestore();
      sliceSpy.mockRestore();
      matchSpy.mockRestore();
    }
    expect(result).toBe(false);
    expect(fenceCalls).toBe(1);
    expect(sliceCalls).toBe(0);
    expect(matchCalls).toBe(0);
  });
});
