/**
 * @fileoverview Fast-path preview card: value-free summary, slot collection,
 * sensitive-slot blocking, and the run/fallback/cancel actions. The project has
 * no DOM test dependency, so this uses a small element stub.
 * @module chatProcedurePreview.test
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { openProcedurePreview } from '../src/chat/ChatProcedurePreview.js';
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('openProcedurePreview', () => {
  it('summarizes steps and slots, then runs with the typed values', async () => {
    vi.stubGlobal('document', fakeDocument);
    const host = new FakeElement('div');
    const onRun = vi.fn(async () => {});
    const onRunWithModel = vi.fn(async () => {});
    const preview = buildReplayPreview(procedure());

    openProcedurePreview({ host, preview, onRun, onRunWithModel });

    const card = findByAttribute(host, 'data-procedure-preview');
    expect(card).toBeTruthy();
    expect(card.text()).toContain('https://example.com');
    expect(card.text()).toContain('Apply filter');
    expect(card.text()).toContain('Search query');
    expect(fakeDocument.activeElement).toBe(findByAttribute(host, 'data-procedure-slot'));

    const input = findByAttribute(host, 'data-procedure-slot');
    const run = findByAttribute(host, 'data-procedure-run');
    expect(run.disabled).toBe(true);
    input.value = 'annual report';
    for (const listener of input.listeners.input || []) listener();
    expect(run.disabled).toBe(false);
    await run.click();

    expect(onRun).toHaveBeenCalledWith({ query: 'annual report' });
    expect(onRunWithModel).not.toHaveBeenCalled();
    expect(findByAttribute(host, 'data-procedure-preview')).toBeNull();
  });

  it('falls back to the model run and cancel without starting the fast path', async () => {
    vi.stubGlobal('document', fakeDocument);
    const host = new FakeElement('div');
    const onRun = vi.fn(async () => {});
    const onRunWithModel = vi.fn(async () => {});
    const preview = buildReplayPreview(procedure());

    openProcedurePreview({ host, preview, onRun, onRunWithModel });
    await findByAttribute(host, 'data-procedure-run-model').click();
    expect(onRunWithModel).toHaveBeenCalledTimes(1);
    expect(onRun).not.toHaveBeenCalled();

    openProcedurePreview({ host, preview, onRun, onRunWithModel });
    await findByAttribute(host, 'data-procedure-cancel').click();
    expect(findByAttribute(host, 'data-procedure-preview')).toBeNull();
    expect(onRun).not.toHaveBeenCalled();
  });

  it('disables the fast path for a sensitive slot but keeps the model run', () => {
    vi.stubGlobal('document', fakeDocument);
    const host = new FakeElement('div');
    const preview = {
      origin: 'https://example.com',
      stepCount: 1,
      hasHighRisk: false,
      slots: [{ key: 'password', label: 'Password', provided: false, sensitive: true }],
      steps: [
        {
          index: 0,
          tool: 'page_input',
          role: 'textbox',
          label: 'Password',
          riskClass: 'high',
          valueSlot: { key: 'password', label: 'Password', provided: false, sensitive: true },
        },
      ],
    };

    openProcedurePreview({ host, preview });

    expect(findByAttribute(host, 'data-procedure-run').disabled).toBe(true);
    expect(findByAttribute(host, 'data-procedure-run-model').disabled).toBe(false);
    expect(findByAttribute(host, 'data-procedure-slot')).toBeNull();
    expect(host.text()).toContain('sensitive');
  });
});
