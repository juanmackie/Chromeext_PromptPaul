import { afterEach, expect, it, vi } from 'vitest';
import { openProcedurePreview, openProcedureRepairCard } from '../src/chat/ChatProcedurePreview.js';
import { buildReplayPreview } from '../src/act/ActProcedureReplay.js';
import { FakeElement, fakeDocument, findByAttribute } from './helpers/fakeDom.js';
import { makeProcedure } from './helpers/runOrchestrator.js';
afterEach(() => {
  vi.unstubAllGlobals();
});
it('summarizes steps and slots, then runs with the typed values', async () => {
  vi.stubGlobal('document', fakeDocument);
  const host = new FakeElement('div');
  const onRun = vi.fn(async () => {});
  const onRunWithModel = vi.fn(async () => {});
  const preview = buildReplayPreview(makeProcedure());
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
  const preview = buildReplayPreview(makeProcedure());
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
it('renders an OSR repair card and closes only when update succeeds', async () => {
  vi.stubGlobal('document', fakeDocument);
  const host = new FakeElement('div');
  const repair = {
    skillName: 'filter-report',
    failedStepIndex: 1,
    reason: 'target_missing',
    removedCount: 1,
    addedCount: 1,
    removedLabels: ['Apply'],
    addedLabels: ['Apply filter'],
    procedure: makeProcedure(),
  };
  let shouldSucceed = false;
  const onUpdate = vi.fn(async () => shouldSucceed);
  openProcedureRepairCard({ host, repair, onUpdate });
  const card = findByAttribute(host, 'data-procedure-repair');
  expect(card).toBeTruthy();
  expect(card.text()).toContain('filter-report');
  expect(card.text()).toContain('Apply');
  expect(card.text()).toContain('Apply filter');
  const update = findByAttribute(host, 'data-procedure-repair-update');
  await update.click();
  await Promise.resolve();
  expect(onUpdate).toHaveBeenCalledTimes(1);
  expect(findByAttribute(host, 'data-procedure-repair')).toBeTruthy();
  shouldSucceed = true;
  await update.click();
  await Promise.resolve();
  expect(findByAttribute(host, 'data-procedure-repair')).toBeNull();
});
it('dismisses the repair card without updating', async () => {
  vi.stubGlobal('document', fakeDocument);
  const host = new FakeElement('div');
  const onUpdate = vi.fn();
  const onDismiss = vi.fn();
  openProcedureRepairCard({
    host,
    repair: {
      skillName: 'filter-report',
      failedStepIndex: 0,
      reason: 'target_missing',
      removedLabels: ['Old'],
      addedLabels: ['New'],
      procedure: makeProcedure(),
    },
    onUpdate,
    onDismiss,
  });
  await findByAttribute(host, 'data-procedure-repair-dismiss').click();
  expect(findByAttribute(host, 'data-procedure-repair')).toBeNull();
  expect(onUpdate).not.toHaveBeenCalled();
  expect(onDismiss).toHaveBeenCalledTimes(1);
});
