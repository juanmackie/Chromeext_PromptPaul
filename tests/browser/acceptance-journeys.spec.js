const { expect, test } = require('@playwright/test');
const {
  fixtureUrl,
  lastUserText,
  openPage,
  pageToolRunner,
  resolveConfirmation,
  runPageTool,
  seedBrowserProfile,
  sendChatMessage,
  setActStrictMode,
  setupSharedBrowserSuite,
  startAndInspect,
  waitForConfirmation,
  waitForToolResult,
} = require('./browserTestSupport.js');
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-acceptance-', {
  beforeEach: async ({ fixtureServer }) => fixtureServer.resetMockRequests(),
});
async function approvedInput({ url, runId, snapshotId, index, batch, text }) {
  // Fire-and-forget: awaiting holds the harness channel and deadlocks the pending decision.
  const executed = runPageTool(shared.harness, runId, batch, 'page_input', {
    snapshotId,
    index,
    text,
  });
  await waitForConfirmation(shared.harness, runId, { action: 'page_input' });
  expect(await resolveConfirmation(shared.harness, url, runId, true, false)).toMatchObject({
    success: true,
  });
  const settled = await executed;
  expect(settled.error, `page_input rejected: ${JSON.stringify(settled)}`).toBeUndefined();
  await waitForToolResult(shared.harness, runId, batch, {
    result: { actionReceipt: { disposition: 'delivered_verified' } },
  });
}
test('summarizes the current article with its context attached', async () => {
  const articleUrl = fixtureUrl(fixtureServer, 'article.html');
  const target = await openPage(shared.context, articleUrl);
  const chat = await shared.openChat();
  await target.bringToFront();
  await chat.locator('#add-page-button').click();
  const loaded = chat.locator('.loaded-content-container');
  await expect(loaded).toBeVisible();
  await expect(loaded).toContainText('The Future of Renewable Energy Storage');
  await expect(loaded).toContainText('Lithium-ion batteries');
  await expect(loaded).toContainText('Pumped hydroelectricity');
  await seedBrowserProfile(shared.harness, fixtureUrl(fixtureServer, 'mock-chat'), {
    profileId: 'acceptance-fixture',
    name: 'Acceptance fixture',
  });
  fixtureServer.resetMockRequests();
  await sendChatMessage(chat, 'Summarize this article in three sentences.', {
    state: 'complete',
    timeout: 45_000,
  });
  const requests = fixtureServer.mockRequests();
  expect(requests).toHaveLength(1);
  expect(requests[0].body.messages.at(-1).role).toBe('user');
  const typedText = lastUserText(requests[0]);
  expect(typedText).toContain('--- Page content ---');
  expect(typedText).toContain('Pumped hydroelectricity');
  await expect(loaded).toBeVisible();
  await expect(loaded).toContainText('Pumped hydroelectricity');
});
test('filters a table and reports the matching rows', async () => {
  await setActStrictMode(shared.harness);
  const targetUrl = fixtureUrl(fixtureServer, 'tables.html');
  const target = await openPage(shared.context, targetUrl);
  const inspected = await startAndInspect(shared.harness, targetUrl, 'acceptance-table', {
    multiTab: true,
    config: {
      messages: [
        {
          role: 'user',
          content: 'Filter the table to the fantasy category and count the matching rows.',
        },
      ],
    },
  });
  const runId = inspected.runId;
  const filter = inspected.snapshot.elements.find(
    (element) => element.label === 'Filter by category'
  );
  expect(filter, 'filter input should be indexed').toBeTruthy();
  await approvedInput({
    url: targetUrl,
    runId,
    snapshotId: inspected.snapshot.snapshotId,
    index: filter.index,
    batch: 'acceptance-table-input',
    text: 'fantasy',
  });
  await expect(target.locator('#filter-status')).toHaveText(
    'Showing 3 of 8 books matching "fantasy".'
  );
  await expect(target.locator('tr.data-row:visible')).toHaveCount(3);
  for (const title of ['The Crystal Keep', 'Moonlit Orchard', 'Wildfire Crown']) {
    await expect(target.locator('tr.data-row:visible').filter({ hasText: title })).toHaveCount(1);
  }
});
test('reads two pages explicitly before comparing them', async () => {
  const planAUrl = fixtureUrl(fixtureServer, 'plan-a.html');
  const planBUrl = fixtureUrl(fixtureServer, 'plan-b.html');
  await openPage(shared.context, planAUrl);
  const started = await startAndInspect(shared.harness, planAUrl, 'acceptance-compare', {
    multiTab: true,
  });
  const runId = started.runId;
  const runTool = pageToolRunner(shared.harness, runId);
  const aText = `${started.snapshot.title} ${started.snapshot.content}`;
  for (const expected of ['Vendor A', 'Monthly price', '24']) expect(aText).toContain(expected);
  const opened = await runTool('acceptance-compare-open', 'page_open_tab', {
    url: planBUrl,
    background: false,
  });
  expect(opened.result?.ready, JSON.stringify(opened)).toBe(true);
  expect(opened.result?.openedTabId).toBeTruthy();
  await runTool('acceptance-compare-switch', 'page_switch_tab', {
    tabId: opened.result.openedTabId,
  });
  const b = await runTool('acceptance-compare-b', 'page_get_state');
  expect(b.result?.snapshot, JSON.stringify(b)).toBeTruthy();
  const bText = `${b.result.snapshot.title} ${b.result.snapshot.content}`;
  for (const expected of ['Vendor B', '19']) expect(bText).toContain(expected);
  expect(19).toBeLessThan(24);
});
