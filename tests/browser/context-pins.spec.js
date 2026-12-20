/**
 * @fileoverview Real-browser coverage for explicit session context pins:
 * a pinned source survives detaching the live page, rides along with the next
 * request, is listed as a bounded citation under the sent message, is removed
 * by its own unpin control, and is not restored after a panel reload.
 * @module contextPinsBrowserSpec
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
  shared = await createSharedBrowserContext('prompt-paul-context-pins-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
  providerServer = await startProviderServer();
  await seedProfile(providerServer.endpoint);
});

test.afterEach(async () => {
  await providerServer?.close();
  providerServer = null;
});

/** Local scripted provider: records each chat body, answers with one SSE reply. */
async function startProviderServer() {
  const state = { chatRequests: [], sockets: new Set() };
  const server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && requestUrl.pathname === '/models') {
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
          // A malformed request is still recorded for the assertion.
        }
        state.chatRequests.push(body);
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        response.end(openAiSsePayload('Fixture reply.'));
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

async function seedProfile(endpoint) {
  await shared.harness.evaluate(
    (endpointUrl) =>
      chrome.storage.local.get(['profiles']).then(({ profiles = [] }) => {
        const next = profiles.filter((profile) => profile.id !== 'context-pins-fixture');
        next.push({
          id: 'context-pins-fixture',
          name: 'Context pins fixture',
          provider: 'api',
          llmEndpoint: endpointUrl,
          // Fixture-only placeholder; never a real credential.
          apiKey: 'pp-local-fixture-not-a-real-key',
          modelName: 'fixture-model',
        });
        return chrome.storage.local.set({
          profiles: next,
          lastSelectedProfileId: 'context-pins-fixture',
        });
      }),
    endpoint
  );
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

/** Attach the active fixture tab through the add-page button. */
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
  const chat = await openChat();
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
  expect(prompt).toContain('--- Page content ---');
  expect(prompt).toContain('linchpin');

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
