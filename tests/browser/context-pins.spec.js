const { expect, test } = require('@playwright/test');
const {
  fixtureUrl,
  lastUserText,
  openPage,
  seedBrowserProfile,
  setupSharedBrowserSuite,
  startScriptedProvider,
} = require('./browserTestSupport.js');
let providerServer;
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-context-pins-', {
  beforeEach: async () => {
    providerServer = await startScriptedProvider();
    await seedProfile(providerServer.endpoint);
  },
});
test.afterEach(async () => {
  await providerServer?.close();
  providerServer = null;
});
const seedProfile = (endpoint) =>
  seedBrowserProfile(shared.harness, endpoint, {
    profileId: 'context-pins-fixture',
    name: 'Context pins fixture',
  });
const lastChatPrompt = () => lastUserText(providerServer.state.chatRequests.at(-1));
test('a pinned source survives detaching the page and rides along with the next request', async () => {
  test.setTimeout(120_000);
  const target = await openPage(shared.context, fixtureUrl(fixtureServer, 'article.html'));
  const chat = await shared.openChat();
  await target.bringToFront();
  await chat.locator('#add-page-button').click();
  await expect(chat.locator('.loaded-content-container')).toBeVisible({ timeout: 20_000 });
  await expect(chat.locator('#page-context-strip')).toBeVisible();
  const pinAction = chat.locator('#quick-actions-row button').filter({ hasText: 'Pin context' });
  await expect(pinAction).toBeVisible();
  await pinAction.click();
  const pinnedStrip = chat.locator('#pinned-context-strip');
  await expect(pinnedStrip).toBeVisible();
  await expect(pinnedStrip).toContainText('The Future of Renewable Energy Storage');
  await expect(pinnedStrip.locator('.pinned-context-chip')).toHaveCount(1);
  await chat.bringToFront();
  await chat.locator('#page-context-remove-button').click();
  await expect(chat.locator('#page-context-strip')).toBeHidden();
  await expect(pinnedStrip).toBeVisible();
  await chat.locator('#user-input').fill('What does the pinned source say about storage?');
  await chat.locator('#send-button').click();
  await expect(chat.locator('.llm-message').last()).toContainText('Fixture reply.', {
    timeout: 20_000,
  });
  const timingLine = chat.locator('.llm-message').last().locator('.run-timing-summary');
  await expect(timingLine).toBeVisible();
  await expect(timingLine).toContainText('total');
  await expect(timingLine).toContainText('model call');
  expect(providerServer.state.chatRequests).toHaveLength(1);
  const prompt = lastChatPrompt();
  expect(prompt).toContain('What does the pinned source say about storage?');
  for (const expected of ['--- Page content ---', 'linchpin']) expect(prompt).toContain(expected);
  const citation = chat.locator('.user-message').last().locator('details.user-context-sources');
  await expect(citation).toBeVisible();
  await expect(citation.locator('summary')).toContainText('Context sent: 1 source');
  await expect(citation.locator('li')).toContainText('The Future of Renewable Energy Storage');
  await expect(citation.locator('li')).toContainText('(pinned)');
  await pinnedStrip.locator('.pinned-context-unpin').click();
  await expect(pinnedStrip).toBeHidden();
  await expect(chat.locator('#send-button')).toBeEnabled({ timeout: 20_000 });
  await chat.locator('#user-input').fill('Anything else?');
  await chat.locator('#send-button').click();
  await expect.poll(() => providerServer.state.chatRequests.length).toBe(2);
  expect(lastChatPrompt()).toBe('Anything else?');
  await chat.reload();
  await chat.waitForSelector('#user-input', { timeout: 20_000 });
  await expect(chat.locator('#pinned-context-strip')).toHaveCount(0);
});
