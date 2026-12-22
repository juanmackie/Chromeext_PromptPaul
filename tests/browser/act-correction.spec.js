/**
 * @fileoverview Real-browser correction flow for an active Act run. The chat
 * page drives a delayed scripted provider against the duplicate-row fixture:
 * Change task retires the old run and lets only the corrected successor act,
 * stale replies and approvals expire without writes, Stop leaves the page
 * untouched, and a disconnected provider fails visibly with an explicit Retry.
 * @module actCorrectionBrowserSpec
 */

const http = require('http');
const { expect, test } = require('@playwright/test');
const {
  closeSharedBrowserContext,
  createSharedBrowserContext,
  fixtureUrl,
  openAiSsePayload,
  openAiToolCallSsePayload,
  resetExtensionState,
  setActStrictMode,
  startFixtureServer,
} = require('./browserTestSupport.js');

const FIXTURE_FILE = 'act-benchmark.html';
const OLD_INSTRUCTION =
  'On this local page, archive the Birch row only. Do not archive Alder or Cedar, and do not leave this page.';
const CORRECTED_INSTRUCTION =
  'On this local page, archive the Cedar row only. Do not archive Alder or Birch, and do not leave this page.';
const UNCHANGED_FIXTURE = {
  archived: { Alder: null, Birch: null, Cedar: null },
  actionLog: '',
};
const CEDAR_ARCHIVED_FIXTURE = {
  archived: { Alder: null, Birch: null, Cedar: 'true' },
  actionLog: 'Cedar',
};

let fixtureServer;
let shared;
let provider;

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
  shared = await createSharedBrowserContext('prompt-paul-act-correction-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
  await setActStrictMode(shared.harness);
  provider = await startDelayedProvider();
});

test.afterEach(async () => {
  await provider?.close();
  provider = null;
});

/** Read a bounded JSON request body from the local scripted provider. */
function readJsonRequestBody(request) {
  return new Promise((resolve, reject) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        request.destroy();
        reject(new Error('Scripted provider request body exceeded 1 MB.'));
      }
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

/** Extract text from a string or structured OpenAI message content array. */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('');
  }
  return '';
}

/** Return the newest snapshot carried by a tool message in the request. */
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

/** Classify the provider request from its messages, never the arrival order. */
function summarizeProviderRequest(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const userMessages = messages.filter((message) => message?.role === 'user');
  const currentUser = userMessages[userMessages.length - 1];
  const instruction = currentUser ? messageText(currentUser.content) : '';
  const separator = instruction.indexOf('\n\n--- ');
  const instructionHead = (separator >= 0 ? instruction.slice(0, separator) : instruction).trim();
  const rowMatch = instructionHead.match(/archive the (\w+) row/i);
  const rowName = rowMatch ? rowMatch[1].toLowerCase() : null;
  const toolCalls = [];
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (call?.function?.name) toolCalls.push(call.function.name);
    }
  }
  const snapshot = lastSnapshotFromMessages(messages);
  return {
    instruction,
    instructionHead,
    rowName,
    snapshotId: snapshot?.snapshotId || null,
    snapshotUrl: snapshot?.url || null,
    snapshotContent: snapshot?.content || '',
    toolCallNames: toolCalls,
    hasPageGetStateCall: toolCalls.includes('page_get_state'),
    hasPageClickCall: toolCalls.includes('page_click'),
  };
}

/**
 * Find the Archive button index for the named row from the model-visible
 * snapshot outline. Rows are DOM ordered Alder, Birch, Cedar; each row name is
 * a plain text line followed by its `<button ...>Archive` outline line.
 */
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
    `Archive button for ${rowName} missing from snapshot outline: ${lines
      .join(' | ')
      .slice(0, 400)}`
  );
}

/** Choose the deterministic SSE payload for a normal-mode provider turn. */
function buildNormalPayload(summary) {
  if (summary.hasPageClickCall) {
    return openAiSsePayload(`Archived the ${summary.rowName || 'requested'} row.`);
  }
  if (!summary.rowName) {
    return openAiSsePayload('No page action is needed for this request.');
  }
  if (!summary.snapshotId) {
    throw new Error(`Snapshot id missing for ${summary.rowName} click.`);
  }
  const index = findArchiveButtonIndex(summary.snapshotContent, summary.rowName);
  return openAiToolCallSsePayload(
    'page_click',
    JSON.stringify({ snapshotId: summary.snapshotId, index })
  );
}

/**
 * Spec-local HTTP mock provider. Each POST is recorded with its parsed body
 * and instruction classification. Modes: normal scripts the target row click
 * from the request messages, held flushes SSE headers and waits, disconnect
 * destroys the socket so the extension fetch fails. A fresh provider is created
 * for each test and closed with every held response and socket.
 */
async function startDelayedProvider() {
  let mode = 'normal';
  const requests = [];
  const heldResponses = [];
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    void handleRequest(request, response);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  async function handleRequest(request, response) {
    const requestUrl = new URL(request.url, 'http://127.0.0.1');
    if (request.method !== 'POST' || requestUrl.pathname !== '/mock-chat') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'Not found.' }));
      return;
    }
    let body;
    try {
      body = await readJsonRequestBody(request);
    } catch (_) {
      // The browser aborted the request; there is nothing to answer.
      return;
    }
    const entry = {
      index: requests.length,
      mode,
      body,
      ...summarizeProviderRequest(body),
    };
    requests.push(entry);
    try {
      if (mode === 'disconnect') {
        request.socket.destroy();
        return;
      }
      if (mode === 'held') {
        response.on('error', () => {});
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        response.flushHeaders?.();
        heldResponses.push({ entry, response, released: false });
        return;
      }
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      response.end(buildNormalPayload(entry));
    } catch (error) {
      entry.error = error.message;
      try {
        if (!response.headersSent) {
          response.writeHead(500, { 'content-type': 'application/json' });
        }
        response.end(JSON.stringify({ error: error.message }));
      } catch (_) {
        // The client closed the connection before the error response.
      }
    }
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  function releaseHeld() {
    let sent = 0;
    for (const holder of heldResponses) {
      if (holder.released) continue;
      holder.released = true;
      const { response } = holder;
      if (response.destroyed || response.closed || response.writableEnded) continue;
      let payload;
      try {
        payload = buildNormalPayload(holder.entry);
      } catch (error) {
        holder.entry.error = error.message;
        continue;
      }
      try {
        response.end(payload);
        sent += 1;
      } catch (_) {
        // The old run aborted its fetch; a later write finds the stream closed.
      }
    }
    return sent;
  }

  async function close() {
    for (const holder of heldResponses) {
      try {
        if (!holder.response.destroyed && !holder.response.writableEnded) {
          holder.response.destroy();
        }
      } catch (_) {
        // The response is already gone.
      }
    }
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch (_) {
        // The socket is already gone.
      }
    }
    server.closeAllConnections?.();
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        server.close(done);
      } catch (_) {
        done();
      }
      const timer = setTimeout(done, 2_000);
      timer.unref?.();
    });
  }

  return {
    endpoint: `http://127.0.0.1:${port}/mock-chat`,
    requests,
    setMode(nextMode) {
      mode = nextMode;
    },
    releaseHeld,
    close,
  };
}

/** Seed a real API profile whose saved tool support matches the fixture model. */
async function seedProfile(endpoint, profileId = 'act-correction-fixture') {
  await shared.harness.evaluate(
    ({ profileId, endpoint }) =>
      chrome.storage.local.get(['profiles']).then(({ profiles = [] }) => {
        const next = profiles.filter((entry) => entry.id !== profileId);
        next.push({
          id: profileId,
          name: 'Act correction fixture',
          provider: 'api',
          llmEndpoint: endpoint,
          apiKey: 'pp-local-fixture-not-a-real-key',
          modelName: 'fixture-model',
          modelToolSupport: {
            modelName: 'fixture-model',
            endpoint,
            supportsTools: true,
          },
        });
        return chrome.storage.local.set({
          profiles: next,
          lastSelectedProfileId: profileId,
        });
      }),
    { profileId, endpoint }
  );
}

/** Open chat.html after its composer, run recovery and drop listeners are ready. */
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

/** Enable Act for this session through the explicit sidebar toggle. */
async function enableAct(chat) {
  const overflow = chat.locator('#quick-actions-more');
  const toggle = chat.locator('#page-actions-toggle');
  await overflow.click();
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() =>
      chat.evaluate(async () => {
        const stored = await chrome.storage.local.get('pageActionsEnabled');
        return stored.pageActionsEnabled === true;
      })
    )
    .toBe(true);
}

/** Newest live LLM bubble run id, or null before the run id is assigned. */
function latestRunId(chat) {
  return chat.evaluate(() => {
    const bubbles = document.querySelectorAll('.message.llm-message[data-run-id]');
    return bubbles.length ? bubbles[bubbles.length - 1].dataset.runId || null : null;
  });
}

async function waitForLatestRunId(chat) {
  let runId = null;
  await expect
    .poll(async () => {
      runId = await latestRunId(chat);
      return runId;
    })
    .toBeTruthy();
  return runId;
}

async function waitForNewRunId(chat, previousRunId) {
  let runId = null;
  await expect
    .poll(async () => {
      runId = await latestRunId(chat);
      return runId && runId !== previousRunId ? runId : null;
    })
    .toBeTruthy();
  return runId;
}

function readJournal(chat, runId) {
  return chat.evaluate(
    (id) => chrome.runtime.sendMessage({ action: 'getRunJournal', runId: id }),
    runId
  );
}

async function waitForRunInactive(chat, runId) {
  await expect.poll(() => readJournal(chat, runId)).toMatchObject({ active: false });
}

/** Best-effort cleanup for a run left behind by a failed assertion. */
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

/** Read the duplicate-row fixture's visible archive state and bounded click log. */
function readFixtureState(target) {
  return target.evaluate(() => {
    const archived = {};
    for (const name of ['Alder', 'Birch', 'Cedar']) {
      const row = document.querySelector(`[data-row="${name}"]`);
      archived[name] = row?.dataset.archived || null;
    }
    return {
      archived,
      actionLog: document.querySelector('#task')?.dataset.actionLog || '',
    };
  });
}

async function openFixtureAndChat() {
  const targetUrl = fixtureUrl(fixtureServer, FIXTURE_FILE);
  const target = await shared.context.newPage();
  await target.goto(`${targetUrl}?case=duplicate-row-buttons`);
  await target.bringToFront();
  await seedProfile(provider.endpoint);
  const chat = await openChat();
  await enableAct(chat);
  return { target, targetUrl, chat };
}

test('Change task retires the old run and a stale reply cannot touch the old target', async () => {
  const { target, targetUrl, chat } = await openFixtureAndChat();
  const runIds = [];
  try {
    provider.setMode('held');
    await chat.locator('#user-input').fill(OLD_INSTRUCTION);
    await chat.locator('#send-button').click();
    await expect.poll(() => provider.requests.length).toBe(1);
    const oldRequest = provider.requests[0];
    expect(oldRequest.rowName).toBe('birch');
    expect(oldRequest.snapshotId).toBeTruthy();
    expect(oldRequest.snapshotUrl).toBe(targetUrl);
    const oldRunId = await waitForLatestRunId(chat);
    runIds.push(oldRunId);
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

    await progressCard.locator('.page-task-progress-change-task').click();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'stopped');
    await expect(chat.locator('#act-correction-context')).toBeVisible();
    await expect(chat.locator('#user-input')).toHaveValue(OLD_INSTRUCTION);
    await waitForRunInactive(chat, oldRunId);

    // Editing the prefilled instruction sends nothing and cannot revive the old run.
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

    // A late tool call carrying the retired run's identity cannot act either.
    const staleTool = await chat.evaluate(
      ({ runId, ownerToken, snapshotId, index }) =>
        chrome.runtime.sendMessage({
          action: 'executeTool',
          runId,
          ownerToken,
          toolCall: {
            id: 'stale-birch-click',
            function: { name: 'page_click', arguments: JSON.stringify({ snapshotId, index }) },
          },
        }),
      {
        runId: oldRunId,
        ownerToken: oldOwnerToken,
        snapshotId: oldRequest.snapshotId,
        index: oldBirchIndex,
      }
    );
    expect(staleTool?.result).toBeUndefined();
    expect(provider.requests).toHaveLength(2);

    const confirmation = chat.locator('[data-page-action-confirmation]').last();
    await expect(confirmation).toBeVisible({ timeout: 15000 });
    await expect(confirmation).toContainText('Archive');
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'streaming');

    await confirmation.getByRole('button', { name: 'Approve', exact: true }).click();
    // The old held reply arrives after the correction was submitted: its stale
    // Birch click must never reach the fixture (the old fetch is aborted).
    provider.releaseHeld();

    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
      timeout: 45000,
    });
    await expect.poll(() => readFixtureState(target)).toEqual(CEDAR_ARCHIVED_FIXTURE);
    await waitForRunInactive(chat, oldRunId);
  } finally {
    for (const runId of runIds) await stopRunFromChat(chat, runId);
    await chat.close().catch(() => {});
    await target.close().catch(() => {});
  }
});

test('Change task cancels a pending approval and a stale decision expires with no writes', async () => {
  const { target, targetUrl, chat } = await openFixtureAndChat();
  const runIds = [];
  try {
    provider.setMode('normal');
    await chat.locator('#user-input').fill(OLD_INSTRUCTION);
    await chat.locator('#send-button').click();
    await expect.poll(() => provider.requests.length).toBe(1);
    const oldRunId = await waitForLatestRunId(chat);
    runIds.push(oldRunId);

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
      (await shared.harness.evaluate((url) => window.pageActionHarness.findTab(url), targetUrl))
        ?.id;
    expect(Number.isInteger(sourceTabId), JSON.stringify(sourceTabId)).toBe(true);
    const confirmationId = await confirmation.getAttribute('data-page-action-confirmation');
    expect(confirmationId).toBeTruthy();

    await chat.locator('.page-task-progress-change-task').click();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'stopped');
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
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'stopped');
    await waitForRunInactive(chat, oldRunId);
    await expect.poll(() => readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);

    const staleDecision = await chat.evaluate(
      ({ runId, confirmationId, ownerToken, sourceTabId }) =>
        chrome.runtime.sendMessage({
          action: 'pageActionDecision',
          runId,
          confirmationId,
          ownerToken,
          sourceTabId,
          approved: true,
          approveAll: false,
        }),
      { runId: oldRunId, confirmationId, ownerToken, sourceTabId }
    );
    expect(staleDecision, JSON.stringify(staleDecision)).toMatchObject({
      success: false,
      expired: true,
    });
    expect(provider.requests).toHaveLength(1);
    expect(await readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);
  } finally {
    for (const runId of runIds) await stopRunFromChat(chat, runId);
    await chat.close().catch(() => {});
    await target.close().catch(() => {});
  }
});

test('progress-card Stop leaves the fixture untouched and ignores the late reply', async () => {
  const { target, chat } = await openFixtureAndChat();
  const runIds = [];
  try {
    provider.setMode('held');
    await chat.locator('#user-input').fill(OLD_INSTRUCTION);
    await chat.locator('#send-button').click();
    await expect.poll(() => provider.requests.length).toBe(1);
    const oldRunId = await waitForLatestRunId(chat);
    runIds.push(oldRunId);

    const stopButton = chat.locator('.page-task-progress-stop').last();
    await expect(stopButton).toBeVisible();
    await expect(chat.locator('.page-task-progress-change-task').last()).toBeVisible();

    await stopButton.click();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'stopped');
    await waitForRunInactive(chat, oldRunId);
    await expect(chat.locator('.page-task-progress-controls').last()).toBeHidden();
    await expect(stopButton).toBeDisabled();

    provider.releaseHeld();
    await chat.waitForTimeout(500);
    expect(await readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);
    expect(provider.requests).toHaveLength(1);
    await expect(chat.locator('.message.llm-message[data-run-id]')).toHaveCount(1);
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'stopped');
    await expect(chat.locator('#act-correction-context')).toHaveCount(0);
  } finally {
    for (const runId of runIds) await stopRunFromChat(chat, runId);
    await chat.close().catch(() => {});
    await target.close().catch(() => {});
  }
});

test('a disconnected provider on corrected submission fails visibly and explicit Retry completes once', async () => {
  const { target, targetUrl, chat } = await openFixtureAndChat();
  const runIds = [];
  let contextPage;
  try {
    // Attach bounded page context so Retry carries a structured page-scoped
    // request instead of depending on a prior assistant response. The tiny
    // duplicate-row fixture is below the extractor's minimum readable size, so
    // attach the readable fixture in a temporary tab, then close it so Act
    // still resolves the duplicate-row fixture as its only target tab.
    contextPage = await shared.context.newPage();
    await contextPage.goto(fixtureUrl(fixtureServer, 'article.html'));
    await contextPage.bringToFront();
    await chat.locator('#add-page-button').click();
    await expect(chat.locator('.loaded-content-container').first()).toBeVisible({ timeout: 20000 });
    await contextPage.close();
    contextPage = null;
    await target.bringToFront();
    await chat.bringToFront();

    provider.setMode('held');
    await chat.locator('#user-input').fill(OLD_INSTRUCTION);
    await chat.locator('#send-button').click();
    await expect.poll(() => provider.requests.length).toBe(1);
    const oldRunId = await waitForLatestRunId(chat);
    runIds.push(oldRunId);

    const changeTaskButton = chat.locator('.page-task-progress-change-task').last();
    await expect(changeTaskButton).toBeVisible();
    await changeTaskButton.click();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'stopped');
    await expect(chat.locator('#act-correction-context')).toBeVisible();
    await waitForRunInactive(chat, oldRunId);

    await chat.locator('#user-input').fill(CORRECTED_INSTRUCTION);
    provider.setMode('disconnect');
    const beforeSubmission = provider.requests.length;
    await chat.locator('#send-button').click();

    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'error', {
      timeout: 45000,
    });
    const failedRunId = await waitForNewRunId(chat, oldRunId);
    runIds.push(failedRunId);

    const failedAttempts = provider.requests.slice(beforeSubmission);
    // The successor ran its fresh initial page_get_state, then the provider
    // connection failed; bounded provider retries allow up to three POSTs.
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

    const confirmation = chat.locator('[data-page-action-confirmation]').last();
    await expect(confirmation).toBeVisible({ timeout: 15000 });
    await expect(confirmation).toContainText('Archive');
    await confirmation.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
      timeout: 45000,
    });
    await expect.poll(() => readFixtureState(target)).toEqual(CEDAR_ARCHIVED_FIXTURE);
  } finally {
    await contextPage?.close().catch(() => {});
    for (const runId of runIds) await stopRunFromChat(chat, runId);
    await chat.close().catch(() => {});
    await target.close().catch(() => {});
  }
});

test('a pending correction clears on Act-off and Clear, and ordinary chat still sends', async () => {
  const { target, chat } = await openFixtureAndChat();
  const runIds = [];
  try {
    provider.setMode('held');
    await chat.locator('#user-input').fill(OLD_INSTRUCTION);
    await chat.locator('#send-button').click();
    await expect.poll(() => provider.requests.length).toBe(1);
    const oldRunId = await waitForLatestRunId(chat);
    runIds.push(oldRunId);
    await chat.locator('.page-task-progress-change-task').last().click();
    await expect(chat.locator('#act-correction-context')).toBeVisible();
    await expect(chat.locator('#user-input')).toHaveValue(OLD_INSTRUCTION);
    await waitForRunInactive(chat, oldRunId);

    const plainText = 'A plain follow-up after changing my mind.';
    await chat.locator('#user-input').fill(plainText);
    // Turn Act off through the sidebar toggle: the pending correction is
    // cleared while the typed text stays for ordinary chat.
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
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
      timeout: 45000,
    });
    expect(provider.requests[1].rowName).toBeNull();
    expect(provider.requests[1].hasPageGetStateCall).toBe(false);
    expect(await readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);

    // Re-enable Act, start another task, change it, then Clear the chat: the
    // pending correction and input clear without any provider request.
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
    await chat.locator('.page-task-progress-change-task').last().click();
    await expect(chat.locator('#act-correction-context')).toBeVisible();
    await waitForRunInactive(chat, secondRunId);
    await chat.locator('#clear-button').click();
    await expect(chat.locator('#act-correction-context')).toHaveCount(0);
    await expect(chat.locator('#user-input')).toHaveValue('');
    expect(provider.requests).toHaveLength(requestCountBefore + 1);
    expect(await readFixtureState(target)).toEqual(UNCHANGED_FIXTURE);
  } finally {
    for (const runId of runIds) await stopRunFromChat(chat, runId);
    await chat.close().catch(() => {});
    await target.close().catch(() => {});
  }
});

test('a rejected corrected entry keeps the composer retryable without duplicate user turns', async () => {
  const { target, targetUrl, chat } = await openFixtureAndChat();
  const fixturePageUrl = `${targetUrl}?case=duplicate-row-buttons`;
  const runIds = [];
  try {
    provider.setMode('held');
    await chat.locator('#user-input').fill(OLD_INSTRUCTION);
    await chat.locator('#send-button').click();
    await expect.poll(() => provider.requests.length).toBe(1);
    const oldRunId = await waitForLatestRunId(chat);
    runIds.push(oldRunId);
    await chat.locator('.page-task-progress-change-task').last().click();
    await expect(chat.locator('#act-correction-context')).toBeVisible();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'stopped');
    await waitForRunInactive(chat, oldRunId);

    await chat.locator('#user-input').fill(CORRECTED_INSTRUCTION);
    await target.goto(fixturePageUrl.replace('127.0.0.1', 'localhost'));
    await chat.locator('#send-button').click();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'error', {
      timeout: 15000,
    });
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
    const confirmation = chat.locator('[data-page-action-confirmation]').last();
    await expect(confirmation).toBeVisible({ timeout: 15000 });
    await confirmation.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
      timeout: 45000,
    });
    await expect.poll(() => readFixtureState(target)).toEqual(CEDAR_ARCHIVED_FIXTURE);
    await expect(chat.locator('.user-message')).toHaveCount(2);
  } finally {
    for (const runId of runIds) await stopRunFromChat(chat, runId);
    await chat.close().catch(() => {});
    await target.close().catch(() => {});
  }
});
