import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { buildPageTaskProgressEvent } from '../src/orchestrator/PageTaskProgress.js';
import {
  actRunConfig,
  createStubSkillManager,
  createTestOrchestrator,
  eventOf,
  hasEvent,
  makeActPlanner,
  makePageActionExecutor,
  makePausedCheckpoint,
  startCheckpointRun,
  startMissionRun,
  makePageSnapshot,
  makeToolCall,
  pageActionFailure,
  pageTarget,
  pageStateOrSuccess,
  startActRun,
  waitForEvent,
  pageActionReceipt,
  pageElement,
} from './helpers/runOrchestrator.js';
import { compileActProcedure, serializeActProcedureBlock } from '../src/act/ActProcedure.js';
import {
  getPageActionCheckpoint,
  listPageActionCheckpoints,
  resetPageActionCheckpointsForTests,
  savePageActionCheckpoint,
} from '../src/utils/pageActionCheckpoint.js';
const GS = 'page_get_state';
const DV = 'delivered_verified';
const DU = 'delivered_unverified';
const FORM = 'https://example.test/form';
const CONFIRM = 'page_action_confirmation';
const PRIV = 'PAGE_ACTION_PRIVATE_DESTINATION';
const ROOT = 'https://example.test';
const DENIED = 'PAGE_ACTION_DENIED';
const CLEAR = 'clearPageActionSession';
const FIND = 'page_find_text';
const NEXT = 'https://example.test/next';
const MANUAL = 'page_manual_intervention_request';
const UNRESP = 'PAGE_ACTION_UNRESPONSIVE';
const MSGFAIL = 'PAGE_ACTION_MESSAGE_FAILED';
const OTHER = 'https://other.test/elsewhere';
const NOTE = 'page_record_note';
const PAUSED_ACTION = 'paused_during_action';
const INSPECT = 'PAGE_ACTION_INSPECTION_REQUIRED';
const NO_SCRIPT = 'PAGE_ACTION_NO_CONTENT_SCRIPT';
const OPEN_LINK = 'page_open_link';
const DOCS = 'https://external.example/docs';
const ND = 'not_delivered';
const UNCERTAIN = 'uncertain_delivery';
const TOOLS = 'page_webmcp_tools';
const start = (options = {}, config = {}, fixture = {}) =>
  startActRun(mapOptions(options), config, fixture);
const snap = makePageSnapshot;
const target = pageTarget;
const el = pageElement;
const receipt = pageActionReceipt;
const failure = pageActionFailure;
const stateOr = pageStateOrSuccess;
const planner = makeActPlanner;
const paused = makePausedCheckpoint;
const callOf = makeToolCall;
const event = eventOf;
const has = hasEvent;
const checkpointOf = getPageActionCheckpoint;
const listCheckpoints = listPageActionCheckpoints;
const reset = resetPageActionCheckpointsForTests;
const save = savePageActionCheckpoint;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const strict = { pageActionsStrictMode: true };
const withPolicy = (options = {}) => ({ policy: async () => true, ...options });
const OPTION_NAMES = {
  executor: 'pageActionExecutor',
  policy: 'pageActionPolicyProvider',
  tab: 'pageTabExecutor',
  doc: 'pageActionDocumentProvider',
  handler: 'pageActionTabFailureHandler',
  registrar: 'pageTabRunRegistrar',
  disposer: 'pageTabRunDisposer',
  sitePolicy: 'pageActionSitePolicyProvider',
  availability: 'pageActionAvailabilityProvider',
  tracker: 'actRunOutcomeTracker',
  strictProvider: 'pageActionStrictModeProvider',
};
const mapOptions = (options = {}) =>
  Object.fromEntries(
    Object.entries(options).map(([key, value]) => [OPTION_NAMES[key] || key, value])
  );
const orchOf = (options = {}, skills = {}) =>
  new RunOrchestrator(createStubSkillManager(skills), mapOptions(options));
const startOrch = (orch, config = {}) =>
  orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto', ...config });
const exec = (orch, runId, id, name, args = {}) => orch.executeTool(runId, callOf(id, name, args));
const callIn =
  (orch, runId) =>
  (id, name, args = {}) =>
    orch.executeTool(runId, callOf(id, name, args));
const state = (call, id = 's1') => call(id, GS, {});
const eq = (actual, expected) => expect(actual).toBe(expected);
const eqAll = (...pairs) => {
  for (let index = 0; index < pairs.length; index += 2) eq(pairs[index], pairs[index + 1]);
};
const match = (actual, expected) => expect(actual).toMatchObject(expected);
const deep = (actual, expected) => expect(actual).toEqual(expected);
const checkResult = (result, expected) => match(result.result, expected);
const checkError = (result, code) => eq(result.result.error, code);
const checkReceipt = (result, disposition, kind) =>
  match(result.result.actionReceipt, receipt(disposition, { kind }));
const pa = (orch, runId) => orch.activeRuns.get(runId).pageActions;
const runOf = (orch, runId) => orch.activeRuns.get(runId);
const names = (tools) => tools.map((tool) => tool.function.name);
const ok = (overrides = {}) => ({ success: true, snapshot: snap(overrides) });
const openTab = (url, extra = {}) => ({
  ready: true,
  openedTabId: 9,
  targetTabId: 9,
  ...extra,
  tab: { tabId: 9, url },
});
const PRIVATE = 'http://127.0.0.1:8080/admin';
const privateTab = () => ({
  ready: true,
  openedTabId: 9,
  targetTabId: 9,
  tab: { tabId: 9, url: PRIVATE },
});
const goal = (description, status, extra = {}) => ({ description, status, ...extra });
const mission = (content = 'Archive Cedar', extra = {}) => ({
  profileId: 'default',
  provider: 'api',
  messages: [{ role: 'user', content }],
  ...extra,
});
const actor =
  (...rules) =>
  async (tabId, actionName, args, options) => {
    const hit = rules.find(([name]) => name === actionName || name === '*');
    return hit ? hit[1](tabId, actionName, args, options) : ok();
  };
const onTab = (calls, fn) => async (_runId, actionName, args) => {
  calls.push({ actionName, args });
  return fn(actionName, args);
};
const extLink = (href) =>
  el(2, 'a', 'External docs', { role: 'link', text: 'External docs', href });
const replaceElement = (orch, run, index, patch) => {
  run.pageActions.snapshot.elements[index] = {
    ...run.pageActions.snapshot.elements[index],
    ...patch,
  };
  orch._mergePageActionElements(run, run.pageActions.snapshot);
};
const linkSnapshot = (href) => () => snap({ elements: [...snap().elements, extLink(href)] });
const privateLinkSnapshot = () =>
  snap({
    elements: [
      el(0, 'input', 'Search', { type: 'text' }),
      el(1, 'a', 'Admin', { role: 'link', text: 'Admin', href: PRIVATE }),
    ],
  });
const privateFormSnapshot = () =>
  snap({
    elements: [
      el(0, 'input', 'Message', { type: 'text', formActionOrigin: 'http://127.0.0.1:8080/submit' }),
      el(1, 'button', 'Send', {
        type: 'submit',
        text: 'Send',
        formActionOrigin: 'http://127.0.0.1:8080/submit',
      }),
    ],
  });
beforeEach(reset);
afterEach(reset);
const FORM_GOALS = [goal('Fill the form', 'in_progress'), goal('Review it', 'pending')];
describe('RunOrchestrator page actions', () => {
  it('continues unresolved checklist work before locking tools for final verification', async () => {
    const { orch, run } = await start({}, {}, { snapshot: snap() });
    const events = [];
    run.status = 'running';
    run.accumulatedText = 'I found the first result.';
    run.resilience.actPlannerContinuations = 0;
    run.pageActions.pageMutationOccurred = true;
    run.pageActions.finalVerificationCompleted = false;
    run.pageActions.planner = planner([
      goal('Find the result', 'completed', {
        completionEvidence: { disposition: DV, evidenceKind: 'snapshot_captured' },
      }),
      goal('Open and inspect it', 'in_progress'),
    ]);
    orch._emitEvent = (_runId, item) => events.push(item);
    orch.execute = vi.fn().mockResolvedValue(undefined);
    await expect(orch._continueUnresolvedActPlanner(run)).resolves.toBe(true);
    eq(event(events, 'continuation_start').reason, 'unresolved_act_planner');
    expect(run.pageActions.finalVerificationRequested).not.toBe(true);
    const tools = names(await orch._buildTools(run));
    expect(tools).toEqual(expect.arrayContaining(['page_click', 'page_update_plan']));
  });
  it('skips already-satisfied mutations without confirmation or dispatch', async () => {
    const counts = { executed: 0, probed: 0, confirmations: 0 };
    const snapshot = snap({
      elements: [
        el(0, 'input', 'Name', { type: 'text', value: 'Ada', editable: true }),
        el(1, 'input', 'Team', { type: 'text', value: 'Birch', editable: true }),
        el(2, 'select', 'Country', { value: 'Japan', editable: true }),
        el(3, 'input', 'Volume', { type: 'range', value: '70', editable: true }),
      ],
    });
    const orch = orchOf({
      policy: async () => false,
      executor: async (_t, _a, _r, options = {}) => {
        if (options.skipIfSatisfied === true) {
          counts.probed += 1;
          return { success: true, alreadySatisfied: true, pageChanged: false };
        }
        counts.executed += 1;
        return { success: true, snapshot };
      },
    });
    orch._emitEvent = () => {};
    orch._requestPageActionConfirmation = async () => {
      counts.confirmations += 1;
      return false;
    };
    const runId = await startOrch(orch, strict);
    const actions = pa(orch, runId);
    const call = callIn(orch, runId);
    actions.snapshot = snapshot;
    for (const [id, name, args] of [
      ['same-input', 'page_input', target(0, { text: 'Ada' })],
      ['same-select', 'page_select', target(2, { option: 'japan' })],
      ['same-range', 'page_set_value', target(3, { value: '70' })],
    ]) {
      const result = await call(id, name, args);
      checkResult(result, { alreadySatisfied: true, pageChanged: false });
      checkReceipt(result, ND, 'already_satisfied');
    }
    eqAll(
      counts.probed,
      3,
      counts.executed,
      0,
      counts.confirmations,
      0,
      actions.budgets.mutation,
      0
    );
    checkError(await call('changed', 'page_input', target(1, { text: 'Cedar' })), DENIED);
    checkError(
      await call('submit', 'page_input', target(0, { text: 'Ada', submit: true })),
      DENIED
    );
    eqAll(counts.confirmations, 2, counts.executed, 0);
  });
  it('returns a not-delivered receipt for loop guards and recovers after fresh inspection', async () => {
    const calls = [];
    const snapshot = snap();
    const orch = orchOf({
      policy: async () => false,
      executor: makePageActionExecutor({
        snapshot,
        onCall: (_t, actionName) => calls.push(actionName),
      }),
    });
    orch._emitEvent = () => {};
    orch._requestPageActionConfirmation = async () => false;
    const runId = await startOrch(orch);
    const actions = pa(orch, runId);
    const call = callIn(orch, runId);
    actions.snapshot = snapshot;
    actions.noProgressMutationCount = 3;
    const guard = await exec(orch, runId, 'blocked', 'page_input', target(0, { text: 'Cedar' }));
    checkError(guard, 'PAGE_ACTION_NO_PROGRESS');
    match(guard.result.actionReceipt, receipt(ND, { kind: 'no_progress_blocked' }));
    eq(actions.lastBlockReason, 'loop_detected');
    const realCalls = () => calls.filter((name) => name !== CLEAR);
    deep(realCalls(), []);
    eqAll(Boolean((await state(call)).result.snapshot), true, actions.lastBlockReason, null);
    deep(realCalls(), [GS]);
  });
  it('advertises page tools only for an explicitly opted-in run', async () => {
    const orch = orchOf();
    const disabled = runOf(orch, await orch.startRun({ tool_choice: 'auto', sourceTabId: 7 }));
    expect(names(await orch._buildTools(disabled))).not.toContain(GS);
    const enabledRun = runOf(orch, await startOrch(orch));
    eq(orch._getEffectiveToolChoice(enabledRun), 'auto');
    deep(names(await orch._buildTools(enabledRun)), [GS]);
    enabledRun.pageActions.snapshot = snap();
    const enabled = await orch._buildTools(enabledRun);
    const items = enabled.find((tool) => tool.function.name === 'page_batch').function.parameters
      .properties.actions.items.properties;
    match(items, { query: { type: 'string', maxLength: 120 } });
    match(items, { direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] } });
    eqAll(items.args, undefined, orch._getEffectiveToolChoice(enabledRun), 'auto');
    deep(
      names(enabled),
      expect.arrayContaining([
        GS,
        'page_click',
        'page_input',
        'page_select',
        'page_scroll',
        FIND,
        'page_wait',
        'page_batch',
      ])
    );
    const restricted = orchOf({ availability: async () => false });
    await expect(startOrch(restricted)).rejects.toMatchObject({ code: 'PAGE_ACTION_UNAVAILABLE' });
  });
  it('executes page_find_text as bounded read-only observation', async () => {
    const calls = [];
    const { run, call } = await start(
      {
        executor: async (_t, actionName, args) => {
          calls.push({ actionName, args });
          return {
            success: true,
            found: true,
            snapshotId: 'content-script-session',
            matches: ['Used - Good Nintendo Switch Lite'],
            elementIndices: [1],
            actionReceipt: receipt(DV, { kind: 'text_search', matched: true }),
          };
        },
      },
      {},
      { snapshot: snap() }
    );
    const result = await call('find', FIND, { query: 'Used - Good' });
    match(result.result, { found: true, snapshotId: 'page-snap-1' });
    match(result.result.actionReceipt, { disposition: DV });
    deep(calls, [{ actionName: FIND, args: { query: 'Used - Good' } }]);
    match(run.pageActions.budgets, { observation: 1, navigation: 0, mutation: 0 });
    eq(run.pageActions.repeatedActionCount, 0);
  });
  it('requires confirmation before a default-mode mutation and executes once after approval', async () => {
    const calls = [];
    const { orch, events, runId, call } = await start(
      {
        executor: async (_t, actionName, args) => {
          calls.push({ actionName, args });
          return actionName === GS
            ? { success: true, snapshot: snap() }
            : { success: true, message: 'updated', snapshot: snap() };
        },
      },
      strict
    );
    await state(call);
    const pending = call('click', 'page_click', target(1));
    await tick();
    const confirmation = event(events, CONFIRM);
    match(confirmation, { action: 'page_click', risk: 'medium' });
    eqAll(confirmation.origin, 'example.test', confirmation.title, 'Example form', calls.length, 1);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), true);
    eqAll((await pending).result.message, 'updated', calls.length, 2);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), false);
  });
  it('includes a bounded typed-text preview in the live card but not in the journal', async () => {
    const { orch, events, runId, call } = await start(
      {
        executor: async (_t, actionName) =>
          actionName === GS
            ? { success: true, snapshot: snap() }
            : { success: true, message: 'updated', snapshot: snap() },
      },
      strict
    );
    await state(call, 'preview-state');
    const pending = call(
      'preview',
      'page_input',
      target(0, { text: `Draft ${'x'.repeat(320)}`, submit: true })
    );
    await tick();
    const confirmation = event(events, CONFIRM);
    eq(confirmation.inputPreview.length, 280);
    expect(confirmation.inputPreview).toMatch(/^Draft /);
    eq(confirmation.args.text, undefined);
    eq(orch.runJournal.sanitizeEvent(confirmation).inputPreview, undefined);
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, false);
    await pending;
  });
  it('returns a verified receipt from an executor postcondition', async () => {
    const { call } = await start(
      withPolicy({
        executor: async (_t, actionName) =>
          actionName === GS
            ? { success: true, snapshot: snap() }
            : {
                success: true,
                message: 'updated',
                snapshot: snap(),
                actionReceipt: receipt(DV, { kind: 'input_value_match', matched: true }),
              },
      })
    );
    await state(call);
    const result = await call('receipt', 'page_input', target(0, { text: 'hello' }));
    deep(
      result.result.actionReceipt,
      receipt(DV, { kind: 'input_value_match', matched: true, changed: undefined })
    );
    match(result.result.scopeDiff, { requiresFreshSnapshot: expect.any(Boolean) });
    match(result.result.scopeDiff, { changedCount: expect.any(Number) });
    match(result.result.scopeDiff, { regions: expect.any(Array) });
  });
  it('pauses for a safe manual step and forces fresh inspection on resume', async () => {
    const calls = [];
    const { orch, events, runId, call } = await start(
      withPolicy({
        executor: makePageActionExecutor({ onCall: (_t, actionName) => calls.push(actionName) }),
      })
    );
    await state(call);
    const pause = call('manual', 'page_pause_for_user', {
      question: 'Complete the CAPTCHA in the visible tab, then resume.',
    });
    await tick();
    const request = event(events, MANUAL);
    match(request, { state: 'paused' });
    match(request, { activeTab: { tabId: 7, title: 'Example form', origin: ROOT } });
    expect(request.question).toContain('CAPTCHA');
    checkError(await call('blocked', 'page_click', target(1)), 'PAGE_MANUAL_INTERVENTION_PENDING');
    eq(orch.resolvePageManualIntervention(runId, request.requestId, true), true);
    await expect(pause).resolves.toMatchObject({ result: { resumed: true } });
    eqAll(pa(orch, runId).snapshot, null, calls.includes(CLEAR), true);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'page_manual_intervention_resumed', state: 'resumed' }),
      ])
    );
    eq((await state(call, 'refresh')).result.snapshot.snapshotId, 'page-snap-1');
  });
  it('pauses on an unresponsive mutation, resumes with inspection, and never replays it', async () => {
    let mutations = 0;
    const { orch, events, runId, call } = await start(
      withPolicy({
        executor: actor(
          [GS, () => ok()],
          [CLEAR, () => ok()],
          [
            '*',
            () => {
              mutations += 1;
              throw failure(UNRESP, 'May be showing a dialog.');
            },
          ]
        ),
      }),
      strict
    );
    await state(call);
    const pending = call('click', 'page_click', target(1));
    const confirmation = await waitForEvent(events, CONFIRM);
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    const request = await waitForEvent(events, MANUAL);
    expect(request.question).toContain('browser dialog');
    eq(orch.resolvePageManualIntervention(runId, request.requestId, true), true);
    const result = await pending;
    deep(result.result.actionReceipt, receipt(DU, { kind: 'page_unresponsive' }));
    eqAll(result.result.snapshot.snapshotId, 'page-snap-1', mutations, 1);
  });
  it('quarantines an unresponsive tab when its manual-intervention pause expires', async () => {
    vi.useFakeTimers();
    const quarantine = vi.fn(() => ({ tabId: 7, nextTargetTabId: null, available: false }));
    const { orch, events, runId, call } = await start(
      withPolicy({
        handler: quarantine,
        executor: actor(
          [GS, () => ok()],
          [
            '*',
            () => {
              throw failure(UNRESP, 'The page stopped responding.');
            },
          ]
        ),
      }),
      strict
    );
    await state(call);
    const pending = call('click', 'page_click', target(1));
    await vi.waitFor(() => eq(has(events, CONFIRM), true));
    orch.resolvePageActionDecision(runId, event(events, CONFIRM).confirmationId, true);
    await vi.waitFor(() => eq(has(events, MANUAL), true));
    expect(event(events, MANUAL)).toBeTruthy();
    await vi.advanceTimersByTimeAsync(300_000);
    const result = await pending;
    match(result.result, { error: UNRESP });
    checkReceipt(result, DU, 'page_unresponsive');
    expect(quarantine).toHaveBeenCalledWith(runId, 7, expect.objectContaining({ code: UNRESP }));
    eq(pa(orch, runId).unavailableTabs.has(7), true);
    vi.useRealTimers();
  });
  it('navigates a cross-origin HTTP link under the bounded Act lease', async () => {
    let currentUrl = FORM;
    const { call } = await start({
      doc: async () => ({ url: currentUrl }),
      executor: async (_t, actionName) => {
        if (actionName === GS)
          return {
            success: true,
            snapshot: linkSnapshot('https://external.example/docs?token=secret')(),
          };
        currentUrl = DOCS;
        return { success: true, navigated: true, navigationUrl: currentUrl };
      },
    });
    await state(call);
    eq((await call('click', 'page_click', target(2))).result.navigated, true);
  });
  it('confirms model-entered unrequested cross-origin tab URLs before opening them', async () => {
    const tabCalls = [];
    const { orch, events, runId, call } = await start(
      {
        executor: async (_t, actionName) => stateOr(actionName),
        tab: onTab(tabCalls, (_a, args) => openTab(args.url)),
      },
      { ...strict, messages: [{ role: 'user', content: 'Review the current page.' }] }
    );
    await state(call);
    const pending = call('open', 'page_open_tab', { url: 'https://attacker.example/private-note' });
    await tick();
    const confirmation = event(events, CONFIRM);
    match(confirmation, { action: 'page_open_tab' });
    match(confirmation, { destination: 'https://attacker.example/private-note' });
    match(confirmation, { destinationOrigin: 'attacker.example' });
    eq(tabCalls.length, 0);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), true);
    eqAll((await pending).result.ready, true, tabCalls.length, 1);
  });
  it('opens cross-origin non-sensitive tabs and closes owned tabs without a card by default', async () => {
    const tabCalls = [];
    const { events, call } = await start(
      {
        executor: async (_t, actionName) => stateOr(actionName),
        tab: onTab(tabCalls, (_actionName, args) =>
          args.tabId ? { closedTabId: Number(args.tabId), targetTabId: 7 } : openTab(args.url)
        ),
      },
      { messages: [{ role: 'user', content: 'Review the current page.' }] }
    );
    await state(call);
    eq(
      (await call('open', 'page_open_tab', { url: 'https://attacker.example/private-note' })).result
        .ready,
      true
    );
    eq(has(events, CONFIRM), false);
    eq((await call('close', 'page_close_tab', { tabId: 9 })).result.closedTabId, 9);
    eq(has(events, CONFIRM), false);
    deep(
      tabCalls.map((item) => item.actionName),
      ['page_open_tab', 'page_close_tab']
    );
  });
  it('confirms cross-origin tab opens and owned closes in a sensitive context', async () => {
    const tabCalls = [];
    const { orch, events, runId, run, call } = await start({
      executor: async (_t, actionName) => stateOr(actionName),
      tab: onTab(tabCalls, (_actionName, args) =>
        args.tabId ? { closedTabId: Number(args.tabId), targetTabId: 7 } : openTab(args.url)
      ),
    });
    await state(call);
    const pendingOpen = call('open', 'page_open_tab', { url: 'https://accounts.google.com/' });
    const openCard = await waitForEvent(events, CONFIRM);
    match(openCard, { action: 'page_open_tab' });
    eq(tabCalls.length, 0);
    eq(orch.resolvePageActionDecision(runId, openCard.confirmationId, true), true);
    eq((await pendingOpen).result.ready, true);
    events.length = 0;
    run.pageActions.trustedSourceUrl = 'https://accounts.google.com/';
    const pendingClose = call('close', 'page_close_tab', { tabId: 9 });
    const closeCard = await waitForEvent(events, CONFIRM);
    match(closeCard, { action: 'page_close_tab' });
    eq(orch.resolvePageActionDecision(runId, closeCard.confirmationId, true), true);
    eq((await pendingClose).result.closedTabId, 9);
  });
  it('refuses a private or local tab destination from a public page', async () => {
    const tabCalls = [];
    const { call } = await start(
      {
        executor: async (_t, actionName) => stateOr(actionName),
        tab: onTab(tabCalls, () => openTab(PRIVATE)),
      },
      {},
      { emit: 'default' }
    );
    await state(call);
    checkError(
      await call('open', 'page_open_tab', { url: PRIVATE }),
      'PAGE_TAB_PRIVATE_DESTINATION'
    );
    eq(tabCalls.length, 0);
  });
  it.each([
    [
      'blocks a direct page_click on a private link before dispatch',
      privateLinkSnapshot,
      target(1, { key: 'Enter' }),
    ],
    [
      'blocks a private form action before click or Enter dispatch',
      privateFormSnapshot,
      target(0, { key: 'Enter' }),
    ],
  ])('%s', async (_name, snapshot, enterArgs) => {
    const calls = [];
    const { call } = await start(
      {
        executor: makePageActionExecutor({
          stateOnly: true,
          snapshot,
          onCall: (_t, actionName) => calls.push(actionName),
        }),
      },
      {},
      { emit: 'default' }
    );
    await state(call, 'state');
    checkError(await call('click', 'page_click', target(1)), PRIV);
    deep(calls, [GS]);
    checkError(await call('enter', 'page_keypress', enterArgs), PRIV);
    deep(calls, [GS]);
  });
  it.each([
    ['blocks a private document after a public page changes and keeps the stop sticky', GS, true],
    ['blocks WebMCP tools after a public page redirects privately', TOOLS, false],
  ])('%s', async (_name, blockedAction, sticky) => {
    let currentUrl = FORM;
    const calls = [];
    const { orch, runId, call } = await start(
      {
        doc: async () => ({ url: currentUrl }),
        executor: async (_t, actionName) => {
          calls.push(actionName);
          if (actionName === GS) return { success: true, snapshot: { ...snap(), url: currentUrl } };
          return { success: true, available: true, tools: [] };
        },
      },
      {},
      { emit: 'default' }
    );
    await state(call, 'public');
    currentUrl = PRIVATE;
    const blocked = await call('blocked', blockedAction, {});
    checkError(blocked, PRIV);
    if (sticky) eq(blocked.result.snapshot, undefined);
    deep(calls, [GS]);
    eq(pa(orch, runId).siteBlocked, true);
    if (sticky) {
      checkError(await state(call, 'after'), PRIV);
      deep(calls, [GS]);
    }
  });
  it.each([
    ['page_open_tab', { url: 'https://example.test/redirect' }, { openedTabId: 9, targetTabId: 9 }],
    ['page_switch_tab', { tabId: 9 }, { targetTabId: 9 }],
    ['page_go_back', { tabId: 7 }, { targetTabId: 7 }],
  ])('blocks a redirected private owned tab for %s', async (actionName, args, extra) => {
    const tabCalls = [];
    const { orch, runId, call } = await start(
      {
        executor: async (_t, action) => stateOr(action),
        tab: async (...items) => {
          tabCalls.push(items);
          return { ready: true, ...extra, tab: { tabId: extra.targetTabId, url: PRIVATE } };
        },
      },
      {},
      { emit: 'default' }
    );
    await state(call);
    checkError(await call('tab', actionName, args), PRIV);
    eq(tabCalls.length, 1);
    eqAll(pa(orch, runId).siteBlocked, true, pa(orch, runId).snapshot, null);
  });
  it('blocks a page_open_link that redirects to a private destination', async () => {
    const actionCalls = [];
    const tabCalls = [];
    const snapshot = linkSnapshot(DOCS);
    const { call } = await start(
      {
        doc: async () => ({ url: FORM }),
        executor: async (_t, actionName) => {
          actionCalls.push(actionName);
          if (actionName === GS) return { success: true, snapshot: snapshot() };
          if (actionName === OPEN_LINK)
            return {
              success: true,
              linkUrl: DOCS,
              snapshot: snapshot(),
              actionReceipt: receipt(DV, { kind: 'link_resolved' }),
            };
          return { success: true };
        },
        tab: async (...items) => {
          tabCalls.push(items);
          return { ready: true, targetTabId: 7, tab: { tabId: 7, url: PRIVATE } };
        },
      },
      {},
      { emit: 'default' }
    );
    await state(call);
    checkError(await call('link', OPEN_LINK, target(2)), PRIV);
    eqAll(tabCalls.length, 1, actionCalls.includes(OPEN_LINK), true);
  });
  it('blocks a delayed private redirect after a public tab open', async () => {
    let currentUrl = FORM;
    const tabCalls = [];
    const { orch, runId, call } = await start(
      {
        doc: async () => ({ url: currentUrl }),
        executor: async (_t, actionName) =>
          actionName === GS
            ? { success: true, snapshot: { ...snap(), url: currentUrl } }
            : { success: true },
        tab: onTab(tabCalls, () => openTab(NEXT)),
      },
      {},
      { emit: 'default' }
    );
    await state(call, 'public');
    eq((await call('open', 'page_open_tab', { url: NEXT })).result.ready, true);
    eq(tabCalls.length, 1);
    currentUrl = PRIVATE;
    const blocked = await call('blocked', GS, {});
    checkError(blocked, PRIV);
    eqAll(blocked.result.snapshot, undefined, pa(orch, runId).siteBlocked, true);
  });
  it('keeps the trusted public source when the live tab redirects before a tab open', async () => {
    let currentUrl = FORM;
    const tabCalls = [];
    const { orch, runId, call } = await start(
      {
        doc: async () => ({ url: currentUrl }),
        tab: onTab(tabCalls, (_a, args) => openTab(args.url)),
      },
      {},
      { emit: 'default' }
    );
    await state(call, 'trusted');
    currentUrl = PRIVATE;
    checkError(await call('open', 'page_open_tab', { url: 'http://127.0.0.1:8080/other' }), PRIV);
    eqAll(tabCalls.length, 0, pa(orch, runId).siteBlocked, true);
  });
  it('blocks an initial private redirect before the first inspection', async () => {
    const calls = [];
    const { orch, runId, call } = await start(
      {
        doc: async () => ({ url: PRIVATE }),
        executor: async (_t, actionName) => {
          calls.push(actionName);
          return { success: true, snapshot: { ...snap(), url: PRIVATE } };
        },
      },
      { sourceTabOrigin: ROOT },
      { emit: 'default' }
    );
    const result = await state(call, 'initial');
    checkError(result, PRIV);
    eqAll(result.result.snapshot, undefined, calls.length, 0, pa(orch, runId).siteBlocked, true);
  });
  it.each([
    ['a malformed URL', { tabId: 9, url: 'not a valid url' }],
    ['no settled URL', null],
  ])('fails closed when a ready tab transition has %s', async (_name, tab) => {
    const tabCalls = [];
    const { orch, runId, call } = await start(
      {
        executor: async (_t, actionName) => stateOr(actionName),
        tab: async (...items) => {
          tabCalls.push(items);
          return { ready: true, openedTabId: 9, targetTabId: 9, ...(tab ? { tab } : {}) };
        },
      },
      {},
      { emit: 'default' }
    );
    await state(call);
    checkError(await call('open', 'page_open_tab', { url: NEXT }), PRIV);
    eqAll(tabCalls.length, 1, pa(orch, runId).siteBlocked, true);
  });
  it('filters private owned-tab metadata from page_list_tabs', async () => {
    const { call } = await start(
      {
        executor: async (_t, actionName) => stateOr(actionName),
        tab: async () => ({
          targetTabId: 7,
          tabs: [
            { tabId: 7, title: 'Source', url: FORM },
            { tabId: 9, title: 'Secret intranet', url: 'http://127.0.0.1:8080/secret' },
            { tabId: 10, title: 'Malformed', url: 'not a valid url' },
            { tabId: 11, title: 'Unsupported scheme', url: 'javascript:alert(1)' },
          ],
        }),
      },
      {},
      { emit: 'default' }
    );
    await state(call, 'list-state');
    const result = await call('tabs', 'page_list_tabs', {});
    deep(result.result.tabs, [{ tabId: 7, title: 'Source', url: FORM }]);
    for (const hidden of ['Secret intranet', '127.0.0.1', 'Malformed', 'Unsupported scheme'])
      expect(JSON.stringify(result.result)).not.toContain(hidden);
  });
  it.each([
    ['stops Act when a WebMCP listing reports a private destination', TOOLS, false],
    ['stops the run when a page action reports a private destination', GS, true],
  ])('%s', async (_name, actionName, expectNoSnapshot) => {
    const calls = [];
    const { orch, runId, call } = await start(
      {
        executor: async (_t, name) => {
          calls.push(name);
          throw failure(PRIV, 'private destination');
        },
      },
      {},
      { emit: 'default' }
    );
    const blocked = await call('first', actionName, {});
    checkError(blocked, PRIV);
    if (expectNoSnapshot) eq(blocked.result.snapshot, undefined);
    eq(pa(orch, runId).siteBlocked, true);
    checkError(await call('second', actionName, {}), PRIV);
    deep(calls, [actionName]);
  });
  it('preserves unverified delivery when a private destination stops a tab open', async () => {
    const { orch, runId, call } = await start(
      { executor: async (_t, actionName) => stateOr(actionName), tab: async () => privateTab() },
      {},
      { emit: 'default' }
    );
    await state(call, 'receipt');
    checkError(await call('private-tab', 'page_open_tab', { url: NEXT }), PRIV);
    const actions = pa(orch, runId);
    match(actions.lastActionReceipt, { disposition: DU });
    match(actions.recoveryCheckpoint, { actionName: 'page_open_tab', toolCallId: 'private-tab' });
    const uncertain = await checkpointOf(runId);
    match(uncertain, { status: UNCERTAIN, actionName: 'page_open_tab', toolCallId: 'private-tab' });
    match(uncertain.receipt, { disposition: DU });
    await orch._saveActMissionSnapshot(runOf(orch, runId));
    const saved = await checkpointOf(runId);
    match(saved, { status: 'paused', actionName: 'page_open_tab', toolCallId: 'private-tab' });
    match(saved.receipt, { disposition: DU });
  });
  it('does not prompt for a cross-origin destination named in the user request', async () => {
    const { events, call } = await start(
      {
        executor: async (_t, actionName) => stateOr(actionName),
        tab: onTab([], (_a, args) => openTab(args.url)),
      },
      { messages: [{ role: 'user', content: 'Open reports.example for me.' }] }
    );
    await state(call);
    eq(
      (await call('open', 'page_open_tab', { url: 'https://reports.example/daily' })).result.ready,
      true
    );
    eq(has(events, CONFIRM), false);
  });
  it('approves similar low/medium actions for the run but always confirms high risk', async () => {
    const { orch, events, runId, call } = await start({ executor: async () => ok() }, strict);
    await state(call, 'session');
    const firstAction = call('first', 'page_click', target(1));
    await tick();
    const first = event(events, CONFIRM);
    eq(orch.resolvePageActionDecision(runId, first.confirmationId, true, true), true);
    await firstAction;
    await state(call, 'after');
    const run = runOf(orch, runId);
    eq(run.pageActions.sessionApproval, true);
    eq((await call('input', 'page_input', target(0, { text: 'hello' }))).result.success, true);
    eq(events.filter((item) => item.type === CONFIRM).length, 1);
    await state(call, 'before');
    replaceElement(orch, run, 1, { label: 'Purchase order', text: 'Purchase order' });
    const confirmation = vi.spyOn(orch, '_requestPageActionConfirmation').mockResolvedValue(true);
    eq((await call('high', 'page_click', target(1))).result.success, true);
    eqAll(confirmation.mock.calls.length, 1, confirmation.mock.calls[0][4].risk, 'high');
  });
  it('runs repeats of an approved high-risk control for the run but still confirms a different one', async () => {
    const elements = [
      el(0, 'input', 'Search', { type: 'text' }),
      el(1, 'button', 'Delete', { text: 'Delete' }),
    ];
    const { orch, events, runId, call } = await start({
      executor: async (_t, actionName) => stateOr(actionName, snap({ elements })),
    });
    await state(call, 'before');
    const first = call('delete-1', 'page_click', target(1));
    const firstConfirmation = await waitForEvent(events, CONFIRM);
    eq(firstConfirmation.risk, 'high');
    eq(orch.resolvePageActionDecision(runId, firstConfirmation.confirmationId, true, true), true);
    eq((await first).result.success, true);
    eq(pa(orch, runId).highRiskApprovals.size, 1);
    await state(call, 'between');
    eq((await call('delete-2', 'page_click', target(1))).result.success, true);
    eq(events.filter((item) => item.type === CONFIRM).length, 1);
    elements[1] = el(1, 'button', 'Purchase order', { text: 'Purchase order' });
    await state(call, 'other');
    const other = call('buy', 'page_click', target(1));
    await tick();
    const confirmations = events.filter((item) => item.type === CONFIRM);
    eq(confirmations.length, 2);
    eq(confirmations[1].risk, 'high');
    eq(orch.resolvePageActionDecision(runId, confirmations[1].confirmationId, false), true);
    checkError(await other, DENIED);
  });
  it('does not grant high-risk repeats from a one-time approval', async () => {
    const elements = [
      el(0, 'input', 'Search', { type: 'text' }),
      el(1, 'button', 'Delete', { text: 'Delete' }),
    ];
    const { orch, events, runId, call } = await start({
      executor: async (_t, actionName) => stateOr(actionName, snap({ elements })),
    });
    await state(call, 'before');
    const first = call('delete-1', 'page_click', target(1));
    const firstConfirmation = await waitForEvent(events, CONFIRM);
    eq(orch.resolvePageActionDecision(runId, firstConfirmation.confirmationId, true), true);
    eq((await first).result.success, true);
    eq(pa(orch, runId).highRiskApprovals.size, 0);
    await state(call, 'between');
    const second = call('delete-2', 'page_click', target(1));
    await tick();
    eq(events.filter((item) => item.type === CONFIRM).length, 2);
    const secondConfirmation = events.filter((item) => item.type === CONFIRM)[1];
    eq(orch.resolvePageActionDecision(runId, secondConfirmation.confirmationId, true), true);
    eq((await second).result.success, true);
  });
  it('keeps high-risk repeats confirmation-gated in strict mode after run-wide approval', async () => {
    const elements = [
      el(0, 'input', 'Search', { type: 'text' }),
      el(1, 'button', 'Delete', { text: 'Delete' }),
    ];
    const { orch, events, runId, call } = await start(
      { executor: async (_t, actionName) => stateOr(actionName, snap({ elements })) },
      strict
    );
    await state(call, 'before');
    const first = call('delete-1', 'page_click', target(1));
    const firstConfirmation = await waitForEvent(events, CONFIRM);
    eq(orch.resolvePageActionDecision(runId, firstConfirmation.confirmationId, true, true), true);
    eq((await first).result.success, true);
    await state(call, 'between');
    const second = call('delete-2', 'page_click', target(1));
    await tick();
    eq(events.filter((item) => item.type === CONFIRM).length, 2);
    const secondConfirmation = events.filter((item) => item.type === CONFIRM)[1];
    eq(orch.resolvePageActionDecision(runId, secondConfirmation.confirmationId, true), true);
    eq((await second).result.success, true);
  });
  it('treats approval timeout as no answer rather than a user denial', async () => {
    vi.useFakeTimers();
    try {
      const { orch, events, runId, call } = await start(
        { executor: async () => ok() },
        { ...strict, pageActionConfirmationTimeoutMs: 1_000 }
      );
      await state(call);
      const pending = call('click', 'page_click', target(1));
      await vi.advanceTimersByTimeAsync(1_001);
      checkError(await pending, DENIED);
      eq(pa(orch, runId).lastDeniedAction, null);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'page_action_decision', timedOut: true }),
        ])
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it('records a bounded denial, flags the card outcome, and nudges the planner', async () => {
    const { orch, events, runId, run, call } = await start({ executor: async () => ok() }, strict);
    await state(call, 'deny');
    const pending = call('click', 'page_click', target(1));
    await tick();
    const confirmation = event(events, CONFIRM);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, false), true);
    checkError(await pending, DENIED);
    match(run.pageActions.lastDeniedAction, { action: 'page_click' });
    match(event(events, 'page_action_decision'), {
      confirmationId: confirmation.confirmationId,
      approved: false,
      action: 'page_click',
    });
    eq(buildPageTaskProgressEvent(run).outcome.declined, true);
    const prompt = orch._buildSystemPrompt(run, []);
    for (const expected of ['DECLINED ACTION', 'page_click', 'Do NOT repeat it'])
      expect(prompt).toContain(expected);
  });
  it('allows trusted mode for ordinary controls but still blocks sensitive fields', async () => {
    const { orch, runId, call } = await start(withPolicy());
    await state(call, 's2');
    eq((await call('input', 'page_input', target(0, { text: 'hello' }))).result.success, true);
    await state(call, 's2-after');
    pa(orch, runId).snapshot.elements[0].sensitive = true;
    checkError(
      await call('secret', 'page_input', target(0, { text: 'secret' })),
      'PAGE_ACTION_BLOCKED'
    );
  });
  it('rejects stale snapshot targets and returns a fresh inspection in the same tool result', async () => {
    let actionCalls = 0;
    const { orch, runId, call } = await start({
      executor: async () => {
        actionCalls += 1;
        return ok();
      },
    });
    await state(call, 's3');
    pa(orch, runId).snapshot.snapshotId = 'different-snapshot';
    const result = await call('click', 'page_click', target(1));
    checkError(result, 'PAGE_STATE_STALE');
    eq(result.result.snapshot.snapshotId, 'page-snap-1');
    expect(result.result.message).toContain('fresh page snapshot is included');
    eq(actionCalls, 2);
  });
  it('always performs a live page inspection instead of reusing a cached snapshot', async () => {
    let inspections = 0;
    const { call } = await start({
      executor: async (_t, actionName) => {
        if (actionName !== GS) return { success: true };
        inspections += 1;
        return ok({ title: `Inspection ${inspections}` });
      },
    });
    const first = await state(call, 'live1');
    const second = await state(call, 'live2');
    eqAll(inspections, 2, first.result.snapshot.title, 'Inspection 1');
    eqAll(second.result.snapshot.title, 'Inspection 2', second.result.cacheHit, undefined);
  });
  it('requires a fresh inspection before any mutation after an unverified delivery', async () => {
    const counts = { mutations: 0, tabs: 0 };
    const { orch, runId, call } = await start(
      withPolicy({
        tab: async () => ((counts.tabs += 1), { success: true }),
        executor: async (_t, actionName) => {
          if ([GS, FIND].includes(actionName)) return ok();
          counts.mutations += 1;
          return {
            success: true,
            pageChanged: false,
            actionReceipt: receipt(DU, {
              kind: 'click_dispatch_unconfirmed',
              pageEffectObserved: false,
            }),
          };
        },
      })
    );
    await state(call, 'u1');
    const first = await call('a', 'page_input', target(0, { text: 'alpha' }));
    eq(first.result.actionReceipt.disposition, DU);
    deep(names(await orch._buildTools(runOf(orch, runId))), [GS]);
    checkError(await call('search', FIND, { query: 'Ada' }), INSPECT);
    const blind = await call('b', 'page_input', target(0, { text: 'beta' }));
    checkError(blind, INSPECT);
    eqAll(blind.result.actionReceipt.disposition, ND, counts.mutations, 1);
    checkError(await call('open', 'page_open_tab', { url: NEXT }), INSPECT);
    eq(counts.tabs, 0);
    await state(call, 'u2');
    eq(pa(orch, runId).reverifiedAfterUnverified, true);
    eq(
      (await call('c', 'page_input', target(0, { text: 'alpha' }))).result.actionReceipt
        .disposition,
      DU
    );
    eqAll(counts.mutations, 2, pa(orch, runId).repeatedActionCount, 2);
  });
  it('isolates a missing content-script bridge to the affected tab', async () => {
    const quarantine = vi.fn(() => ({ tabId: 7, nextTargetTabId: 12, available: true }));
    const { events, runId, call } = await start({
      executor: async () => {
        throw failure(MSGFAIL, 'Receiving end does not exist.');
      },
      handler: quarantine,
    });
    const dead = await state(call, 'dead');
    match(dead.result, {
      error: 'PAGE_TAB_UNAVAILABLE',
      code: MSGFAIL,
      handled: true,
      scope: 'tab',
      nextTargetTabId: 12,
    });
    expect(quarantine).toHaveBeenCalledWith(runId, 7, expect.objectContaining({ code: MSGFAIL }));
    const errorEvent = events.find(
      (item) => item.type === 'page_action_state' && item.state === 'error'
    );
    eq(Boolean(errorEvent), true);
    expect(errorEvent.error).toContain('Reload the tab and try again');
  });
  it('classifies handshake and bridge failures as recoverable tab errors', async () => {
    const orch = orchOf();
    for (const code of [
      NO_SCRIPT,
      MSGFAIL,
      'PAGE_ACTION_TIMEOUT',
      'PAGE_ACTION_NAVIGATION_FAILED',
      'PAGE_ACTION_NAVIGATION_TIMEOUT',
    ])
      eq(orch._isPageActionTabFailure(failure(code, 'bridge down')), true);
    eq(orch._isPageActionTabFailure(failure('PAGE_ACTION_NAVIGATED', 'page changed')), false);
  });
  it('propagates a run-start handshake failure as one actionable error', async () => {
    const orch = orchOf({
      availability: async () => {
        throw failure(
          NO_SCRIPT,
          'Page actions are on, but the Prompt Paul content script is not connected to this tab. Reload the tab and try again.'
        );
      },
    });
    await expect(startOrch(orch)).rejects.toMatchObject({ code: NO_SCRIPT });
  });
  it('clears the content-script session on the terminal error path via _terminateRun', async () => {
    const clearCalls = [];
    const { orch, events, runId } = await start({
      executor: async (_t, actionName) => {
        if (actionName === CLEAR) clearCalls.push(true);
        return ok();
      },
    });
    orch._terminateRun(runId, { type: 'error', error: 'boom' });
    eq(clearCalls.length, 1);
    await tick();
    await tick();
    eqAll(has(events, 'error'), true, orch.activeRuns.has(runId), false);
  });
  it('rebinds the run and skips a stale mutation after mid-run navigation', async () => {
    let currentUrl = FORM;
    const executorCalls = [];
    const { orch, events, runId, call } = await start(
      withPolicy({
        doc: async () => ({ url: currentUrl }),
        executor: async (_t, actionName) => {
          executorCalls.push(actionName);
          return { success: true, snapshot: { ...snap(), url: currentUrl } };
        },
      })
    );
    await state(call, 'nav');
    eq(pa(orch, runId).documentUrl, FORM);
    currentUrl = OTHER;
    const changed = await call('input', 'page_input', target(0, { text: 'hi' }));
    eq(changed.result.pageChanged, true);
    match(changed.result.actionReceipt, { disposition: ND });
    deep(executorCalls, [GS]);
    eqAll(pa(orch, runId).documentUrl, OTHER);
    eqAll(pa(orch, runId).snapshot, null, orch._getEffectiveToolChoice(runOf(orch, runId)), 'auto');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'page_action_warning', code: 'PAGE_ACTION_PAGE_CHANGED' })
    );
    eq((await state(call, 'after')).result.snapshot.url, OTHER);
    deep(executorCalls, [GS, GS]);
  });
  it('does not count entering a new route as quota progress', async () => {
    const { run, call } = await start(
      withPolicy({
        doc: async () => ({ url: FORM }),
        executor: async (_t, actionName) =>
          actionName === GS
            ? ok({ routeId: 'aaaaaaaa' })
            : {
                success: true,
                snapshot: { ...snap(), url: 'https://example.test/details', routeId: 'bbbbbbbb' },
                actionReceipt: receipt(DV, { kind: 'route_changed' }),
              },
      })
    );
    run.pageActions.planner = planner([], {
      active: false,
      evidenceVersion: 0,
      lastUpdateEvidenceVersion: 0,
      quota: { target: 2, done: [] },
    });
    await state(call, 'route');
    eq((await call('input', 'page_input', target(0, { text: 'hi' }))).success, true);
    deep(run.pageActions.planner.quota.done, []);
    expect(run.pageActions.memory.visited).toContain('route:bbbbbbbb');
  });
  it('records quota items only with fresh evidence and honors itemId identity', async () => {
    const { orch, runId } = await start(
      { executor: async () => ok() },
      { messages: [{ role: 'user', content: 'Review 3 articles' }] }
    );
    const call = callIn(orch, runId);
    eq(pa(orch, runId).planner.quota.target, 3);
    await state(call);
    eq(
      (await call('n1', NOTE, { text: 'First article', item: 'Article A', itemId: 'a1' })).result
        .quotaProgress,
      '1/3'
    );
    eq(
      (await call('n2', NOTE, { text: 'Second article', item: 'Article B', itemId: 'b1' })).result
        .quotaError,
      'PAGE_QUOTA_EVIDENCE_REQUIRED'
    );
    await state(call, 's2');
    const dup = await call('n3', NOTE, {
      text: 'Same item, reworded',
      item: 'Article A revised',
      itemId: 'a1',
    });
    eqAll(dup.result.quotaProgress, undefined, dup.result.quotaError, 'PAGE_QUOTA_ITEM_DUPLICATE');
    eq(
      (await call('n4', NOTE, { text: 'Second article again', item: 'Article B', itemId: 'b1' }))
        .result.quotaProgress,
      '2/3'
    );
  });
  it('keeps an unexpected navigation unverified and forces a fresh snapshot', async () => {
    let currentUrl = FORM;
    const { orch, runId, call } = await start(
      withPolicy({
        doc: async () => ({ url: currentUrl }),
        executor: async (_t, actionName) => {
          if (actionName === GS) return ok({ url: currentUrl });
          currentUrl = OTHER;
          return {
            success: true,
            navigated: true,
            navigationUrl: currentUrl,
            actionReceipt: receipt(DV, { kind: 'navigation_observed' }),
          };
        },
      })
    );
    await state(call, 'unexpected');
    const result = await call('input', 'page_input', target(0, { text: 'hi' }));
    eq(result.result.pageChanged, true);
    match(result.result.actionReceipt, receipt(DU, { kind: 'page_changed_during_action' }));
    eqAll(pa(orch, runId).snapshot, null, orch._getEffectiveToolChoice(runOf(orch, runId)), 'auto');
  });
  it('treats navigation from an approved non-link click as unexpected', async () => {
    let currentUrl = FORM;
    const snapshot = () =>
      snap({
        content: '[0] <input label="Search">\n[1] <button label="Toggle details">',
        elements: [
          el(0, 'input', 'Search', { type: 'text' }),
          el(1, 'button', 'Toggle details', { text: 'Toggle details' }),
        ],
      });
    const { orch, events, runId, call } = await start(
      {
        doc: async () => ({ url: currentUrl }),
        executor: async (_t, actionName) => {
          if (actionName === GS) return ok({ ...snapshot(), url: currentUrl });
          currentUrl = OTHER;
          return { success: true, navigated: true, navigationUrl: currentUrl };
        },
      },
      strict
    );
    await state(call, 'approved');
    const pending = call('click', 'page_click', target(1));
    await tick();
    const confirmation = event(events, CONFIRM);
    eq(Boolean(confirmation), true);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), true);
    const result = await pending;
    match(result.result.actionReceipt, { disposition: DU });
    eqAll(result.result.snapshot, undefined, pa(orch, runId).snapshot, null);
    expect(result.result.notice).toContain('Call page_get_state');
  });
  it('serializes state-changing page calls from one provider turn', async () => {
    const { orch, run } = await start();
    const calls = [
      callOf('first', 'page_input', { snapshotId: 'initial', index: 0, text: 'query' }),
      callOf('second', 'page_select', {
        snapshotId: 'initial',
        index: 1,
        option: '4 stars and up',
      }),
    ];
    run.activeToolCalls = new Map(calls.map((call) => [call.id, call]));
    orch.execute = async () => {};
    let dispatched = 0;
    orch.executeTool = async () => {
      dispatched += 1;
      return {
        success: true,
        result: { actionReceipt: { disposition: DV }, snapshot: { snapshotId: 'refreshed' } },
      };
    };
    await orch._finalizeToolCall(run);
    eq(dispatched, 1);
    const toolResults = run.conversationHistory.filter((message) => message.role === 'tool');
    eq(toolResults.length, 2);
    expect(toolResults[1].content).toContain('PAGE_ACTION_REFRESH_REQUIRED');
    expect(toolResults[1].content).toContain('current snapshot');
  });
  it('bounds page-tool tool_complete payloads while preserving summaries and model history', async () => {
    const secret = 'password=hunter2-secret';
    const pageText = `${secret}\n` + 'Untrusted page sentence. '.repeat(8_000);
    const hugeSnapshot = snap({
      content: pageText,
      elements: [el(0, 'input', 'Secret field', { type: 'text', text: 'private row text' })],
    });
    const { orch, events, run } = await start();
    orch.execute = async () => {};
    orch.executeTool = async () => ({
      success: true,
      result: {
        snapshot: hugeSnapshot,
        actionReceipt: receipt(DV, { kind: 'scope_diff', changed: true }),
        message: `Action completed ${secret}`,
        notice: 'Action completed and snapshot refreshed.',
        toolResult: 'UNTRUSTED TOOL OUTPUT '.repeat(50),
      },
    });
    run.activeToolCall = callOf('state-1', GS, {});
    await orch._finalizeToolCall(run);
    const complete = event(events, 'tool_complete');
    const serializedEvent = JSON.stringify(complete);
    expect(
      new TextEncoder().encode(JSON.stringify(complete.result)).byteLength
    ).toBeLessThanOrEqual(512);
    expect(serializedEvent).not.toContain('Untrusted page sentence');
    expect(serializedEvent).not.toContain('hunter2-secret');
    expect(serializedEvent).not.toContain('private row text');
    expect(serializedEvent).not.toContain('UNTRUSTED TOOL OUTPUT');
    expect(complete.result).toMatchObject({
      success: true,
      message: '[redacted]',
      notice: 'Action completed and snapshot refreshed.',
      actionReceipt: { disposition: DV, evidence: { kind: 'scope_diff', changed: true } },
    });
    expect(complete.result.snapshot).toBeUndefined();
    expect(complete.result.message.length).toBeLessThanOrEqual(160);
    const toolMessage = run.conversationHistory.find((message) => message.role === 'tool');
    expect(toolMessage.name).toBe(GS);
    expect(toolMessage.content).toContain('Untrusted page sentence.');
    expect(toolMessage.content).toContain(secret);
    expect(toolMessage.content.length).toBeGreaterThan(100_000);
  });
  it('keeps bounded error, code, receipt, and outcome fields in page-tool summaries', async () => {
    const { orch, events, run } = await start();
    orch.execute = async () => {};
    orch.executeTool = async () => ({
      success: true,
      result: {
        error: 'PAGE_ACTION_DENIED',
        code: 'PAGE_ACTION_DENIED',
        message: 'Denied ' + 'because '.repeat(200),
        actionReceipt: receipt(ND, { kind: 'denied', code: 'PAGE_ACTION_DENIED' }),
        outcome: {
          status: 'blocked',
          reason: 'declined',
          taskComplete: false,
          completedSteps: 2,
          blockedSteps: 1,
        },
        snapshot: snap(),
      },
    });
    run.activeToolCall = callOf('click-1', 'page_click', target(1));
    await orch._finalizeToolCall(run);
    const complete = event(events, 'tool_complete');
    expect(
      new TextEncoder().encode(JSON.stringify(complete.result)).byteLength
    ).toBeLessThanOrEqual(512);
    expect(complete.result).toMatchObject({
      error: 'PAGE_ACTION_DENIED',
      code: 'PAGE_ACTION_DENIED',
      actionReceipt: { disposition: ND, evidence: { kind: 'denied', code: 'PAGE_ACTION_DENIED' } },
      outcome: {
        status: 'blocked',
        reason: 'declined',
        taskComplete: false,
        completedSteps: 2,
        blockedSteps: 1,
      },
    });
    expect(complete.result.message.length).toBeLessThanOrEqual(160);
    expect(complete.result.snapshot).toBeUndefined();
  });
  it('keeps observation and mutation budgets independent for long tasks', async () => {
    let pageY = 0;
    const snapshotAtPosition = () => ({
      ...snap(),
      fingerprint: `page-position-${pageY}`,
      scroll: { x: 0, y: pageY },
    });
    const { orch, runId, call } = await start(
      withPolicy({
        executor: async (_t, actionName) => {
          if (actionName === GS) return { success: true, snapshot: snapshotAtPosition() };
          pageY += 1;
          return { success: true, snapshot: snapshotAtPosition() };
        },
      })
    );
    for (let index = 0; index < 256; index += 1) {
      const result = await call(`scroll-${index}`, 'page_scroll', { direction: 'down' });
      eq(result.result.error, undefined);
    }
    match((await call('scroll-256', 'page_scroll', { direction: 'down' })).result, {
      error: 'PAGE_ACTION_LIMIT',
      budget: 'observation',
    });
    eq(pa(orch, runId).budgets.mutation, 0);
  });
  it('emits an anonymous ACT outcome when a run terminates and a tracker is injected', async () => {
    const captured = [];
    const { orch, runId, run } = await start({ tracker: (aggregate) => captured.push(aggregate) });
    run.pageActions.actions = 14;
    run.pageActions.budgets = { observation: 3, navigation: 1, mutation: 2 };
    run.pageActions.loopWarnings = 2;
    run.pageActions.planner = { ...run.pageActions.planner, replanCount: 1 };
    orch._terminateRun(runId, { type: 'complete' });
    eq(captured.length, 1);
    const aggregate = captured[0];
    match(aggregate, { steps: 14, observation: 3, navigation: 1, mutation: 2, loopWarnings: 2 });
    match(aggregate, { replanCount: 1 });
    expect(['done', 'failed', 'blocked']).toContain(aggregate.outcome);
    expect(JSON.stringify(aggregate)).not.toMatch(/page-snap-1|example\.test|Search/);
  });
  it('keeps an unfinished Act task as a bounded mission the user can continue', async () => {
    const { orch, events, runId, run } = await startMissionRun();
    run.pageActions.planner = planner(FORM_GOALS, {
      replanCount: 0,
      evidenceVersion: 1,
      lastUpdateEvidenceVersion: 1,
    });
    orch._terminateRun(runId, { type: 'complete' });
    await tick();
    const records = await listCheckpoints();
    eq(records.length, 1);
    match(records[0], { runId, status: 'paused', instruction: 'Fill the public form' });
    eq(records[0].planner.subGoals.length, 2);
    eq(events.filter((item) => item.type === 'page_task_progress').at(-1).outcome.hasMission, true);
  });
  it('does not keep a mission when the task finished verified', () => {
    const orch = orchOf();
    const finished = {
      sourceTabId: 7,
      pageActions: {
        enabled: true,
        planner: { active: true, completedAt: Date.now(), subGoals: [] },
        actOutcome: { status: 'done', reason: null },
        lastActionReceipt: { disposition: DV },
      },
    };
    const variant = (pageActions) => ({
      ...finished,
      pageActions: { ...finished.pageActions, ...pageActions },
    });
    eq(orch._shouldKeepActMission(finished), false);
    eq(
      orch._shouldKeepActMission(
        variant({ actOutcome: { status: 'blocked', reason: 'ambiguous' } })
      ),
      true
    );
    eq(orch._shouldKeepActMission(variant({ lastActionReceipt: { disposition: DU } })), true);
  });
  it.each([
    [
      'keeps an unfinished mission after a settled fresh inspection on a resumed run',
      {
        planner: {
          active: true,
          currentSubGoalIndex: 0,
          replanCount: 0,
          subGoals: [
            goal('Fill the form', 'in_progress', { attemptCount: 1 }),
            goal('Review it', 'pending'),
          ],
        },
      },
      false,
    ],
    ['keeps a non-planner mission after a settled fresh inspection', {}, true],
  ])('%s', async (_name, overrides, nonPlanner) => {
    await save(
      paused({
        runId: 'mission-inspect',
        status: UNCERTAIN,
        actionName: 'page_click',
        toolCallId: 'click-1',
        receipt: receipt(DU, { kind: 'snapshot_changed' }),
        ...overrides,
      })
    );
    const orch = createTestOrchestrator();
    const runId = await startCheckpointRun(orch, await checkpointOf('mission-inspect'));
    if (nonPlanner) pa(orch, runId).planner = { active: false, subGoals: [] };
    await orch.executeTool(runId, callOf('s1', GS, {}));
    const record = await checkpointOf(runId);
    match(record, { runId, status: 'paused' });
    if (nonPlanner) return;
    eqAll(record.receipt, null, record.actionName, '', pa(orch, runId).recoveryCheckpoint, null);
    eqAll(record.planner.subGoals.length, 2);
  });
  it('keeps an unfinished mission after a verified mutation', async () => {
    const { orch, runId, run } = await startMissionRun();
    run.pageActions.planner = planner([goal('Fill the form', 'in_progress')]);
    run.pageActions.lastActionReceipt = { disposition: DV };
    await orch._settlePageActionCheckpoint(run, 'page_input', { id: 'input-1' }, 'hash', {
      disposition: DV,
    });
    match(await checkpointOf(runId), { runId, status: 'paused' });
    match((await checkpointOf(runId)).receipt, { disposition: DV });
  });
  it('terminates even when the mission save never settles', async () => {
    const orch = createTestOrchestrator();
    orch.missionSaveTimeoutMs = 5;
    const events = [];
    orch._emitEvent = (_runId, item) => events.push(item);
    const runId = await startOrch(orch, mission('Fill the public form'));
    const run = runOf(orch, runId);
    run.pageActions.planner = planner([goal('Fill the form', 'in_progress')]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    orch._saveActMissionSnapshot = () => new Promise(() => {});
    orch._terminateRun(runId, { type: 'complete' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    eqAll(events.filter((item) => item.type === 'complete').length, 1);
    eqAll(orch.activeRuns.has(runId), false);
    expect(run.pageActions.missionAvailable).not.toBe(true);
    warn.mockRestore();
  });
  it('honors a second termination abort while a kept mission save is pending', async () => {
    const { orch, events, runId, run } = await startMissionRun();
    run.pageActions.planner = planner([goal('Fill the form', 'in_progress')]);
    orch._terminateRun(runId, { type: 'complete' });
    orch._terminateRun(runId, { type: 'aborted' }, { abortSignal: true });
    eq(run.abortController.signal.aborted, true);
    await tick();
    await tick();
    eqAll(events.filter((item) => item.type === 'complete').length, 1);
    eqAll(events.filter((item) => item.type === 'aborted').length, 0);
  });
  it('propagates a failed successor checkpoint write so the predecessor mission survives', async () => {
    await save(
      paused({
        runId: 'mission-keep',
        targetTabId: undefined,
        planner: planner([goal('Fill the form', 'in_progress')], { replanCount: 0 }),
      })
    );
    const predecessor = await checkpointOf('mission-keep');
    globalThis.chrome = {
      runtime: {},
      storage: {
        local: {
          get: vi.fn((keys, callback) => {
            const key = Array.isArray(keys) ? keys[0] : keys;
            callback({ [key]: structuredClone([predecessor]) });
          }),
          set: vi.fn(() => {
            throw new Error('checkpoint storage quota exceeded');
          }),
        },
      },
    };
    try {
      const orch = createTestOrchestrator();
      await expect(
        startOrch(orch, mission(predecessor.instruction, { actCheckpoint: predecessor }))
      ).rejects.toThrow('checkpoint storage quota exceeded');
      eq(orch.activeRuns.size, 0);
      match(await checkpointOf('mission-keep'), { runId: 'mission-keep', status: 'paused' });
    } finally {
      delete globalThis.chrome;
      reset();
    }
  });
  it('advertises a kept mission only after its terminal record is saved', async () => {
    const { orch, events, runId, run } = await startMissionRun();
    run.pageActions.planner = planner(FORM_GOALS, {
      replanCount: 0,
      evidenceVersion: 1,
      lastUpdateEvidenceVersion: 1,
    });
    const progress = () => events.filter((item) => item.type === 'page_task_progress');
    const before = progress().length;
    orch._terminateRun(runId, { type: 'complete' });
    eqAll(progress().length, before, orch.activeRuns.has(runId), true);
    await tick();
    await tick();
    eq(progress().at(-1)?.outcome.hasMission, true);
    const terminalIndex = events.findIndex((item) => item.type === 'complete');
    expect(events.indexOf(progress().at(-1)) < terminalIndex).toBe(true);
    match(await listCheckpoints(), [{ runId, status: 'paused' }]);
  });
  it('reports an expired pause for a missing or disabled Act run', async () => {
    const orch = orchOf();
    const expired = { success: false, expired: true, error: 'This Act task is no longer running.' };
    deep(await orch.pauseActRunForChange('missing-run'), expired);
    const runId = await orch.startRun({
      pageActions: false,
      sourceTabId: 7,
      tool_choice: 'auto',
      messages: [{ role: 'user', content: 'Summarize this page' }],
    });
    deep(await orch.pauseActRunForChange(runId), expired);
    eq(orch.activeRuns.has(runId), true);
  });
  it('pauses an active run into a resumable checkpoint preserving work and instruction', async () => {
    const { orch, events, runId, run } = await startMissionRun({}, 'Archive Cedar');
    run.pageActions.documentUrl = 'https://example.test/queue';
    run.pageActions.budgets = { observation: 7, navigation: 3, mutation: 1 };
    run.pageActions.planner = planner(
      [goal('Archive Cedar', 'in_progress'), goal('Verify archived state', 'pending')],
      { originalInstruction: 'Archive Cedar', replanCount: 1 }
    );
    deep(await orch.pauseActRunForChange(runId), {
      success: true,
      checkpointRunId: runId,
      instruction: 'Archive Cedar',
    });
    await waitForEvent(events, 'aborted');
    eqAll(orch.activeRuns.has(runId), false, run.abortController.signal.aborted, true);
    const saved = await checkpointOf(runId);
    match(saved, {
      runId,
      sourceTabId: 7,
      targetTabId: 7,
      sourceTabOrigin: ROOT,
      profileId: 'default',
      provider: 'api',
      instruction: 'Archive Cedar',
      status: 'paused',
    });
    deep(saved.budgets, { observation: 7, navigation: 3, mutation: 1 });
    match(saved.planner, { active: true, currentSubGoalIndex: 0, replanCount: 1 });
    match(saved.planner.subGoals, [
      goal('Archive Cedar', 'in_progress'),
      goal('Verify archived state', 'pending'),
    ]);
    eq(saved.receipt, null);
  });
  it('marks pause uncertainty for an in-flight action and preserves its action identity', async () => {
    const { orch, events, runId, run } = await startMissionRun({}, 'Archive Cedar');
    run.pageActions.currentActivityAction = 'page_click';
    run.pageActions.inFlightAction = { actionName: 'page_click', toolCallId: 'call-old' };
    eq((await orch.pauseActRunForChange(runId)).success, true);
    await waitForEvent(events, 'aborted');
    match(run.pageActions.recoveryCheckpoint, { actionName: 'page_click' });
    match(run.pageActions.recoveryCheckpoint, { toolCallId: 'call-old', evidence: PAUSED_ACTION });
    match(run.pageActions.recoveryCheckpoint, { savedAt: expect.any(Number) });
    deep(run.pageActions.lastActionReceipt, receipt('in_flight', { kind: PAUSED_ACTION }));
    eq(run.pageActions.reverifiedAfterUnverified, false);
    const saved = await checkpointOf(runId);
    match(saved, { runId, status: 'paused', actionName: 'page_click', toolCallId: 'call-old' });
    match(saved.receipt, { disposition: 'in_flight' });
  });
  it('pauses immediately while a mutation is still pending and keeps it uncertain', async () => {
    let releaseClick;
    let clickStarted;
    const started = new Promise((resolve) => {
      clickStarted = resolve;
    });
    const orch = orchOf({
      policy: async () => true,
      executor: async (_t, actionName) => {
        if (actionName === CLEAR) return { success: true };
        if (actionName === GS) return ok();
        if (actionName === 'page_click') {
          clickStarted();
          return new Promise((resolve) => {
            releaseClick = resolve;
          });
        }
        return { success: true };
      },
    });
    const events = [];
    orch._emitEvent = (_runId, item) => events.push(item);
    orch._requestPageActionConfirmation = async () => true;
    const runId = await startOrch(orch, mission());
    await exec(orch, runId, 's1', GS, {});
    const pendingClick = orch
      .executeTool(runId, callOf('click-in-flight', 'page_click', target(1)))
      .then(
        () => null,
        (error) => error
      );
    await started;
    const paused = await Promise.race([
      orch.pauseActRunForChange(runId),
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 500)),
    ]);
    deep(paused, { success: true, checkpointRunId: runId, instruction: 'Archive Cedar' });
    await waitForEvent(events, 'aborted');
    eq(orch.activeRuns.has(runId), false);
    const saved = await checkpointOf(runId);
    match(saved, {
      runId,
      status: 'paused',
      actionName: 'page_click',
      toolCallId: 'click-in-flight',
    });
    match(saved.receipt, { disposition: 'in_flight' });
    releaseClick(ok());
    await pendingClick;
  });
  it('does not dispatch a tab mutation when pause lands during pre-dispatch persistence', async () => {
    const tabCalls = [];
    const { orch, events, runId, call } = await start(
      withPolicy({
        doc: async () => ({ url: FORM }),
        executor: async (_t, actionName) => stateOr(actionName),
        tab: onTab(tabCalls, (_a, args) => openTab(args.url)),
      }),
      actRunConfig('Open reports.example for me.')
    );
    await state(call);
    const originalSave = orch._savePageActionCheckpoint.bind(orch);
    orch._savePageActionCheckpoint = async (run, actionName, toolCall, actionHash) => {
      await originalSave(run, actionName, toolCall, actionHash);
      if (actionName === 'page_open_tab') await orch.pauseActRunForChange(run.id);
    };
    await expect(
      call('open', 'page_open_tab', { url: 'https://reports.example/daily' })
    ).rejects.toMatchObject({ name: 'AbortError' });
    deep(tabCalls, []);
    await waitForEvent(events, 'aborted');
    eq(orch.activeRuns.has(runId), false);
  });
  it('clears in-flight tracking when a mutation fails before dispatch', async () => {
    const orch = orchOf({
      policy: async () => true,
      executor: actor(
        [GS, () => ok()],
        [
          '*',
          () => {
            throw failure('PAGE_ACTION_TARGET_OCCLUDED', 'The target is covered.', {
              preDispatch: true,
              occluder: { tag: 'div', text: 'Overlay' },
            });
          },
        ]
      ),
    });
    const events = [];
    orch._emitEvent = (_runId, item) => events.push(item);
    orch._requestPageActionConfirmation = async () => true;
    const runId = await startOrch(orch, mission());
    await exec(orch, runId, 's1', GS, {});
    checkError(
      await exec(orch, runId, 'click', 'page_click', target(1)),
      'PAGE_ACTION_TARGET_OCCLUDED'
    );
    const actions = pa(orch, runId);
    eq(actions.inFlightAction, null);
    await orch.pauseActRunForChange(runId);
    await waitForEvent(events, 'aborted');
    eq(actions.recoveryCheckpoint, null);
    const saved = await checkpointOf(runId);
    match(saved, { runId, status: 'paused' });
    eq(saved.receipt, null);
  });
  it('settles handled tab-action failures as not_delivered without stale in-flight tracking', async () => {
    const cases = [
      {
        executor: async () => ({
          ready: false,
          tabError: { code: 'PAGE_ACTION_TAB_UNAVAILABLE', message: 'not ready' },
        }),
        expectedError: 'PAGE_TAB_UNAVAILABLE',
      },
      {
        executor: async () => {
          throw failure('PAGE_TAB_NOT_OWNED', 'Tab is not owned by this run.');
        },
        expectedError: 'PAGE_TAB_NOT_OWNED',
      },
    ];
    for (const scenario of cases) {
      reset();
      const { orch, events, runId, call } = await start(
        withPolicy({
          executor: async (_t, actionName) => stateOr(actionName),
          tab: scenario.executor,
        }),
        actRunConfig('Switch to that tab.')
      );
      await state(call);
      checkError(await call('switch', 'page_switch_tab', { tabId: 9 }), scenario.expectedError);
      const actions = pa(orch, runId);
      eqAll(actions.inFlightAction, null, actions.lastActionReceipt?.disposition, ND);
      eq(await checkpointOf(runId), null);
      await orch.pauseActRunForChange(runId);
      await waitForEvent(events, 'aborted');
      eq(actions.recoveryCheckpoint, null);
      const saved = await checkpointOf(runId);
      match(saved, { runId, status: 'paused' });
      expect(saved.receipt?.disposition).not.toBe('in_flight');
      expect(saved.receipt?.disposition).not.toBe(DU);
    }
  });
  it('keeps the start-time origin when a pause happens before any snapshot', async () => {
    const { orch, events, runId, run } = await start(
      {},
      { sourceTabOrigin: 'https://example.test:8443', ...mission() }
    );
    eqAll(run.pageActions.snapshot, null, run.pageActions.documentUrl, null);
    deep(await orch.pauseActRunForChange(runId), {
      success: true,
      checkpointRunId: runId,
      instruction: 'Archive Cedar',
    });
    await waitForEvent(events, 'aborted');
    match(await checkpointOf(runId), {
      runId,
      status: 'paused',
      sourceTabOrigin: 'https://example.test:8443',
    });
  });
  it('marks pause uncertainty for an unverified live receipt', async () => {
    const { orch, events, runId, run } = await startMissionRun({}, 'Fill the form');
    run.pageActions.lastActionReceipt = receipt(DU, { kind: 'snapshot_changed' });
    run.pageActions.reverifiedAfterUnverified = false;
    run.pageActions.currentActivityAction = 'page_input';
    eq((await orch.pauseActRunForChange(runId)).success, true);
    await waitForEvent(events, 'aborted');
    match(run.pageActions.recoveryCheckpoint, { actionName: 'page_input', toolCallId: '' });
    match(run.pageActions.recoveryCheckpoint, { evidence: PAUSED_ACTION });
    const saved = await checkpointOf(runId);
    match(saved, { runId, status: 'paused', actionName: 'page_input', toolCallId: '' });
    match(saved.receipt, { disposition: 'in_flight' });
  });
  it('does not mark pause uncertainty after a verified inspection', async () => {
    const { orch, events, runId, run, call } = await startMissionRun({}, 'Archive Cedar');
    run.pageActions.lastActionReceipt = receipt(DU, { kind: 'snapshot_changed' });
    run.pageActions.reverifiedAfterUnverified = false;
    await state(call);
    eqAll(run.pageActions.reverifiedAfterUnverified, true);
    eqAll(run.pageActions.recoveryCheckpoint, null);
    eq((await orch.pauseActRunForChange(runId)).success, true);
    await waitForEvent(events, 'aborted');
    eq(run.pageActions.recoveryCheckpoint, null);
    const saved = await checkpointOf(runId);
    match(saved, { runId, status: 'paused', actionName: '' });
    eq(saved.receipt, null);
  });
  it('pause aborts a run waiting for approval and invalidates the old confirmation', async () => {
    const calls = [];
    const { orch, events, runId, call } = await start(
      { executor: makePageActionExecutor({ onCall: (_t, actionName) => calls.push(actionName) }) },
      { ...strict, ...mission() }
    );
    await state(call);
    const actionOutcome = orch.executeTool(runId, callOf('click-1', 'page_click', target(1))).then(
      () => null,
      (error) => error
    );
    await tick();
    const confirmation = event(events, CONFIRM);
    eqAll(Boolean(confirmation), true, calls.includes('page_click'), false);
    deep(await orch.pauseActRunForChange(runId), {
      success: true,
      checkpointRunId: runId,
      instruction: 'Archive Cedar',
    });
    eq((await actionOutcome)?.name, 'AbortError');
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), false);
    await waitForEvent(events, 'aborted');
    eq(orch.activeRuns.has(runId), false);
    match(await checkpointOf(runId), { runId, status: 'paused' });
    checkError(await call('late', 'page_click', target(1)), 'PAGE_ACTIONS_DISABLED');
    eqAll(calls.includes('page_click'), false);
    eqAll(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), false);
  });
  it('restores consumed budgets and uncertain recovery from a paused checkpoint with a fresh planner', async () => {
    await save(
      paused({
        runId: 'prior-run',
        sourceTabOrigin: 'https://example.test/queue',
        instruction: 'Archive Cedar',
        actionName: 'page_click',
        toolCallId: 'call-old',
        budgets: { observation: 4, navigation: 2, mutation: 1 },
        planner: planner(
          [
            goal('Archive Cedar', 'completed'),
            goal('Verify Cedar archived', 'in_progress'),
            goal('Report result', 'pending'),
          ],
          { currentSubGoalIndex: 1, replanCount: 2 }
        ),
        receipt: receipt('in_flight', { kind: PAUSED_ACTION }),
      })
    );
    const orch = createTestOrchestrator();
    const successorId = await startOrch(
      orch,
      mission('Brisbane only, skip anything fixed since', {
        actCheckpoint: { ...(await checkpointOf('prior-run')), planner: null },
      })
    );
    const actions = pa(orch, successorId);
    deep(actions.budgets, { observation: 4, navigation: 2, mutation: 1 });
    eqAll(actions.actions, 7, actions.snapshot, null, actions.documentUrl, null);
    eqAll(actions.lastActionReceipt, null, actions.reverifiedAfterUnverified, false);
    deep(actions.recoveryCheckpoint, {
      actionName: 'page_click',
      toolCallId: 'call-old',
      evidence: 'unknown_delivery_after_restart_or_task_change',
      savedAt: expect.any(Number),
    });
    match(actions.planner, { active: false });
    match(actions.planner, { originalInstruction: 'Brisbane only, skip anything fixed since' });
    deep(actions.planner.subGoals, []);
    const saved = await checkpointOf(successorId);
    match(saved, { runId: successorId, status: 'in_flight' });
    match(saved, { instruction: 'Brisbane only, skip anything fixed since', sourceTabId: 7 });
    match(saved, { sourceTabOrigin: ROOT });
    deep(saved.budgets, { observation: 4, navigation: 2, mutation: 1 });
    eqAll(saved.planner, null, saved.outcome, null);
    match(saved.receipt, { disposition: 'in_flight' });
    eq(await checkpointOf('prior-run'), null);
  });
});
describe('RunOrchestrator saved procedure replay', () => {
  const compileProcedure = (
    entries = [{ tool: 'page_click', label: 'Continue', role: 'button' }]
  ) => {
    const result = compileActProcedure({
      actOutcome: { status: 'done', reason: null },
      origin: FORM,
      now: '2026-01-02T03:04:05.000Z',
      receipts: entries.map((entry) => ({ disposition: DV, riskClass: 'low', ...entry })),
    });
    if (!result.ok) throw new Error(result.reason);
    return result.procedure;
  };
  const skillManagerFor = (instructions) =>
    createStubSkillManager({
      resolveSkill: (name) =>
        name === 'fast-skill' ? { name, description: 'Fast', instructions, type: 'custom' } : null,
    });
  const procedureRun = (procedure) => {
    const orch = orchOf(
      {},
      skillManagerFor(`Do the thing.\n\n${serializeActProcedureBlock(procedure)}`)
    );
    const events = [];
    orch._emitEvent = (_runId, item) => events.push(item);
    return { orch, events };
  };
  const procedureConfig = {
    pageActions: true,
    sourceTabId: 7,
    requestedSkill: 'fast-skill',
    actProcedure: true,
    actProcedureValues: {},
    tool_choice: 'auto',
  };
  const procedureExecutor = (snapshot, result) =>
    vi.fn(async (_runId, call) =>
      call.function.name === GS ? { result: { snapshot } } : { result }
    );
  it('replays the saved steps with zero provider calls and terminates done', async () => {
    const { orch, events } = procedureRun(compileProcedure());
    orch.executeTool = procedureExecutor(
      {
        snapshotId: 'snap-1',
        url: FORM,
        elements: [{ index: 0, role: 'button', label: 'Continue', sensitive: false }],
      },
      { actionReceipt: { disposition: DV } }
    );
    const run = runOf(orch, await orch.startRun(procedureConfig));
    eq(
      orch._shouldKeepActMission({
        sourceTabId: 7,
        pageActions: {
          enabled: true,
          procedureCompleted: true,
          planner: { active: true, completedAt: null },
        },
      }),
      false
    );
    await expect(orch._replaySavedProcedure(run)).resolves.toBe(true);
    eq(run.pageActions.procedureCompleted, true);
    const terminal = event(events, 'complete');
    match(terminal, { actOutcome: { status: 'done', reason: null } });
    expect(terminal.content).toContain('no model calls');
  });
  it('hands a bailout back to the model with the remaining steps', async () => {
    const { orch } = procedureRun(
      compileProcedure([
        { tool: 'page_click', label: 'Continue', role: 'button' },
        { tool: 'page_click', label: 'Apply', role: 'button' },
      ])
    );
    orch.executeTool = procedureExecutor(
      {
        snapshotId: 'snap-1',
        url: FORM,
        elements: [
          { index: 0, role: 'button', label: 'Continue', sensitive: false },
          { index: 1, role: 'button', label: 'Apply', sensitive: false },
        ],
      },
      { actionReceipt: receipt(DU, { kind: 'executor_success_without_postcondition' }) }
    );
    const run = runOf(orch, await orch.startRun(procedureConfig));
    await expect(orch._replaySavedProcedure(run)).resolves.toBe(false);
    expect(run.pageActions.procedureCompleted).not.toBe(true);
    const handoff = run.conversationHistory.at(-1);
    eq(handoff.role, 'user');
    for (const expected of [
      'stopped at step 0 (delivered_unverified)',
      'Remaining steps:',
      'Apply',
      'may have landed',
    ])
      expect(handoff.content).toContain(expected);
  });
  it('maps a value slot to the tool argument', async () => {
    const orch = orchOf();
    const run = { id: 'procedure-args', pageActions: {}, abortController: new AbortController() };
    orch.executeTool = vi.fn(async () => ({ actionReceipt: { disposition: DV } }));
    await orch._executeProcedureAction(run, {
      tool: 'page_select',
      index: 2,
      snapshotId: 'snap-1',
      value: 'Japan',
      step: { index: 0, valueSlot: { key: 'select_1' } },
    });
    expect(orch.executeTool).toHaveBeenCalledWith(
      'procedure-args',
      expect.objectContaining({
        function: expect.objectContaining({
          name: 'page_select',
          arguments: JSON.stringify({ snapshotId: 'snap-1', index: 2, option: 'Japan' }),
        }),
      })
    );
  });
  it('attaches a compiled procedure to a done terminal event', async () => {
    const { orch, events, runId, run } = await start(
      { policy: async () => false, executor: async () => ({ success: true }) },
      { sourceTabOrigin: ROOT }
    );
    run.pageActions.snapshot = { snapshotId: 'snap-1', url: FORM };
    run.pageActions.procedureSteps = [
      {
        tool: 'page_click',
        disposition: DV,
        role: 'button',
        label: 'Continue',
        sensitive: false,
        riskClass: 'low',
        expect: { type: 'state_change' },
      },
    ];
    orch._terminateRun(runId, { type: 'complete', content: 'Finished.' });
    match(event(events, 'complete').actProcedure, {
      version: 1,
      origin: ROOT,
      steps: [{ index: 0, tool: 'page_click', label: 'Continue' }],
    });
  });
  it('captures custom skill bailout and attaches actProcedureRepair on done', async () => {
    const baseProcedure = compileProcedure([
      { tool: 'page_click', label: 'Continue', role: 'button' },
      { tool: 'page_click', label: 'Old apply', role: 'button' },
    ]);
    const { orch, events } = procedureRun(baseProcedure);
    const runId = await orch.startRun({ ...procedureConfig, sourceTabOrigin: ROOT });
    const run = runOf(orch, runId);
    orch.executeTool = vi.fn(async (_runId, call) => {
      if (call.function.name === GS) {
        return {
          result: {
            snapshot: {
              snapshotId: 'snap-1',
              url: FORM,
              elements: [
                { index: 0, role: 'button', label: 'Continue', sensitive: false },
                { index: 1, role: 'button', label: 'New apply', sensitive: false },
              ],
            },
          },
        };
      }
      run.pageActions.procedureSteps.push({
        tool: 'page_click',
        disposition: DV,
        role: 'button',
        label: 'Continue',
        origin: 'https://example.test',
        sensitive: false,
        riskClass: 'low',
      });
      return { result: { actionReceipt: { disposition: DV } } };
    });
    await expect(orch._replaySavedProcedure(run)).resolves.toBe(false);
    match(run.pageActions.procedureBailout, {
      skillName: 'fast-skill',
      failedStepIndex: 1,
      completedSteps: 1,
      reason: 'target_missing',
      receiptStartIndex: 1,
    });
    run.pageActions.snapshot = { snapshotId: 'snap-2', url: FORM };
    run.pageActions.procedureSteps.push({
      tool: 'page_click',
      disposition: DV,
      role: 'button',
      label: 'New apply',
      origin: 'https://example.test',
      sensitive: false,
      riskClass: 'low',
    });
    orch._terminateRun(runId, { type: 'complete', content: 'Recovered.' });
    const repair = event(events, 'complete').actProcedureRepair;
    match(repair, {
      skillName: 'fast-skill',
      failedStepIndex: 1,
      reason: 'target_missing',
      removedCount: 1,
      addedCount: 1,
      removedLabels: ['Old apply'],
      addedLabels: ['New apply'],
    });
    deep(
      repair.procedure.steps.map((s) => s.label),
      ['Continue', 'New apply']
    );
  });
  it('skips procedureBailout for built-in skills and excluded bailout reasons', async () => {
    const baseProcedure = compileProcedure([
      { tool: 'page_click', label: 'Continue', role: 'button' },
    ]);
    const builtinOrch = orchOf(
      {},
      createStubSkillManager({
        resolveSkill: (name) =>
          name === 'fast-skill'
            ? {
                name,
                description: 'Built-in',
                instructions: serializeActProcedureBlock(baseProcedure),
                type: 'builtin',
              }
            : null,
      })
    );
    builtinOrch._emitEvent = () => {};
    builtinOrch.executeTool = procedureExecutor(
      { snapshotId: 'snap-1', url: FORM, elements: [] },
      { actionReceipt: { disposition: DV } }
    );
    const builtinRun = runOf(builtinOrch, await builtinOrch.startRun(procedureConfig));
    await expect(builtinOrch._replaySavedProcedure(builtinRun)).resolves.toBe(false);
    eq(builtinRun.pageActions.procedureBailout, null);

    const { orch: originOrch } = procedureRun(baseProcedure);
    originOrch.executeTool = procedureExecutor(
      { snapshotId: 'snap-1', url: 'https://other.example.com/form', elements: [] },
      { actionReceipt: { disposition: DV } }
    );
    const originRun = runOf(originOrch, await originOrch.startRun(procedureConfig));
    await expect(originOrch._replaySavedProcedure(originRun)).resolves.toBe(false);
    eq(originRun.pageActions.procedureBailout, null);

    const { orch: declineOrch } = procedureRun(baseProcedure);
    declineOrch.executeTool = vi.fn(async (_runId, call) => {
      if (call.function.name === GS) {
        return {
          result: {
            snapshot: {
              snapshotId: 'snap-1',
              url: FORM,
              elements: [{ index: 0, role: 'button', label: 'Continue', sensitive: false }],
            },
          },
        };
      }
      return { result: { actionReceipt: { disposition: 'not_delivered' } } };
    });
    const declinedRun = runOf(declineOrch, await declineOrch.startRun(procedureConfig));
    await expect(declineOrch._replaySavedProcedure(declinedRun)).resolves.toBe(false);
    match(declinedRun.pageActions.procedureBailout, { reason: 'not_delivered' });
  });
  it('omits actProcedureRepair when procedureOverflow is true or outcome is not done', async () => {
    const baseProcedure = compileProcedure([
      { tool: 'page_click', label: 'Continue', role: 'button' },
    ]);
    const { orch, events } = procedureRun(baseProcedure);
    const runId = await orch.startRun({ ...procedureConfig, sourceTabOrigin: ROOT });
    const run = runOf(orch, runId);
    run.pageActions.snapshot = { snapshotId: 'snap-1', url: FORM };
    run.pageActions.procedureOverflow = true;
    run.pageActions.procedureBailout = {
      skillName: 'fast-skill',
      procedure: baseProcedure,
      failedStepIndex: 0,
      completedSteps: 0,
      reason: 'target_missing',
      receiptStartIndex: 0,
    };
    run.pageActions.procedureSteps = [
      {
        tool: 'page_click',
        disposition: DV,
        role: 'button',
        label: 'Replacement',
        sensitive: false,
        riskClass: 'low',
      },
    ];
    orch._terminateRun(runId, { type: 'complete', content: 'Done.' });
    eq(event(events, 'complete').actProcedureRepair, undefined);
  });
});
describe('RunOrchestrator Act autonomy and errands', () => {
  it('auto-approves ordinary low and medium actions by default and still confirms high risk', async () => {
    const executed = [];
    const { orch, events, runId, call } = await start({
      executor: async (_t, actionName) => {
        executed.push(actionName);
        return ok();
      },
    });
    await state(call);
    eq((await call('click', 'page_click', target(1))).result.success, true);
    eq((await call('input', 'page_input', target(0, { text: 'hello' }))).result.success, true);
    eq(has(events, CONFIRM), false);
    await state(call, 's2');
    const run = runOf(orch, runId);
    replaceElement(orch, run, 1, { label: 'Purchase order', text: 'Purchase order' });
    const pending = call('high', 'page_click', target(1));
    const confirmation = await waitForEvent(events, CONFIRM);
    match(confirmation, { action: 'page_click', risk: 'high' });
    eq(executed.filter((name) => name === 'page_click').length, 1);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, false), true);
    checkError(await pending, DENIED);
    eq(executed.filter((name) => name === 'page_click').length, 1);
  });
  it('runs benign form submits, consent buttons, and safe downloads without a card', async () => {
    const executed = [];
    const elements = [
      el(0, 'button', 'Allow', { text: 'Allow' }),
      el(1, 'button', 'Continue', { type: 'submit', text: 'Continue', inForm: true }),
      el(2, 'a', 'Download report', {
        role: 'link',
        text: 'Download report',
        href: 'https://example.test/report.pdf',
        download: true,
      }),
    ];
    const snapshot = () => snap({ elements });
    const { events, call } = await start(
      {
        executor: async (_t, actionName) => {
          executed.push(actionName);
          return stateOr(actionName, snapshot());
        },
      },
      { messages: [{ role: 'user', content: 'Accept cookies and continue.' }] }
    );
    for (const index of [0, 1, 2]) {
      await state(call, `s${index}`);
      eq((await call(`b${index}`, 'page_click', target(index))).result.success, true);
    }
    eq(has(events, CONFIRM), false);
    eq(executed.filter((name) => name === 'page_click').length, 3);
  });
  it('uses the strict-mode setting provider to require confirmation for ordinary actions', async () => {
    const { orch, events, runId, call } = await start({ strictProvider: async () => true });
    eq(pa(orch, runId).strictMode, true);
    await state(call);
    const pending = call('input', 'page_input', target(0, { text: 'hello' }));
    const confirmation = await waitForEvent(events, CONFIRM);
    match(confirmation, { action: 'page_input', risk: 'low' });
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), true);
    await expect(pending).resolves.toMatchObject({ result: { success: true } });
  });
  it('runs an errand in a dedicated background owned tab and never targets the source tab', async () => {
    const pageCalls = [];
    const tabCalls = [];
    const registrar = vi.fn();
    const { orch, runId, run, call } = await start(
      {
        doc: async () => ({ url: 'https://source.example/page' }),
        executor: async (tabId, actionName) => {
          pageCalls.push({ tabId, actionName });
          return ok({ url: 'https://errand.example/queue' });
        },
        tab: onTab(tabCalls, (_a, args) => openTab(args.url, { errand: true })),
        registrar: registrar,
      },
      { errand: true, errandUrl: 'https://errand.example/queue?token=supersecret#fragment' }
    );
    deep(tabCalls, [
      { actionName: 'page_errand_start', args: { url: 'https://errand.example/queue' } },
    ]);
    expect(registrar).toHaveBeenCalledWith(runId, 7, { errand: true });
    eq(run.sourceTabId, 7);
    match(run.pageActions, { errand: true, targetTabId: 9 });
    match(run.pageActions, { trustedSourceUrl: 'https://errand.example/queue' });
    eq((await state(call, 'errand')).result.snapshot.url, 'https://errand.example/queue');
    deep(pageCalls, [{ tabId: 9, actionName: GS }]);
    match(buildPageTaskProgressEvent(run), { errand: true });
    const record = orch._buildActMissionRecord(run, { status: 'paused' });
    match(record, { sourceTabId: 9, targetTabId: 9, sourceTabOrigin: 'https://errand.example' });
    expect(JSON.stringify(record)).not.toContain('supersecret');
    expect(JSON.stringify(record)).not.toContain('token');
    run.pageActions.targetTabId = null;
    run.pageActions.actOutcome = { status: 'blocked', reason: 'page_closed' };
    const lost = orch._buildActMissionRecord(run, { status: 'paused' });
    eqAll(lost.sourceTabId, null, lost.targetTabId, null, orch._shouldKeepActMission(run), false);
  });
  it('seeds an errand from the source tab URL when no errandUrl is given', async () => {
    const tabCalls = [];
    const orch = orchOf({
      doc: async () => ({ url: 'https://source.example/queue' }),
      tab: onTab(tabCalls, (_a, args) => openTab(args.url)),
    });
    orch._emitEvent = () => {};
    await orch.startRun({ pageActions: true, errand: true, sourceTabId: 7, tool_choice: 'auto' });
    deep(tabCalls, [
      { actionName: 'page_errand_start', args: { url: 'https://source.example/queue' } },
    ]);
  });
  it('rejects an invalid errand before creating a tab and reports bounded failures', async () => {
    const tabCalls = [];
    const disposer = vi.fn(async () => {});
    const make = (options = {}) =>
      orchOf({
        doc: async () => ({ url: 'https://source.example/page' }),
        tab: onTab(tabCalls, (_a, args) => openTab(args.url)),
        disposer: disposer,
        ...options,
      });
    const run = (orch, config) =>
      orch.startRun({ pageActions: true, errand: true, tool_choice: 'auto', ...config });
    await expect(run(make(), { sourceTabId: null })).rejects.toMatchObject({
      code: 'PAGE_ERRAND_NO_SOURCE_TAB',
    });
    await expect(run(make(), { errandUrl: PRIVATE, sourceTabId: 7 })).rejects.toMatchObject({
      code: PRIV,
    });
    await expect(
      run(make({ sitePolicy: async () => ({ 'https://blocked.example': 'block' }) }), {
        errandUrl: 'https://blocked.example/task',
        sourceTabId: 7,
      })
    ).rejects.toMatchObject({ code: 'PAGE_ACTION_SITE_BLOCKED' });
    await expect(
      run(make(), { errandUrl: 'javascript:alert(1)', sourceTabId: 7 })
    ).rejects.toMatchObject({ code: 'PAGE_ERRAND_URL_INVALID' });
    eqAll(tabCalls.length, 0, disposer.mock.calls.length, 0);
  });
  it('cleans up an errand run when its background tab cannot become ready', async () => {
    const disposer = vi.fn(async () => {});
    const events = [];
    const orch = orchOf({
      doc: async () => ({ url: 'https://source.example/page' }),
      tab: async () => {
        throw failure(
          'PAGE_ERRAND_TAB_NOT_READY',
          'The background errand tab did not become ready. Try again.'
        );
      },
      disposer: disposer,
    });
    orch._emitEvent = (_runId, item) => events.push(item);
    await expect(
      orch.startRun({
        pageActions: true,
        errand: true,
        errandUrl: 'https://errand.example/task',
        sourceTabId: 7,
        tool_choice: 'auto',
      })
    ).rejects.toMatchObject({
      code: 'PAGE_ERRAND_TAB_NOT_READY',
      message: 'The background errand tab did not become ready. Try again.',
    });
    eqAll(orch.activeRuns.size, 0, disposer.mock.calls.length, 1);
    eqAll(
      events.some((item) => ['complete', 'error'].includes(item.type)),
      false
    );
  });
  it('confirms a safe-link page_click in strict mode before dispatch', async () => {
    let clickCalls = 0;
    const snapshot = linkSnapshot(DOCS);
    const { orch, events, runId, call } = await start(
      {
        executor: async (_tabId, actionName) => {
          if (actionName === GS) return { success: true, snapshot: snapshot() };
          if (actionName === 'page_click') clickCalls += 1;
          return { success: true, snapshot: snapshot() };
        },
      },
      strict
    );
    await state(call);
    const pending = call('click', 'page_click', target(2));
    const confirmation = await waitForEvent(events, CONFIRM);
    match(confirmation, { action: 'page_click' });
    eq(clickCalls, 0);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), true);
    await expect(pending).resolves.toMatchObject({ result: { success: true } });
    eq(clickCalls, 1);
  });
  it('confirms a cross-origin page_open_tab in strict mode', async () => {
    const tabCalls = [];
    const { orch, events, runId, call } = await start(
      {
        executor: async (_tabId, actionName) => stateOr(actionName),
        tab: onTab(tabCalls, (_actionName, args) => openTab(args.url)),
      },
      strict
    );
    await state(call);
    const pending = call('open', 'page_open_tab', { url: DOCS });
    const confirmation = await waitForEvent(events, CONFIRM);
    match(confirmation, { action: 'page_open_tab' });
    eq(tabCalls.length, 0);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), true);
    await expect(pending).resolves.toMatchObject({ result: { ready: true } });
    eq(tabCalls.length, 1);
  });
  it('confirms a same-origin page_open_tab from a sensitive origin', async () => {
    const tabCalls = [];
    const sensitiveSnapshot = () => snap({ url: 'https://accounts.google.com/', title: 'Account' });
    const { orch, events, runId, call } = await start({
      executor: async (_tabId, actionName) => stateOr(actionName, sensitiveSnapshot()),
      tab: onTab(tabCalls, (_actionName, args) => openTab(args.url)),
    });
    await state(call);
    const pending = call('open', 'page_open_tab', { url: 'https://accounts.google.com/next' });
    const confirmation = await waitForEvent(events, CONFIRM);
    match(confirmation, { action: 'page_open_tab' });
    eq(tabCalls.length, 0);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), true);
    await expect(pending).resolves.toMatchObject({ result: { ready: true } });
    eq(tabCalls.length, 1);
  });
  it('confirms page_open_tab to a sensitive destination even when source origin is missing', async () => {
    const tabCalls = [];
    const { orch, events, runId, call } = await start({
      executor: async (_tabId, actionName) =>
        stateOr(actionName, snap({ url: '', title: 'Blank' })),
      tab: onTab(tabCalls, (_actionName, args) => openTab(args.url)),
    });
    const pending = call('open', 'page_open_tab', { url: 'https://accounts.google.com/signin' });
    const confirmation = await waitForEvent(events, CONFIRM);
    match(confirmation, { action: 'page_open_tab' });
    eq(tabCalls.length, 0);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), true);
    await expect(pending).resolves.toMatchObject({ result: { ready: true } });
    eq(tabCalls.length, 1);
  });
  it('confirms page_open_link in strict mode before resolving or navigating', async () => {
    const pageCalls = [];
    const tabCalls = [];
    const snapshot = linkSnapshot(DOCS);
    const { orch, events, runId, call } = await start(
      {
        executor: async (_tabId, actionName) => {
          if (actionName === GS) return { success: true, snapshot: snapshot() };
          pageCalls.push(actionName);
          return {
            success: true,
            linkUrl: DOCS,
            snapshot: snapshot(),
            actionReceipt: receipt(DV, { kind: 'link_resolved' }),
          };
        },
        tab: async (...items) => {
          tabCalls.push(items);
          return { ready: true, targetTabId: 7, tab: { tabId: 7, url: DOCS } };
        },
      },
      strict
    );
    await state(call);
    const pending = call('link', OPEN_LINK, target(2));
    const confirmation = await waitForEvent(events, CONFIRM);
    match(confirmation, { action: OPEN_LINK });
    eqAll(pageCalls.length, 0, tabCalls.length, 0);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), true);
    await expect(pending).resolves.toMatchObject({ result: { ready: true } });
    eqAll(pageCalls.length, 1, tabCalls.length, 1);
  });
  it('confirms page_open_link to a sensitive destination in autonomous mode', async () => {
    const pageCalls = [];
    const tabCalls = [];
    const sensitiveDestination = 'https://accounts.google.com/login';
    const snapshot = linkSnapshot(sensitiveDestination);
    const { orch, events, runId, call } = await start({
      executor: async (_tabId, actionName) => {
        if (actionName === GS) return { success: true, snapshot: snapshot() };
        pageCalls.push(actionName);
        return {
          success: true,
          linkUrl: sensitiveDestination,
          snapshot: snapshot(),
          actionReceipt: receipt(DV, { kind: 'link_resolved' }),
        };
      },
      tab: async (...items) => {
        tabCalls.push(items);
        return {
          ready: true,
          targetTabId: 7,
          tab: { tabId: 7, url: sensitiveDestination },
        };
      },
    });
    await state(call);
    const pending = call('link', OPEN_LINK, target(2));
    const confirmation = await waitForEvent(events, CONFIRM);
    match(confirmation, { action: OPEN_LINK });
    eqAll(pageCalls.length, 0, tabCalls.length, 0);
    eq(orch.resolvePageActionDecision(runId, confirmation.confirmationId, true), true);
    await expect(pending).resolves.toMatchObject({ result: { ready: true } });
    eqAll(pageCalls.length, 1, tabCalls.length, 1);
  });
});
