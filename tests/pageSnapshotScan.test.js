import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync('content_script_page_actions.js', 'utf8');

function runtimeFunction(name) {
  let start = source.indexOf(`  function ${name}(`);
  if (start < 0) start = source.indexOf(`  function* ${name}(`);
  if (start < 0) throw new Error(`Missing shipped runtime helper: ${name}`);
  const next = [
    source.indexOf('\n  function ', start + 15),
    source.indexOf('\n  function* ', start + 15),
  ].filter((value) => value > start);
  const slice = source.slice(start, Math.min(...next));
  return vm.runInNewContext(`${slice}; ${name};`, {});
}

describe('content_script_page_actions.js outline scan helpers', () => {
  it('matches option tags with the same case-insensitive semantics as the old lowercase check', () => {
    const isOptionTag = runtimeFunction('isOptionTag');
    const cases = [
      'OPTION',
      'option',
      'Option',
      'opTION',
      'optionx',
      'optio',
      'options',
      'div',
      '',
    ];
    for (const tag of cases) {
      expect(isOptionTag(tag)).toBe(tag.toLowerCase() === 'option');
    }
  });

  it('matches h1-h6 heading tags with the same semantics as the old regex check', () => {
    const isOutlineHeadingTag = runtimeFunction('isOutlineHeadingTag');
    const cases = [
      'H1',
      'h1',
      'H2',
      'h2',
      'H3',
      'h4',
      'H5',
      'H6',
      'H0',
      'H7',
      'H10',
      'heading',
      'h',
      'div',
      'SPAN',
      '',
    ];
    for (const tag of cases) {
      expect(isOutlineHeadingTag(tag)).toBe(/^h[1-6]$/.test(tag.toLowerCase()));
    }
  });

  it('keeps the fixed/sticky band fallback and shadow/slot walk fallback', () => {
    expect(source).toContain("position === 'fixed' || position === 'sticky'");
    expect(source).toContain('function hasShadowOrSlotComposition()');
    expect(source).toContain('function collectSnapshotDomWalk(session)');
  });
});
