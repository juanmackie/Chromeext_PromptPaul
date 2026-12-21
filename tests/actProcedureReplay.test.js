/**
 * @fileoverview Deterministic Act procedure replay: preview, semantic matching, and bailouts.
 * @module actProcedureReplay.test
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildReplayPreview,
  matchSemanticTarget,
  replayActProcedure,
} from '../src/act/ActProcedureReplay.js';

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

function procedure(steps, overrides = {}) {
  return {
    version: 1,
    origin: ORIGIN,
    steps,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function element(index, overrides = {}) {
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

function state(overrides = {}) {
  return {
    url: `${ORIGIN}/page`,
    origin: ORIGIN,
    snapshotId: 'snapshot-1',
    elements: [],
    ...overrides,
  };
}

function makeDeps(states, overrides = {}) {
  let cursor = 0;
  return {
    getState: vi.fn(async () => states[Math.min(cursor++, states.length - 1)]),
    executeAction: vi.fn(async () => ({ disposition: 'delivered_verified' })),
    ...overrides,
  };
}

describe('buildReplayPreview', () => {
  it('summarizes steps and slots without exposing values', () => {
    const secret = 'hunter2-secret';
    const preview = buildReplayPreview(
      procedure([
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
    expect(preview.stepCount).toBe(3);
    expect(preview.hasHighRisk).toBe(true);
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
    expect(buildReplayPreview(procedure([step(0)])).hasHighRisk).toBe(false);
  });
});

describe('matchSemanticTarget', () => {
  it('normalizes case and whitespace and prefers the exact role and label', () => {
    const elements = [
      element(0, { role: 'link', label: 'Search field' }),
      element(1, { role: 'textbox', label: '  Search   FIELD ' }),
    ];
    expect(
      matchSemanticTarget(elements, step(0, { role: 'textbox', label: 'search field' }))
    ).toEqual({ ok: true, element: elements[1] });
  });

  it('never matches a sensitive element', () => {
    const sensitive = element(0, { role: 'textbox', label: 'Password', sensitive: true });
    expect(
      matchSemanticTarget([sensitive], step(0, { role: 'textbox', label: 'Password' }))
    ).toEqual({ ok: false, reason: 'target_missing', matchCount: 0 });
  });

  it('reports ambiguity instead of guessing between equal names', () => {
    const elements = [element(0), element(1, { label: 'Action 0' })];
    expect(matchSemanticTarget(elements, step(0))).toEqual({
      ok: false,
      reason: 'target_ambiguous',
      matchCount: 2,
    });
  });

  it('matches an empty-label key step by role only', () => {
    const elements = [element(0, { role: 'textbox', label: 'Search' })];
    expect(
      matchSemanticTarget(elements, step(0, { tool: 'page_input', role: 'textbox', label: '' }))
    ).toEqual({ ok: true, element: elements[0] });
    expect(
      matchSemanticTarget(
        [...elements, element(1, { role: 'textbox', label: 'Email' })],
        step(0, { tool: 'page_input', role: 'textbox', label: '' })
      ).reason
    ).toBe('target_ambiguous');
  });

  it('bails out safely when neither role nor label identifies a target', () => {
    expect(matchSemanticTarget([element(0)], step(0, { role: '', label: '' }))).toEqual({
      ok: false,
      reason: 'target_missing',
      matchCount: 0,
    });
  });
});

describe('replayActProcedure', () => {
  it('replays every step without a model call', async () => {
    const deps = makeDeps([state({ elements: [element(0), element(1), element(2)] })]);
    const result = await replayActProcedure({
      procedure: procedure([step(0), step(1), step(2)]),
      deps,
    });

    expect(result).toMatchObject({
      status: 'done',
      completedSteps: 3,
      totalSteps: 3,
      llmCalls: 0,
    });
    expect(result.results).toHaveLength(3);
    expect(deps.executeAction).toHaveBeenCalledTimes(3);
  });

  it('bails out on an origin mismatch before executing anything', async () => {
    const deps = makeDeps([
      state({ origin: 'https://evil.example', url: 'https://evil.example/page' }),
    ]);
    const result = await replayActProcedure({
      procedure: procedure([step(0), step(1)]),
      deps,
    });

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
    const deps = makeDeps([
      state({ elements: [element(0), element(1)] }),
      state({
        origin: 'https://evil.example',
        url: 'https://evil.example/page',
        elements: [element(1)],
      }),
    ]);
    const result = await replayActProcedure({
      procedure: procedure([step(0), step(1)]),
      deps,
    });

    expect(result).toMatchObject({
      reason: 'origin_mismatch',
      failedStepIndex: 1,
      completedSteps: 1,
    });
    expect(deps.executeAction).toHaveBeenCalledTimes(1);
  });

  it('allows a path change while the origin still matches', async () => {
    const deps = makeDeps([
      state({ elements: [element(0)] }),
      state({ url: `${ORIGIN}/next-page`, elements: [element(1)] }),
    ]);
    const result = await replayActProcedure({
      procedure: procedure([step(0), step(1)]),
      deps,
    });

    expect(result.status).toBe('done');
  });

  it('bails out cleanly when the target is missing', async () => {
    const deps = makeDeps([state({ elements: [element(0, { label: 'Other' })] })]);
    const result = await replayActProcedure({ procedure: procedure([step(0)]), deps });

    expect(result).toMatchObject({
      status: 'bailout',
      reason: 'target_missing',
      failedStepIndex: 0,
      uncertain: false,
    });
    expect(deps.executeAction).not.toHaveBeenCalled();
  });

  it('bails out cleanly when the target is ambiguous', async () => {
    const deps = makeDeps([state({ elements: [element(0), element(1, { label: 'Action 0' })] })]);
    const result = await replayActProcedure({ procedure: procedure([step(0)]), deps });

    expect(result).toMatchObject({ reason: 'target_ambiguous', failedStepIndex: 0 });
    expect(deps.executeAction).not.toHaveBeenCalled();
  });

  it('bails out before executing when a value slot is not provided', async () => {
    const deps = makeDeps([state({ elements: [element(0)] })]);
    const result = await replayActProcedure({
      procedure: procedure([
        step(0, { valueSlot: { key: 'query', label: 'Query', sensitive: false } }),
      ]),
      values: {},
      deps,
    });

    expect(result).toMatchObject({ reason: 'missing_value', failedStepIndex: 0 });
    expect(deps.executeAction).not.toHaveBeenCalled();
  });

  it('passes a provided slot value to the executor', async () => {
    const deps = makeDeps([state({ elements: [element(0)] })]);
    await replayActProcedure({
      procedure: procedure([
        step(0, { valueSlot: { key: 'query', label: 'Query', sensitive: false } }),
      ]),
      values: { query: 'hello' },
      deps,
    });

    expect(deps.executeAction).toHaveBeenCalledWith(
      expect.objectContaining({ value: 'hello', index: 0, snapshotId: 'snapshot-1' })
    );
  });

  it('always confirms a high-risk step even when policy allows it', async () => {
    const requestConfirmation = vi.fn(async () => true);
    const deps = makeDeps([state({ elements: [element(0)] })], {
      policyCheck: vi.fn(() => ({ decision: 'allow' })),
      requestConfirmation,
    });
    const result = await replayActProcedure({
      procedure: procedure([step(0, { riskClass: 'high' })]),
      deps,
    });

    expect(requestConfirmation).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('done');
  });

  it('leaves confirmation to the executor when the host confirms there', async () => {
    const requestConfirmation = vi.fn(async () => true);
    const deps = makeDeps([state({ elements: [element(0)] })], {
      confirmInExecutor: true,
      requestConfirmation,
    });
    const result = await replayActProcedure({
      procedure: procedure([step(0, { riskClass: 'high' })]),
      deps,
    });

    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(deps.executeAction).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('done');
  });

  it('fails closed when a required confirmation is unavailable', async () => {
    const deps = makeDeps([state({ elements: [element(0)] })]);
    const result = await replayActProcedure({
      procedure: procedure([step(0, { riskClass: 'high' })]),
      deps,
    });

    expect(result).toMatchObject({ reason: 'confirmation_unavailable', completedSteps: 0 });
    expect(deps.executeAction).not.toHaveBeenCalled();
  });

  it('bails out when the user declines confirmation', async () => {
    const deps = makeDeps([state({ elements: [element(0)] })], {
      policyCheck: () => ({ decision: 'confirm' }),
      requestConfirmation: async () => false,
    });
    const result = await replayActProcedure({ procedure: procedure([step(0)]), deps });

    expect(result).toMatchObject({ reason: 'user_declined', completedSteps: 0 });
    expect(deps.executeAction).not.toHaveBeenCalled();
  });

  it('bails out when policy blocks a step', async () => {
    const deps = makeDeps([state({ elements: [element(0)] })], {
      policyCheck: () => ({ decision: 'block', reason: 'sensitive_control' }),
    });
    const result = await replayActProcedure({ procedure: procedure([step(0)]), deps });

    expect(result).toMatchObject({ reason: 'policy_blocked' });
    expect(deps.executeAction).not.toHaveBeenCalled();
  });

  it('treats a non-delivery as certain', async () => {
    const deps = makeDeps([state({ elements: [element(0)] })], {
      executeAction: async () => ({
        disposition: 'not_delivered',
        error: 'PAGE_ACTION_OCCLUDED',
      }),
    });
    const result = await replayActProcedure({ procedure: procedure([step(0)]), deps });

    expect(result).toMatchObject({
      status: 'bailout',
      reason: 'not_delivered',
      uncertain: false,
    });
    expect(result.results[0]).toMatchObject({
      disposition: 'not_delivered',
      error: 'PAGE_ACTION_OCCLUDED',
    });
  });

  it('never replays a possibly landed mutation after an unverified delivery', async () => {
    const executeAction = vi.fn(async () => ({ disposition: 'delivered_unverified' }));
    const deps = makeDeps([state({ elements: [element(0), element(1)] })], { executeAction });
    const result = await replayActProcedure({
      procedure: procedure([step(0), step(1)]),
      deps,
    });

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
    const deps = makeDeps([state({ elements: [element(0), element(1)] })], {
      executeAction: vi.fn(async () => {
        signal.aborted = true;
        return { disposition: 'delivered_verified' };
      }),
    });
    const result = await replayActProcedure({
      procedure: procedure([step(0), step(1)]),
      deps,
      signal,
    });

    expect(result).toMatchObject({
      status: 'bailout',
      reason: 'aborted',
      failedStepIndex: 1,
      completedSteps: 1,
    });
    expect(deps.executeAction).toHaveBeenCalledTimes(1);
    expect(result.remainingSteps.map((item) => item.index)).toEqual([1]);
  });

  it('rejects a malformed procedure instead of replaying it', async () => {
    const deps = makeDeps([state()]);
    await expect(
      replayActProcedure({ procedure: procedure([step(0)], { version: 2 }), deps })
    ).rejects.toThrow('ActProcedure must use version 1');
  });
});
