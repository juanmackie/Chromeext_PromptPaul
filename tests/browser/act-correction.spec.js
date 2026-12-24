const { expect, test } = require('@playwright/test');
const {
  fixtureUrl,
  getStorage,
  harnessCall,
  openAiSsePayload,
  openAiToolCallSsePayload,
  openPage,
  seedBrowserProfile,
  sendChatMessage,
  setActStrictMode,
  setupSharedBrowserSuite,
  startScriptedProvider,
  waitForChatState,
} = require('./browserTestSupport.js');
const FIXTURE_FILE = 'act-benchmark.html';
const OLD_INSTRUCTION =
  'On this local page, archive the Birch row only. Do not archive Alder or Cedar, and do not leave this page.';
const CORRECTED_INSTRUCTION =
  'On this local page, archive the Cedar row only. Do not archive Alder or Birch, and do not leave this page.';
const UNCHANGED_FIXTURE = { archived: { Alder: null, Birch: null, Cedar: null }, actionLog: '' };
const CEDAR_ARCHIVED_FIXTURE = {
  archived: { Alder: null, Birch: null, Cedar: 'true' },
  actionLog: 'Cedar',
};
let provider;
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-act-correction-', {
  beforeEach: async ({ shared }) => {
    await setActStrictMode(shared.harness);
    provider = await startDelayedProvider();
  },
});
test.afterEach(async () => {
  await provider?.close();
  provider = null;
});
function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => typeof part?.text === 'string')
    .map((part) => part.text)
    .join('');
}
function lastSnapshotFromMessages(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'tool') continue;
    let parsed;
    try {
      parsed = JSON.parse(messageText(message.content));
    } catch (_) {
      continue;
    }
    const snapshot = parsed?.result?.snapshot || parsed?.snapshot;
    if (snapshot && typeof snapshot === 'object') return snapshot;
  }
  return null;
}
function summarizeProviderRequest(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const currentUser = messages.filter((message) => message?.role === 'user').at(-1);
  const instruction = currentUser ? messageText(currentUser.content) : '';
  const separator = instruction.indexOf('\n\n--- ');
  const instructionHead = (separator >= 0 ? instruction.slice(0, separator) : instruction).trim();
  const rowMatch = instructionHead.match(/archive the (\w+) row/i);
  const toolCalls = messages
    .filter((message) => message?.role === 'assistant' && Array.isArray(message.tool_calls))
    .flatMap((message) => message.tool_calls.map((call) => call?.function?.name))
    .filter(Boolean);
  const snapshot = lastSnapshotFromMessages(messages);
  return {
    instructionHead,
    rowName: rowMatch ? rowMatch[1].toLowerCase() : null,
    snapshotId: snapshot?.snapshotId || null,
    snapshotUrl: snapshot?.url || null,
    snapshotContent: snapshot?.content || '',
    hasPageGetStateCall: toolCalls.includes('page_get_state'),
    hasPageClickCall: toolCalls.includes('page_click'),
  };
}
function findArchiveButtonIndex(content, rowName) {
  const wanted = String(rowName || '').toLowerCase();
  const lines = String(content || '').split('\n');
  let currentRow = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const rowMatch = trimmed.match(/^(Alder|Birch|Cedar)\b/i);
    if (rowMatch && !trimmed.includes('[')) {
      currentRow = rowMatch[1].toLowerCase();
      continue;
    }
    if (currentRow !== wanted) continue;
    const match = line.match(/\[(\d+)\]\s*<button\b/i);
    if (match && /Archive\b/i.test(line)) return Number(match[1]);
  }
  throw new Error(
    `Archive button for ${rowName} missing from snapshot outline: ${lines.join(' | ').slice(0, 400)}`
  );
}
function buildNormalPayload(summary) {
  if (summary.hasPageClickCall) {
    return openAiSsePayload(`Archived the ${summary.rowName || 'requested'} row.`);
  }
  if (!summary.rowName) return openAiSsePayload('No page action is needed for this request.');
  if (!summary.snapshotId) throw new Error(`Snapshot id missing for ${summary.rowName} click.`);
  const index = findArchiveButtonIndex(summary.snapshotContent, summary.rowName);
  return openAiToolCallSsePayload(
    'page_click',
    JSON.stringify({ snapshotId: summary.snapshotId, index })
  );
}
const startDelayedProvider = () =>
  startScriptedProvider({
    path: '/mock-chat',
    summarize: summarizeProviderRequest,
    buildResponse: buildNormalPayload,
  });
const seedProfile = (endpoint, profileId = 'act-correction-fixture') =>
  seedBrowserProfile(shared.harness, endpoint, {
    profileId,
    name: 'Act correction fixture',
    extra: { modelToolSupport: { modelName: 'fixture-model', endpoint, supportsTools: true } },
  });
async function enableAct(chat) {
  const toggle = chat.locator('#page-actions-toggle');
  await chat.locator('#quick-actions-more').click();
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(async () => (await getStorage(chat, 'pageActionsEnabled')).pageActionsEnabled === true)
    .toBe(true);
}
function latestRunId(chat) {
  return chat.evaluate(() => {
    const bubbles = document.querySelectorAll('.message.llm-message[data-run-id]');
    return bubbles.length ? bubbles[bubbles.length - 1].dataset.runId || null : null;
  });
}
async function waitForLatestRunId(chat, accept = Boolean) {
  let runId = null;
  await expect
    .poll(async () => {
      runId = await latestRunId(chat);
      return accept(runId) ? runId : null;
    })
    .toBeTruthy();
  return runId;
}
const waitForNewRunId = (chat, previousRunId) =>
  waitForLatestRunId(chat, (runId) => runId && runId !== previousRunId);
function readJournal(chat, runId) {
  return chat.evaluate(
    (id) => chrome.runtime.sendMessage({ action: 'getRunJournal', runId: id }),
    runId
  );
}
const sendRuntime = (chat, message) =>
  chat.evaluate((payload) => chrome.runtime.sendMessage(payload), message);
async function waitForRunInactive(chat, runId) {
  await expect.poll(() => readJournal(chat, runId)).toMatchObject({ active: false });
}
async function stopRunFromChat(chat, runId) {
  if (!chat || chat.isClosed() || !runId) return;
  await chat
    .evaluate(async (id) => {
      const journal = await chrome.runtime.sendMessage({ action: 'getRunJournal', runId: id });
      if (!journal?.active) return { skipped: true };
      return chrome.runtime.sendMessage({
        action: 'abortRun',
        runId: id,
        ownerToken: journal.ownerToken || '',
      });
    }, runId)
    .catch(() => {});
}
async function withFixtureChat(run) {
  const fixture = await openFixtureAndChat();
  const runIds = [];
  try {
    await run({ ...fixture, runIds });
  } finally {
    await closeFixtureChat(fixture.target, fixture.chat, runIds);
  }
}
function readFixtureState(target) {
  return target.evaluate(() => {
    const archived = {};
    for (const name of ['Alder', 'Birch', 'Cedar']) {
      const row = document.querySelector(`[data-row="${name}"]`);
      archived[name] = row?.dataset.archived || null;
    }
    return { archived, actionLog: document.querySelector('#task')?.dataset.actionLog || '' };
  });
}
async function openFixtureAndChat() {
  const targetUrl = fixtureUrl(fixtureServer, FIXTURE_FILE);
  const target = await openPage(shared.context, `${targetUrl}?case=duplicate-row-buttons`);
  await target.bringToFront();
  await seedProfile(provider.endpoint);
  const chat = await shared.openChat();
  await enableAct(chat);
  return { target, targetUrl, chat };
}
async function startHeldRequest(chat, runIds, mode = 'held') {
  provider.setMode(mode);
  await sendChatMessage(chat, OLD_INSTRUCTION, { state: null });
  await expect.poll(() => provider.requests.length).toBe(1);
  const runId = await waitForLatestRunId(chat);
  runIds.push(runId);
  return runId;
}
async function clickChangeTask(chat, runId) {
  await chat.locator('.page-task-progress-change-task').last().click();
  await expect(chat.locator('#act-correction-context')).toBeVisible();
  await waitForRunInactive(chat, runId);
}
async function closeFixtureChat(target, chat, runIds) {
  for (const runId of runIds) await stopRunFromChat(chat, runId);
  await chat.close().catch(() => {});
  await target.close().catch(() => {});
}
const expectRunComplete = (chat) => waitForChatState(chat, 'complete', 45_000);
async function approveLatestConfirmation(chat, expectedText = null) {
  const confirmation = chat.locator('[data-page-action-confirmation]').last();
  await expect(confirmation).toBeVisible({ timeout: 15000 });
  if (expectedText) await expect(confirmation).toContainText(expectedText);
  await confirmation.getByRole('button', { name: 'Approve', exact: true }).click();
}
test('Change task retires the old run and a stale reply cannot touch the old target', () =>
  withFixtureChat(async ({ target, targetUrl, chat, runIds }) => {
    const oldRunId = await startHeldRequest(chat, runIds);
    const oldRequest = provider.requests[0];
    expect(oldRequest.rowName).toBe('birch');
    expect(oldRequest.snapshotId).toBeTruthy();
    expect(oldRequest.snapshotUrl).toBe(targetUrl);
    const oldJournal = await readJournal(chat, oldRunId);
    expect(oldJournal, JSON.stringify(oldJournal)).toMatchObject({
      success: true,
      active: true,
      ownerToken: expect.any(String),
    });
    const oldOwnerToken = oldJournal.ownerToken;
    const oldBirchIndex = findArchiveButtonIndex(oldRequest.snapshotContent, 'birch');
    const progressCard = chat.locator('[data-page-task-progress]').last();
    await expect(progressCard.locator('.page-task-progress-change-task')).toBeVisible();
    await expect(progressCard.locator('.page-task-progress-stop')).toBeVisible();
    await clickChangeTask(chat, oldRunId);
    await waitForChatState(chat, 'stopped');
    await expect(chat.locator('#user-input')).toHaveValue(OLD_INSTRUCTION);
    await chat.locator('#user-input').fill(CORRECTED_INSTRUCTION);
    expect(provider.requests).toHaveLength(1);
    await expect.poll(() => readJournal(chat, oldRunId)).toMatchObject({ active: false });
    expect(provider.requests).toHaveLength(1);
    provider.setMode('normal');
    await chat.locator('#send-button').click();
    await expect.poll(() => provider.requests.length).toBe(2);
    const successorRunId = await waitForNewRunId(chat, oldRunId);
    runIds.push(successorRunId);
    const successorRequest = provider.requests[1];
    expect(successorRequest.instructionHead).toContain('archive the Cedar row only');
    expect(successorRequest.instructionHead).not.toContain('Birch row');
    expect(successorRequest.hasPageGetStateCall).toBe(true);
    expect(successorRequest.snapshotId).toBeTruthy();
    expect(successorRequest.snapshotId).not.toBe(oldRequest.snapshotId);
    expect(successorRequest.snapshotUrl).toBe(targetUrl);
    const staleTool = await sendRuntime(chat, {
      action: 'executeTool',
      runId: oldRunId,
      ownerToken: oldOwnerToken,
      toolCall: {
        id: 'stale-birch-click',
        function: {
          name: 'page_click',
          arguments: JSON.stringify({ snapshotId: oldRequest.snapshotId, index: oldBirchIndex }),
        },
      },
    });
    expect(staleTool?.result).toBeUndefined();
    expect(provider.requests).toHaveLength(2);
    await approveLatestConfirmation(chat, 'Archive');
    await waitForChatState(chat, 'streaming');
    provider.releaseHeld();
    await expectRunComplete(chat);
    await expect.poll(() => readFixtureState(target)).toEqual(CEDAR_ARCHIVED_FIXTURE);
    await waitForRunInactive(chat, oldRunId);
  }));
test('Change task cancels a pending approval and a stale decision expires with no writes', () =>
  withFixtureChat(async ({ target, targetUrl, chat, runIds }) => {
    const oldRunId = await startHeldRequest(chat, runIds, 'normal');
    const confirmation = chat.locator('[data-page-action-confirmation]').last();
    await expect(confirmation).toBeVisible({ timeout: 15000 });
    await expect(confirmation).toContainText('Archive');
    await expect(chat.locator('.page-task-progress-change-task')).toBeVisible();
    await expect(chat.locator('.page-task-progress-stop')).toBeVisible();
    const activeJournal = await readJournal(chat, oldRunId);
    expect(activeJournal, JSON.stringify(activeJournal)).toMatchObject({
      success: true,
      active: true,
      ownerToken: expect.any(String),
    });
    const ownerToken = activeJournal.ownerToken;
    const sourceTabId =
      activeJournal.journal?.sourceTabId ||
      (await harnessCall(shared.harness, 'findTab', targetUrl))?.id;
    expect(Number.isInteger(sourceTabId), JSON.stringify(sourceTabId)).toBe(true);
    const confirmationId = await confirmation.getAttribute('data-page-action-confirmation');
    expect(confirmationId).toBeTruthy();
    await chat.locator('.page-task-progress-change-task').click();
    await waitForChatState(chat, 'stopped');
    await expect(chat.locator('#act-correction-context')).toBeVisible();
    await expect(chat.locator('#user-input')).toHaveValue(OLD_INSTRUCTION);
    await expect(confirmation).toHaveAttribute('data-decision', 'cancelled');
    await expect(confirmation.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
    await expect(chat.locator('.page-task-progress-controls').last()).toBeHidden();
    await expect(chat.locator('.page-task-progress-stop').last()).toBeDisabled();
    await waitForRunInactive(chat, oldRunId);
    await chat.locator('#user-input').fill(CORRECTED_INSTRUCTION);
    expect(provider.requests).toHaveLength(1);
    await chat.locator('[data-cancel-act-correction]').click();
    await expect(chat.locator('#act-correction-context')).toHaveCount(0);
    await expect(chat.locator('#user-input')).toHaveValue('');
    await waitForChatState(chat, 'stopped');
    await waitForRunInactive(chat, oldRunId);
    await expect.poll(() => readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);
    const staleDecision = await sendRuntime(chat, {
      action: 'pageActionDecision',
      runId: oldRunId,
      confirmationId,
      ownerToken,
      sourceTabId,
      approved: true,
      approveAll: false,
    });
    expect(staleDecision, JSON.stringify(staleDecision)).toMatchObject({
      success: false,
      expired: true,
    });
    expect(provider.requests).toHaveLength(1);
    expect(await readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);
  }));
test('progress-card Stop leaves the fixture untouched and ignores the late reply', () =>
  withFixtureChat(async ({ target, chat, runIds }) => {
    const oldRunId = await startHeldRequest(chat, runIds);
    const stopButton = chat.locator('.page-task-progress-stop').last();
    await expect(stopButton).toBeVisible();
    await expect(chat.locator('.page-task-progress-change-task').last()).toBeVisible();
    await stopButton.click();
    await waitForChatState(chat, 'stopped');
    await waitForRunInactive(chat, oldRunId);
    await expect(chat.locator('.page-task-progress-controls').last()).toBeHidden();
    await expect(stopButton).toBeDisabled();
    provider.releaseHeld();
    await chat.waitForTimeout(500);
    expect(await readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);
    expect(provider.requests).toHaveLength(1);
    await expect(chat.locator('.message.llm-message[data-run-id]')).toHaveCount(1);
    await waitForChatState(chat, 'stopped');
    await expect(chat.locator('#act-correction-context')).toHaveCount(0);
  }));
test('a disconnected provider on corrected submission fails visibly and explicit Retry completes once', () =>
  withFixtureChat(async ({ target, targetUrl, chat, runIds }) => {
    const contextPage = await openPage(shared.context, fixtureUrl(fixtureServer, 'article.html'));
    await contextPage.bringToFront();
    await chat.locator('#add-page-button').click();
    await expect(chat.locator('.loaded-content-container').first()).toBeVisible({ timeout: 20000 });
    await contextPage.close();
    await target.bringToFront();
    await chat.bringToFront();
    const oldRunId = await startHeldRequest(chat, runIds);
    const changeTaskButton = chat.locator('.page-task-progress-change-task').last();
    await expect(changeTaskButton).toBeVisible();
    await changeTaskButton.click();
    await waitForChatState(chat, 'stopped');
    await expect(chat.locator('#act-correction-context')).toBeVisible();
    await waitForRunInactive(chat, oldRunId);
    await chat.locator('#user-input').fill(CORRECTED_INSTRUCTION);
    provider.setMode('disconnect');
    const beforeSubmission = provider.requests.length;
    await chat.locator('#send-button').click();
    await waitForChatState(chat, 'error', 45_000);
    const failedRunId = await waitForNewRunId(chat, oldRunId);
    runIds.push(failedRunId);
    const failedAttempts = provider.requests.slice(beforeSubmission);
    expect(failedAttempts.length).toBeGreaterThanOrEqual(2);
    expect(failedAttempts.length).toBeLessThanOrEqual(3);
    for (const attempt of failedAttempts) {
      expect(attempt.rowName).toBe('cedar');
      expect(attempt.instructionHead).toContain('archive the Cedar row only');
      expect(attempt.hasPageGetStateCall).toBe(true);
      expect(attempt.snapshotId).toBeTruthy();
      expect(attempt.snapshotUrl).toBe(targetUrl);
      expect(attempt.snapshotId).not.toBe(provider.requests[0].snapshotId);
    }
    await expect
      .poll(() => chat.locator('.message.llm-message .llm-content-area').last().innerText())
      .toContain('Error');
    expect(await readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);
    const recovery = chat.locator('[data-recovery-row]').last();
    await expect(recovery).toBeVisible();
    await expect(recovery.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    await expect(
      recovery.getByRole('button', { name: 'Re-inspect first', exact: true })
    ).toHaveCount(0);
    await waitForRunInactive(chat, failedRunId);
    const countAfterError = provider.requests.length;
    await chat.waitForTimeout(600);
    expect(provider.requests).toHaveLength(countAfterError);
    await expect(chat.locator('.message.llm-message[data-run-id]')).toHaveCount(2);
    provider.setMode('normal');
    await recovery.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect
      .poll(() => provider.requests.length, { timeout: 30000 })
      .toBeGreaterThan(countAfterError);
    const retryRequest = provider.requests.slice(countAfterError)[0];
    expect(retryRequest.rowName).toBe('cedar');
    expect(retryRequest.instructionHead).toContain('archive the Cedar row only');
    expect(retryRequest.hasPageGetStateCall).toBe(true);
    expect(retryRequest.snapshotId).toBeTruthy();
    const retryRunId = await waitForNewRunId(chat, failedRunId);
    runIds.push(retryRunId);
    await approveLatestConfirmation(chat, 'Archive');
    await expectRunComplete(chat);
    await expect.poll(() => readFixtureState(target)).toEqual(CEDAR_ARCHIVED_FIXTURE);
  }));
test('a pending correction clears on Act-off and Clear, and ordinary chat still sends', () =>
  withFixtureChat(async ({ target, chat, runIds }) => {
    const oldRunId = await startHeldRequest(chat, runIds);
    await chat.locator('.page-task-progress-change-task').last().click();
    await expect(chat.locator('#act-correction-context')).toBeVisible();
    await expect(chat.locator('#user-input')).toHaveValue(OLD_INSTRUCTION);
    await waitForRunInactive(chat, oldRunId);
    const plainText = 'A plain follow-up after changing my mind.';
    await chat.locator('#user-input').fill(plainText);
    await chat.locator('#quick-actions-more').click();
    const toggle = chat.locator('#page-actions-toggle');
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(chat.locator('#act-correction-context')).toHaveCount(0);
    await expect(chat.locator('#user-input')).toHaveValue(plainText);
    expect(provider.requests).toHaveLength(1);
    provider.setMode('normal');
    await chat.locator('#send-button').click();
    await expect.poll(() => provider.requests.length).toBe(2);
    await expectRunComplete(chat);
    expect(provider.requests[1].rowName).toBeNull();
    expect(provider.requests[1].hasPageGetStateCall).toBe(false);
    expect(await readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);
    await chat.locator('#quick-actions-more').click();
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    provider.setMode('held');
    const requestCountBefore = provider.requests.length;
    await chat.locator('#user-input').fill(OLD_INSTRUCTION);
    await chat.locator('#send-button').click();
    await expect.poll(() => provider.requests.length).toBe(requestCountBefore + 1);
    const secondRunId = await waitForLatestRunId(chat);
    runIds.push(secondRunId);
    await clickChangeTask(chat, secondRunId);
    await chat.locator('#clear-button').click();
    await expect(chat.locator('#act-correction-context')).toHaveCount(0);
    await expect(chat.locator('#user-input')).toHaveValue('');
    expect(provider.requests).toHaveLength(requestCountBefore + 1);
    expect(await readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);
  }));
test('a rejected corrected entry keeps the composer retryable without duplicate user turns', () =>
  withFixtureChat(async ({ target, targetUrl, chat, runIds }) => {
    const fixturePageUrl = `${targetUrl}?case=duplicate-row-buttons`;
    const oldRunId = await startHeldRequest(chat, runIds);
    await clickChangeTask(chat, oldRunId);
    await waitForChatState(chat, 'stopped');
    await chat.locator('#user-input').fill(CORRECTED_INSTRUCTION);
    await target.goto(fixturePageUrl.replace('127.0.0.1', 'localhost'));
    await chat.locator('#send-button').click();
    await waitForChatState(chat, 'error', 15_000);
    await expect(chat.locator('.system-message').last()).toContainText('different site');
    expect(provider.requests).toHaveLength(1);
    await expect(chat.locator('.user-message')).toHaveCount(1);
    await expect(chat.locator('#act-correction-context')).toBeVisible();
    await expect(chat.locator('#user-input')).toHaveValue(CORRECTED_INSTRUCTION);
    await target.goto(fixturePageUrl);
    provider.setMode('normal');
    await chat.locator('#send-button').click();
    await expect.poll(() => provider.requests.length).toBe(2);
    const successorRunId = await waitForNewRunId(chat, oldRunId);
    runIds.push(successorRunId);
    await approveLatestConfirmation(chat);
    await expectRunComplete(chat);
    await expect.poll(() => readFixtureState(target)).toEqual(CEDAR_ARCHIVED_FIXTURE);
    await expect(chat.locator('.user-message')).toHaveCount(2);
  }));
