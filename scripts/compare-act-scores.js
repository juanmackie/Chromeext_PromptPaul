#!/usr/bin/env node
const fs = require('fs');
function readReport(filePath) {
  const report = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const validTasks =
    Array.isArray(report.tasks) &&
    report.tasks.length > 0 &&
    new Set(report.tasks).size === report.tasks.length;
  const validRecords =
    Array.isArray(report.records) &&
    validTasks &&
    report.records.length === report.tasks.length * report.runsPerTask;
  if (
    !validTasks ||
    !validRecords ||
    !Number.isFinite(report.overallPassRate) ||
    report.overallPassRate < 0 ||
    report.overallPassRate > 1 ||
    !report.provider ||
    !report.model ||
    !Number.isInteger(report.runsPerTask) ||
    report.runsPerTask < 1
  ) {
    throw new Error(`Invalid Act benchmark report: ${filePath}`);
  }
  if (report.measurable === false) {
    throw new Error(
      `Act benchmark report is not a measured capability score (${report.invalidAttempts ?? 'unknown'} invalid attempt(s)): ${filePath}`
    );
  }
  return report;
}
function compareActScores(baseline, candidate) {
  const mismatchMessage =
    'Act benchmark reports must use the same model, tasks, provider, run count, and schema.';
  const sameTasks =
    baseline.tasks.length === candidate.tasks.length &&
    baseline.tasks.every((task, index) => task === candidate.tasks[index]);
  if (!sameTasks) throw new Error(mismatchMessage);
  for (const key of ['provider', 'model', 'runsPerTask', 'schemaVersion']) {
    if (baseline[key] !== candidate[key]) throw new Error(mismatchMessage);
  }
  return {
    baselinePassRate: baseline.overallPassRate,
    candidatePassRate: candidate.overallPassRate,
    passed: candidate.overallPassRate >= baseline.overallPassRate,
  };
}
if (require.main === module) {
  try {
    const [baselinePath, candidatePath] = process.argv.slice(2);
    if (!baselinePath || !candidatePath) {
      throw new Error('Usage: node scripts/compare-act-scores.js <baseline.json> <candidate.json>');
    }
    const result = compareActScores(readReport(baselinePath), readReport(candidatePath));
    console.log(
      `Act score: baseline ${Math.round(result.baselinePassRate * 100)}%, candidate ${Math.round(result.candidatePassRate * 100)}% — ${result.passed ? 'held or improved' : 'regressed'}`
    );
    if (!result.passed) process.exitCode = 1;
  } catch (error) {
    console.error(`Act score gate failed: ${error.message}`);
    process.exitCode = 1;
  }
}
module.exports = { compareActScores, readReport };
