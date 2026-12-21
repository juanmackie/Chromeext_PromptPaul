/**
 * @fileoverview End-to-end integration test for the compiled Act procedure
 * loop: compile verified receipts -> embed in SKILL.md via skillParser.js ->
 * parse back -> preview -> warm zero-LLM replay -> single-step drift bailout.
 * @module tests/actProcedureIntegration
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildReplayPreview,
  compileActProcedure,
  parseActProcedureFromMarkdown,
  replayActProcedure,
  serializeActProcedureBlock,
} from '../src/act/index.js';
import { generateSkillMarkdown, parseSkillMarkdown } from '../src/utils/skillParser.js';

describe('Act procedure end-to-end SKILL.md round-trip and drift bailout', () => {
  const origin = 'https://app.example.com';

  function compileSampleProcedure() {
    const compiled = compileActProcedure({
      actOutcome: { status: 'done', reason: null },
      origin: `${origin}/issues?tab=open`,
      now: '2026-12-21T03:00:00.000Z',
      receipts: [
        {
          tool: 'page_input',
          disposition: 'delivered_verified',
          role: 'textbox',
          label: 'Filter issues',
          riskClass: 'low',
          value: 'SECRET-USER-QUERY-MUST-NOT-PERSIST',
          expect: { type: 'value_set', hint: 'filter populated' },
        },
        {
          tool: 'page_click',
          disposition: 'delivered_verified',
          role: 'button',
          label: 'Apply filter',
          riskClass: 'low',
          expect: { type: 'state_change', hint: 'filtered list' },
        },
        {
          tool: 'page_click',
          disposition: 'delivered_verified',
          role: 'button',
          label: 'Archive matching',
          riskClass: 'high',
          expect: { type: 'state_change', hint: 'archived' },
        },
      ],
    });
    expect(compiled.ok).toBe(true);
    return compiled.procedure;
  }

  it('survives SKILL.md generation/parsing, previews cleanly, and replays with zero LLM calls', async () => {
    const procedure = compileSampleProcedure();
    const block = serializeActProcedureBlock(procedure);
    expect(block).not.toContain('SECRET-USER-QUERY-MUST-NOT-PERSIST');

    const skillMd = generateSkillMarkdown({
      name: 'filter-and-archive-issues',
      description: 'Filter issues and archive matching entries.',
      instructions: `Filter and archive issues.\n\n${block}`,
      options: { 'allowed-tools': 'page_input page_click', userInvocable: true },
    });

    const skill = parseSkillMarkdown(skillMd);
    expect(skill.valid).toBe(true);

    const parsed = parseActProcedureFromMarkdown(skill.instructions);
    expect(parsed).toEqual({ ok: true, procedure });

    const preview = buildReplayPreview(parsed.procedure, { input_1: 'label:stale' });
    expect(preview.origin).toBe(origin);
    expect(preview.stepCount).toBe(3);
    expect(preview.hasHighRisk).toBe(true);
    expect(JSON.stringify(preview)).not.toContain('label:stale');
    expect(preview.slots).toEqual([
      { key: 'input_1', label: 'Filter issues', provided: true, sensitive: false },
    ]);

    const requestConfirmation = vi.fn().mockResolvedValue(true);
    const executeAction = vi.fn().mockResolvedValue({ disposition: 'delivered_verified' });
    const getState = vi.fn().mockResolvedValue({
      url: `${origin}/issues`,
      origin,
      snapshotId: 'snap-1',
      elements: [
        { index: 0, role: 'textbox', label: 'Filter issues', sensitive: false },
        { index: 1, role: 'button', label: 'Apply filter', sensitive: false },
        { index: 2, role: 'button', label: 'Archive matching', sensitive: false },
      ],
    });

    const result = await replayActProcedure({
      procedure: parsed.procedure,
      values: { input_1: 'label:stale' },
      deps: { getState, executeAction, requestConfirmation },
    });

    expect(result.status).toBe('done');
    expect(result.llmCalls).toBe(0);
    expect(result.completedSteps).toBe(3);
    expect(executeAction).toHaveBeenCalledTimes(3);
    // Only the high-risk step requires an individual runtime confirmation.
    expect(requestConfirmation).toHaveBeenCalledTimes(1);
    expect(requestConfirmation.mock.calls[0][0].label).toBe('Archive matching');
  });

  it('bails out cleanly on single-step DOM drift with remainingSteps intact', async () => {
    const procedure = compileSampleProcedure();
    const executeAction = vi.fn().mockResolvedValue({ disposition: 'delivered_verified' });
    const getState = vi.fn().mockResolvedValue({
      url: `${origin}/issues`,
      origin,
      snapshotId: 'snap-drift',
      elements: [
        { index: 0, role: 'textbox', label: 'Filter issues', sensitive: false },
        // Drifted label on step 1: "Run filter" instead of "Apply filter"
        { index: 1, role: 'button', label: 'Run filter', sensitive: false },
        { index: 2, role: 'button', label: 'Archive matching', sensitive: false },
      ],
    });

    const result = await replayActProcedure({
      procedure,
      values: { input_1: 'label:stale' },
      deps: { getState, executeAction },
    });

    expect(result.status).toBe('bailout');
    expect(result.reason).toBe('target_missing');
    expect(result.failedStepIndex).toBe(1);
    expect(result.completedSteps).toBe(1);
    expect(result.uncertain).toBe(false);
    expect(result.remainingSteps.map((s) => s.index)).toEqual([1, 2]);
    expect(executeAction).toHaveBeenCalledTimes(1);
  });

  it('marks bailout uncertain on delivered_unverified so callers never replay blindly', async () => {
    const procedure = compileSampleProcedure();
    const executeAction = vi
      .fn()
      .mockResolvedValueOnce({ disposition: 'delivered_verified' })
      .mockResolvedValueOnce({ disposition: 'delivered_unverified' });
    const getState = vi.fn().mockResolvedValue({
      url: `${origin}/issues`,
      origin,
      snapshotId: 'snap-1',
      elements: [
        { index: 0, role: 'textbox', label: 'Filter issues', sensitive: false },
        { index: 1, role: 'button', label: 'Apply filter', sensitive: false },
        { index: 2, role: 'button', label: 'Archive matching', sensitive: false },
      ],
    });

    const result = await replayActProcedure({
      procedure,
      values: { input_1: 'label:stale' },
      deps: { getState, executeAction },
    });

    expect(result.status).toBe('bailout');
    expect(result.reason).toBe('delivered_unverified');
    expect(result.failedStepIndex).toBe(1);
    expect(result.uncertain).toBe(true);
    expect(result.remainingSteps.map((s) => s.index)).toEqual([1, 2]);
    expect(executeAction).toHaveBeenCalledTimes(2);
  });

  it('skips contradictory receipts with evidence.matched === false during compile', () => {
    const compiled = compileActProcedure({
      actOutcome: { status: 'done', reason: null },
      origin,
      now: '2026-12-21T03:00:00.000Z',
      receipts: [
        {
          tool: 'page_click',
          disposition: 'delivered_verified',
          role: 'button',
          label: 'Apply filter',
          riskClass: 'low',
          evidence: { kind: 'declared_postcondition', matched: false },
        },
        {
          tool: 'page_click',
          disposition: 'delivered_verified',
          role: 'button',
          label: 'Reset',
          riskClass: 'low',
        },
      ],
    });
    expect(compiled.ok).toBe(true);
    expect(compiled.procedure.steps.map((s) => s.label)).toEqual(['Reset']);
  });

  it('awaits async policyCheck and rejects mismatched url vs origin or non-HTTP(S) origins', async () => {
    const procedure = compileSampleProcedure();
    const executeAction = vi.fn().mockResolvedValue({ disposition: 'delivered_verified' });
    const getState = vi.fn().mockResolvedValue({
      url: `${origin}/issues`,
      origin,
      snapshotId: 'snap-1',
      elements: [{ index: 0, role: 'textbox', label: 'Filter issues', sensitive: false }],
    });

    const asyncBlocked = await replayActProcedure({
      procedure,
      values: { input_1: 'label:stale' },
      deps: {
        getState,
        executeAction,
        policyCheck: async () => ({ decision: 'block' }),
      },
    });
    expect(asyncBlocked.status).toBe('bailout');
    expect(asyncBlocked.reason).toBe('policy_blocked');
    expect(executeAction).not.toHaveBeenCalled();

    const urlMismatch = await replayActProcedure({
      procedure,
      values: { input_1: 'label:stale' },
      deps: {
        getState: vi.fn().mockResolvedValue({
          origin,
          url: 'https://evil.example.com/phish',
          snapshotId: 'snap-2',
          elements: [{ index: 0, role: 'textbox', label: 'Filter issues', sensitive: false }],
        }),
        executeAction,
      },
    });
    expect(urlMismatch.status).toBe('bailout');
    expect(urlMismatch.reason).toBe('origin_mismatch');
    expect(executeAction).not.toHaveBeenCalled();

    const nonHttp = await replayActProcedure({
      procedure: { ...procedure, origin: 'data:text/html,hi' },
      values: { input_1: 'label:stale' },
      deps: {
        getState: vi.fn().mockResolvedValue({
          origin: 'null',
          url: 'data:text/html,hi',
          snapshotId: 'snap-3',
          elements: [{ index: 0, role: 'textbox', label: 'Filter issues', sensitive: false }],
        }),
        executeAction,
      },
    });
    expect(nonHttp.status).toBe('bailout');
    expect(nonHttp.reason).toBe('origin_mismatch');
  });

  it('aborts before dispatch if signal fires during confirmation, and treats matched:false as uncertain', async () => {
    const procedure = compileSampleProcedure();
    const signal = { aborted: false };
    const executeAction = vi
      .fn()
      .mockResolvedValueOnce({ disposition: 'delivered_verified' })
      .mockResolvedValueOnce({
        disposition: 'delivered_verified',
        receipt: { evidence: { kind: 'declared_postcondition', matched: false } },
      });
    const getState = vi.fn().mockResolvedValue({
      url: `${origin}/issues`,
      origin,
      snapshotId: 'snap-1',
      elements: [
        { index: 0, role: 'textbox', label: 'Filter issues', sensitive: false },
        { index: 1, role: 'button', label: 'Apply filter', sensitive: false },
        { index: 2, role: 'button', label: 'Archive matching', sensitive: false },
      ],
    });

    const uncertainPostcondition = await replayActProcedure({
      procedure,
      values: { input_1: 'label:stale' },
      deps: { getState, executeAction },
    });
    expect(uncertainPostcondition.status).toBe('bailout');
    expect(uncertainPostcondition.reason).toBe('delivered_unverified');
    expect(uncertainPostcondition.uncertain).toBe(true);
    expect(executeAction).toHaveBeenCalledTimes(2);

    const executeAfterAbort = vi.fn();
    const abortedMidConfirm = await replayActProcedure({
      procedure,
      values: { input_1: 'label:stale' },
      signal,
      deps: {
        getState,
        executeAction: executeAfterAbort,
        policyCheck: () => ({ decision: 'confirm' }),
        requestConfirmation: async () => {
          signal.aborted = true;
          return true;
        },
      },
    });
    expect(abortedMidConfirm.status).toBe('bailout');
    expect(abortedMidConfirm.reason).toBe('aborted');
    expect(executeAfterAbort).not.toHaveBeenCalled();
  });
});
