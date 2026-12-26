const { expect, test } = require('@playwright/test');
const {
  dispatchDocumentDrop,
  fixtureUrl,
  openPage,
  scriptedProviderSuite,
  setupSharedBrowserSuite,
  waitForChatState,
} = require('./browserTestSupport.js');
const providerServer = scriptedProviderSuite({
  providerOptions: {
    reply: 'Fixture reply with the preserved context.',
    recordAuthorization: true,
  },
  profileId: 'setup-draft-fixture',
  name: 'Setup draft fixture',
  seed: false,
});
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-setup-draft-', {
  beforeEach: providerServer.beforeEach,
  afterEach: providerServer.afterEach,
});
const seedProfile = (
  profileId = 'setup-draft-fixture',
  apiKey = 'pp-local-fixture-not-a-real-key'
) => providerServer.seedProfile({ profileId, apiKey });
test('guided setup shows provider paths, opens Options, and verifies only on user action', async () => {
  test.setTimeout(90_000);
  await seedProfile('setup-existing-api', '');
  const target = await openPage(shared.context, fixtureUrl(fixtureServer, 'article.html'));
  await target.bringToFront();
  const chat = await shared.openChat();
  await target.bringToFront();
  const guide = chat.locator('#setup-guide');
  await expect(guide).toBeVisible();
  await expect(guide.locator('.setup-path-button')).toHaveCount(3);
  for (const provider of ['api', 'codex', 'hermes']) {
    await expect(
      guide.locator(`button.setup-path-button[data-setup-provider="${provider}"]`)
    ).toBeVisible();
  }
  await expect
    .poll(async () => guide.locator('.setup-suggestion').first().textContent())
    .toContain('Summarize this page');
  await chat.bringToFront();
  const optionsPromise = shared.context.waitForEvent('page');
  await guide.locator('button.setup-path-button[data-setup-provider="api"]').click();
  const options = await optionsPromise;
  await options.waitForLoadState('domcontentloaded');
  expect(options.url()).toContain('options.html?setup=api#connection');
  await expect(options.locator('#connection')).toBeVisible();
  await expect(options.locator('#profileSelect')).toHaveValue('setup-existing-api');
  await options.close();
  await chat.bringToFront();
  const codexOptionsPromise = shared.context.waitForEvent('page');
  await guide.locator('button.setup-path-button[data-setup-provider="codex"]').click();
  const codexOptions = await codexOptionsPromise;
  await codexOptions.waitForLoadState('domcontentloaded');
  await expect(codexOptions.locator('.profile-name-dialog')).toBeVisible();
  await expect(codexOptions.locator('#newProfileProviderInput')).toHaveValue('codex');
  await codexOptions.locator('.profile-name-cancel').click();
  await codexOptions.close();
  await seedProfile();
  providerServer.state.modelRequests = 0;
  await chat.reload();
  await chat.waitForSelector('#user-input', { timeout: 20_000 });
  await expect(chat.locator('#setup-guide')).toBeHidden();
  expect(providerServer.state.modelRequests).toBe(0);
  expect(providerServer.state.chatRequests).toHaveLength(0);
});
test('rejected setup sends keep the draft and document without provider calls', async () => {
  const chat = await shared.openChat();
  await dispatchDocumentDrop(chat, [
    { name: 'notes.txt', type: 'text/plain', text: 'Alpha notes' },
  ]);
  await expect(chat.locator('#document-strip')).toBeVisible();
  await chat.locator('#user-input').fill('Draft under setup');
  await chat.locator('#send-button').click();
  await expect(chat.locator('.system-message').filter({ hasText: 'API profile' })).toBeVisible();
  await expect(chat.locator('#setup-guide')).toBeVisible();
  await expect(chat.locator('#user-input')).toHaveValue('Draft under setup');
  await expect(chat.locator('#document-strip')).toBeVisible();
  await expect(chat.locator('#document-strip')).toContainText('notes.txt');
  await expect(chat.locator('.user-message')).toHaveCount(0);
  expect(providerServer.state.chatRequests).toHaveLength(0);
});
test('asynchronous failures restore the draft and document; duplicate sends make one request', async () => {
  await seedProfile();
  providerServer.state.chatMode = 'fail';
  const chat = await shared.openChat();
  await dispatchDocumentDrop(chat, [
    { name: 'notes.txt', type: 'text/plain', text: 'Keep these notes attached' },
  ]);
  await expect(chat.locator('#document-strip')).toBeVisible();
  const originalPrompt = 'Keep this draft and the notes attached';
  await chat.locator('#user-input').fill(originalPrompt);
  await chat.evaluate(() => {
    const button = document.getElementById('send-button');
    button.click();
    button.click();
  });
  await waitForChatState(chat, 'error', 45_000);
  await expect.poll(() => providerServer.state.chatRequests.length).toBe(1);
  await expect(chat.locator('.user-message')).toHaveCount(1);
  await expect(chat.locator('#user-input')).toHaveValue(originalPrompt);
  await expect(chat.locator('#document-strip')).toBeVisible();
  await expect(chat.locator('#document-strip')).toContainText('notes.txt');
  await chat.locator('#user-input').fill('Edited after the failure');
  await expect(chat.locator('#user-input')).toHaveValue('Edited after the failure');
  providerServer.state.chatMode = 'ok';
  await chat.locator('#send-button').click();
  await waitForChatState(chat, 'complete', 45_000);
  expect(providerServer.state.chatRequests).toHaveLength(2);
  const secondBody = providerServer.state.chatRequests[1].body;
  const userMessages = secondBody.messages.filter((message) => message.role === 'user');
  const lastUser = userMessages[userMessages.length - 1];
  expect(lastUser.content).toContain('Edited after the failure');
  expect(lastUser.content).toContain('--- Attached document ---');
  expect(lastUser.content).toContain('Keep these notes attached');
  await expect(chat.locator('#user-input')).toHaveValue('');
  await expect(chat.locator('#document-strip')).toBeHidden();
});
