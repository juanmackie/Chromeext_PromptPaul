/**
 * @fileoverview Real-browser coverage for guided connection setup, user-initiated
 * verification, page-aware suggestions, and draft/attachment preservation on
 * rejected sends and asynchronous provider failures.
 * @module setupDraftBrowserSpec
 */

const http = require('http');
const { expect, test } = require('@playwright/test');
const {
  closeSharedBrowserContext,
  createSharedBrowserContext,
  fixtureUrl,
  openAiSsePayload,
  resetExtensionState,
  startFixtureServer,
} = require('./browserTestSupport.js');

let fixtureServer;
let shared;
let providerServer;

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
  shared = await createSharedBrowserContext('prompt-paul-setup-draft-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
  providerServer = await startProviderServer();
});

test.afterEach(async () => {
  await providerServer?.close();
  providerServer = null;
});

/**
 * Spec-local provider endpoint with safe model discovery and scripted chat
 * responses. No external network or real credentials are used.
 */
async function startProviderServer() {
  const state = {
    modelsMode: 'ok',
    chatMode: 'ok',
    modelRequests: 0,
    chatRequests: [],
    held: [],
    sockets: new Set(),
  };
  const server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && requestUrl.pathname === '/models') {
      state.modelRequests += 1;
      if (state.modelsMode === 'fail') {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Invalid API key.' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          data: [{ id: 'fixture-model', supported_parameters: ['tools', 'temperature'] }],
        })
      );
      return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/chat') {
      let raw = '';
      request.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 1_000_000) request.destroy();
      });
      request.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(raw);
        } catch (_) {
          // Malformed fixture requests still record their presence for assertions.
        }
        state.chatRequests.push({ hasAuthorization: Boolean(request.headers.authorization), body });
        if (state.chatMode === 'fail') {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'Simulated provider failure.' } }));
          return;
        }
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        response.end(openAiSsePayload('Fixture reply with the preserved context.'));
      });
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'Not found.' }));
  });
  server.on('connection', (socket) => {
    state.sockets.add(socket);
    socket.once('close', () => state.sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    endpoint: `http://127.0.0.1:${port}/chat`,
    state,
    close: async () => {
      for (const socket of state.sockets) {
        try {
          socket.destroy();
        } catch (_) {
          // Already closed.
        }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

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

async function seedProfile(
  endpoint,
  id = 'setup-draft-fixture',
  apiKey = 'pp-local-fixture-not-a-real-key'
) {
  await shared.harness.evaluate(
    ({ id, endpoint, apiKey }) =>
      chrome.storage.local.get(['profiles']).then(({ profiles = [] }) => {
        const next = profiles.filter((profile) => profile.id !== id);
        next.push({
          id,
          name: 'Setup draft fixture',
          provider: 'api',
          llmEndpoint: endpoint,
          apiKey,
          modelName: 'fixture-model',
        });
        return chrome.storage.local.set({
          profiles: next,
          lastSelectedProfileId: id,
        });
      }),
    { id, endpoint, apiKey }
  );
}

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
  const chat = await openChat();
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

  // No verification request happens until the user presses Verify connection.
  await seedProfile(providerServer.endpoint);
  providerServer.state.modelRequests = 0;
  await chat.reload();
  await chat.waitForSelector('#user-input', { timeout: 20000 });
  await expect(chat.locator('#setup-guide')).toBeHidden();
  await expect(chat.locator('#setup-guide-toggle')).toContainText('Setup & verify');
  expect(providerServer.state.modelRequests).toBe(0);
  await chat.locator('#setup-guide-toggle').click();
  await expect(chat.locator('#setup-guide')).toBeVisible();
  await expect(chat.locator('#setup-guide')).toContainText('fixture-model');
  expect(providerServer.state.modelRequests).toBe(0);
  await chat.locator('#setup-verify-button').click();
  await expect(chat.locator('#setup-verification')).toContainText('Verified API');
  expect(providerServer.state.modelRequests).toBe(1);
  expect(providerServer.state.chatRequests).toHaveLength(0);

  // A failed check reports the failure without sending a chat request.
  providerServer.state.modelsMode = 'fail';
  await chat.reload();
  await chat.waitForSelector('#user-input', { timeout: 20000 });
  await chat.locator('#setup-guide-toggle').click();
  await chat.locator('#setup-verify-button').click();
  await expect(chat.locator('#setup-verification')).toContainText('Connection check failed');
  expect(chat.locator('#setup-verification')).not.toContainText('pp-local-fixture-not-a-real-key');
  expect(providerServer.state.chatRequests).toHaveLength(0);

  // Page-aware suggestions stay usable and only attach context locally.
  providerServer.state.modelsMode = 'ok';
  await target.bringToFront();
  await expect
    .poll(async () => chat.locator('.setup-suggestion').first().textContent())
    .toContain('Summarize this page');
  await chat.locator('.setup-suggestion').nth(1).click();
  await expect(chat.locator('#page-context-strip')).toBeVisible();
  expect(providerServer.state.chatRequests).toHaveLength(0);
});

test('rejected setup sends keep the draft and document without provider calls', async () => {
  const chat = await openChat();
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
  const chat = await openChat();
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
