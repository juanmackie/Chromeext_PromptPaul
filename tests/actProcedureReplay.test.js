import { expect, it, vi } from 'vitest';
import {
  buildReplayPreview,
  matchSemanticTarget,
  replayActProcedure,
} from '../src/act/ActProcedureReplay.js';
import { detectUnexpectedPageAlert } from '../src/act/ActPageSignals.js';
const previewOf = buildReplayPreview;
const matchTarget = matchSemanticTarget;
const replay = replayActProcedure;
import { match, same } from './helpers/assertions.js';
const ORIGIN = 'https://example.com';
function step(index, overrides = {}) {
  return {
    index,
    tool: 'page_click',
    role: 'button',
    label: `Action ${index}`,
    valueSlot: null,
    expect: null,
    riskClass: 'low',
    ...overrides,
  };
}
function proc(steps, overrides = {}) {
  return { version: 1, origin: ORIGIN, steps, createdAt: '2026-01-01T00:00:00.000Z', ...overrides };
}
function el(index, overrides = {}) {
  return {
    index,
    role: 'button',
    label: `Action ${index}`,
    text: '',
    ariaLabel: '',
    sensitive: false,
    ...overrides,
  };
}
function st(overrides = {}) {
  return {
    url: `${ORIGIN}/page`,
    origin: ORIGIN,
    snapshotId: 'snapshot-1',
    elements: [],
    ...overrides,
  };
}
function depsFor(states, overrides = {}) {
  let cursor = 0;
  return {
    getState: vi.fn(async () => states[Math.min(cursor++, states.length - 1)]),
    executeAction: vi.fn(async () => ({ disposition: 'delivered_verified' })),
    ...overrides,
  };
}
it('summarizes steps and slots without exposing values', () => {
  const secret = 'hunter2-secret';
  const preview = previewOf(
    proc([
      step(0),
      step(1, {
        tool: 'page_input',
        riskClass: 'high',
        valueSlot: { key: 'password', label: 'Password', sensitive: true },
      }),
      step(2, { valueSlot: { key: 'query', label: 'Search query', sensitive: false } }),
    ]),
    { password: secret }
  );
  expect(preview.origin).toBe(ORIGIN);
  expect([preview.stepCount, preview.hasHighRisk]).toEqual([3, true]);
  expect(preview.steps[1]).toEqual({
    index: 1,
    tool: 'page_input',
    role: 'button',
    label: 'Action 1',
    riskClass: 'high',
    valueSlot: { key: 'password', label: 'Password', provided: true, sensitive: true },
  });
  expect(preview.steps[0].valueSlot).toBeNull();
  expect(preview.slots).toEqual([
    { key: 'password', label: 'Password', provided: true, sensitive: true },
    { key: 'query', label: 'Search query', provided: false, sensitive: false },
  ]);
  expect(JSON.stringify(preview)).not.toContain(secret);
});
it('reports no high risk for an all-low procedure', () => {
  expect(previewOf(proc([step(0)])).hasHighRisk).toBe(false);
});
it('normalizes case and whitespace and prefers the exact role and label', () => {
  const elements = [
    el(0, { role: 'link', label: 'Search field' }),
    el(1, { role: 'textbox', label: '  Search   FIELD ' }),
  ];
  expect(matchTarget(elements, step(0, { role: 'textbox', label: 'search field' }))).toEqual({
    ok: true,
    element: elements[1],
  });
});
it('never matches a sensitive element', () => {
  const sensitive = el(0, { role: 'textbox', label: 'Password', sensitive: true });
  expect(matchTarget([sensitive], step(0, { role: 'textbox', label: 'Password' }))).toEqual({
    ok: false,
    reason: 'target_missing',
    matchCount: 0,
  });
});
it('reports ambiguity instead of guessing between equal names', () => {
  const elements = [el(0), el(1, { label: 'Action 0' })];
  same(matchTarget(elements, step(0)), { ok: false, reason: 'target_ambiguous', matchCount: 2 });
});
it('matches an empty-label key step by role only', () => {
  const elements = [el(0, { role: 'textbox', label: 'Search' })];
  expect(
    matchTarget(elements, step(0, { tool: 'page_input', role: 'textbox', label: '' }))
  ).toEqual({ ok: true, element: elements[0] });
  expect(
    matchTarget(
      [...elements, el(1, { role: 'textbox', label: 'Email' })],
      step(0, { tool: 'page_input', role: 'textbox', label: '' })
    ).reason
  ).toBe('target_ambiguous');
});
it('bails out safely when neither role nor label identifies a target', () => {
  expect(matchTarget([el(0)], step(0, { role: '', label: '' }))).toEqual({
    ok: false,
    reason: 'target_missing',
    matchCount: 0,
  });
});
it('replays every step without a model call', async () => {
  const deps = depsFor([st({ elements: [el(0), el(1), el(2)] })]);
  const result = await replay({ procedure: proc([step(0), step(1), step(2)]), deps });
  expect(result).toMatchObject({ status: 'done', completedSteps: 3, totalSteps: 3, llmCalls: 0 });
  expect(result.results).toHaveLength(3);
  expect(deps.executeAction).toHaveBeenCalledTimes(3);
});
it('bails out on an origin mismatch before executing anything', async () => {
  const deps = depsFor([st({ origin: 'https://evil.example', url: 'https://evil.example/page' })]);
  const result = await replay({ procedure: proc([step(0), step(1)]), deps });
  expect(result).toMatchObject({
    status: 'bailout',
    reason: 'origin_mismatch',
    failedStepIndex: 0,
    completedSteps: 0,
    uncertain: false,
  });
  expect(deps.executeAction).not.toHaveBeenCalled();
  expect(result.remainingSteps.map((item) => item.index)).toEqual([0, 1]);
});
it('re-checks the origin before every step', async () => {
  const deps = depsFor([
    st({ elements: [el(0), el(1)] }),
    st({ origin: 'https://evil.example', url: 'https://evil.example/page', elements: [el(1)] }),
  ]);
  const result = await replay({ procedure: proc([step(0), step(1)]), deps });
  match(result, { reason: 'origin_mismatch', failedStepIndex: 1, completedSteps: 1 });
  expect(deps.executeAction).toHaveBeenCalledTimes(1);
});
it('allows a path change while the origin still matches', async () => {
  const deps = depsFor([
    st({ elements: [el(0)] }),
    st({ url: `${ORIGIN}/next-page`, elements: [el(1)] }),
  ]);
  const result = await replay({ procedure: proc([step(0), step(1)]), deps });
  expect(result.status).toBe('done');
});
it('bails out cleanly when the target is missing', async () => {
  const deps = depsFor([st({ elements: [el(0, { label: 'Other' })] })]);
  const result = await replay({ procedure: proc([step(0)]), deps });
  expect(result).toMatchObject({
    status: 'bailout',
    reason: 'target_missing',
    failedStepIndex: 0,
    uncertain: false,
  });
  expect(deps.executeAction).not.toHaveBeenCalled();
});
it('bails out cleanly when the target is ambiguous', async () => {
  const deps = depsFor([st({ elements: [el(0), el(1, { label: 'Action 0' })] })]);
  const result = await replay({ procedure: proc([step(0)]), deps });
  expect(result).toMatchObject({ reason: 'target_ambiguous', failedStepIndex: 0 });
  expect(deps.executeAction).not.toHaveBeenCalled();
});
it('bails out before executing when a value slot is not provided', async () => {
  const deps = depsFor([st({ elements: [el(0)] })]);
  const result = await replay({
    procedure: proc([step(0, { valueSlot: { key: 'query', label: 'Query', sensitive: false } })]),
    values: {},
    deps,
  });
  expect(result).toMatchObject({ reason: 'missing_value', failedStepIndex: 0 });
  expect(deps.executeAction).not.toHaveBeenCalled();
});
it('passes a provided slot value to the executor', async () => {
  const deps = depsFor([st({ elements: [el(0)] })]);
  await replay({
    procedure: proc([step(0, { valueSlot: { key: 'query', label: 'Query', sensitive: false } })]),
    values: { query: 'hello' },
    deps,
  });
  expect(deps.executeAction).toHaveBeenCalledWith(
    expect.objectContaining({ value: 'hello', index: 0, snapshotId: 'snapshot-1' })
  );
});
it('always confirms a high-risk step even when policy allows it', async () => {
  const requestConfirmation = vi.fn(async () => true);
  const deps = depsFor([st({ elements: [el(0)] })], {
    policyCheck: vi.fn(() => ({ decision: 'allow' })),
    requestConfirmation,
  });
  const result = await replay({ procedure: proc([step(0, { riskClass: 'high' })]), deps });
  expect(requestConfirmation).toHaveBeenCalledTimes(1);
  expect(result.status).toBe('done');
});
it('leaves confirmation to the executor when the host confirms there', async () => {
  const requestConfirmation = vi.fn(async () => true);
  const deps = depsFor([st({ elements: [el(0)] })], {
    confirmInExecutor: true,
    requestConfirmation,
  });
  const result = await replay({ procedure: proc([step(0, { riskClass: 'high' })]), deps });
  expect(requestConfirmation).not.toHaveBeenCalled();
  expect(deps.executeAction).toHaveBeenCalledTimes(1);
  expect(result.status).toBe('done');
});
it('fails closed when a required confirmation is unavailable', async () => {
  const deps = depsFor([st({ elements: [el(0)] })]);
  const result = await replay({ procedure: proc([step(0, { riskClass: 'high' })]), deps });
  expect(result).toMatchObject({ reason: 'confirmation_unavailable', completedSteps: 0 });
  expect(deps.executeAction).not.toHaveBeenCalled();
});
it('bails out when the user declines confirmation', async () => {
  const deps = depsFor([st({ elements: [el(0)] })], {
    policyCheck: () => ({ decision: 'confirm' }),
    requestConfirmation: async () => false,
  });
  const result = await replay({ procedure: proc([step(0)]), deps });
  expect(result).toMatchObject({ reason: 'user_declined', completedSteps: 0 });
  expect(deps.executeAction).not.toHaveBeenCalled();
});
it('bails out when policy blocks a step', async () => {
  const deps = depsFor([st({ elements: [el(0)] })], {
    policyCheck: () => ({ decision: 'block', reason: 'sensitive_control' }),
  });
  const result = await replay({ procedure: proc([step(0)]), deps });
  expect(result).toMatchObject({ reason: 'policy_blocked' });
  expect(deps.executeAction).not.toHaveBeenCalled();
});
it('treats a non-delivery as certain', async () => {
  const deps = depsFor([st({ elements: [el(0)] })], {
    executeAction: async () => ({ disposition: 'not_delivered', error: 'PAGE_ACTION_OCCLUDED' }),
  });
  const result = await replay({ procedure: proc([step(0)]), deps });
  expect(result).toMatchObject({ status: 'bailout', reason: 'not_delivered', uncertain: false });
  match(result.results[0], { disposition: 'not_delivered', error: 'PAGE_ACTION_OCCLUDED' });
});
it('never replays a possibly landed mutation after an unverified delivery', async () => {
  const executeAction = vi.fn(async () => ({ disposition: 'delivered_unverified' }));
  const deps = depsFor([st({ elements: [el(0), el(1)] })], { executeAction });
  const result = await replay({ procedure: proc([step(0), step(1)]), deps });
  expect(result).toMatchObject({
    reason: 'delivered_unverified',
    uncertain: true,
    failedStepIndex: 0,
    completedSteps: 0,
  });
  expect(executeAction).toHaveBeenCalledTimes(1);
  expect(result.remainingSteps.map((item) => item.index)).toEqual([0, 1]);
});
it('stops cleanly when the signal aborts before the next step', async () => {
  const signal = { aborted: false };
  const deps = depsFor([st({ elements: [el(0), el(1)] })], {
    executeAction: vi.fn(async () => {
      signal.aborted = true;
      return { disposition: 'delivered_verified' };
    }),
  });
  const result = await replay({ procedure: proc([step(0), step(1)]), deps, signal });
  match(result, { status: 'bailout', reason: 'aborted', failedStepIndex: 1, completedSteps: 1 });
  expect(deps.executeAction).toHaveBeenCalledTimes(1);
  expect(result.remainingSteps.map((item) => item.index)).toEqual([1]);
});
it('rejects a malformed procedure instead of replaying it', async () => {
  const deps = depsFor([st()]);
  await expect(replay({ procedure: proc([step(0)], { version: 2 }), deps })).rejects.toThrow(
    'ActProcedure must use version 1'
  );
});
it('detects a newly appeared validation error on a page element', () => {
  const previous = st({ elements: [el(0)] });
  const next = st({
    elements: [el(0), el(1, { role: 'alert', label: '', text: 'Email is required' })],
  });
  expect(detectUnexpectedPageAlert(previous, next)).toEqual({
    detected: true,
    text: 'Email is required',
  });
});
it('ignores an error that was already present before the step', () => {
  const alert = el(1, { role: 'alert', label: '', text: 'Payment denied' });
  const previous = st({ elements: [el(0), alert] });
  const next = st({ elements: [el(0), alert, el(2, { label: 'Retry' })] });
  expect(detectUnexpectedPageAlert(previous, next)).toEqual({ detected: false, text: '' });
});
it('ignores benign zero-error phrases', () => {
  const previous = st({ elements: [el(0)] });
  for (const text of [
    '0 errors',
    'no errors',
    'no warnings',
    'without errors',
    'errors: 0',
    'failed: 0',
  ]) {
    const next = st({ elements: [el(0), el(1, { role: 'status', label: '', text })] });
    expect(detectUnexpectedPageAlert(previous, next)).toEqual({ detected: false, text: '' });
  }
});
it('never surfaces text from sensitive elements', () => {
  const previous = st({ elements: [el(0)] });
  const next = st({
    elements: [
      el(0),
      el(1, { role: 'alert', label: '', text: 'Invalid password', sensitive: true }),
    ],
  });
  expect(detectUnexpectedPageAlert(previous, next)).toEqual({ detected: false, text: '' });
});
it('bails out with remaining steps when a step triggers an unexpected alert', async () => {
  const executeAction = vi.fn(async () => ({ disposition: 'delivered_verified' }));
  const deps = depsFor(
    [
      st({ elements: [el(0), el(1)] }),
      st({
        elements: [
          el(0),
          el(1),
          el(2, { role: 'alert', label: '', text: 'Your session expired. Try again.' }),
        ],
      }),
    ],
    { executeAction }
  );
  const result = await replay({ procedure: proc([step(0), step(1)]), deps });
  expect(result).toMatchObject({
    status: 'bailout',
    reason: 'unexpected_alert',
    failedStepIndex: 0,
    completedSteps: 1,
    uncertain: false,
    alertText: 'Your session expired. Try again.',
  });
  expect(result.remainingSteps.map((item) => item.index)).toEqual([1]);
  expect(executeAction).toHaveBeenCalledTimes(1);
});
it('proceeds normally when no alert or only benign text appears', async () => {
  const benign = el(2, { role: 'status', label: '', text: '0 errors, no warnings' });
  const executeAction = vi.fn(async () => ({ disposition: 'delivered_verified' }));
  const deps = depsFor(
    [st({ elements: [el(0), el(1)] }), st({ elements: [el(0), el(1), benign] })],
    { executeAction }
  );
  const result = await replay({ procedure: proc([step(0), step(1)]), deps });
  expect(result).toMatchObject({ status: 'done', completedSteps: 2, totalSteps: 2 });
  expect(executeAction).toHaveBeenCalledTimes(2);
});
it('does not bail out when the alert text was already present before the step', async () => {
  const existing = el(2, { role: 'alert', label: '', text: 'Card denied' });
  const executeAction = vi.fn(async () => ({ disposition: 'delivered_verified' }));
  const deps = depsFor(
    [
      st({ elements: [el(0), el(1), existing] }),
      st({ elements: [el(0), el(1), existing, el(3, { label: 'Retry' })] }),
    ],
    { executeAction }
  );
  const result = await replay({ procedure: proc([step(0), step(1)]), deps });
  expect(result).toMatchObject({ status: 'done', completedSteps: 2 });
  expect(executeAction).toHaveBeenCalledTimes(2);
});
