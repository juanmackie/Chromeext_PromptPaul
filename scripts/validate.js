#!/usr/bin/env node
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const components = ['lint', 'format:check', 'test', 'test:behavior', 'smoke', 'verify:licenses'];
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const env = {
  ...process.env,
  PATH: path.join(root, 'node_modules', '.bin') + path.delimiter + (process.env.PATH || ''),
};
function runComponent(name) {
  return new Promise((resolve) => {
    const script = pkg.scripts[name];
    if (!script) {
      process.stderr.write(`package.json has no script "${name}"\n`);
      resolve({ name, code: 1 });
      return;
    }
    const child = spawn(script, { cwd: root, env, shell: true });
    let output = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (output) process.stdout.write(output);
      resolve({ name, code });
    };
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', (error) => {
      output += `${error.message}\n`;
      finish(1);
    });
    child.on('close', (code) => finish(typeof code === 'number' ? code : 1));
  });
}
const results = Promise.all(components.map(runComponent)).then((runs) => {
  const failures = runs.filter((run) => run.code !== 0);
  if (failures.length > 0) {
    console.error(`\nValidation failed: ${failures.map((run) => run.name).join(', ')}`);
    process.exitCode = 1;
  }
});
void results;
