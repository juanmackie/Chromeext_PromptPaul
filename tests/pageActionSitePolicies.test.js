import { expect, it, vi } from 'vitest';
import { normalizeBackupPayload } from '../src/utils/validation.js';
import {
  createPageActionSitePolicyStore,
  isPageActionSensitiveOrigin,
} from '../src/utils/pageActionSitePolicies.js';
import { evaluatePageActionPolicy } from '../src/utils/pageActionPolicy.js';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  createStubSkillManager,
  makeToolCall as makeCall,
  pageElement,
} from './helpers/runOrchestrator.js';
const eq = (actual, expected) => expect(actual).toBe(expected);
const matches = (actual, expected) => expect(actual).toMatchObject(expected);
const policies = { 'https://example.test': 'allow_low_risk', 'https://blocked.test': 'block' };
const input = { actionName: 'page_input', target: { tag: 'input', label: 'City' } };
async function startOrchestrator(options = {}, events = [], runOverrides = {}) {
  const orchestrator = new RunOrchestrator(createStubSkillManager(), options);
  orchestrator._emitEvent = (_runId, event) => events.push(event);
  const id = await orchestrator.startRun({ pageActions: true, sourceTabId: 7, ...runOverrides });
  return { orchestrator, id, run: orchestrator.activeRuns.get(id), events };
}
it('restores bounded origin policies and rejects paths, credentials, invalid rules and overflow', () => {
  expect(normalizeBackupPayload({ local: { pageActionSitePolicies: policies } })).toMatchObject({
    valid: true,
    value: { local: { pageActionSitePolicies: policies } },
  });
  const invalid = [
    [],
    { 'https://example.test/path': 'block' },
    { 'https://user:pass@example.test': 'block' },
    { 'chrome://settings': 'block' },
    { 'https://example.test': 'allow_all' },
    Object.fromEntries(
      Array.from({ length: 201 }, (_, index) => [`https://site${index}.test`, 'block'])
    ),
  ];
  expect(
    invalid.map(
      (value) => normalizeBackupPayload({ local: { pageActionSitePolicies: value } }).valid
    )
  ).toEqual([false, false, false, false, false, false]);
});
it('matches sensitive origins safely and rejects persistent low-risk approval', async () => {
  expect(
    [
      'https://vault.bitwarden.com',
      'https://vault.eu.1password.com',
      'https://accounts.google.com.',
      'https://passwords.google.com',
      'https://evil1password.com',
    ].map(isPageActionSensitiveOrigin)
  ).toEqual([true, true, true, true, false]);
  const state = {};
  const store = createPageActionSitePolicyStore({
    get: async () => ({ pageActionSitePolicies: state.pageActionSitePolicies || {} }),
    set: async (value) => Object.assign(state, value),
  });
  for (const origin of ['https://accounts.google.com', 'https://accounts.google.com.']) {
    await expect(store.update(origin, 'allow_low_risk')).rejects.toThrow(
      'Low-risk site approval is not available for sensitive sites.'
    );
  }
});
it('blocks before inspection and never lets site policies bypass sensitive origins or high risk', () => {
  for (const strictMode of [false, true]) {
    matches(
      evaluatePageActionPolicy({
        actionName: 'page_get_state',
        origin: 'https://blocked.test',
        sitePolicies: policies,
        strictMode,
      }),
      { allowed: false, code: 'PAGE_ACTION_SITE_BLOCKED' }
    );
  }
  const confirmation = (overrides) =>
    evaluatePageActionPolicy({ ...input, origin: 'https://example.test', ...overrides })
      .requiresConfirmation;
  expect([
    confirmation({ sitePolicies: policies }),
    confirmation({ sitePolicies: policies, strictMode: true }),
    confirmation({
      origin: 'https://accounts.google.com',
      sitePolicies: { 'https://accounts.google.com': 'allow_low_risk' },
    }),
    confirmation({
      origin: 'https://frame.test',
      documentOrigin: 'https://accounts.google.com',
      sitePolicies: { 'https://frame.test': 'allow_low_risk' },
    }),
    confirmation({ origin: 'https://other.test', sitePolicies: policies }),
    confirmation({ origin: 'https://other.test', sitePolicies: policies, strictMode: true }),
  ]).toEqual([false, false, true, true, false, true]);
  const clicks = [
    { tag: 'button', role: 'menuitem', label: 'Analytics' },
    { tag: 'button', label: 'More details' },
  ].map(
    (target) =>
      evaluatePageActionPolicy({
        actionName: 'page_click',
        target,
        origin: 'https://other.test',
        sitePolicies: policies,
      }).requiresConfirmation
  );
  expect(clicks).toEqual([false, false]);
  matches(
    evaluatePageActionPolicy({
      actionName: 'page_click',
      target: { tag: 'button', label: 'Purchase' },
      origin: 'https://example.test',
      sitePolicies: policies,
    }),
    { risk: 'high', requiresConfirmation: true }
  );
});
it('requires approval and hides trust choices on a sensitive origin or document', async () => {
  const { orchestrator, id, run, events } = await startOrchestrator();
  run.pageActions.snapshot = { url: 'https://accounts.google.com/', title: 'Account' };
  const pending = orchestrator._requestPageActionConfirmation(
    run,
    'page_click',
    {},
    { label: 'Open details', frameOrigin: 'https://frame.test' },
    { risk: 'low', reason: 'test action' }
  );
  await vi.waitFor(() =>
    expect(events.some((event) => event.type === 'page_action_confirmation')).toBe(true)
  );
  const confirmation = events.find((event) => event.type === 'page_action_confirmation');
  eq(confirmation.siteTrustAllowed, false);
  orchestrator.resolvePageActionDecision(id, confirmation.confirmationId, true, true);
  await expect(pending).resolves.toBe(true);
  eq(run.pageActions.sessionApproval, false);
});
it('does not honor run approval for a nonsensitive frame inside a sensitive document', async () => {
  const execute = vi.fn(async () => ({ success: true }));
  const { orchestrator, id, run, events } = await startOrchestrator({
    pageActionPolicyProvider: async () => true,
    pageActionExecutor: execute,
  });
  run.pageActions.snapshot = {
    snapshotId: 'sensitive-top',
    url: 'https://accounts.google.com/',
    elements: [pageElement(0, 'button', 'Open details', { frameOrigin: 'https://frame.test' })],
  };
  run.pageActions.sessionApproval = true;
  const pending = orchestrator.executeTool(
    id,
    makeCall('frame-action', 'page_click', { snapshotId: 'sensitive-top', index: 0 })
  );
  await vi.waitFor(() =>
    expect(events.some((event) => event.type === 'page_action_confirmation')).toBe(true)
  );
  const confirmation = events.find((event) => event.type === 'page_action_confirmation');
  eq(confirmation.siteTrustAllowed, false);
  expect(execute).not.toHaveBeenCalled();
  orchestrator.resolvePageActionDecision(id, confirmation.confirmationId, true, true);
  await expect(pending).resolves.toMatchObject({ result: { success: true } });
  expect([run.pageActions.sessionApproval, execute.mock.calls.length]).toEqual([true, 1]);
});
it('keeps frame policy origin separate from the top-level document origin', async () => {
  const { orchestrator, id, run } = await startOrchestrator();
  run.pageActions.snapshot = { url: 'https://host.test/page' };
  const pending = orchestrator._requestPageActionConfirmation(
    run,
    'page_click',
    {},
    { label: 'Frame action', frameOrigin: 'https://frame.test' },
    { risk: 'low', reason: 'test action' }
  );
  matches(run.pageActions.pendingConfirmation, {
    siteOrigin: 'https://frame.test',
    documentOrigin: 'https://host.test',
  });
  orchestrator.resolvePageActionDecision(id, run.pageActions.pendingConfirmation.id, true);
  await expect(pending).resolves.toBe(true);
});
it('applies policy tightening to active runs but defers new allowances', async () => {
  const { orchestrator, id } = await startOrchestrator({
    pageActionSitePolicyProvider: async () => ({ 'https://saved.test': 'allow_low_risk' }),
  });
  eq(
    orchestrator.applySitePolicyChange({
      'https://saved.test': 'block',
      'https://new.test': 'allow_low_risk',
    }),
    true
  );
  expect(orchestrator.activeRuns.get(id).pageActions.sitePolicies).toEqual({
    'https://saved.test': 'block',
  });
});
it('removes an active run low-risk allowance when storage removes it', async () => {
  const { orchestrator, id } = await startOrchestrator({
    pageActionSitePolicyProvider: async () => ({ 'https://saved.test': 'allow_low_risk' }),
  });
  eq(orchestrator.applySitePolicyChange({}), true);
  expect(orchestrator.activeRuns.get(id).pageActions.sitePolicies).toEqual({});
});
it('stops gracefully when a bridge detects a blocked redirect', async () => {
  const { orchestrator, id } = await startOrchestrator({
    pageActionExecutor: async () => {
      const error = new Error('Blocked redirect');
      error.code = 'PAGE_ACTION_SITE_BLOCKED';
      throw error;
    },
    pageActionDocumentProvider: async () => ({ url: 'https://allowed.test' }),
    pageActionSitePolicyProvider: async () => ({ 'https://blocked.test': 'block' }),
  });
  await expect(
    orchestrator.executeTool(id, makeCall('inspect', 'page_get_state', '{}'))
  ).resolves.toMatchObject({ result: { error: 'PAGE_ACTION_SITE_BLOCKED' } });
  const run = orchestrator.activeRuns.get(id);
  matches(run.pageActions, { siteBlocked: true, lastBlockReason: 'site_blocked', snapshot: null });
  expect(await orchestrator._buildTools(run)).toEqual([]);
});
it('snapshots saved policies, refuses blocked source extraction, and ignores model overrides', async () => {
  const saved = { 'https://blocked.test': 'block' };
  const executor = vi.fn(async () => ({
    snapshot: { snapshotId: 'state', url: 'https://blocked.test', elements: [] },
  }));
  const { orchestrator, id } = await startOrchestrator(
    {
      pageActionExecutor: executor,
      pageActionDocumentProvider: async () => ({ url: 'https://blocked.test' }),
      pageActionSitePolicyProvider: async () => saved,
    },
    [],
    { sitePolicies: {} }
  );
  saved['https://blocked.test'] = 'allow_low_risk';
  const result = await orchestrator.executeTool(id, makeCall('inspect', 'page_get_state', '{}'));
  eq(result.result.error, 'PAGE_ACTION_SITE_BLOCKED');
  expect(executor).not.toHaveBeenCalled();
});
