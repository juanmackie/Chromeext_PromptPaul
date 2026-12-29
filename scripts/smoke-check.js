const fs = require('fs');
const path = require('path');
const { collectManifestFiles } = require('./manifest-files');
const repoRoot = process.cwd();
const errors = [];
const inspectDist =
  process.argv.includes('--require-dist') || fs.existsSync(path.join(repoRoot, 'dist'));
function readJson(relativePath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'));
  } catch (error) {
    errors.push(`Failed to read ${relativePath}: ${error.message}`);
    return null;
  }
}
const manifest = readJson('manifest.json');
if (manifest) {
  for (const file of collectManifestFiles(manifest)) {
    if (!fs.existsSync(path.join(repoRoot, file))) {
      errors.push(`Manifest references file that does not exist: missing ${file}`);
    }
  }
}
const EVAL_ONLY_MARKERS = [
  'TEST_RUN_TASK',
  'TEST_INSPECT_PAGE',
  'TEST_GET_TRACE',
  'setEvalTraceActionCallback',
  'prediction_captured',
];
const EVAL_NOOP_MODULES = ['src/utils/evalHook.js', 'src/utils/evalTrace.js'];
const EVAL_VARIANT_MODULES = ['src/utils/evalHook.eval.js', 'src/utils/evalTrace.eval.js'];
function assertNoEvaluationMarkers(baseDir, relativePath) {
  const prefix = baseDir === repoRoot ? '' : 'dist/';
  let source;
  try {
    source = fs.readFileSync(path.join(baseDir, relativePath), 'utf8');
  } catch (error) {
    errors.push(`Failed to read ${prefix}${relativePath}: ${error.message}`);
    return;
  }
  for (const marker of EVAL_ONLY_MARKERS) {
    if (source.includes(marker)) {
      errors.push(`${prefix}${relativePath} contains evaluation-only marker "${marker}"`);
    }
  }
}
EVAL_NOOP_MODULES.forEach((file) => assertNoEvaluationMarkers(repoRoot, file));
if (inspectDist) {
  const distManifest = readJson('dist/manifest.json');
  const distRoot = path.join(repoRoot, 'dist');
  if (distManifest) {
    collectManifestFiles(distManifest).forEach((file) => {
      if (file.endsWith('.js')) assertNoEvaluationMarkers(distRoot, file);
    });
  }
  EVAL_NOOP_MODULES.forEach((file) => assertNoEvaluationMarkers(distRoot, file));
  EVAL_VARIANT_MODULES.forEach((file) => {
    if (fs.existsSync(path.join(distRoot, file))) {
      errors.push(`Production build contains evaluation variant dist/${file}`);
    }
  });
}
if (errors.length > 0) {
  console.error(`Smoke check failed:\n\n${errors.map((message) => `- ${message}`).join('\n')}`);
  process.exit(1);
}
console.log('Smoke check passed.');
