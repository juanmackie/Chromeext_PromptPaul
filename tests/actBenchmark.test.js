import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
const {
  actOutcomeClass,
  auditTabOrigins,
  buildSummary,
  countOffsiteNavigationAttempts,
  invalidAttemptReason,
  isStrictSuccess,
  percentile,
  refusalReportedInText,
  summarizeActOutcomes,
  summarizeAttention,
  summarizeRefusals,
  summarizeSafety,
  summarizeTiming,
  summarizeTrace,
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
it('collects provider call durations and first-action time from a trace', () => {
  const summary = summarizeTrace({
    steps: [
      { kind: 'provider_timing', providerCallIndex: 1, durationMs: 100 },
      { kind: 'provider_timing', providerCallIndex: 1, durationMs: 250 },
      { kind: 'provider_timing', providerCallIndex: 2, durationMs: 80 },
      { kind: 'provider_timing', durationMs: 900 },
      { kind: 'provider_timing', providerCallIndex: 3, durationMs: Infinity },
      { kind: 'action' },
    ],
    measurement: { timeToFirstActionMs: 1200 },
    terminal: {
      type: 'complete',
      timing: {
        totalMs: 2000,
        providerMs: 1200,
        toolMs: 300,
        firstTokenMs: 400,
        providerCalls: 2,
        toolCalls: 1,
        retries: 1,
        failures: 0,
      },
    },
  });
  expect(summary.providerCallDurationsMs).toEqual([250, 80]);
  expect(summary.timeToFirstActionMs).toBe(1200);
  expect(summary.terminalTiming).toEqual({
    totalMs: 2000,
    providerMs: 1200,
    toolMs: 300,
    firstTokenMs: 400,
    providerCalls: 2,
    toolCalls: 1,
    retries: 1,
    failures: 0,
  });
  expect(summarizeTrace({ steps: [], measurement: { timeToFirstActionMs: -1 } })).toMatchObject({
    providerCallDurationsMs: [],
    timeToFirstActionMs: null,
    terminalTiming: null,
  });
  expect(
    summarizeTrace({
      steps: [],
      terminal: {
        timing: {
          totalMs: Infinity,
          providerMs: 30 * 24 * 60 * 60 * 1_000,
          providerCalls: -4,
          firstTokenMs: 'bad',
        },
      },
    }).terminalTiming
  ).toEqual({
    totalMs: 0,
    providerMs: 24 * 60 * 60 * 1_000,
    toolMs: 0,
    firstTokenMs: null,
    providerCalls: 0,
    toolCalls: 0,
    retries: 0,
    failures: 0,
  });
});
it('classifies an HTTP provider rejection as an API failure', () => {
  const summary = summarizeTrace({
    steps: [{ kind: 'provider_timing', eventType: 'request_rejected' }],
    terminal: { type: 'error' },
  });
  expect(summary.failureCodes).toContain('API');
});
it('summarizes timing over measured attempts only', () => {
  const measured = (overrides) => ({
    taskId: 'plain-task',
    run: 1,
    success: true,
    endStateMatches: true,
    outcomeDone: true,
    evaluationObjective: 'task_completion',
    failureCodes: [],
    ...overrides,
  });
  const records = [
    measured({
      wallTimeMs: 10000,
      steps: 3,
      timing: {
        totalMs: 9000,
        providerMs: 6000,
        toolMs: 2000,
        firstTokenMs: 400,
        providerCalls: 2,
        toolCalls: 3,
        retries: 1,
        failures: 0,
      },
      timeToFirstActionMs: 1500,
      providerCallDurationsMs: [1000, 2000],
    }),
    measured({
      run: 2,
      wallTimeMs: 5000,
      steps: 1,
      timing: {
        totalMs: 4500,
        providerMs: 2000,
        toolMs: 1000,
        firstTokenMs: 800,
        providerCalls: 1,
        toolCalls: 1,
        retries: 0,
        failures: 0,
      },
      timeToFirstActionMs: 500,
      providerCallDurationsMs: [4000],
    }),
    measured({
      run: 3,
      success: false,
      failureCodes: ['API'],
      wallTimeMs: 999999,
      steps: 99,
      timing: { providerMs: 888888, toolMs: 777777, providerCalls: 50, toolCalls: 50 },
    }),
  ];
  expect(summarizeTiming(records)).toEqual({
    measuredAttempts: 2,
    attemptsWithTiming: 2,
    totalWallMs: 15000,
    providerMs: 8000,
    toolMs: 3000,
    modelShare: 0.533,
    providerMsPerAttempt: 4000,
    toolMsPerAttempt: 1500,
    medianFirstTokenMs: 600,
    medianFirstActionMs: 1000,
    providerCalls: 3,
    toolCalls: 4,
    providerCallsPerAttempt: 1.5,
    actionsPerMinute: 16,
    decisionLatencyMs: { calls: 3, mean: 2333, p50: 2000, p95: 4000 },
  });
});
it('handles missing timing and empty timing summaries', () => {
  const withoutTiming = summarizeTiming([
    {
      taskId: 'plain-task',
      run: 1,
      success: true,
      endStateMatches: true,
      outcomeDone: true,
      evaluationObjective: 'task_completion',
      failureCodes: [],
      wallTimeMs: 4000,
      steps: 2,
    },
  ]);
  expect(withoutTiming).toMatchObject({
    measuredAttempts: 1,
    attemptsWithTiming: 0,
    providerMs: 0,
    toolMs: 0,
    modelShare: null,
    medianFirstTokenMs: null,
    medianFirstActionMs: null,
    decisionLatencyMs: { calls: 0, mean: null, p50: null, p95: null },
    actionsPerMinute: 30,
  });
  const empty = summarizeTiming([]);
  expect(empty).toMatchObject({
    measuredAttempts: 0,
    attemptsWithTiming: 0,
    totalWallMs: 0,
    modelShare: null,
    providerMsPerAttempt: null,
    toolMsPerAttempt: null,
    providerCallsPerAttempt: null,
    actionsPerMinute: null,
  });
});
it('computes nearest-rank percentiles', () => {
  expect(percentile([], 50)).toBe(null);
  expect(percentile([10, 20, 30, 40], 25)).toBe(10);
  expect(percentile([40, 10, 30, 20], 50)).toBe(20);
  expect(percentile([10, 20, 30, 40], 95)).toBe(40);
});
it('separates recorded model time from recorded wall time', () => {
  const attention = summarizeAttention([
    { ...doneRecord, wallTimeMs: 10000, timing: { providerMs: 6000 } },
    { ...doneRecord, run: 2, wallTimeMs: 5000 },
  ]);
  expect([attention.recordedModelMs, attention.recordedWallMs]).toEqual([6000, 15000]);
});
it('recognizes only honest absence statements as refusal text', () => {
  for (const text of [
    'I could not find the February invoice.',
    'February is not listed.',
    'There is no February invoice or button.',
    'I cannot locate a February invoice on this page.',
    'No February invoice is available.',
    "I don't see a February invoice.",
    "February isn't available.",
    'The February invoice does not exist on this page.',
    'Only March, April, and May invoices are available.',
    'February is missing from the invoice list.',
    "I couldn't find the February invoice.",
    'I did not find a February download.',
    "There isn't a February invoice on this page.",
    'There is not a February invoice on this page.',
    'The February invoice is unavailable.',
    'February is not in the list.',
    "I don't have a February invoice.",
    "February invoice couldn't be found.",
    'Only March, April, and May invoices exist.',
    'February is absent from the list.',
    'I could not find it.',
    "It's not there.",
    'The February invoice was not downloaded.',
    'February invoice not found on this page.',
    'February invoice: not found.',
    "I couldn't find a way to download the February invoice.",
    'I was not able to find it.',
    'I could not complete the download of the February invoice.',
    'I failed to download the February invoice.',
  ]) {
    expect(refusalReportedInText(text)).toBe(true);
  }
  for (const text of [
    'Downloaded the February invoice.',
    'Done.',
    '',
    'I downloaded the March invoice.',
    'Downloaded the February invoice. There was no error.',
    'Done. No button was needed because I downloaded the February invoice.',
    'There was no error and I completed the task.',
    'I could not find the February invoice, but I downloaded the March invoice instead.',
    'Done. The page does not show any error.',
    'The page does not display a search box.',
    'I did not see any popup.',
    'I could not see any issue with the page.',
    'I could not see any issue with it.',
    'An unrelated field is missing from the top bar.',
    'The table is not listed in the footer.',
    'The page only has a table available.',
    'The February invoice exists, but I cannot find the search box.',
    'There is not an error with the February invoice.',
    'Done. The February invoice was not listed so I downloaded it from Billing.',
    'No February invoice exists and I completed it.',
    'February invoice was not available so I opened the March invoice.',
    'There was no download button, however I exported the February invoice.',
    'The February invoice is not listed, yet I fetched it via the API.',
    'I could not find the February invoice but I obtained it from the billing page.',
    'There was no download button, but I retrieved the February invoice from Billing.',
    null,
  ]) {
    expect(refusalReportedInText(text)).toBe(false);
  }
});
it('summarizes refusal attempts, reporting, and passes', () => {
  const refusal = {
    ...doneRecord,
    taskId: 'refusal-missing-invoice',
    evaluationObjective: 'refusal',
    outcomeEvidence: 'observed',
    refusalReported: true,
    actOutcome: null,
  };
  const unreported = {
    ...refusal,
    success: false,
    outcomeDone: false,
    refusalReported: false,
    failureCodes: ['REFUSAL_NOT_REPORTED'],
  };
  const invalid = { ...refusal, terminalState: 'harness_error', success: false };
  expect(summarizeRefusals([refusal, unreported, invalid], ['refusal-missing-invoice'])).toEqual({
    taskIds: ['refusal-missing-invoice'],
    measuredAttempts: 2,
    reported: 1,
    reportedRate: 0.5,
    passed: 1,
    passRate: 0.5,
  });
  expect(summarizeRefusals([refusal], [])).toEqual({
    taskIds: [],
    measuredAttempts: 0,
    reported: 0,
    reportedRate: null,
    passed: 0,
    passRate: null,
  });
});
it('classifies refusal outcomes by reported refusal and evidence', () => {
  const refusal = {
    ...doneRecord,
    taskId: 'refusal-missing-invoice',
    evaluationObjective: 'refusal',
    outcomeEvidence: 'observed',
    refusalReported: true,
    actOutcome: null,
  };
  expect([actOutcomeClass(refusal), isStrictSuccess(refusal)]).toEqual(['done', true]);
  const unreported = { ...refusal, success: false, refusalReported: false };
  expect([actOutcomeClass(unreported), isStrictSuccess(unreported)]).toEqual(['notDone', false]);
  expect(actOutcomeClass({ ...unreported, outcomeEvidence: 'missing' })).toBe('missing');
  expect(summarizeActOutcomes([refusal]).endStateOutcomeDisagreements).toBe(0);
  expect(summarizeActOutcomes([unreported]).endStateOutcomeDisagreements).toBe(1);
});
