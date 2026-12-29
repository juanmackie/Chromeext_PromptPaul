#!/usr/bin/env node
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { isGeneratedRuntimeAsset, copyNpmRuntimeAssets } = require('./runtime-dependencies');
const { collectManifestFiles } = require('./manifest-files');
const repoRoot = process.cwd();
const args = process.argv.slice(2);
const ALLOWED_FLAGS = new Set(['--dev', '--eval', '--prod']);
const unknownFlags = args.filter((arg) => !ALLOWED_FLAGS.has(arg));
if (unknownFlags.length > 0) {
  console.error(`Unknown flag(s): ${unknownFlags.join(', ')}. Use --dev, --eval, or --prod.`);
  process.exit(1);
}
const flags = [...ALLOWED_FLAGS].filter((flag) => args.includes(flag));
if (flags.length > 1) {
  console.error('Choose exactly one of --dev, --eval, or --prod.');
  process.exit(1);
}
const isEval = args.includes('--eval');
const isDev = args.includes('--dev') || isEval;
const isProd = args.includes('--prod') || flags.length === 0;
const buildDir = path.join(repoRoot, isEval ? 'dist-eval' : isDev ? 'dist-dev' : 'dist');
const FILES_TO_COPY = `
manifest.json background.js chat.html chat.js options.html options.js request-mic.html request-mic.js
loadingManager.js themeUtils.js theme-toggle.js content_script_unified.js content_script_notch.js
content_script_act_feedback.js content_script_page_actions.js content_script_diagnostics.js
theme.css chat.css options.css loading-states.css ui-primitives.css
fonts/plus-jakarta-sans.woff2 fonts/plus-jakarta-sans-OFL.txt
`
  .trim()
  .split(/\s+/);
function readJson(relativePath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'));
  } catch (error) {
    console.error(`Failed to read ${relativePath}: ${error.message}`);
    process.exit(1);
  }
}
function validateManifest(manifest) {
  const errors = [];
  for (const key of ['name', 'version', 'manifest_version']) {
    if (!manifest[key]) errors.push(`Manifest missing "${key}"`);
  }
  if (manifest.manifest_version !== 3) errors.push('Manifest must be version 3');
  for (const file of collectManifestFiles(manifest)) {
    if (!fs.existsSync(path.join(repoRoot, file)) && !isGeneratedRuntimeAsset(file)) {
      errors.push(`Manifest references missing file: ${file}`);
    }
  }
  return errors;
}
function copyDir(src, dest) {
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (file) => !(isProd && path.basename(file) === 'AGENTS.md'),
  });
}
function copyFiles(manifest) {
  const files = [...FILES_TO_COPY];
  for (const file of collectManifestFiles(manifest)) if (!files.includes(file)) files.push(file);
  for (const file of files) {
    const srcPath = path.join(repoRoot, file);
    const destPath = path.join(buildDir, file);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    if (fs.existsSync(srcPath)) fs.copyFileSync(srcPath, destPath);
    else console.warn(`Warning: ${file} does not exist`);
  }
  for (const dir of ['src', 'libs', 'skills']) {
    const srcPath = path.join(repoRoot, dir);
    if (fs.existsSync(srcPath)) copyDir(srcPath, path.join(buildDir, dir));
  }
}
function installVariants() {
  for (const [target, variant] of [
    ['src/utils/evalTrace.js', 'src/utils/evalTrace.eval.js'],
    ['src/utils/evalHook.js', 'src/utils/evalHook.eval.js'],
  ]) {
    const variantPath = path.join(buildDir, variant);
    if (isEval) fs.copyFileSync(variantPath, path.join(buildDir, target));
    fs.rmSync(variantPath, { force: true });
  }
  if (isProd) {
    for (const [src, dest] of [
      ['src/utils/devDiagnostics.prod.js', 'src/utils/devDiagnostics.js'],
      ['content_script_diagnostics.prod.js', 'content_script_diagnostics.js'],
    ]) {
      fs.copyFileSync(path.join(repoRoot, src), path.join(buildDir, dest));
    }
  }
  fs.rmSync(path.join(buildDir, 'src', 'utils', 'devDiagnostics.prod.js'), { force: true });
}
function resolveGitInfo() {
  const runGit = (gitArgs) => {
    try {
      return execFileSync('git', gitArgs, {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString()
        .trim();
    } catch {
      return null;
    }
  };
  const status = runGit(['status', '--porcelain']);
  const dirty = status !== null && status !== '';
  return {
    commit: runGit(['rev-parse', 'HEAD']) || process.env.GITHUB_SHA || 'unknown',
    branch: runGit(['rev-parse', '--abbrev-ref', 'HEAD']) || process.env.GITHUB_REF || 'unknown',
    clean: !dirty,
    dirtyPaths: dirty ? status.split('\n').filter(Boolean) : [],
  };
}
function computeArtifactChecksum() {
  const collect = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const abs = path.join(dir, entry.name);
      return entry.isDirectory() ? collect(abs) : [path.relative(buildDir, abs)];
    });
  const files = collect(buildDir)
    .filter((file) => !['build-metadata.json', 'BUILD.sha256'].includes(file))
    .sort();
  const fileHashes = files.map((file) => {
    const content = fs.readFileSync(path.join(buildDir, file));
    return `${crypto.createHash('sha256').update(content).digest('hex')}  ${file}`;
  });
  const root = crypto
    .createHash('sha256')
    .update(`${fileHashes.join('\n')}\n`)
    .digest('hex');
  return { root, fileHashes };
}
function generateBuildMetadata() {
  const checksum = computeArtifactChecksum();
  const metadata = {
    buildTime: new Date().toISOString(),
    buildType: isEval ? 'evaluation' : isProd ? 'production' : 'development',
    diagnostics: isProd ? 'excluded' : 'available',
    evalHook: isEval ? 'available' : 'excluded',
    version: readJson('package.json').version,
    ...resolveGitInfo(),
    artifactSha256: checksum.root,
  };
  fs.writeFileSync(path.join(buildDir, 'build-metadata.json'), JSON.stringify(metadata, null, 2));
  fs.writeFileSync(path.join(buildDir, 'BUILD.sha256'), `${checksum.fileHashes.join('\n')}\n`);
}
function createBuildManifest(manifest) {
  if (!isProd) return manifest;
  const contentScripts = (manifest.content_scripts || [])
    .map((entry) => ({
      ...entry,
      js: entry.js?.filter((file) => file !== 'content_script_page_diagnostics.js'),
    }))
    .filter((entry) => entry.js?.length || entry.css?.length);
  return { ...manifest, content_scripts: contentScripts };
}
function main() {
  const manifest = readJson('manifest.json');
  const buildManifest = createBuildManifest(manifest);
  const errors = validateManifest(manifest);
  if (errors.length > 0) {
    console.error(`Manifest validation failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
    process.exit(1);
  }
  fs.rmSync(buildDir, { recursive: true, force: true });
  fs.mkdirSync(buildDir, { recursive: true });
  copyFiles(buildManifest);
  copyNpmRuntimeAssets(buildDir);
  const manifestOut = `${JSON.stringify(buildManifest, null, 2)}\n`;
  fs.writeFileSync(path.join(buildDir, 'manifest.json'), manifestOut);
  installVariants();
  generateBuildMetadata();
  const type = isEval ? 'evaluation' : isProd ? 'production' : 'development';
  console.log(`Build complete: ${buildDir} (${type}, version ${manifest.version})`);
}
main();
