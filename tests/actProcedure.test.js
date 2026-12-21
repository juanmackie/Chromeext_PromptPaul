/**
 * @fileoverview Act procedure compilation, strict validation, and SKILL.md
 * fenced-block round trips.
 * @module actProcedure.test
 */

import { describe, expect, it } from 'vitest';
import {
  ACT_PROCEDURE_FENCE,
  ACT_PROCEDURE_LIMITS,
  ACT_PROCEDURE_VERSION,
  ALLOWED_PROCEDURE_TOOLS,
  compileActProcedure,
  parseActProcedureFromMarkdown,
  serializeActProcedureBlock,
  validateActProcedure,
} from '../src/act/ActProcedure.js';

const FIXED_NOW = '2026-01-02T03:04:05.000Z';
const DONE_OUTCOME = { status: 'done', reason: null };

const verifiedReceipt = (overrides = {}) => ({
  tool: 'page_click',
  disposition: 'delivered_verified',
  role: 'button',
  label: 'Continue',
  riskClass: 'low',
  ...overrides,
});

function compile(receipts, overrides = {}) {
  return compileActProcedure({
    actOutcome: DONE_OUTCOME,
    origin: 'https://example.com',
    receipts,
    now: FIXED_NOW,
    ...overrides,
  });
}

function validProcedure() {
  const result = compile([verifiedReceipt()]);
  if (!result.ok) throw new Error(result.reason);
  return result.procedure;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

describe('Act procedure contract', () => {
  it('exposes the shared constants and limits', () => {
    expect(ACT_PROCEDURE_VERSION).toBe(1);
    expect(ACT_PROCEDURE_FENCE).toBe('promptpaul-procedure');
    expect(ACT_PROCEDURE_LIMITS).toEqual({
      maxSteps: 16,
      maxLabelChars: 160,
      maxRoleChars: 40,
      maxSlotKeyChars: 40,
      maxExpectHintChars: 120,
      maxSerializedChars: 12_000,
    });
    expect(Object.isFrozen(ACT_PROCEDURE_LIMITS)).toBe(true);
    expect(ALLOWED_PROCEDURE_TOOLS.size).toBe(5);
    for (const tool of [
      'page_click',
      'page_input',
      'page_set_value',
      'page_select',
      'page_open_link',
    ]) {
      expect(ALLOWED_PROCEDURE_TOOLS.has(tool)).toBe(true);
    }
    for (const tool of ['page_check', 'page_key', 'page_keypress', 'page_scroll']) {
      expect(ALLOWED_PROCEDURE_TOOLS.has(tool)).toBe(false);
    }
  });
});

describe('compileActProcedure', () => {
  it('compiles verified receipts into semantic steps with parameterized slots', () => {
    const result = compile([
      verifiedReceipt({
        tool: 'page_click',
        label: 'Open  account',
        role: 'Link',
        riskClass: 'medium',
        evidence: { kind: 'route_changed' },
      }),
      verifiedReceipt({
        tool: 'page_input',
        label: 'Email address',
        role: 'textbox',
        value: 'person@example.com',
        text: 'person@example.com',
        evidence: { kind: 'executor_observation', matched: true },
      }),
      verifiedReceipt({ tool: 'page_select', label: 'Country' }),
    ]);

    expect(result.ok).toBe(true);
    expect(result.procedure.version).toBe(1);
    expect(result.procedure.origin).toBe('https://example.com');
    expect(result.procedure.createdAt).toBe(FIXED_NOW);
    expect(result.procedure.steps).toHaveLength(3);

    expect(result.procedure.steps[0]).toEqual({
      index: 0,
      tool: 'page_click',
      role: 'link',
      label: 'Open account',
      valueSlot: null,
      expect: { type: 'url_change' },
      riskClass: 'medium',
    });
    expect(result.procedure.steps[1].valueSlot).toEqual({
      key: 'input_1',
      label: 'Email address',
      sensitive: false,
    });
    expect(result.procedure.steps[1].expect).toEqual({ type: 'value_set' });
    expect(result.procedure.steps[2].valueSlot).toEqual({
      key: 'select_1',
      label: 'Country',
      sensitive: false,
    });

    const serialized = JSON.stringify(result.procedure);
    expect(serialized).not.toContain('person@example.com');
  });

  it.each([
    ['blocked', { status: 'blocked', reason: 'sign_in_required' }],
    ['failed', { status: 'failed', reason: 'ambiguous' }],
    ['missing', undefined],
  ])('refuses a %s Act outcome', (_name, actOutcome) => {
    expect(compile([verifiedReceipt()], { actOutcome })).toMatchObject({
      ok: false,
      error: 'outcome_not_done',
    });
  });

  it('keeps only delivered_verified receipts with an allowed tool', () => {
    const result = compile([
      verifiedReceipt({ label: 'Kept' }),
      verifiedReceipt({ label: 'Not delivered', disposition: 'not_delivered' }),
      verifiedReceipt({ label: 'Unverified', disposition: 'delivered_unverified' }),
      verifiedReceipt({ label: 'Unknown tool', tool: 'page_get_state' }),
    ]);
    expect(result.ok).toBe(true);
    expect(result.procedure.steps).toHaveLength(1);
    expect(result.procedure.steps[0].label).toBe('Kept');
  });

  it('refuses when no verified allowed receipt remains', () => {
    expect(
      compile([
        verifiedReceipt({ disposition: 'delivered_unverified' }),
        verifiedReceipt({ tool: 'page_get_state' }),
      ])
    ).toMatchObject({ ok: false, error: 'no_steps' });
  });

  it('normalizes a full page URL to its origin', () => {
    const result = compile([verifiedReceipt()], {
      origin: 'https://example.com/path?q=1#fragment',
    });
    expect(result.ok).toBe(true);
    expect(result.procedure.origin).toBe('https://example.com');
  });

  it.each([
    'file:///tmp/page.html',
    'chrome-extension://abcdef/page.html',
    'ftp://example.com',
    'https://user:pass@example.com',
    '',
    'not a url',
  ])('refuses the origin %s', (origin) => {
    expect(compile([verifiedReceipt()], { origin })).toMatchObject({
      ok: false,
      error: 'invalid_origin',
    });
  });

  it.each([
    ['password field', { tool: 'page_input', label: 'Password' }],
    ['one-time code', { tool: 'page_input', label: 'One-time code' }],
    ['card number', { tool: 'page_input', label: 'Card number' }],
    ['sensitive flag', { label: 'Continue', sensitive: true }],
    ['bearer token', { label: 'Authorization Bearer abcdefghijklmnop' }],
    ['sk key', { label: 'sk-abcdefghijklmnop' }],
    ['github token', { label: 'ghp_abcdefghijklmnop' }],
    ['google key', { label: 'AIzaabcdefghijklmnop' }],
    ['slack token', { label: 'xoxb-1234567890-abcdef' }],
    ['secret assignment', { label: 'token=abcdef123456' }],
    [
      'secret hint',
      { label: 'Continue', expect: { type: 'url_change', hint: 'Bearer abcdefghijklmnop' } },
    ],
  ])('refuses a %s', (_name, overrides) => {
    expect(compile([verifiedReceipt(overrides)])).toMatchObject({
      ok: false,
      error: 'sensitive_step',
    });
  });

  it('enforces the step cap', () => {
    const atLimit = Array.from({ length: ACT_PROCEDURE_LIMITS.maxSteps }, (_, index) =>
      verifiedReceipt({ label: `Step ${index}` })
    );
    expect(compile(atLimit).ok).toBe(true);
    expect(compile([...atLimit, verifiedReceipt({ label: 'Step 16' })])).toMatchObject({
      ok: false,
      error: 'too_many_steps',
    });
  });

  it('bounds compiled labels and roles', () => {
    const result = compile([verifiedReceipt({ label: 'A'.repeat(400), role: 'B'.repeat(80) })]);
    expect(result.ok).toBe(true);
    expect(result.procedure.steps[0].label).toHaveLength(ACT_PROCEDURE_LIMITS.maxLabelChars);
    expect(result.procedure.steps[0].role).toHaveLength(ACT_PROCEDURE_LIMITS.maxRoleChars);
  });
});

describe('validateActProcedure', () => {
  it('accepts a compiled procedure and returns a canonical copy', () => {
    const procedure = validProcedure();
    expect(validateActProcedure(procedure)).toEqual({ ok: true, procedure });
  });

  it.each([
    'https://example.com/path',
    'https://example.com/?q=1',
    'https://example.com#fragment',
    'https://example.com:443',
    ' https://example.com',
    'https://user:pass@example.com',
    'ftp://example.com',
  ])('rejects the non-canonical origin %s', (origin) => {
    expect(validateActProcedure({ ...validProcedure(), origin })).toMatchObject({ ok: false });
  });

  it.each(['selector', 'xpath', 'value', 'rawValue', 'coords', 'x', 'y', 'frameId', 'snapshotId'])(
    'rejects the forbidden step key %s',
    (key) => {
      const procedure = clone(validProcedure());
      procedure.steps[0][key] = 'forbidden';
      const result = validateActProcedure(procedure);
      expect(result.ok).toBe(false);
      expect(result.error).toContain(key);
    }
  );

  it('rejects sensitive or secret-shaped stored text', () => {
    const sensitive = clone(validProcedure());
    sensitive.steps[0].label = 'Password';
    expect(validateActProcedure(sensitive).ok).toBe(false);

    const secretHint = clone(validProcedure());
    secretHint.steps[0].expect = { type: 'url_change', hint: 'Bearer abcdefghijklmnop' };
    expect(validateActProcedure(secretHint).ok).toBe(false);
  });

  it('rejects over-bound or unnormalized strings', () => {
    const mutations = [
      (procedure) => {
        procedure.steps[0].label = 'x'.repeat(ACT_PROCEDURE_LIMITS.maxLabelChars + 1);
      },
      (procedure) => {
        procedure.steps[0].role = 'x'.repeat(ACT_PROCEDURE_LIMITS.maxRoleChars + 1);
      },
      (procedure) => {
        procedure.steps[0].label = '  spaced  ';
      },
      (procedure) => {
        procedure.steps[0].valueSlot = {
          key: 'k'.repeat(ACT_PROCEDURE_LIMITS.maxSlotKeyChars + 1),
          label: 'Field',
          sensitive: false,
        };
      },
      (procedure) => {
        procedure.steps[0].expect = {
          type: 'url_change',
          hint: 'h'.repeat(ACT_PROCEDURE_LIMITS.maxExpectHintChars + 1),
        };
      },
    ];
    for (const mutate of mutations) {
      const procedure = clone(validProcedure());
      mutate(procedure);
      expect(validateActProcedure(procedure).ok).toBe(false);
    }
  });

  it('rejects structural drift', () => {
    const mutations = [
      (procedure) => {
        procedure.version = 2;
      },
      (procedure) => {
        procedure.steps = [];
      },
      (procedure) => {
        procedure.createdAt = 'yesterday';
      },
      (procedure) => {
        procedure.steps[0].index = 3;
      },
      (procedure) => {
        procedure.steps[0].tool = 'page_eval';
      },
      (procedure) => {
        procedure.steps[0].riskClass = 'critical';
      },
      (procedure) => {
        procedure.steps[0].expect = { type: 'navigate' };
      },
      (procedure) => {
        procedure.steps[0].valueSlot = { key: 'input_1', label: 'Field', sensitive: false };
      },
      (procedure) => {
        procedure.steps[0].extra = true;
      },
    ];
    for (const mutate of mutations) {
      const procedure = clone(validProcedure());
      mutate(procedure);
      expect(validateActProcedure(procedure).ok).toBe(false);
    }
  });
});

describe('SKILL.md procedure blocks', () => {
  it('round-trips serialize -> parse', () => {
    const procedure = validProcedure();
    const block = serializeActProcedureBlock(procedure);
    expect(block.startsWith(`\`\`\`${ACT_PROCEDURE_FENCE}\n`)).toBe(true);
    expect(block.endsWith('\n```')).toBe(true);

    const markdown = `# Skill\n\nIntro text.\n\n${block}\n\nTrailing text.\n`;
    expect(parseActProcedureFromMarkdown(markdown)).toEqual({ ok: true, procedure });
  });

  it('returns null when no procedure block is present', () => {
    expect(parseActProcedureFromMarkdown('# Skill\n\nNo procedure here.')).toBeNull();
    expect(parseActProcedureFromMarkdown('```js\nconsole.log(1)\n```')).toBeNull();
    expect(parseActProcedureFromMarkdown('')).toBeNull();
    expect(parseActProcedureFromMarkdown(null)).toBeNull();
  });

  it('rejects malformed, structurally invalid, or oversized blocks', () => {
    expect(parseActProcedureFromMarkdown('```promptpaul-procedure\n{not json}\n```')).toMatchObject(
      { ok: false }
    );
    expect(
      parseActProcedureFromMarkdown('```promptpaul-procedure\n{"version":2}\n```')
    ).toMatchObject({ ok: false });

    const oversized =
      '```promptpaul-procedure\n' +
      ' '.repeat(ACT_PROCEDURE_LIMITS.maxSerializedChars) +
      JSON.stringify(validProcedure()) +
      '\n```';
    expect(parseActProcedureFromMarkdown(oversized)).toMatchObject({ ok: false });
  });

  it('refuses to serialize an invalid procedure', () => {
    const procedure = clone(validProcedure());
    procedure.steps[0].tool = 'page_eval';
    expect(() => serializeActProcedureBlock(procedure)).toThrow(TypeError);
  });
});
