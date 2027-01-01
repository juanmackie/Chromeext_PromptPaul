const { expect, test } = require('@playwright/test');
const {
  abortRun,
  elementByLabel,
  fixtureUrl,
  getStorage,
  getToolResult,
  harnessCall,
  openPage,
  pageToolRunner,
  resolveConfirmation,
  seedBrowserProfile,
  sendChatMessage,
  setActStrictMode,
  setStorage,
  setupSharedBrowserSuite,
  startAndInspect,
  waitForChatState,
  waitForConfirmation,
  waitForToolResult,
} = require('./browserTestSupport.js');
const APPROVED_BODY_TEXT = 'Approved browser draft text.';
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-approval-', {
  beforeEach: async ({ shared }) => {
    await setActStrictMode(shared.harness);
  },
});
const seedMockProfile = (endpointUrl, profileId = 'approval-fixture') =>
  seedBrowserProfile(shared.harness, endpointUrl, { profileId, name: 'Approval fixture' });
const call = (method, ...args) => harnessCall(shared.harness, method, ...args);
const resolve = (url, runId, approved = true, approveAll = false, overrides) =>
  resolveConfirmation(shared.harness, url, runId, approved, approveAll, overrides);
const toolResult = (runId, toolId) => getToolResult(shared.harness, runId, toolId);
const checkpointsWithStatus = async (chat, statuses) => {
  const local = await getStorage(chat, null);
  const legacy = Array.isArray(local.promptPaulActCheckpointsV1)
    ? local.promptPaulActCheckpointsV1
    : [];
  const indexRuns = Array.isArray(local.promptPaulActCheckpointsV2?.runs)
    ? local.promptPaulActCheckpointsV2.runs
    : [];
  const byId = new Map();
  for (const record of legacy) if (record?.runId) byId.set(record.runId, record);
  for (const entry of indexRuns) {
    const record = local[`promptPaulActCheckpointsV2:${entry.runId}`];
    if (record) byId.set(entry.runId, record);
  }
  return [...byId.values()].filter((entry) => statuses.includes(entry.status)).length;
};
const activeRunPointer = async (chat) =>
  (await getStorage(chat, 'promptPaulActiveRunV1', 'session')).promptPaulActiveRunV1 ?? null;
async function startInspectedRun(targetUrl, { planner = false } = {}) {
  const prompt =
    '1. Inspect the form\n2. Fill the message body\n3. Continue the workflow\n4. Verify the completed result';
  const config = planner ? { messages: [{ role: 'user', content: prompt }] } : {};
  return startAndInspect(shared.harness, targetUrl, 'approval-recovery-state', {
    multiTab: planner,
    config,
  });
}
async function fireGatedInput(runId, toolCallId, snapshot, element, text) {
  await pageToolRunner(shared.harness, runId).launchInput(toolCallId, snapshot, element, text);
  await waitForConfirmation(shared.harness, runId, {
    action: 'page_input',
    confirmationId: expect.any(String),
  });
}
test('an approved input executes once and a misbound or replayed decision does nothing', async () => {
  const targetUrl = fixtureUrl(fixtureServer, 'form.html');
  const target = await openPage(shared.context, targetUrl);
  let runId;
  const inspected = await startInspectedRun(targetUrl);
  runId = inspected.runId;
  const body = inspected.snapshot.elements.find((element) => element.editable === true);
  expect(body, 'message body should be indexed').toBeTruthy();
  await fireGatedInput(runId, 'bind-body-input', inspected.snapshot, body, APPROVED_BODY_TEXT);
  const confirmation = await call('getConfirmation', runId);
  expect(confirmation.confirmationId, JSON.stringify(confirmation)).toBeTruthy();
  for (const overrides of [
    { ownerToken: 'not-the-owner-token' },
    { sourceTabId: 999999 },
    { confirmationId: 'confirm-stale' },
  ]) {
    const rejected = await resolve(targetUrl, runId, true, false, overrides);
    expect(rejected.success, JSON.stringify(rejected)).toBe(false);
  }
  await expect(target.locator('#body')).not.toContainText(APPROVED_BODY_TEXT);
  expect(await call('getConfirmation', runId)).toMatchObject({
    confirmationId: confirmation.confirmationId,
  });
  const decision = await resolve(targetUrl, runId, true, false);
  expect(decision, JSON.stringify(decision)).toMatchObject({ success: true });
  await waitForToolResult(shared.harness, runId, 'bind-body-input', {
    result: {
      actionReceipt: {
        disposition: 'delivered_verified',
        evidence: { kind: 'input_value_match', matched: true },
      },
    },
  });
  await expect(target.locator('#body')).toContainText(APPROVED_BODY_TEXT);
  expect((await target.locator('#body').innerText()).split(APPROVED_BODY_TEXT).length - 1).toBe(1);
  const replay = await resolve(targetUrl, runId, true, false);
  expect(replay.success, JSON.stringify(replay)).toBe(false);
  expect((await target.locator('#body').innerText()).split(APPROVED_BODY_TEXT).length - 1).toBe(1);
});
test('denial, Stop and a run-wide approval never deliver a high-risk Delete', async () => {
  const targetUrl = fixtureUrl(fixtureServer, 'form.html');
  const target = await openPage(shared.context, targetUrl);
  let runId;
  await target.locator('#continue').evaluate((button) => {
    button.textContent = 'Delete';
  });
  const inspected = await startInspectedRun(targetUrl, { planner: true });
  runId = inspected.runId;
  const runTool = pageToolRunner(shared.harness, runId);
  const planned = await runTool('model-plan', 'page_update_plan', {
    steps: [
      { description: 'Fill body', status: 'in_progress' },
      { description: 'Fill subject', status: 'pending' },
      { description: 'Review sending', status: 'pending' },
    ],
  });
  expect(planned.result.updated).toBe(true);
  const body = inspected.snapshot.elements.find((element) => element.editable === true);
  expect(body).toBeTruthy();
  await fireGatedInput(runId, 'deny-body-input', inspected.snapshot, body, APPROVED_BODY_TEXT);
  const denied = await resolve(targetUrl, runId, false, false);
  expect(denied, JSON.stringify(denied)).toMatchObject({ success: true });
  await expect
    .poll(() => toolResult(runId, 'deny-body-input'))
    .toMatchObject({
      result: { error: 'PAGE_ACTION_DENIED', message: 'The user denied this page action.' },
    });
  await expect(target.locator('#body')).not.toContainText(APPROVED_BODY_TEXT);
  expect(await call('getConfirmation', runId)).toBe(null);
  const refreshed = await runTool('approve-all-state', 'page_get_state');
  const subject = elementByLabel(refreshed.result.snapshot, 'Subject');
  await fireGatedInput(
    runId,
    'approve-all-subject',
    refreshed.result.snapshot,
    subject,
    'Explicitly approved subject'
  );
  const firstConfirmation = await call('getConfirmation', runId);
  expect(await resolve(targetUrl, runId, true, true)).toMatchObject({ success: true });
  await expect
    .poll(() => toolResult(runId, 'approve-all-subject'))
    .toMatchObject({ result: { actionReceipt: { disposition: 'delivered_verified' } } });
  await expect(target.locator('#subject')).toHaveValue('Explicitly approved subject');
  const navState = await runTool('send-state', 'page_get_state');
  const deleteControl = elementByLabel(navState.result.snapshot, 'Delete');
  const navigation = runTool.click('send-click', navState.result.snapshot, deleteControl);
  await waitForConfirmation(shared.harness, runId, { action: 'page_click' });
  const sendConfirmation = await call('getConfirmation', runId);
  expect(sendConfirmation.confirmationId).not.toBe(firstConfirmation.confirmationId);
  await resolve(targetUrl, runId, false, false);
  await expect(navigation).resolves.toMatchObject({ result: { error: 'PAGE_ACTION_DENIED' } });
  await expect(target.locator('#subject')).toHaveValue('Explicitly approved subject');
  await abortRun(shared.harness, runId);
  const stopInspected = await startInspectedRun(targetUrl);
  runId = stopInspected.runId;
  const stopSubject = elementByLabel(stopInspected.snapshot, 'Subject');
  await fireGatedInput(
    runId,
    'stop-body-input',
    stopInspected.snapshot,
    stopSubject,
    'Must never be delivered'
  );
  const stopped = await call('abortRun', runId);
  expect(stopped.error, JSON.stringify(stopped)).toBeUndefined();
  await expect
    .poll(() => toolResult(runId, 'stop-body-input'))
    .toMatchObject({ error: expect.stringMatching(/abort/i) });
  await expect(target.locator('#subject')).toHaveValue('Explicitly approved subject');
  const lateDecision = await resolve(targetUrl, runId, true, false);
  expect(lateDecision.success, JSON.stringify(lateDecision)).toBe(false);
});
test('reconnect offers Watch, adopts the live run and finishes in one bubble', async () => {
  await seedMockProfile(`${fixtureUrl(fixtureServer, 'mock-chat')}?hold=1`);
  fixtureServer.resetMockRequests();
  const chat = await shared.openChat();
  try {
    await chat.locator('#user-input').fill('Watch me while the run is held open.');
    await chat.locator('#send-button').click();
    await waitForChatState(chat, 'streaming');
    await expect.poll(() => fixtureServer.mockRequests().length).toBe(1);
    await chat.reload();
    const recovery = chat.locator('[data-run-recovery]');
    await expect(recovery).toContainText('Run reconnect available');
    const watch = recovery.locator('button', { hasText: 'Watch run' });
    await expect(watch).toBeVisible();
    await expect(chat.locator('#user-input')).toBeVisible();
    await expect(chat.locator('#clear-button')).toBeVisible();
    await watch.click();
    await expect(recovery).toHaveCount(0);
    await waitForChatState(chat, 'streaming');
    await expect(chat.locator('#send-button')).toBeDisabled();
    expect(fixtureServer.mockRequests()).toHaveLength(1);
    fixtureServer.releaseMockChat();
    await expect(
      chat.locator('.message.llm-message .llm-content-area', { hasText: 'Mock provider reply' })
    ).toHaveCount(1);
    await waitForChatState(chat, 'complete');
    await expect(chat.locator('#send-button')).toBeEnabled();
    expect(fixtureServer.mockRequests()).toHaveLength(1);
  } finally {
    fixtureServer.releaseMockChat();
  }
});
test('an idle panel does not start a second run and Watch run restores a finished run', async () => {
  await seedMockProfile(`${fixtureUrl(fixtureServer, 'mock-chat')}?hold=1`);
  fixtureServer.resetMockRequests();
  const chat = await shared.openChat();
  try {
    await chat.locator('#user-input').fill('Hold this run open while the panel reloads.');
    await chat.locator('#send-button').click();
    await waitForChatState(chat, 'streaming');
    await expect.poll(() => fixtureServer.mockRequests().length).toBe(1);
    const runId = (await activeRunPointer(chat))?.runId;
    expect(runId).toBeTruthy();
    await chat.reload();
    const recovery = chat.locator('[data-run-recovery]');
    await expect(recovery).toContainText('Run reconnect available');
    const watch = recovery.locator('button', { hasText: 'Watch run' });
    await expect(watch).toBeVisible();
    await expect(chat.locator('#user-input')).toBeEnabled();
    await expect(chat.locator('#send-button')).toBeEnabled();
    await chat.locator('#user-input').fill('This new prompt must not start a second run.');
    await chat.locator('#send-button').click();
    await expect(chat.locator('.ext-toast.warning')).toContainText(/active/i);
    expect(fixtureServer.mockRequests()).toHaveLength(1);
    await expect(recovery).toBeVisible();
    await expect(watch).toBeVisible();
    await waitForChatState(chat, 'idle');
    fixtureServer.releaseMockChat();
    await expect
      .poll(async () => (await call('getJournal', runId))?.journal?.terminal, { timeout: 15_000 })
      .toBe(true);
    await expect(chat.locator('.message.llm-message')).toHaveCount(0);
    await watch.click();
    await expect(recovery).toHaveCount(0);
    await expect(chat.locator('.message.llm-message')).toHaveCount(1);
    await expect(
      chat.locator('.message.llm-message .llm-content-area', { hasText: 'Mock provider reply' })
    ).toHaveCount(1);
    await expect(chat.locator('#send-button')).toBeEnabled();
    expect(fixtureServer.mockRequests()).toHaveLength(1);
    await expect.poll(() => activeRunPointer(chat)).toBeNull();
  } finally {
    fixtureServer.releaseMockChat();
  }
});
test('checkpoint Resume needs an explicit click and a fresh inspection, never a replay', async () => {
  const targetUrl = fixtureUrl(fixtureServer, 'form.html');
  const target = await openPage(shared.context, targetUrl);
  const sourceTab = await call('findTab', targetUrl);
  expect(sourceTab?.id, 'fixture tab should be found').toBeTruthy();
  await seedMockProfile(fixtureUrl(fixtureServer, 'mock-chat'), 'default');
  await setStorage(shared.harness, {
    promptPaulActCheckpointsV1: [
      {
        runId: 'approval-recovery-checkpoint',
        sourceTabId: sourceTab.id,
        targetTabId: sourceTab.id,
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
  });
  const chat = await shared.openChat();
  try {
    const recovery = chat.locator('[data-act-mission]');
    await expect(recovery).toContainText('Interrupted Act task');
    const resume = recovery.locator('button', { hasText: 'Resume safely' });
    await expect(resume).toBeVisible();
    await expect(recovery).toContainText('may or may not have applied');
    await waitForChatState(chat, 'idle');
    await expect(chat.locator('.message.llm-message')).toHaveCount(0);
    await expect(target.locator('#body')).not.toContainText(APPROVED_BODY_TEXT);
    await expect.poll(() => checkpointsWithStatus(chat, ['in_flight'])).toBe(1);
    fixtureServer.resetMockRequests();
    await resume.click();
    await expect.poll(() => fixtureServer.mockRequests().length, { timeout: 45_000 }).toBe(1);
    await expect(
      chat.locator('.message.user-message').filter({ hasText: 'Fill the message body' })
    ).toHaveCount(1);
    await expect(
      chat.locator('.message.llm-message .llm-content-area', { hasText: 'Mock provider reply' })
    ).toHaveCount(1);
    await waitForChatState(chat, 'complete', 45_000);
    await expect(target.locator('#body')).not.toContainText(APPROVED_BODY_TEXT);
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
      .poll(() => checkpointsWithStatus(chat, ['in_flight', 'uncertain_delivery']))
      .toBe(0);
    await expect.poll(() => activeRunPointer(chat)).toBeNull();
    fixtureServer.resetMockRequests();
    await sendChatMessage(chat, 'A plain follow-up after the resumed run.', {
      state: 'complete',
      timeout: 45_000,
    });
    await expect.poll(() => fixtureServer.mockRequests().length, { timeout: 45_000 }).toBe(1);
    await waitForChatState(chat, 'complete', 45_000);
  } finally {
    await chat.close().catch(() => {});
  }
});
