const { expect, test } = require('@playwright/test');
const {
  fixtureUrl,
  setupSharedBrowserSuite,
  seedBrowserProfile,
  startScriptedProvider,
} = require('./browserTestSupport.js');
let providerServer;
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-context-pins-', {
  beforeEach: async () => {
    providerServer = await startProviderServer();
    await seedProfile(providerServer.endpoint);
  },
});
test.afterEach(async () => {
  await providerServer?.close();
  providerServer = null;
});
const startProviderServer = () => startScriptedProvider();
const seedProfile = (endpoint) =>
  seedBrowserProfile(shared.harness, endpoint, {
    profileId: 'context-pins-fixture',
    name: 'Context pins fixture',
  });
async function attachPage(chat, target) {
  await target.bringToFront();
  await chat.locator('#add-page-button').click();
  await expect(chat.locator('.loaded-content-container')).toBeVisible({ timeout: 20000 });
  await expect(chat.locator('#page-context-strip')).toBeVisible();
}
function lastChatPrompt() {
  const request = providerServer.state.chatRequests.at(-1);
  const users = (request?.messages || []).filter((message) => message.role === 'user');
  const message = users.at(-1);
  if (!message) return '';
  return typeof message.content === 'string'
    ? message.content
    : (message.content || [])
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
}
test('a pinned source survives detaching the page and rides along with the next request', async () => {
  test.setTimeout(120_000);
  const target = await shared.context.newPage();
  await target.goto(fixtureUrl(fixtureServer, 'article.html'));
  const chat = await shared.openChat();
  await attachPage(chat, target);
  const pinAction = chat.locator('#quick-actions-row button').filter({ hasText: 'Pin context' });
  await expect(pinAction).toBeVisible();
  await pinAction.click();
  const pinnedStrip = chat.locator('#pinned-context-strip');
  await expect(pinnedStrip).toBeVisible();
  await expect(pinnedStrip).toContainText('The Future of Renewable Energy Storage');
  await expect(pinnedStrip.locator('.pinned-context-chip')).toHaveCount(1);
  // Detach the live page: the pin is what keeps the source available.
  await chat.bringToFront();
  await chat.locator('#page-context-remove-button').click();
  await expect(chat.locator('#page-context-strip')).toBeHidden();
  await expect(pinnedStrip).toBeVisible();
  await chat.locator('#user-input').fill('What does the pinned source say about storage?');
  await chat.locator('#send-button').click();
  await expect(chat.locator('.llm-message').last()).toContainText('Fixture reply.', {
    timeout: 20000,
  });
  // The terminal event carries the local timing summary: numbers only.
  const timingLine = chat.locator('.llm-message').last().locator('.run-timing-summary');
  await expect(timingLine).toBeVisible();
  await expect(timingLine).toContainText('total');
  await expect(timingLine).toContainText('model call');
  expect(providerServer.state.chatRequests).toHaveLength(1);
  const prompt = lastChatPrompt();
  expect(prompt).toContain('What does the pinned source say about storage?');
  for (const expected1 of ['--- Page content ---', 'linchpin']) expect(prompt).toContain(expected1);
  const citation = chat.locator('.user-message').last().locator('details.user-context-sources');
  await expect(citation).toBeVisible();
  await expect(citation.locator('summary')).toContainText('Context sent: 1 source');
  await expect(citation.locator('li')).toContainText('The Future of Renewable Energy Storage');
  await expect(citation.locator('li')).toContainText('(pinned)');
  // Unpin is explicit and removes the source from the next request.
  await pinnedStrip.locator('.pinned-context-unpin').click();
  await expect(pinnedStrip).toBeHidden();
  await expect(chat.locator('#send-button')).toBeEnabled({ timeout: 20000 });
  await chat.locator('#user-input').fill('Anything else?');
  await chat.locator('#send-button').click();
  await expect.poll(() => providerServer.state.chatRequests.length).toBe(2);
  expect(lastChatPrompt()).toBe('Anything else?');
  // Pins are session memory: a reload starts without them.
  await chat.reload();
  await chat.waitForSelector('#user-input', { timeout: 20000 });
  await expect(chat.locator('#pinned-context-strip')).toHaveCount(0);
});
