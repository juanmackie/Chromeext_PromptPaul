#!/usr/bin/env node
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const repoRoot = process.cwd();
const packageLock = readJson(path.join(repoRoot, 'package-lock.json'));
const packageManifest = readJson(path.join(repoRoot, 'package.json'));
const FIRST_PARTY = new Set(['libs/vendor-manifest.json']);
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}
const sha256 = (filePath) =>
  crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
function verifyFile(name, filePath, expectedHash, licenseMarker) {
  const absolutePath = path.join(repoRoot, filePath);
  assert(fs.existsSync(absolutePath), `${name}: missing bundle ${filePath}`);
  assert(sha256(absolutePath) === expectedHash, `${name}: hash mismatch in vendor-manifest`);
  if (licenseMarker) {
    const source = fs.readFileSync(absolutePath, 'utf8');
    assert(source.includes(licenseMarker), `${name}: license marker missing from ${filePath}`);
  }
}
function verifyLibrary(name, entry) {
  const { version, license, source, bundle, bundles, npmPackage, licenseFile } = entry;
  assert(version && license && source, `${name}: version, license, source required`);
  if (bundle) verifyFile(name, bundle, entry.bundleSha256, entry.licenseMarker);
  for (const item of Array.isArray(bundles) ? bundles : []) {
    verifyFile(`${name}/${item.file}`, item.file, item.sha256, entry.licenseMarker);
  }
  if (npmPackage) verifyNpmPackage(name, entry);
  assert(bundle || Array.isArray(bundles) || npmPackage, `${name}: bundle entry required`);
  if (licenseFile) {
    const licensePath = path.join(repoRoot, licenseFile);
    assert(fs.existsSync(licensePath), `${name}: missing license file ${licenseFile}`);
    assert(sha256(licensePath) === entry.licenseSha256, `${name}: license hash mismatch`);
  }
  console.log(`Verified ${name} ${version} (${license})`);
}
function verifyNpmPackage(name, entry) {
  const { npmPackage, version, license } = entry;
  const packagePath = `node_modules/${npmPackage}`;
  const locked = packageLock.packages?.[packagePath];
  const packageJsonPath = path.join(repoRoot, packagePath, 'package.json');
  assert(packageManifest.dependencies?.[npmPackage] === version, `${name}: dependency mismatch`);
  assert(locked?.version === version, `${name}: lockfile version mismatch`);
  assert(locked?.resolved && locked?.integrity, `${name}: lockfile lacks provenance/integrity`);
  assert(fs.existsSync(packageJsonPath), `${name}: locked dependency not installed`);
  const packageJson = readJson(packageJsonPath);
  assert(
    packageJson.license === license || String(license).includes(packageJson.license),
    `${name}: license mismatch`
  );
  for (const asset of entry.assets || []) {
    verifyFile(name, asset.source, asset.sha256);
    if (asset.kind === 'license') {
      const text = fs.readFileSync(path.join(repoRoot, asset.source), 'utf8').trim();
      assert(text, `${name}: license file empty`);
    }
    if (!fs.existsSync(path.join(repoRoot, 'dist'))) continue;
    const builtFile = path.join(repoRoot, 'dist', asset.file);
    assert(
      fs.existsSync(builtFile) && sha256(builtFile) === asset.sha256,
      `${name}: built asset ${asset.file} missing or differs from lockfile source`
    );
  }
}
function verifyBenchmarkRecord(name, entry) {
  const { license, source, licenseReviewed, redistributed, use } = entry;
  assert(license && source && licenseReviewed === true, `${name}: incomplete benchmark record`);
  assert(
    redistributed === false && use === 'Clean-room case ideas only',
    `${name}: benchmark materials not redistributable`
  );
  console.log(`Verified ${name} benchmark record (${license})`);
}
function verifyNoUnlistedAssets(manifest) {
  const covered = new Set();
  for (const entry of Object.values(manifest.libraries || {})) {
    if (entry.bundle) covered.add(entry.bundle);
    for (const item of entry.bundles || []) covered.add(item.file);
    for (const asset of entry.assets || []) covered.add(asset.file);
    if (entry.licenseFile) covered.add(entry.licenseFile);
  }
  const libsDir = path.join(repoRoot, 'libs');
  const unlisted = fs
    .readdirSync(libsDir)
    .filter((file) => fs.statSync(path.join(libsDir, file)).isFile())
    .map((file) => `libs/${file}`)
    .filter((file) => !covered.has(file) && !FIRST_PARTY.has(file));
  assert(!unlisted.length, `Unlisted vendored asset(s): ${unlisted.join(', ')}`);
  const distLibs = path.join(repoRoot, 'dist', 'libs');
  if (!fs.existsSync(distLibs)) return;
  const unlistedBuilt = fs
    .readdirSync(distLibs)
    .map((file) => `libs/${file}`)
    .filter((file) => !covered.has(file) && !FIRST_PARTY.has(file));
  assert(!unlistedBuilt.length, `Unlisted built vendor asset(s): ${unlistedBuilt.join(', ')}`);
}
function main() {
  const manifest = readJson(path.join(repoRoot, 'libs', 'vendor-manifest.json'));
  for (const [name, entry] of Object.entries(manifest.libraries || {})) verifyLibrary(name, entry);
  for (const [name, entry] of Object.entries(manifest.benchmarkRecords || {})) {
    verifyBenchmarkRecord(name, entry);
  }
  assert(Object.keys(manifest.libraries || {}).length > 0, 'No vendored libraries recorded');
  verifyNoUnlistedAssets(manifest);
  console.log('Vendored license verification passed.');
}
try {
  main();
} catch (error) {
  console.error(`Vendored license verification failed: ${error.message}`);
  process.exitCode = 1;
}
