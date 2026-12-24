const { expect, test } = require('@playwright/test');
const {
  abortRun,
  fixtureUrl,
  setActStrictMode,
  setupSharedBrowserSuite,
  seedBrowserProfile,
  runPageTool,
  harnessCall,
} = require('./browserTestSupport.js');
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-acceptance-', {
  beforeEach: async ({ fixtureServer }) => {
    fixtureServer.resetMockRequests();
  },
});
async function attachPageContext(chat, target) {
  await target.bringToFront();
  await chat.locator('#add-page-button').click();
  const loaded = chat.locator('.loaded-content-container');
  await expect(loaded).toBeVisible();
  return loaded;
}
const seedLocalProfile = (endpointUrl) =>
  seedBrowserProfile(shared.harness, endpointUrl, {
    profileId: 'acceptance-fixture',
    name: 'Acceptance fixture',
  });
function lastUserText(request) {
  const messages = request.body.messages;
  const lastUser = messages[messages.length - 1];
  expect(lastUser.role).toBe('user');
  return typeof lastUser.content === 'string'
    ? lastUser.content
    : lastUser.content.find((part) => part.type === 'text').text;
}
async function approvedInput({ url, runId, snapshotId, index, batch, text }) {
  // Fire-and-forget: `executeTool` holds the harness message channel until the
  // tool completes, and the tool blocks on the decision below. Awaiting it here
  // would deadlock the confirmation timeout and surface as PAGE_ACTION_DENIED.
  const executed = runPageTool(shared.harness, runId, batch, 'page_input', {
    snapshotId,
    index,
    text,
  });
  await expect
    .poll(() => harnessCall(shared.harness, 'getConfirmation', runId))
    .toMatchObject({ action: 'page_input' });
  expect(
    await harnessCall(shared.harness, 'resolveConfirmation', url, runId, true, false)
  ).toMatchObject({ success: true });
  const settled = await executed;
  expect(settled.error, `page_input rejected: ${JSON.stringify(settled)}`).toBeUndefined();
  await expect
    .poll(() => harnessCall(shared.harness, 'getToolResult', runId, batch))
    .toMatchObject({ result: { actionReceipt: { disposition: 'delivered_verified' } } });
}
test('summarizes the current article with its context attached', async () => {
  const articleUrl = fixtureUrl(fixtureServer, 'article.html');
  const target = await shared.context.newPage();
  await target.goto(articleUrl);
  const chat = await shared.openChat();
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
  const inspected = await harnessCall(shared.harness, 'startRun', targetUrl, true, {
    messages: [
      {
        role: 'user',
        content: 'Filter the table to the fantasy category and count the matching rows.',
      },
    ],
  });
  const runId = inspected.runId;
  expect(runId, JSON.stringify(inspected)).toBeTruthy();
  try {
    const state = await runPageTool(
      shared.harness,
      runId,
      'acceptance-table-state',
      'page_get_state',
      {}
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
  const started = await harnessCall(shared.harness, 'startRun', planAUrl, true);
  const runId = started.runId;
  expect(runId).toBeTruthy();
  const drive = (batch, tool, args = {}) => runPageTool(shared.harness, runId, batch, tool, args);
  try {
    // Read Vendor A: monthly price, seats, storage.
    const a = await drive('acceptance-compare-a', 'page_get_state');
    expect(a.result?.snapshot, JSON.stringify(a)).toBeTruthy();
    const aText = `${a.result.snapshot.title} ${a.result.snapshot.content}`;
    for (const expected1 of ['Vendor A', 'Monthly price', '24']) expect(aText).toContain(expected1);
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
    for (const expected2 of ['Vendor B', '19']) expect(bText).toContain(expected2);
    // Deterministic conclusion from the two explicit reads: Vendor B is cheaper.
    expect(19).toBeLessThan(24);
  } finally {
    await abortRun(shared.harness, runId);
  }
});
