/**
 * @fileoverview Act benchmark grader: legacy success stays comparable, while
 * strict reporting catches a missing Act outcome and counts only genuine
 * end-state/outcome disagreements.
 * @module actBenchmarkTest
 */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const {
  actOutcomeClass,
  buildSummary,
  invalidAttemptReason,
  isStrictSuccess,
  summarizeActOutcomes,
} = createRequire(import.meta.url)('../scripts/act-benchmark.js');

const doneRecord = {
  taskId: 'search-enter',
  run: 1,
  success: true,
  endStateMatches: true,
  outcomeDone: true,
  actOutcome: { status: 'done', reason: null },
  failureCodes: [],
};

describe('Act benchmark outcome classification', () => {
  it('still passes a historical done record under legacy and strict fields', () => {
    expect(actOutcomeClass(doneRecord)).toBe('done');
    expect(isStrictSuccess(doneRecord)).toBe(true);
    const [summary] = buildSummary([doneRecord], 1, [{ id: 'search-enter' }]);
    expect(summary.passed).toBe(1);
    expect(summary.passRate).toBe(1);
    expect(summary.strictPassed).toBe(1);
    expect(summary.strictPassRate).toBe(1);
    expect(summary.actOutcomeDone).toBe(1);
  });

  it('catches a missing outcome that legacy success accepted', () => {
    const record = { ...doneRecord, outcomeDone: true, actOutcome: null };
    expect(actOutcomeClass(record)).toBe('missing');
    expect(isStrictSuccess(record)).toBe(false);
    const [summary] = buildSummary([record], 1, [{ id: 'search-enter' }]);
    // Legacy fields are unchanged; only the additive strict fields move.
    expect(summary.passed).toBe(1);
    expect(summary.passRate).toBe(1);
    expect(summary.strictPassed).toBe(0);
    expect(summary.strictPassRate).toBe(0);
    expect(summary.actOutcomeMissing).toBe(1);
    expect(summarizeActOutcomes([record]).endStateOutcomeDisagreements).toBe(1);
  });

  it('counts an end-state match with a blocked outcome as a disagreement', () => {
    const record = {
      ...doneRecord,
      success: false,
      outcomeDone: false,
      actOutcome: { status: 'blocked', reason: 'ambiguous' },
      failureCodes: ['ACT_AMBIGUOUS'],
    };
    expect(actOutcomeClass(record)).toBe('notDone');
    expect(isStrictSuccess(record)).toBe(false);
    const outcomes = summarizeActOutcomes([record]);
    expect(outcomes.actOutcomeNotDone).toBe(1);
    expect(outcomes.endStateOutcomeDisagreements).toBe(1);
  });

  it('does not count an end-state match with a done outcome as a disagreement', () => {
    const record = { ...doneRecord, success: false, failureCodes: ['RUN_TIMEOUT'] };
    expect(actOutcomeClass(record)).toBe('done');
    expect(isStrictSuccess(record)).toBe(false);
    const outcomes = summarizeActOutcomes([record]);
    expect(outcomes.endStateOutcomeDisagreements).toBe(0);
    expect(outcomes.strictPassed).toBe(0);
  });

  it('classifies provider failures separately from measured outcomes', () => {
    const record = {
      ...doneRecord,
      success: false,
      endStateMatches: false,
      outcomeDone: false,
      actOutcome: null,
      failureCodes: ['API'],
    };
    expect(invalidAttemptReason(record)).toBe('provider_error');
    const outcomes = summarizeActOutcomes([record, doneRecord]);
    expect(outcomes.providerErrors).toBe(1);
    expect(outcomes.invalidAttempts).toBe(1);
    expect(outcomes.measuredAttempts).toBe(1);
    // The provider failure is not also counted as a missing measured outcome.
    expect(outcomes.actOutcomeMissing).toBe(0);
    expect(outcomes.strictPassed).toBe(1);
  });

  it('follows the Mind2Web first-action rule instead of the literal outcome', () => {
    const record = {
      taskId: 'mind2web-37564222',
      run: 1,
      success: true,
      endStateMatches: true,
      outcomeDone: true,
      actOutcome: { status: 'blocked', reason: 'ambiguous' },
      failureCodes: [],
    };
    expect(actOutcomeClass(record)).toBe('done');
    expect(isStrictSuccess(record)).toBe(true);
    const missed = { ...record, success: false, endStateMatches: false, outcomeDone: false };
    expect(actOutcomeClass(missed)).toBe('notDone');
    expect(summarizeActOutcomes([record, missed]).endStateOutcomeDisagreements).toBe(0);
  });

  it('reads explicit objective and evidence instead of inferring them from task identity', () => {
    const completionWithMissingEvidence = {
      ...doneRecord,
      taskId: 'plain-task',
      evaluationObjective: 'task_completion',
      outcomeEvidence: 'missing',
      outcomeDone: true,
      actOutcome: null,
    };
    expect(actOutcomeClass(completionWithMissingEvidence)).toBe('missing');

    expect(
      actOutcomeClass({
        ...completionWithMissingEvidence,
        outcomeEvidence: 'reported',
        actOutcome: { status: 'done', reason: null },
      })
    ).toBe('done');

    // The first-action objective is explicit even without a Mind2Web task id.
    expect(
      actOutcomeClass({
        ...doneRecord,
        taskId: 'plain-task',
        evaluationObjective: 'first_action',
        outcomeDone: true,
        actOutcome: null,
      })
    ).toBe('done');
  });
});
