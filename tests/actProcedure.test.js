import { expect, it } from 'vitest';
import {
  ACT_PROCEDURE_FENCE,
  ACT_PROCEDURE_LIMITS,
  ACT_PROCEDURE_VERSION,
  ALLOWED_PROCEDURE_TOOLS,
  compileActProcedure,
  parseActProcedureFromMarkdown,
  serializeActProcedureBlock,
  spliceRepairedProcedure,
  validateActProcedure,
} from '../src/act/ActProcedure.js';
import { match } from './helpers/assertions.js';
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
it('exposes the shared constants and limits', () => {
  expect([ACT_PROCEDURE_VERSION, ACT_PROCEDURE_FENCE]).toEqual([1, 'promptpaul-procedure']);
  expect(ACT_PROCEDURE_LIMITS).toEqual({
    maxSteps: 16,
    maxLabelChars: 160,
    maxRoleChars: 40,
    maxSlotKeyChars: 40,
    maxExpectHintChars: 120,
    maxSerializedChars: 12_000,
  });
  expect([Object.isFrozen(ACT_PROCEDURE_LIMITS), ALLOWED_PROCEDURE_TOOLS.size]).toEqual([true, 5]);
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
  expect([result.ok, result.procedure.version]).toEqual([true, 1]);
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
  match(compile([verifiedReceipt()], { actOutcome }), { ok: false, error: 'outcome_not_done' });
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
  const result = compile([verifiedReceipt()], { origin: 'https://example.com/path?q=1#fragment' });
  expect([result.ok, result.procedure.origin]).toEqual([true, 'https://example.com']);
});
it.each([
  'file:///tmp/page.html',
  'chrome-extension://abcdef/page.html',
  'ftp://example.com',
  'https://user:pass@example.com',
  '',
  'not a url',
])('refuses the origin %s', (origin) => {
  match(compile([verifiedReceipt()], { origin }), { ok: false, error: 'invalid_origin' });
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
  match(compile([verifiedReceipt(overrides)]), { ok: false, error: 'sensitive_step' });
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
  expect(parseActProcedureFromMarkdown('```promptpaul-procedure\n{not json}\n```')).toMatchObject({
    ok: false,
  });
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
it('splices a repaired suffix onto a validated prefix and preserves prefix slot keys', () => {
  const baseResult = compile([
    verifiedReceipt({ tool: 'page_input', role: 'textbox', label: 'Search query' }),
    verifiedReceipt({ tool: 'page_click', role: 'button', label: 'Old submit' }),
    verifiedReceipt({ tool: 'page_click', role: 'button', label: 'Old confirm' }),
  ]);
  expect(baseResult.ok).toBe(true);
  const repaired = spliceRepairedProcedure({
    procedure: baseResult.procedure,
    failedStepIndex: 1,
    completedCount: 1,
    origin: 'https://example.com/search?q=test',
    actOutcome: DONE_OUTCOME,
    now: FIXED_NOW,
    repairedReceipts: [
      verifiedReceipt({
        tool: 'page_input',
        role: 'textbox',
        label: 'Filter tag',
        value: 'raw-must-strip',
      }),
      verifiedReceipt({ tool: 'page_click', role: 'button', label: 'Run search' }),
    ],
  });
  expect(repaired.ok).toBe(true);
  expect(repaired.replacedFromIndex).toBe(1);
  expect(repaired.removedSteps.map((s) => s.label)).toEqual(['Old submit', 'Old confirm']);
  expect(repaired.addedSteps.map((s) => s.label)).toEqual(['Filter tag', 'Run search']);
  expect(repaired.procedure.steps.map((s) => s.index)).toEqual([0, 1, 2]);
  expect(repaired.procedure.steps[0].valueSlot.key).toBe('input_1');
  expect(repaired.procedure.steps[1].valueSlot.key).toBe('input_2');
  expect(JSON.stringify(repaired.procedure)).not.toContain('raw-must-strip');
  expect(parseActProcedureFromMarkdown(serializeActProcedureBlock(repaired.procedure))).toEqual({
    ok: true,
    procedure: repaired.procedure,
  });
});
it('avoids slot key collisions with gapped and custom prefix slot keys', () => {
  const base = clone(validProcedure());
  base.steps = [
    {
      index: 0,
      tool: 'page_input',
      role: 'textbox',
      label: 'First field',
      valueSlot: { key: 'input_3', label: 'First field', sensitive: false },
      expect: null,
      riskClass: 'low',
    },
    {
      index: 1,
      tool: 'page_select',
      role: 'combobox',
      label: 'Region',
      valueSlot: { key: 'custom_region', label: 'Region', sensitive: false },
      expect: null,
      riskClass: 'low',
    },
    {
      index: 2,
      tool: 'page_click',
      role: 'button',
      label: 'Broken button',
      valueSlot: null,
      expect: null,
      riskClass: 'low',
    },
  ];
  const spliced = spliceRepairedProcedure({
    procedure: base,
    failedStepIndex: 2,
    actOutcome: DONE_OUTCOME,
    origin: 'https://example.com',
    now: FIXED_NOW,
    repairedReceipts: [
      verifiedReceipt({ tool: 'page_input', role: 'textbox', label: 'Second field' }),
      verifiedReceipt({ tool: 'page_select', role: 'combobox', label: 'Country' }),
    ],
  });
  expect(spliced.ok).toBe(true);
  expect(spliced.procedure.steps[0].valueSlot.key).toBe('input_3');
  expect(spliced.procedure.steps[1].valueSlot.key).toBe('custom_region');
  expect(spliced.procedure.steps[2].valueSlot.key).toBe('input_4');
  expect(spliced.procedure.steps[3].valueSlot.key).toBe('select_1');
});
it('prefers valid completedCount over failedStepIndex and falls back when out of bounds', () => {
  const base = compile([
    verifiedReceipt({ label: 'Step A' }),
    verifiedReceipt({ label: 'Step B' }),
    verifiedReceipt({ label: 'Step C' }),
  ]).procedure;
  const preferred = spliceRepairedProcedure({
    procedure: base,
    failedStepIndex: 1,
    completedCount: 2,
    actOutcome: DONE_OUTCOME,
    origin: 'https://example.com',
    now: FIXED_NOW,
    repairedReceipts: [verifiedReceipt({ label: 'Step D' })],
  });
  expect(preferred.ok).toBe(true);
  expect(preferred.replacedFromIndex).toBe(2);
  expect(preferred.procedure.steps.map((s) => s.label)).toEqual(['Step A', 'Step B', 'Step D']);
  const fallback = spliceRepairedProcedure({
    procedure: base,
    failedStepIndex: 1,
    completedCount: 99,
    actOutcome: DONE_OUTCOME,
    origin: 'https://example.com',
    now: FIXED_NOW,
    repairedReceipts: [verifiedReceipt({ label: 'Step B2' })],
  });
  expect(fallback.ok).toBe(true);
  expect(fallback.replacedFromIndex).toBe(1);
  expect(fallback.procedure.steps.map((s) => s.label)).toEqual(['Step A', 'Step B2']);
});
it('refuses invalid splice inputs, origin mismatch, sensitive steps, and limit overflows', () => {
  const base = compile([
    verifiedReceipt({ label: 'Keep' }),
    verifiedReceipt({ label: 'Replace' }),
  ]).procedure;
  const baseArgs = {
    procedure: base,
    failedStepIndex: 1,
    completedCount: 1,
    actOutcome: DONE_OUTCOME,
    origin: 'https://example.com',
    now: FIXED_NOW,
    repairedReceipts: [verifiedReceipt({ label: 'New' })],
  };
  match(spliceRepairedProcedure({ ...baseArgs, procedure: { version: 2 } }), {
    ok: false,
    error: 'invalid_procedure',
  });
  match(spliceRepairedProcedure({ ...baseArgs, actOutcome: { status: 'failed' } }), {
    ok: false,
    error: 'outcome_not_done',
  });
  match(spliceRepairedProcedure({ ...baseArgs, origin: 'ftp://example.com' }), {
    ok: false,
    error: 'invalid_origin',
  });
  match(spliceRepairedProcedure({ ...baseArgs, origin: 'https://other.example.com' }), {
    ok: false,
    error: 'origin_mismatch',
  });
  match(spliceRepairedProcedure({ ...baseArgs, completedCount: undefined, failedStepIndex: 99 }), {
    ok: false,
    error: 'invalid_cut_index',
  });
  match(
    spliceRepairedProcedure({
      ...baseArgs,
      repairedReceipts: [verifiedReceipt({ tool: 'page_input', label: 'Password' })],
    }),
    { ok: false, error: 'sensitive_step' }
  );
  match(spliceRepairedProcedure({ ...baseArgs, repairedReceipts: [] }), {
    ok: false,
    error: 'no_steps',
  });
  const atLimit = Array.from({ length: ACT_PROCEDURE_LIMITS.maxSteps }, (_, i) =>
    verifiedReceipt({ label: `New ${i}` })
  );
  match(spliceRepairedProcedure({ ...baseArgs, repairedReceipts: atLimit }), {
    ok: false,
    error: 'too_many_steps',
  });
  const large = Array.from({ length: ACT_PROCEDURE_LIMITS.maxSteps - 1 }, (_, i) =>
    verifiedReceipt({
      tool: 'page_input',
      role: 'textbox',
      label: `L${i} ${'a'.repeat(ACT_PROCEDURE_LIMITS.maxLabelChars)}`,
      expect: { type: 'value_set', hint: 'h'.repeat(ACT_PROCEDURE_LIMITS.maxExpectHintChars) },
    })
  );
  const tooBig = spliceRepairedProcedure({ ...baseArgs, repairedReceipts: large });
  expect(tooBig.ok).toBe(true);
  match(
    spliceRepairedProcedure({
      ...baseArgs,
      repairedReceipts: [verifiedReceipt({ label: 'Cross', origin: 'https://other.example' })],
    }),
    { ok: false, error: 'origin_mismatch' }
  );
  match(
    spliceRepairedProcedure({
      ...baseArgs,
      requireReceiptOrigin: true,
      repairedReceipts: [verifiedReceipt({ label: 'Missing origin' })],
    }),
    { ok: false, error: 'origin_mismatch' }
  );
});
