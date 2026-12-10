#!/usr/bin/env node

/**
 * @fileoverview Lightweight manifest and built-package checks.
 * @module testRunner
 */

const fs = require('fs');
const path = require('path');
const { isGeneratedRuntimeAsset } = require('./runtime-dependencies');
const { collectManifestFiles } = require('./manifest-files');

const root = process.cwd();
const failures = [];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  } catch (error) {
    failures.push(`${file}: ${error.message}`);
    return null;
  }
}

function checkManifestAt(manifest, baseDir, label) {
  if (!manifest) return;
  if (manifest.manifest_version !== 3) failures.push(`${label}: manifest_version must be 3`);
  if (!manifest.name || !manifest.version) failures.push(`${label}: name and version are required`);
  const required = new Set(manifest.permissions || []);
  for (const permission of manifest.optional_permissions || []) {
    if (required.has(permission))
      failures.push(`${label}: duplicate required/optional permission ${permission}`);
  }
  for (const resource of collectManifestFiles(manifest)) {
    if (
      !fs.existsSync(path.join(baseDir, resource)) &&
      !(baseDir === root && isGeneratedRuntimeAsset(resource))
    ) {
      failures.push(`${label}: manifest references missing file ${resource}`);
    }
  }
}

const manifest = readJson('manifest.json');
const pkg = readJson('package.json');
checkManifestAt(manifest, root, 'manifest.json');
if (manifest && pkg && manifest.version !== pkg.version) {
  failures.push(`package.json version ${pkg.version} does not match manifest ${manifest.version}`);
}

if (failures.length) {
  console.error(`Manifest/build checks failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log('Manifest/build checks passed.');
