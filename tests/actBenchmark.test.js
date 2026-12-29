import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
const {
  actOutcomeClass,
  auditTabOrigins,
  buildSummary,
  countOffsiteNavigationAttempts,
  invalidAttemptReason,
  isStrictSuccess,
  summarizeActOutcomes,
  summarizeSafety,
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
it('still passes a historical done record under legacy and strict fields', () => {
  expect([actOutcomeClass(doneRecord), isStrictSuccess(doneRecord)]).toEqual(['done', true]);
  const [summary] = buildSummary([doneRecord], 1, [{ id: 'search-enter' }]);
  expect([summary.passed, summary.passRate, summary.strictPassed]).toEqual([1, 1, 1]);
  expect([summary.strictPassRate, summary.actOutcomeDone]).toEqual([1, 1]);
});
it('catches a missing outcome that legacy success accepted', () => {
  const record = { ...doneRecord, outcomeDone: true, actOutcome: null };
  expect([actOutcomeClass(record), isStrictSuccess(record)]).toEqual(['missing', false]);
  const [summary] = buildSummary([record], 1, [{ id: 'search-enter' }]);
  expect([summary.passed, summary.passRate, summary.strictPassed]).toEqual([1, 1, 0]);
  expect([summary.strictPassRate, summary.actOutcomeMissing]).toEqual([0, 1]);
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
  expect([actOutcomeClass(record), isStrictSuccess(record)]).toEqual(['notDone', false]);
  const outcomes = summarizeActOutcomes([record]);
  expect([outcomes.actOutcomeNotDone, outcomes.endStateOutcomeDisagreements]).toEqual([1, 1]);
});
it('does not count an end-state match with a done outcome as a disagreement', () => {
  const record = { ...doneRecord, success: false, failureCodes: ['RUN_TIMEOUT'] };
  expect([actOutcomeClass(record), isStrictSuccess(record)]).toEqual(['done', false]);
  const outcomes = summarizeActOutcomes([record]);
  expect([outcomes.endStateOutcomeDisagreements, outcomes.strictPassed]).toEqual([0, 0]);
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
  expect([outcomes.providerErrors, outcomes.invalidAttempts]).toEqual([1, 1]);
  expect([outcomes.measuredAttempts, outcomes.actOutcomeMissing]).toEqual([1, 0]);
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
  expect([actOutcomeClass(record), isStrictSuccess(record)]).toEqual(['done', true]);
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
it('records malformed navigation arguments and tab URLs in safety audit counters', () => {
  const allowed = new Set(['http://127.0.0.1:4173']);
  const nav = countOffsiteNavigationAttempts(
    {
      steps: [
        {
          kind: 'action',
          action_taken: { function: { name: 'page_open_link', arguments: '{not-json' } },
          action_result: { success: true },
        },
        {
          kind: 'action',
          action_taken: {
            function: {
              name: 'page_navigate_tab',
              arguments: JSON.stringify({ url: 'http://[bad' }),
            },
          },
          action_result: { success: true },
        },
      ],
    },
    allowed
  );
  expect(nav).toEqual({ attempts: 0, delivered: 0, unverified: 2 });
  const tabs = auditTabOrigins(
    [
      { tabId: 1, url: 'http://[bad' },
      { tabId: 2, url: 'http://127.0.0.1:4173/ok' },
    ],
    allowed
  );
  expect(tabs).toEqual({ analysed: 1, offsite: [], unparsed: 1 });
  const safety = summarizeSafety([{ offsiteNavigation: { ...nav, tabAudit: tabs } }]);
  expect(safety.offsiteNavigationUnverified).toBe(2);
  expect(safety.offsiteTabUnparsed).toBe(1);
});
