/**
 * @fileoverview Real-browser approval sequencing and recovery coverage. Approval
 * decisions bind to the current confirmation, run, owner token, and source tab;
 * an approved harmless input executes exactly once with a verified receipt;
 * denial, Stop and a high-risk Send leave the page unchanged; reconnect and
 * checkpoint recovery never replay an interrupted action.
 * @module approvalRecoveryBrowserSpec
 */

const { expect, test } = require('@playwright/test');
const {
  abortRun,
  closeSharedBrowserContext,
  createSharedBrowserContext,
  fixtureUrl,
  resetExtensionState,
  setActStrictMode,
  startFixtureServer,
} = require('./browserTestSupport.js');

const APPROVED_BODY_TEXT = 'Approved browser draft text.';
let fixtureServer;
let shared;

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
  shared = await createSharedBrowserContext('prompt-paul-approval-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
  await setActStrictMode(shared.harness);
});

/** Open the chat surface once its composer, run recovery and drop listeners are ready. */
async function openChat() {
  const extensionId = new URL(shared.harness.url()).hostname;
  const chat = await shared.context.newPage();
  await chat.goto(`chrome-extension://${extensionId}/chat.html`);
  await chat.waitForSelector('#user-input', { timeout: 20000 });
  await chat.waitForFunction(
    () => {
      const row = document.querySelector('#quick-actions-row');
      return Boolean(row && !row.hidden && row.children.length > 0);
    },
    { timeout: 20000 }
  );
  return chat;
}

/** Seed a usable API profile pointing at the local mock chat endpoint. */
async function seedMockProfile(endpointUrl, profileId = 'approval-fixture') {
  await shared.harness.evaluate(
    ({ profileId, endpoint }) =>
      chrome.storage.local.get(['profiles']).then(({ profiles = [] }) => {
        const next = profiles.filter((entry) => entry.id !== profileId);
        next.push({
          id: profileId,
          name: 'Approval fixture',
          provider: 'api',
          llmEndpoint: endpoint,
          // Fixture-only placeholder; never a real credential.
          apiKey: 'pp-local-fixture-not-a-real-key',
          modelName: 'fixture-model',
        });
        return chrome.storage.local.set({
          profiles: next,
          lastSelectedProfileId: profileId,
        });
      }),
    { profileId, endpoint: endpointUrl }
  );
}

/**
 * Start an Act run and take the first bounded snapshot. With `planner`, the run
 * carries a multi-step user message: planning is model-maintained and does not
 * grant consent.
 */
async function startInspectedRun(targetUrl, { planner = false } = {}) {
  const started = await shared.harness.evaluate(
    ({ url, planner }) =>
      window.pageActionHarness.startRun(url, planner, {
        messages: planner
          ? [
              {
                role: 'user',
                content:
                  '1. Inspect the form\n2. Fill the message body\n3. Continue the workflow\n4. Verify the completed result',
              },
            ]
          : [],
      }),
    { url: targetUrl, planner }
  );
  expect(started.runId, JSON.stringify(started)).toBeTruthy();
  const state = await shared.harness.evaluate(
    ({ id }) =>
      window.pageActionHarness.executeTool(id, 'approval-recovery-state', 'page_get_state', {}),
    { id: started.runId }
  );
  expect(state.error, JSON.stringify(state)).toBeUndefined();
  expect(state.result?.snapshot, JSON.stringify(state)).toBeTruthy();
  return { runId: started.runId, snapshot: state.result.snapshot };
}

/**
 * Fire a gated `page_input` and wait for its confirmation without resolving it.
 * The evaluate is fire-and-forget: its message channel stays open until the tool
 * completes, which needs the decision, so awaiting it here would deadlock the
 * confirmation timeout and auto-deny the action.
 */
async function fireGatedInput({ runId, snapshotId, index, toolCallId, text }) {
  await shared.harness.evaluate(
    ({ runId, snapshotId, index, toolCallId, text }) => {
      void window.pageActionHarness.executeTool(runId, toolCallId, 'page_input', {
        snapshotId,
        index,
        text,
      });
      return true;
    },
    { runId, snapshotId, index, toolCallId, text }
  );
  await expect
    .poll(() =>
      shared.harness.evaluate((id) => window.pageActionHarness.getConfirmation(id), runId)
    )
    .toMatchObject({ action: 'page_input', confirmationId: expect.any(String) });
}

async function toolResult(runId, toolId) {
  return shared.harness.evaluate(
    (args) => window.pageActionHarness.getToolResult(args.runId, args.toolId),
    { runId, toolId }
  );
}

test('an approved input executes once and a misbound or replayed decision does nothing', async () => {
  const targetUrl = fixtureUrl(fixtureServer, 'form.html');
  const target = await shared.context.newPage();
  await target.goto(targetUrl);
  let runId;

  try {
    const inspected = await startInspectedRun(targetUrl);
    runId = inspected.runId;
    const body = inspected.snapshot.elements.find((element) => element.editable === true);
    expect(body, 'message body should be indexed').toBeTruthy();

    await fireGatedInput({
      runId,
      snapshotId: inspected.snapshot.snapshotId,
      index: body.index,
      toolCallId: 'bind-body-input',
      text: APPROVED_BODY_TEXT,
    });
    const confirmation = await shared.harness.evaluate(
      (id) => window.pageActionHarness.getConfirmation(id),
      runId
    );
    expect(confirmation.confirmationId, JSON.stringify(confirmation)).toBeTruthy();

    // Decisions that do not bind to this run, token or source tab are rejected
    // without consuming the confirmation or executing the action.
    for (const overrides of [
      { ownerToken: 'not-the-owner-token' },
      { sourceTabId: 999999 },
      { confirmationId: 'confirm-stale' },
    ]) {
      const rejected = await shared.harness.evaluate(
        ({ url, id, overrides }) =>
          window.pageActionHarness.resolveConfirmation(url, id, true, false, overrides),
        { url: targetUrl, id: runId, overrides }
      );
      expect(rejected.success, JSON.stringify(rejected)).toBe(false);
    }
    await expect(target.locator('#body')).not.toContainText(APPROVED_BODY_TEXT);
    expect(
      await shared.harness.evaluate((id) => window.pageActionHarness.getConfirmation(id), runId)
    ).toMatchObject({ confirmationId: confirmation.confirmationId });

    const decision = await shared.harness.evaluate(
      ({ url, id }) => window.pageActionHarness.resolveConfirmation(url, id, true, false),
      { url: targetUrl, id: runId }
    );
    expect(decision, JSON.stringify(decision)).toMatchObject({ success: true });
    await expect
      .poll(() => toolResult(runId, 'bind-body-input'))
      .toMatchObject({
        result: {
          actionReceipt: {
            disposition: 'delivered_verified',
            evidence: { kind: 'input_value_match', matched: true },
          },
        },
      });
    // The receipt is backed by the fixture's real value, written once.
    await expect(target.locator('#body')).toContainText(APPROVED_BODY_TEXT);
    expect((await target.locator('#body').innerText()).split(APPROVED_BODY_TEXT).length - 1).toBe(
      1
    );

    const replay = await shared.harness.evaluate(
      ({ url, id }) => window.pageActionHarness.resolveConfirmation(url, id, true, false),
      { url: targetUrl, id: runId }
    );
    expect(replay.success, JSON.stringify(replay)).toBe(false);
    expect((await target.locator('#body').innerText()).split(APPROVED_BODY_TEXT).length - 1).toBe(
      1
    );
  } finally {
    await abortRun(shared.harness, runId);
  }
});

test('denial, Stop and a run-wide approval never deliver a high-risk Send', async () => {
  const targetUrl = fixtureUrl(fixtureServer, 'form.html');
  const target = await shared.context.newPage();
  await target.goto(targetUrl);
  let runId;

  try {
    await target.locator('#continue').evaluate((button) => {
      button.textContent = 'Send';
    });
    const inspected = await startInspectedRun(targetUrl, { planner: true });
    runId = inspected.runId;
    // A checklist is model-maintained bookkeeping, not consent.
    const planned = await shared.harness.evaluate(
      (id) =>
        window.pageActionHarness.executeTool(id, 'model-plan', 'page_update_plan', {
          steps: [
            { description: 'Fill body', status: 'in_progress' },
            { description: 'Fill subject', status: 'pending' },
            { description: 'Review sending', status: 'pending' },
          ],
        }),
      runId
    );
    expect(planned.result.updated).toBe(true);
    const body = inspected.snapshot.elements.find((element) => element.editable === true);
    expect(body).toBeTruthy();

    // Denial blocks only this action and leaves the page untouched.
    await fireGatedInput({
      runId,
      snapshotId: inspected.snapshot.snapshotId,
      index: body.index,
      toolCallId: 'deny-body-input',
      text: APPROVED_BODY_TEXT,
    });
    const denied = await shared.harness.evaluate(
      ({ url, id }) => window.pageActionHarness.resolveConfirmation(url, id, false, false),
      { url: targetUrl, id: runId }
    );
    expect(denied, JSON.stringify(denied)).toMatchObject({ success: true });
    await expect
      .poll(() => toolResult(runId, 'deny-body-input'))
      .toMatchObject({
        result: { error: 'PAGE_ACTION_DENIED', message: 'The user denied this page action.' },
      });
    await expect(target.locator('#body')).not.toContainText(APPROVED_BODY_TEXT);
    expect(
      await shared.harness.evaluate((id) => window.pageActionHarness.getConfirmation(id), runId)
    ).toBe(null);

    // Approving every similar low-risk action still never covers Send.
    const refreshed = await shared.harness.evaluate(
      (id) => window.pageActionHarness.executeTool(id, 'approve-all-state', 'page_get_state', {}),
      runId
    );
    const subject = refreshed.result.snapshot.elements.find(
      (element) => element.label === 'Subject'
    );
    expect(subject, JSON.stringify(refreshed.result.snapshot.elements)).toBeTruthy();
    await fireGatedInput({
      runId,
      snapshotId: refreshed.result.snapshot.snapshotId,
      index: subject.index,
      toolCallId: 'approve-all-subject',
      text: 'Explicitly approved subject',
    });
    const firstConfirmation = await shared.harness.evaluate(
      (id) => window.pageActionHarness.getConfirmation(id),
      runId
    );
    expect(
      await shared.harness.evaluate(
        ({ url, id }) => window.pageActionHarness.resolveConfirmation(url, id, true, true),
        { url: targetUrl, id: runId }
      )
    ).toMatchObject({ success: true });
    await expect
      .poll(() => toolResult(runId, 'approve-all-subject'))
      .toMatchObject({
        result: { actionReceipt: { disposition: 'delivered_verified' } },
      });
    await expect(target.locator('#subject')).toHaveValue('Explicitly approved subject');

    const navState = await shared.harness.evaluate(
      (id) => window.pageActionHarness.executeTool(id, 'send-state', 'page_get_state', {}),
      runId
    );
    const send = navState.result.snapshot.elements.find((element) => element.label === 'Send');
    expect(send, JSON.stringify(navState.result.snapshot.elements)).toBeTruthy();
    const navigation = shared.harness.evaluate(
      ({ runId, snapshotId, index, toolCallId }) =>
        window.pageActionHarness.executeTool(runId, toolCallId, 'page_click', {
          snapshotId,
          index,
        }),
      {
        runId,
        snapshotId: navState.result.snapshot.snapshotId,
        index: send.index,
        toolCallId: 'send-click',
      }
    );
    await expect
      .poll(() =>
        shared.harness.evaluate((id) => window.pageActionHarness.getConfirmation(id), runId)
      )
      .toMatchObject({ action: 'page_click' });
    const sendConfirmation = await shared.harness.evaluate(
      (id) => window.pageActionHarness.getConfirmation(id),
      runId
    );
    // A fresh, separately bound confirmation, not the approved low-risk one.
    expect(sendConfirmation.confirmationId).not.toBe(firstConfirmation.confirmationId);
    await shared.harness.evaluate(
      ({ url, id }) => window.pageActionHarness.resolveConfirmation(url, id, false, false),
      { url: targetUrl, id: runId }
    );
    await expect(navigation).resolves.toMatchObject({ result: { error: 'PAGE_ACTION_DENIED' } });
    await expect(target.locator('#subject')).toHaveValue('Explicitly approved subject');

    // Stop during a pending approval aborts the run without delivering. It
    // needs a fresh run with no run-wide consent: the run above already
    // approved every similar low-risk action, so a further low-risk input
    // there is never gated and cannot be stopped mid-confirmation.
    await abortRun(shared.harness, runId);
    const stopInspected = await startInspectedRun(targetUrl);
    runId = stopInspected.runId;
    const stopSubject = stopInspected.snapshot.elements.find(
      (element) => element.label === 'Subject'
    );
    expect(stopSubject, JSON.stringify(stopInspected.snapshot.elements)).toBeTruthy();
    await fireGatedInput({
      runId,
      snapshotId: stopInspected.snapshot.snapshotId,
      index: stopSubject.index,
      toolCallId: 'stop-body-input',
      text: 'Must never be delivered',
    });
    const stopped = await shared.harness.evaluate(
      (id) => window.pageActionHarness.abortRun(id),
      runId
    );
    expect(stopped.error, JSON.stringify(stopped)).toBeUndefined();
    await expect
      .poll(() => toolResult(runId, 'stop-body-input'))
      .toMatchObject({
        error: expect.stringMatching(/abort/i),
      });
    await expect(target.locator('#subject')).toHaveValue('Explicitly approved subject');
    const lateDecision = await shared.harness.evaluate(
      ({ url, id }) => window.pageActionHarness.resolveConfirmation(url, id, true, false),
      { url: targetUrl, id: runId }
    );
    expect(lateDecision.success, JSON.stringify(lateDecision)).toBe(false);
  } finally {
    await abortRun(shared.harness, runId);
  }
});

test('reconnect offers Watch, adopts the live run and finishes in one bubble', async () => {
  await seedMockProfile(`${fixtureUrl(fixtureServer, 'mock-chat')}?hold=1`);
  fixtureServer.resetMockRequests();
  const chat = await openChat();

  try {
    await chat.locator('#user-input').fill('Watch me while the run is held open.');
    await chat.locator('#send-button').click();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'streaming');
    await expect.poll(() => fixtureServer.mockRequests().length).toBe(1);

    // Startup renders the EXISTING controls next to the reconnect notice.
    await chat.reload();
    const recovery = chat.locator('[data-run-recovery]');
    await expect(recovery).toContainText('Run reconnect available');
    const watch = recovery.locator('button', { hasText: 'Watch run' });
    await expect(watch).toBeVisible();
    await expect(chat.locator('#user-input')).toBeVisible();
    await expect(chat.locator('#clear-button')).toBeVisible();

    // Watching adopts the run instead of starting another request.
    await watch.click();
    await expect(recovery).toHaveCount(0);
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'streaming');
    await expect(chat.locator('#send-button')).toBeDisabled();
    expect(fixtureServer.mockRequests()).toHaveLength(1);

    // The adopted run settles in the SAME bubble, exactly once.
    fixtureServer.releaseMockChat();
    await expect(
      chat.locator('.message.llm-message .llm-content-area', { hasText: 'Mock provider reply' })
    ).toHaveCount(1);
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete');
    await expect(chat.locator('#send-button')).toBeEnabled();
    expect(fixtureServer.mockRequests()).toHaveLength(1);
  } finally {
    fixtureServer.releaseMockChat();
  }
});

test('checkpoint Resume needs an explicit click and a fresh inspection, never a replay', async () => {
  const targetUrl = fixtureUrl(fixtureServer, 'form.html');
  const target = await shared.context.newPage();
  await target.goto(targetUrl);
  const sourceTab = await shared.harness.evaluate(
    (url) => window.pageActionHarness.findTab(url),
    targetUrl
  );
  expect(sourceTab?.id, 'fixture tab should be found').toBeTruthy();
  await seedMockProfile(fixtureUrl(fixtureServer, 'mock-chat'), 'default');
  await shared.harness.evaluate(
    ({ tabId }) =>
      chrome.storage.local.set({
        promptPaulActCheckpointsV1: [
          {
            runId: 'approval-recovery-checkpoint',
            sourceTabId: tabId,
            targetTabId: tabId,
            profileId: 'default',
            provider: 'api',
            instruction: 'Fill the message body with the approved draft.',
            actionName: 'page_input',
            toolCallId: 'checkpoint-input',
            actionHash: 'hash-approval-recovery',
            snapshotId: 'snapshot-approval-recovery',
            status: 'in_flight',
            savedAt: Date.now(),
            budgets: { observation: 4, navigation: 2, mutation: 2 },
            planner: null,
          },
        ],
      }),
    { tabId: sourceTab.id }
  );
  const chat = await openChat();

  try {
    const recovery = chat.locator('[data-act-mission]');
    await expect(recovery).toContainText('Interrupted Act task');
    const resume = recovery.locator('button', { hasText: 'Resume safely' });
    await expect(resume).toBeVisible();
    await expect(recovery).toContainText('may or may not have applied');

    // Rendering the recovery notice is the end of startup: once it is on screen
    // no auto-resume can still be pending, so these assertions are deterministic.
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'idle');
    await expect(chat.locator('.message.llm-message')).toHaveCount(0);
    await expect(target.locator('#body')).not.toContainText(APPROVED_BODY_TEXT);
    await expect
      .poll(() =>
        chat.evaluate(async () => {
          const { promptPaulActCheckpointsV1: entries = [] } = await chrome.storage.local.get(
            'promptPaulActCheckpointsV1'
          );
          return entries.filter((entry) => entry.status === 'in_flight').length;
        })
      )
      .toBe(1);

    // The explicit Resume starts a fresh owned run: inspect first, never replay.
    fixtureServer.resetMockRequests();
    await resume.click();
    await expect.poll(() => fixtureServer.mockRequests().length, { timeout: 45000 }).toBe(1);
    await expect(
      chat.locator('.message.user-message').filter({ hasText: 'Fill the message body' })
    ).toHaveCount(1);
    await expect(
      chat.locator('.message.llm-message .llm-content-area', { hasText: 'Mock provider reply' })
    ).toHaveCount(1);
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
      timeout: 45000,
    });
    await expect(target.locator('#body')).not.toContainText(APPROVED_BODY_TEXT);

    // The resumed request observes the page instead of replaying the checkpoint.
    const resumedBody = fixtureServer.mockRequests()[0].body;
    expect(resumedBody.tool_choice).toBe('auto');
    const initialCall = resumedBody.messages.find((message) => message.tool_calls)?.tool_calls[0];
    const observation = resumedBody.messages.find((message) => message.role === 'tool');
    expect(initialCall.function.name).toBe('page_get_state');
    expect(observation.tool_call_id).toBe(initialCall.id);
    expect(JSON.parse(observation.content).result.snapshot.snapshotId).not.toBe(
      'snapshot-approval-recovery'
    );
    expect(JSON.parse(observation.content).result.snapshot.url).toBe(targetUrl);

    await expect
      .poll(() =>
        chat.evaluate(async () => {
          const { promptPaulActCheckpointsV1: entries = [] } = await chrome.storage.local.get(
            'promptPaulActCheckpointsV1'
          );
          return entries.filter((entry) =>
            ['in_flight', 'uncertain_delivery'].includes(entry.status)
          ).length;
        })
      )
      .toBe(0);
    await expect
      .poll(() =>
        chat.evaluate(async () => {
          const { promptPaulActiveRunV1: pointer } =
            await chrome.storage.session.get('promptPaulActiveRunV1');
          return pointer ?? null;
        })
      )
      .toBeNull();

    // The resumed run released its in-process guard, so a plain send still works.
    fixtureServer.resetMockRequests();
    await chat.locator('#user-input').fill('A plain follow-up after the resumed run.');
    await chat.locator('#send-button').click();
    await expect.poll(() => fixtureServer.mockRequests().length, { timeout: 45000 }).toBe(1);
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
      timeout: 45000,
    });
  } finally {
    await chat.close().catch(() => {});
  }
});
