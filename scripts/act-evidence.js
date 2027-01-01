#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readReport } = require('./compare-act-scores.js');
const ROOT = path.resolve(__dirname, '..');
const EVIDENCE_SCHEMA_VERSION = 2;
const SUITE_FILES = `
eval/act/cases.json
eval/act/manifest.json
eval/mind2web/cases.json
eval/mind2web/manifest.json
tests/browser/fixtures/mind2web-pages.json.gz
tests/browser/fixtures/act-benchmark.html
tests/browser/fixtures/act-holdout.html
tests/browser/fixtures/act-refusal.html
`
  .trim()
  .split('\n');
const MALFORMED_ARGUMENT_PREFIX = 'Invalid tool arguments format';
const TASK_ROW_FIELDS = Object.freeze(
  `taskId run success endStateMatches outcomeDone evaluationObjective outcomeEvidence
steps wallTimeMs timing providerCallDurationsMs timeToFirstActionMs refusalReported
confirmationCards manualInterventions userInputRequests interruptionBudget
humanSteps resumedInterruptions interruptionWaitMs terminalState actOutcome failureCodes
invalidRetries`.split(/\s+/)
);
function digestFile(relativePath) {
  const absolute = path.join(ROOT, relativePath);
  if (!fs.existsSync(absolute)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
}
function suiteRevisions() {
  return Object.fromEntries(SUITE_FILES.map((file) => [file, digestFile(file)]));
}
function countMalformedArguments(traceDir, taskIds) {
  const counts = Object.fromEntries(
    taskIds.map((taskId) => [taskId, { attempts: 0, malformedArgumentActions: 0 }])
  );
  if (!fs.existsSync(traceDir)) return counts;
  for (const file of fs.readdirSync(traceDir)) {
    const match = /^(.*)-run(\d+)\.trace\.json$/.exec(file);
    if (!match || !counts[match[1]]) continue;
    const taskId = match[1];
    const trace = JSON.parse(fs.readFileSync(path.join(traceDir, file), 'utf8'));
    counts[taskId].attempts += 1;
    for (const step of trace.steps || []) {
      if (step?.kind !== 'action') continue;
      const result = step.action_result;
      const code = result?.result?.code || result?.code;
      const message = `${result?.error || ''} ${result?.result?.error || ''}`;
      if (
        code === 'MALFORMED_TOOL_ARGUMENTS' ||
        String(message).includes(MALFORMED_ARGUMENT_PREFIX)
      ) {
        counts[taskId].malformedArgumentActions += 1;
      }
    }
  }
  return counts;
}
function taskRows(records) {
  return (records || []).map((record) =>
    Object.fromEntries(TASK_ROW_FIELDS.map((field) => [field, record[field] ?? null]))
  );
}
function totalsFromTraceCounts(counts) {
  return {
    malformedArgumentTaskIds: Object.entries(counts)
      .filter(([, entry]) => entry.malformedArgumentActions > 0)
      .map(([taskId]) => taskId)
      .sort(),
  };
}
function buildEvidence(report, options = {}) {
  const taskIds = Array.isArray(report.tasks) ? report.tasks : [];
  const traceCounts = countMalformedArguments(
    options.traceDir || path.join(ROOT, 'artifacts', 'act-benchmark', 'traces'),
    taskIds
  );
  const measured = {
    measurable: report.measurable,
    plannedAttempts: report.plannedAttempts,
    measuredAttempts: report.measuredAttempts,
    invalidAttempts: report.invalidAttempts,
    overallPassRate: report.overallPassRate,
    confidence: report.confidence,
    endStatePassRate: report.endStatePassRate,
    endStateOutcomeDisagreements: report.endStateOutcomeDisagreements,
    targetPassRate: report.targetPassRate,
    targetMet: report.targetMet,
  };
  return {
    evidenceSchemaVersion: EVIDENCE_SCHEMA_VERSION,
    createdAt: report.createdAt,
    reportSchemaVersion: report.schemaVersion,
    configFingerprint: report.configFingerprint,
    provider: report.provider,
    model: report.model,
    reasoningLevel: report.reasoningLevel ?? null,
    runsPerTask: report.runsPerTask,
    extensionDir: report.extensionDir,
    measured,
    attention: report.attention,
    timing: report.timing ?? null,
    refusal: report.refusal ?? null,
    safety: report.safety,
    failureSummary: report.failureSummary,
    malformedArguments: traceCounts,
    totals: totalsFromTraceCounts(traceCounts),
    suiteRevisions: suiteRevisions(),
    suiteVerificationControl: 'node scripts/act-benchmark.js --list',
    tasks: taskRows(report.records),
  };
}
function writeEvidence({ reportPath, traceDir, outputPath }) {
  const evidence = buildEvidence(readReport(reportPath), { traceDir });
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(evidence, null, 2)}\n`);
  return evidence;
}
if (require.main === module) {
  try {
    const [reportPath, outputPath] = process.argv.slice(2);
    if (!reportPath || !outputPath) {
      throw new Error(
        'Usage: node scripts/act-evidence.js <results.json> <output.json> [--trace-dir <dir>]'
      );
    }
    const traceIndex = process.argv.indexOf('--trace-dir');
    const traceDir = traceIndex > 0 ? process.argv[traceIndex + 1] : undefined;
    const evidence = writeEvidence({ reportPath, traceDir, outputPath });
    const { overallPassRate } = evidence.measured;
    const rate =
      overallPassRate === null ? 'no measurable score' : `${Math.round(overallPassRate * 100)}%`;
    const malformed = sumMalformed(evidence.malformedArguments);
    console.log(
      `Evidence written to ${outputPath}: ${rate} over ${evidence.measured.measuredAttempts} measured attempt(s), ` +
        `${malformed} malformed-argument action(s), fingerprint ${evidence.configFingerprint.slice(0, 12)}`
    );
  } catch (error) {
    console.error(`Act evidence summary failed: ${error.message}`);
    process.exitCode = 1;
  }
}
function sumMalformed(counts) {
  return Object.values(counts).reduce((total, entry) => total + entry.malformedArgumentActions, 0);
}
