/**
 * @fileoverview Structural import-boundary checks under `src/`.
 * @module structuralImports.test
 *
 * Enforces the layering documented in docs/ARCHITECTURE.md: application
 * areas (chat, options, orchestrator, background) cannot import one
 * another and reach capabilities only through `index.js`; shared modules
 * (utils, prompts.js) depend on neither; capabilities import neither
 * application areas nor other capabilities. Any new first-level folder
 * under `src/` defaults to a capability.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const APP_AREAS = new Set(['chat', 'options', 'orchestrator', 'background']);
// The only sanctioned boundary crossing: the evaluation-only adapter may
// import the Act capability's public interface.
const ALLOWED_EXCEPTIONS = new Set(['utils/evalTrace.eval.js>act/index.js']);

function listSourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listSourceFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

function srcRelative(file) {
  return relative(SRC_ROOT, file).split(sep).join('/');
}

function classify(relPath) {
  const [first, second] = relPath.split('/');
  if (second === undefined) return 'shared';
  if (first === 'utils') return 'shared';
  return APP_AREAS.has(first) ? 'app' : 'capability';
}

function importSpecifiers(source) {
  const specifiers = [];
  const pattern = /(?:from\s+|import\s*\(?\s*)['"](\.[^'"]+)['"]/g;
  for (const match of source.matchAll(pattern)) specifiers.push(match[1]);
  return specifiers;
}

function violationKind(fromRel, toRel) {
  const fromKind = classify(fromRel);
  const toKind = classify(toRel);
  const fromTop = fromRel.split('/')[0];
  const toTop = toRel.split('/')[0];
  if (fromKind === 'app' && toKind === 'app' && fromTop !== toTop) {
    return 'application area imports another application area';
  }
  if (fromKind === 'app' && toKind === 'capability' && !toRel.endsWith('index.js')) {
    return 'application area imports a capability module directly (use its index.js)';
  }
  if (fromKind === 'shared' && toKind !== 'shared') {
    return 'shared module depends on an application or capability area';
  }
  if (fromKind === 'capability' && toKind === 'app') {
    return 'capability imports an application area';
  }
  if (fromKind === 'capability' && toKind === 'capability' && fromTop !== toTop) {
    return 'capability imports another capability';
  }
  return null;
}

describe('structural import boundaries under src/', () => {
  it('keeps application, capability, and shared layers separate', () => {
    const violations = [];
    for (const file of listSourceFiles(SRC_ROOT)) {
      const fromRel = srcRelative(file);
      for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
        const target = resolve(dirname(file), specifier);
        const toRel = srcRelative(target);
        if (toRel.startsWith('..')) continue;
        if (ALLOWED_EXCEPTIONS.has(`${fromRel}>${toRel}`)) continue;
        const kind = violationKind(fromRel, toRel);
        if (kind) violations.push(`${fromRel} -> ${toRel}: ${kind}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
