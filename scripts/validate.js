#!/usr/bin/env node

/**
 * @fileoverview Parallel validation runner for the six validate components.
 * @module validate
 *
 * Runs the package.json scripts directly in a shell with node_modules/.bin
 * on PATH (the same binary resolution `npm run` performs) instead of
 * spawning npm per component. These components are short, so npm startup
 * is a measurable share of every run. package.json stays the single
 * source of truth for the commands and their arguments.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const components = ['lint', 'format:check', 'test', 'test:behavior', 'smoke', 'verify:licenses'];
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const binDir = path.join(root, 'node_modules', '.bin');
const env = { ...process.env, PATH: binDir + path.delimiter + (process.env.PATH || '') };

function runComponent(name) {
  return new Promise((resolve) => {
    const script = pkg.scripts[name];
    if (!script) {
      process.stderr.write(`package.json has no script "${name}"\n`);
      resolve({ name, code: 1 });
      return;
    }
    const child = spawn(script, {
      cwd: root,
      env,
      shell: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
      resolve({ name, code });
    };
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      stderr += `${error.message}\n`;
      finish(1);
    });
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
  });
}

async function main() {
  const results = await Promise.all(components.map(runComponent));
  const failures = results.filter((result) => result.code !== 0);
  if (failures.length > 0) {
    console.error(`\nValidation failed: ${failures.map((result) => result.name).join(', ')}`);
    process.exitCode = 1;
  }
}

main();
