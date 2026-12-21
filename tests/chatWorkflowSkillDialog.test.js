/**
 * @fileoverview Save-as-skill dialog: the verified fast-path toggle is part of
 * the draft, the step summary names value slots, and the toggle is absent when
 * the run produced no procedure.
 * @module chatWorkflowSkillDialog.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { openWorkflowSkillDialog } from '../src/chat/ChatWorkflowSkillDialog.js';
import { buildReplayPreview } from '../src/act/ActProcedureReplay.js';
import { FakeElement, fakeDocument, findByAttribute } from './helpers/fakeDom.js';

function procedure() {
  return {
    version: 1,
    origin: 'https://example.com',
    createdAt: '2026-01-01T00:00:00.000Z',
    steps: [
      {
        index: 0,
        tool: 'page_click',
        role: 'button',
        label: 'Apply filter',
        valueSlot: null,
        expect: null,
        riskClass: 'low',
      },
      {
        index: 1,
        tool: 'page_input',
        role: 'textbox',
        label: 'Search',
        valueSlot: { key: 'query', label: 'Search query', sensitive: false },
        expect: null,
        riskClass: 'medium',
      },
    ],
  };
}

function draft() {
  return {
    name: 'archive-builds',
    description: 'Archives failed builds.',
    instructions: 'Archive failed builds.',
    tools: ['page_click', 'page_input'],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('openWorkflowSkillDialog verified fast path', () => {
  it('embeds the step summary and carries the toggle in the saved draft', async () => {
    vi.stubGlobal('document', fakeDocument);
    const host = new FakeElement('div');
    const onSave = vi.fn(async () => ({ success: true, name: 'archive-builds' }));

    openWorkflowSkillDialog({
      host,
      draft: draft(),
      permissionPreview: 'Tools this workflow used: page_click, page_input.',
      procedurePreview: buildReplayPreview(procedure()),
      onSave,
    });

    const toggle = findByAttribute(host, 'data-skill-include-procedure');
    expect(toggle.checked).toBe(true);
    expect(host.text()).toContain('2 steps');
    expect(host.text()).toContain('uses "Search query"');
    expect(findByAttribute(host, 'data-skill-capture-note').textContent).toContain(
      'verified fast path are saved'
    );

    toggle.checked = false;
    await findByAttribute(host, 'data-skill-save').click();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0].includeProcedure).toBe(false);
  });

  it('omits the fast-path section when the run has no procedure', () => {
    vi.stubGlobal('document', fakeDocument);
    const host = new FakeElement('div');

    const dialog = openWorkflowSkillDialog({
      host,
      draft: draft(),
      permissionPreview: 'Tools this workflow used: page_click.',
      onSave: async () => ({ success: true }),
    });

    expect(findByAttribute(host, 'data-skill-procedure')).toBeNull();
    expect(dialog.getDraft().includeProcedure).toBe(false);
    expect(findByAttribute(host, 'data-skill-capture-note').textContent).not.toContain('fast path');
  });
});
