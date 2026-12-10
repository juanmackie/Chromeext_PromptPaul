#!/usr/bin/env node

/**
 * @fileoverview Parallel validation runner for the six validate components.
 * @module validate
 */

const { spawn } = require('child_process');
const path = require('path');

const root = path.resolve(__dirname, '..');
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const components = ['lint', 'format:check', 'test', 'test:behavior', 'smoke', 'verify:licenses'];

function runComponent(name) {
  return new Promise((resolve) => {
    const child = spawn(npmCommand, ['run', name], {
      cwd: root,
      env: process.env,
      shell: process.platform === 'win32',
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
