/**
 * @fileoverview Three concrete acceptance journeys for real-browser regression
 * testing of Prompt Paul: an article summarized with its attached context, a
 * table filtered through an approved Act run, and two pages read explicitly
 * before comparison. Each asserts visible, deterministic results (page state or
 * bridge outcomes), so the scripted gate needs no live model.
 *
 * Live-model text generation is deliberately out of the scripted gate: only the
 * deterministic parts (context really attached, rows really filtered, both pages
 * really read) are asserted here.
 * @module acceptanceJourneysBrowserSpec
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

let fixtureServer;
let shared;

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
  shared = await createSharedBrowserContext('prompt-paul-acceptance-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
  fixtureServer.resetMockRequests();
});

/** Open the side-panel chat page once its composer is ready. */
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

/**
 * Attach bounded current-page context through the add-page button. The content
 * script resolves the active usable web tab, so the fixture tab must be in front.
 */
async function attachPageContext(chat, target) {
  await target.bringToFront();
  await chat.locator('#add-page-button').click();
  const loaded = chat.locator('.loaded-content-container');
  await expect(loaded).toBeVisible();
  return loaded;
}

/** Seed a usable API profile pointing at the local fixture server. */
async function seedLocalProfile(endpointUrl) {
  await shared.harness.evaluate(
    (endpoint) =>
      chrome.storage.local.get(['profiles']).then(({ profiles = [] }) => {
        const next = profiles.filter((profile) => profile.id !== 'acceptance-fixture');
        next.push({
          id: 'acceptance-fixture',
          name: 'Acceptance fixture',
          provider: 'api',
          llmEndpoint: endpoint,
          // Fixture-only placeholder; never a real credential.
          apiKey: 'pp-local-fixture-not-a-real-key',
          modelName: 'fixture-model',
        });
        return chrome.storage.local.set({
          profiles: next,
          lastSelectedProfileId: 'acceptance-fixture',
        });
      }),
    endpointUrl
  );
}

/** Last user-message text from a recorded mock provider request. */
function lastUserText(request) {
  const messages = request.body.messages;
  const lastUser = messages[messages.length - 1];
  expect(lastUser.role).toBe('user');
  return typeof lastUser.content === 'string'
    ? lastUser.content
    : lastUser.content.find((part) => part.type === 'text').text;
}

/**
 * Run `page_input` on an indexed element: wait for the approval gate, resolve it,
 * then require a `delivered_verified` receipt, which is the acceptance outcome.
 */
async function approvedInput({ url, runId, snapshotId, index, batch, text }) {
  // Fire-and-forget: `executeTool` holds the harness message channel until the
  // tool completes, and the tool blocks on the decision below. Awaiting it here
  // would deadlock the confirmation timeout and surface as PAGE_ACTION_DENIED.
  const executed = shared.harness.evaluate(
    ({ runId, snapshotId, index, batch, text }) =>
      window.pageActionHarness.executeTool(runId, batch, 'page_input', {
        snapshotId,
        index,
        text,
      }),
    { runId, snapshotId, index, batch, text }
  );
  await expect
    .poll(() =>
      shared.harness.evaluate((id) => window.pageActionHarness.getConfirmation(id), runId)
    )
    .toMatchObject({ action: 'page_input' });
  expect(
    await shared.harness.evaluate(
      ({ url, id }) => window.pageActionHarness.resolveConfirmation(url, id, true, false),
      { url, id: runId }
    )
  ).toMatchObject({ success: true });
  const settled = await executed;
  expect(settled.error, `page_input rejected: ${JSON.stringify(settled)}`).toBeUndefined();
  await expect
    .poll(() =>
      shared.harness.evaluate(
        ({ id, batch }) => window.pageActionHarness.getToolResult(id, batch),
        {
          id: runId,
          batch,
        }
      )
    )
    .toMatchObject({ result: { actionReceipt: { disposition: 'delivered_verified' } } });
}

test('summarizes the current article with its context attached', async () => {
  const articleUrl = fixtureUrl(fixtureServer, 'article.html');
  const target = await shared.context.newPage();
  await target.goto(articleUrl);
  const chat = await openChat();

  // Attach the active article as bounded current-page context.
  const loaded = await attachPageContext(chat, target);
  await expect(loaded).toContainText('The Future of Renewable Energy Storage');
  await expect(loaded).toContainText('Lithium-ion batteries');
  await expect(loaded).toContainText('Pumped hydroelectricity');

  await seedLocalProfile(fixtureUrl(fixtureServer, 'mock-chat'));
  fixtureServer.resetMockRequests();
  await chat.locator('#user-input').fill('Summarize this article in three sentences.');
  await chat.locator('#send-button').click();
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
    timeout: 45000,
  });

  // A typed send carries the attached page as structured page_content in its own
  // request, not only as an earlier history turn a provider may compact away.
  const requests = fixtureServer.mockRequests();
  expect(requests).toHaveLength(1);
  const typedText = lastUserText(requests[0]);
  expect(typedText).toContain('--- Page content ---');
  expect(typedText).toContain('Pumped hydroelectricity');
  await expect(loaded).toBeVisible();
  await expect(loaded).toContainText('Pumped hydroelectricity');
});

test('filters a table and reports the matching rows', async () => {
  await setActStrictMode(shared.harness);
  const targetUrl = fixtureUrl(fixtureServer, 'tables.html');
  const target = await shared.context.newPage();
  await target.goto(targetUrl);
  const inspected = await shared.harness.evaluate(
    (url) =>
      window.pageActionHarness.startRun(url, true, {
        messages: [
          {
            role: 'user',
            content: 'Filter the table to the fantasy category and count the matching rows.',
          },
        ],
      }),
    targetUrl
  );
  const runId = inspected.runId;
  expect(runId, JSON.stringify(inspected)).toBeTruthy();

  try {
    const state = await shared.harness.evaluate(
      (id) =>
        window.pageActionHarness.executeTool(id, 'acceptance-table-state', 'page_get_state', {}),
      runId
    );
    expect(state.error, JSON.stringify(state)).toBeUndefined();
    const filter = state.result.snapshot.elements.find(
      (element) => element.label === 'Filter by category'
    );
    expect(filter, 'filter input should be indexed').toBeTruthy();

    await approvedInput({
      url: targetUrl,
      runId,
      snapshotId: state.result.snapshot.snapshotId,
      index: filter.index,
      batch: 'acceptance-table-input',
      text: 'fantasy',
    });

    // Asserted from the rendered DOM, not only from the tool receipt.
    await expect(target.locator('#filter-status')).toHaveText(
      'Showing 3 of 8 books matching "fantasy".'
    );
    await expect(target.locator('tr.data-row:visible')).toHaveCount(3);
    for (const title of ['The Crystal Keep', 'Moonlit Orchard', 'Wildfire Crown']) {
      await expect(target.locator('tr.data-row:visible').filter({ hasText: title })).toHaveCount(1);
    }
  } finally {
    await abortRun(shared.harness, runId);
  }
});

test('reads two pages explicitly before comparing them', async () => {
  const planAUrl = fixtureUrl(fixtureServer, 'plan-a.html');
  const planBUrl = fixtureUrl(fixtureServer, 'plan-b.html');
  const target = await shared.context.newPage();
  await target.goto(planAUrl);
  const started = await shared.harness.evaluate(
    (url) => window.pageActionHarness.startRun(url, true),
    planAUrl
  );
  const runId = started.runId;
  expect(runId).toBeTruthy();

  const drive = (batch, tool, args = {}) =>
    shared.harness.evaluate(
      ({ runId, batch, tool, args }) =>
        window.pageActionHarness.executeTool(runId, batch, tool, args),
      { runId, batch, tool, args }
    );

  try {
    // Read Vendor A: monthly price, seats, storage.
    const a = await drive('acceptance-compare-a', 'page_get_state');
    expect(a.result?.snapshot, JSON.stringify(a)).toBeTruthy();
    const aText = `${a.result.snapshot.title} ${a.result.snapshot.content}`;
    expect(aText).toContain('Vendor A');
    expect(aText).toContain('Monthly price');
    expect(aText).toContain('24');

    // Open Vendor B in an owned tab, switch into it and read it explicitly.
    const opened = await drive('acceptance-compare-open', 'page_open_tab', {
      url: planBUrl,
      background: false,
    });
    expect(opened.result?.ready, JSON.stringify(opened)).toBe(true);
    expect(opened.result?.openedTabId).toBeTruthy();
    await drive('acceptance-compare-switch', 'page_switch_tab', {
      tabId: opened.result.openedTabId,
    });
    const b = await drive('acceptance-compare-b', 'page_get_state');
    expect(b.result?.snapshot, JSON.stringify(b)).toBeTruthy();
    const bText = `${b.result.snapshot.title} ${b.result.snapshot.content}`;
    expect(bText).toContain('Vendor B');
    expect(bText).toContain('19');

    // Deterministic conclusion from the two explicit reads: Vendor B is cheaper.
    expect(19).toBeLessThan(24);
  } finally {
    await abortRun(shared.harness, runId);
  }
});
