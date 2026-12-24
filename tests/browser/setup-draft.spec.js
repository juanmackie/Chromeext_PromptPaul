const { expect, test } = require('@playwright/test');
const {
  fixtureUrl,
  setupSharedBrowserSuite,
  seedBrowserProfile,
  startScriptedProvider,
} = require('./browserTestSupport.js');
let providerServer;
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-setup-draft-', {
  beforeEach: async () => {
    providerServer = await startProviderServer();
  },
});
test.afterEach(async () => {
  await providerServer?.close();
  providerServer = null;
});
const startProviderServer = () =>
  startScriptedProvider({
    reply: 'Fixture reply with the preserved context.',
    recordAuthorization: true,
  });
const seedProfile = (
  endpoint,
  profileId = 'setup-draft-fixture',
  apiKey = 'pp-local-fixture-not-a-real-key'
) =>
  seedBrowserProfile(shared.harness, endpoint, { profileId, name: 'Setup draft fixture', apiKey });
function dispatchDocumentDrop(page, files) {
  return page.evaluate(
    (payload) => {
      const dropped = payload.files.map(({ name, type, text }) => new File([text], name, { type }));
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { files: dropped } });
      document.dispatchEvent(event);
    },
    { files }
  );
}
test('guided setup shows provider paths, opens Options, and verifies only on user action', async () => {
  test.setTimeout(90_000);
  // An incomplete local profile keeps the guide visible without any external call.
  await seedProfile(providerServer.endpoint, 'setup-existing-api', '');
  const articleUrl = fixtureUrl(fixtureServer, 'article.html');
  const target = await shared.context.newPage();
  await target.goto(articleUrl);
  await target.bringToFront();
  const chat = await shared.openChat();
  await target.bringToFront();
  const guide = chat.locator('#setup-guide');
  await expect(guide).toBeVisible();
  await expect(guide.locator('.setup-path-button')).toHaveCount(3);
  await expect(guide.locator('button.setup-path-button[data-setup-provider="api"]')).toBeVisible();
  await expect(
    guide.locator('button.setup-path-button[data-setup-provider="codex"]')
  ).toBeVisible();
  await expect(
    guide.locator('button.setup-path-button[data-setup-provider="hermes"]')
  ).toBeVisible();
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
  // A usable profile keeps the guide hidden and performs no provider call.
  await seedProfile(providerServer.endpoint);
  providerServer.state.modelRequests = 0;
  await chat.reload();
  await chat.waitForSelector('#user-input', { timeout: 20000 });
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
  await seedProfile(providerServer.endpoint);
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
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'error', {
    timeout: 45000,
  });
  await expect.poll(() => providerServer.state.chatRequests.length).toBe(1);
  await expect(chat.locator('.user-message')).toHaveCount(1);
  await expect(chat.locator('#user-input')).toHaveValue(originalPrompt);
  await expect(chat.locator('#document-strip')).toBeVisible();
  await expect(chat.locator('#document-strip')).toContainText('notes.txt');
  // Later edits are kept after the failure settles.
  await chat.locator('#user-input').fill('Edited after the failure');
  await expect(chat.locator('#user-input')).toHaveValue('Edited after the failure');
  providerServer.state.chatMode = 'ok';
  await chat.locator('#send-button').click();
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
    timeout: 45000,
  });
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
