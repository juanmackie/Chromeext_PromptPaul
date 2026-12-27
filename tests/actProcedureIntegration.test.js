import { describe, expect, it, vi } from 'vitest';
import {
  buildReplayPreview,
  compileActProcedure,
  parseActProcedureFromMarkdown,
  replayActProcedure,
  serializeActProcedureBlock,
  spliceRepairedProcedure,
} from '../src/act/index.js';
import { generateSkillMarkdown, parseSkillMarkdown } from '../src/utils/skillParser.js';
import { pageActionReceipt } from './helpers/runOrchestrator.js';
import { same } from './helpers/assertions.js';
const origin = 'https://app.example.com';
const elements = [
  { index: 0, role: 'textbox', label: 'Filter issues', sensitive: false },
  { index: 1, role: 'button', label: 'Apply filter', sensitive: false },
  { index: 2, role: 'button', label: 'Archive matching', sensitive: false },
];
const state = (overrides = {}) => ({
  url: `${origin}/issues`,
  origin,
  snapshotId: 'snap-1',
  elements,
  ...overrides,
});
const receipt = (fields) => ({ disposition: 'delivered_verified', riskClass: 'low', ...fields });
const verifiedAction = () => vi.fn().mockResolvedValue({ disposition: 'delivered_verified' });
const replay = (procedure, deps, signal) =>
  replayActProcedure({
    procedure,
    values: { input_1: 'label:stale' },
    ...(signal ? { signal } : {}),
    deps,
  });
describe('Act procedure end-to-end SKILL.md round-trip and drift bailout', () => {
  function compileSampleProcedure() {
    const compiled = compileActProcedure({
      actOutcome: { status: 'done', reason: null },
      origin: `${origin}/issues?tab=open`,
      now: '2026-12-21T03:00:00.000Z',
      receipts: [
        receipt({
          tool: 'page_input',
          role: 'textbox',
          label: 'Filter issues',
          value: 'SECRET-USER-QUERY-MUST-NOT-PERSIST',
          expect: { type: 'value_set', hint: 'filter populated' },
        }),
        receipt({
          tool: 'page_click',
          role: 'button',
          label: 'Apply filter',
          expect: { type: 'state_change', hint: 'filtered list' },
        }),
        receipt({
          tool: 'page_click',
          role: 'button',
          label: 'Archive matching',
          riskClass: 'high',
          expect: { type: 'state_change', hint: 'archived' },
        }),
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
    expect(preview).toMatchObject({ origin, stepCount: 3, hasHighRisk: true });
    expect(JSON.stringify(preview)).not.toContain('label:stale');
    expect(preview.slots).toEqual([
      { key: 'input_1', label: 'Filter issues', provided: true, sensitive: false },
    ]);
    const requestConfirmation = vi.fn().mockResolvedValue(true);
    const executeAction = verifiedAction();
    const getState = vi.fn().mockResolvedValue(state());
    const result = await replay(parsed.procedure, { getState, executeAction, requestConfirmation });
    expect(result).toMatchObject({ status: 'done', llmCalls: 0, completedSteps: 3 });
    expect([executeAction, requestConfirmation].map((fn) => fn.mock.calls.length)).toEqual([3, 1]);
    expect(requestConfirmation.mock.calls[0][0].label).toBe('Archive matching');
  });
  it('bails out cleanly on single-step DOM drift with remainingSteps intact', async () => {
    const procedure = compileSampleProcedure();
    const executeAction = verifiedAction();
    const getState = vi.fn().mockResolvedValue(
      state({
        snapshotId: 'snap-drift',
        elements: [
          elements[0],
          { index: 1, role: 'button', label: 'Run filter', sensitive: false },
          elements[2],
        ],
      })
    );
    const result = await replay(procedure, { getState, executeAction });
    expect([result.status, result.reason]).toEqual(['bailout', 'target_missing']);
    same([result.failedStepIndex, result.completedSteps, result.uncertain], [1, 1, false]);
    expect(result.remainingSteps.map((s) => s.index)).toEqual([1, 2]);
    expect(executeAction).toHaveBeenCalledTimes(1);
  });
  it('marks bailout uncertain on delivered_unverified so callers never replay blindly', async () => {
    const procedure = compileSampleProcedure();
    const executeAction = vi
      .fn()
      .mockResolvedValueOnce({ disposition: 'delivered_verified' })
      .mockResolvedValueOnce({ disposition: 'delivered_unverified' });
    const getState = vi.fn().mockResolvedValue(state());
    const result = await replay(procedure, { getState, executeAction });
    expect([result.status, result.reason]).toEqual(['bailout', 'delivered_unverified']);
    expect([result.failedStepIndex, result.uncertain]).toEqual([1, true]);
    expect(result.remainingSteps.map((s) => s.index)).toEqual([1, 2]);
    expect(executeAction).toHaveBeenCalledTimes(2);
  });
  it('skips contradictory receipts with evidence.matched === false during compile', () => {
    const compiled = compileActProcedure({
      actOutcome: { status: 'done', reason: null },
      origin,
      now: '2026-12-21T03:00:00.000Z',
      receipts: [
        pageActionReceipt(
          'delivered_verified',
          { kind: 'declared_postcondition', matched: false },
          { tool: 'page_click', role: 'button', label: 'Apply filter', riskClass: 'low' }
        ),
        receipt({ tool: 'page_click', role: 'button', label: 'Reset' }),
      ],
    });
    expect([compiled.ok, compiled.procedure.steps.map((s) => s.label)]).toEqual([true, ['Reset']]);
  });
  it('awaits async policyCheck and rejects mismatched url vs origin or non-HTTP(S) origins', async () => {
    const procedure = compileSampleProcedure();
    const executeAction = verifiedAction();
    const getState = vi.fn().mockResolvedValue(state());
    const asyncBlocked = await replay(procedure, {
      getState,
      executeAction,
      policyCheck: async () => ({ decision: 'block' }),
    });
    expect([asyncBlocked.status, asyncBlocked.reason]).toEqual(['bailout', 'policy_blocked']);
    expect(executeAction).not.toHaveBeenCalled();
    const urlMismatch = await replay(procedure, {
      getState: vi.fn().mockResolvedValue(
        state({
          origin,
          url: 'https://evil.example.com/phish',
          snapshotId: 'snap-2',
          elements: [elements[0]],
        })
      ),
      executeAction,
    });
    expect([urlMismatch.status, urlMismatch.reason]).toEqual(['bailout', 'origin_mismatch']);
    expect(executeAction).not.toHaveBeenCalled();
    const nonHttp = await replay(
      { ...procedure, origin: 'data:text/html,hi' },
      {
        getState: vi.fn().mockResolvedValue(
          state({
            origin: 'null',
            url: 'data:text/html,hi',
            snapshotId: 'snap-3',
            elements: [elements[0]],
          })
        ),
        executeAction,
      }
    );
    expect([nonHttp.status, nonHttp.reason]).toEqual(['bailout', 'origin_mismatch']);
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
    const getState = vi.fn().mockResolvedValue(state());
    const uncertainPostcondition = await replay(procedure, { getState, executeAction });
    expect(uncertainPostcondition.status).toBe('bailout');
    expect(uncertainPostcondition.reason).toBe('delivered_unverified');
    expect(uncertainPostcondition.uncertain).toBe(true);
    expect(executeAction).toHaveBeenCalledTimes(2);
    const executeAfterAbort = vi.fn();
    const abortedMidConfirm = await replay(
      procedure,
      {
        getState,
        executeAction: executeAfterAbort,
        policyCheck: () => ({ decision: 'confirm' }),
        requestConfirmation: async () => {
          signal.aborted = true;
          return true;
        },
      },
      signal
    );
    expect([abortedMidConfirm.status, abortedMidConfirm.reason]).toEqual(['bailout', 'aborted']);
    expect(executeAfterAbort).not.toHaveBeenCalled();
  });
  it('splices a bailout repair back into SKILL.md without colliding valueSlot keys', async () => {
    const procedure = compileSampleProcedure();
    const executeAction = verifiedAction();
    const getState = vi.fn().mockResolvedValue(
      state({
        snapshotId: 'snap-drift',
        elements: [
          elements[0],
          { index: 1, role: 'button', label: 'Run filter', sensitive: false },
          elements[2],
        ],
      })
    );
    const bailout = await replay(procedure, { getState, executeAction });
    expect([bailout.status, bailout.failedStepIndex, bailout.completedSteps]).toEqual([
      'bailout',
      1,
      1,
    ]);
    const spliced = spliceRepairedProcedure({
      procedure,
      failedStepIndex: bailout.failedStepIndex,
      completedCount: bailout.completedSteps,
      origin,
      actOutcome: { status: 'done', reason: null },
      now: '2026-12-21T04:00:00.000Z',
      repairedReceipts: [
        receipt({ tool: 'page_input', role: 'textbox', label: 'Sort order', value: 'newest' }),
        receipt({ tool: 'page_click', role: 'button', label: 'Run filter' }),
      ],
    });
    expect(spliced.ok).toBe(true);
    expect(spliced.procedure.steps[0].valueSlot.key).toBe('input_1');
    expect(spliced.procedure.steps[1].valueSlot.key).toBe('input_2');
    const skillMd = generateSkillMarkdown({
      name: 'filter-and-archive-issues',
      description: 'Filter issues and archive matching entries.',
      instructions: `Repaired flow.\n\n${serializeActProcedureBlock(spliced.procedure)}`,
    });
    const parsedSkill = parseSkillMarkdown(skillMd);
    expect(parsedSkill.valid).toBe(true);
    expect(parseActProcedureFromMarkdown(parsedSkill.instructions)).toEqual({
      ok: true,
      procedure: spliced.procedure,
    });
  });
});
