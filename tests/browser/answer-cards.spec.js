/**
 * @fileoverview Real-browser coverage for the read-only answer cards: progressive
 * streaming that keeps the existing card DOM, copy as raw/formatted text,
 * untrusted-label sanitisation, and the readable fallback that survives
 * malformed data and Stop. Uses a local simulated API endpoint and local page
 * fixtures only.
 * @module answerCardsBrowserSpec
 */

const http = require('http');
const { expect, test } = require('@playwright/test');
const {
  closeSharedBrowserContext,
  createSharedBrowserContext,
  fixtureUrl,
  resetExtensionState,
  startFixtureServer,
} = require('./browserTestSupport.js');

const CHAT_PATH = '/v1/chat/completions';
let fixtureServer;
let answerServer;
let shared;

function sseDelta(content, index) {
  return `data: ${JSON.stringify({
    id: `chatcmpl-answer-${index}`,
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture-model',
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}\n\n`;
}

function sseDone(index) {
  return `data: ${JSON.stringify({
    id: `chatcmpl-answer-${index}`,
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture-model',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  })}\n\ndata: [DONE]\n\n`;
}

/**
 * Mock provider that streams scripted chunks and can hold the stream open so a
 * test can observe in-flight rendering.
 */
function startAnswerServer() {
  const state = { requests: [], chunks: null, holdAfterChunks: new Set(), release: null };
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 'fixture-model', supported_parameters: [] }] }));
      return;
    }
    if (request.method !== 'POST' || url.pathname !== CHAT_PATH) {
      response.writeHead(404);
      response.end('Not found');
      return;
    }
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) request.destroy();
    });
    request.on('end', async () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch (_) {
        response.writeHead(400);
        response.end();
        return;
      }
      // Authorization values are neither read nor persisted by this mock.
      state.requests.push({ body, authorizationPresent: Boolean(request.headers.authorization) });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks = state.chunks || [''];
      for (let index = 0; index < chunks.length; index += 1) {
        if (response.destroyed) return;
        response.write(sseDelta(chunks[index], index));
        if (state.holdAfterChunks.has(index + 1)) {
          state.holdAfterChunks.delete(index + 1);
          await new Promise((resolve) => {
            state.release = resolve;
          });
          state.release = null;
        }
      }
      if (!response.destroyed) response.end(sseDone(chunks.length));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        endpoint: `http://127.0.0.1:${port}${CHAT_PATH}`,
        reset(chunks) {
          state.requests = [];
          state.chunks = chunks;
          state.holdAfterChunks.clear();
          state.release?.();
        },
        holdAfter(...chunkCounts) {
          state.holdAfterChunks = new Set(chunkCounts);
        },
        release() {
          state.release?.();
        },
        requests() {
          return state.requests.slice();
        },
        close() {
          state.release?.();
          return new Promise((done) => server.close(done));
        },
      });
    });
  });
}

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
  answerServer = await startAnswerServer();
  shared = await createSharedBrowserContext('prompt-paul-answer-cards-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await answerServer?.close();
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
});

/** Open the chat surface once its composer has finished starting up. */
async function openChat() {
  const extensionId = new URL(shared.harness.url()).hostname;
  const chat = await shared.context.newPage();
  await chat.goto(`chrome-extension://${extensionId}/chat.html`);
  await chat.waitForSelector('#user-input', { timeout: 20000 });
  await chat.waitForFunction(() => {
    const row = document.querySelector('#quick-actions-row');
    return Boolean(row && row.children.length > 0);
  });
  return chat;
}

/** Seed a usable API profile pointing at the local answer server. */
async function seedMockProfile(harness) {
  await harness.evaluate(
    (endpoint) =>
      new Promise((resolve) => {
        chrome.storage.local.get(['profiles'], ({ profiles = [] }) => {
          const next = profiles.filter((profile) => profile.id !== 'answer-cards-fixture');
          next.push({
            id: 'answer-cards-fixture',
            name: 'Answer cards fixture',
            provider: 'api',
            llmEndpoint: endpoint,
            apiKey: 'pp-local-fixture-not-a-real-key',
            modelName: 'fixture-model',
          });
          chrome.storage.local.set(
            { profiles: next, lastSelectedProfileId: 'answer-cards-fixture' },
            resolve
          );
        });
      }),
    answerServer.endpoint
  );
}

/** Attach the article fixture as page context and return its tab. */
async function attachArticle(chat) {
  const article = await chat.context().newPage();
  await article.goto(fixtureUrl(fixtureServer, 'article.html'));
  await article.bringToFront();
  await chat.locator('#add-page-button').click();
  await expect(chat.locator('.loaded-content-container')).toBeVisible();
  return article;
}

/** Prepare a chat with the fixture profile and the article attached. */
async function preparePageChat() {
  const chat = await openChat();
  await seedMockProfile(shared.harness);
  await expect(chat.locator('#sidebar-model-value')).toHaveText('fixture-model');
  const article = await attachArticle(chat);
  return { chat, article };
}

async function runCardAction(chat, label) {
  const rowAction = chat.locator('#quick-actions-row button').filter({ hasText: label });
  if (await rowAction.count()) {
    await rowAction.first().click();
    return;
  }
  await chat.locator('#quick-actions-more').click();
  await chat
    .locator('#quick-actions-menu')
    .getByRole('button', { name: label, exact: true })
    .click();
}

function lastUserContent(request) {
  const messages = request.body.messages;
  const lastUser = [...messages].reverse().find((message) => message.role === 'user');
  if (typeof lastUser?.content === 'string') return lastUser.content;
  return (lastUser?.content || [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

async function installClipboardCapture(chat) {
  await chat.evaluate(() => {
    window.__answerClipboard = null;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.__answerClipboard = { plain: String(text) };
        },
        write: async (items) => {
          const item = items[0];
          const plain = await item.getType('text/plain').then((blob) => blob.text());
          const html = await item.getType('text/html').then((blob) => blob.text());
          window.__answerClipboard = { plain, html };
        },
      },
    });
  });
}

/** Copy as raw text and as formatted text; the card fence must not leak. */
async function expectAnswerCopy(chat, expectedText) {
  await chat.getByRole('button', { name: 'Copy As Raw text' }).last().click();
  await expect
    .poll(() => chat.evaluate(() => window.__answerClipboard?.plain || ''))
    .toContain(expectedText);
  await expect
    .poll(() => chat.evaluate(() => window.__answerClipboard?.plain || ''))
    .not.toContain('promptpaul-cards');

  await chat.evaluate(() => {
    window.__answerClipboard = null;
  });
  await chat.getByRole('button', { name: 'Copy As Formatted Text' }).last().click();
  await expect
    .poll(() => chat.evaluate(() => window.__answerClipboard?.html || ''))
    .toContain(expectedText);
  const copied = await chat.evaluate(() => window.__answerClipboard);
  expect(copied.html).not.toContain('answer-cards');
  expect(copied.html).not.toContain('promptpaul-cards');
  expect(copied.html.match(new RegExp(expectedText, 'g')) || []).toHaveLength(1);
}

test('progressive blocks keep the card DOM and copy stays readable', async () => {
  const summary = {
    type: 'summary',
    title: 'Early findings',
    text: 'Storage balances renewable output.',
    points: ['The first validated block arrives early.'],
  };
  const comparison = {
    type: 'comparison',
    title: 'Options',
    columns: ['Option', 'Cost', 'Response'],
    rows: [
      ['Zeta battery', 'High', 'Fast'],
      ['Alpha hydro', 'Low', 'Steady'],
    ],
  };
  const keyValues = {
    type: 'key_values',
    title: 'Key facts',
    items: [{ label: 'Grid role', value: 'Balances supply' }],
  };
  answerServer.reset([
    [
      'Readable stream answer stays available throughout.',
      '```promptpaul-cards',
      `{"version":1,"blocks":[${JSON.stringify(summary)},`,
    ].join('\n'),
    `${JSON.stringify(comparison)},`,
    JSON.stringify(keyValues),
    ']}\n```',
  ]);
  answerServer.holdAfter(1, 2, 3);
  const { chat } = await preparePageChat();

  try {
    await installClipboardCapture(chat);
    await runCardAction(chat, 'Summary cards');
    const bubble = chat.locator('.llm-message').last();
    const cards = bubble.locator('.answer-cards');
    await expect(cards).toBeVisible();
    await expect(bubble.locator('.llm-content-area')).toContainText(
      'Readable stream answer stays available throughout.'
    );
    await expect(cards.locator('.answer-card--summary')).toContainText('Early findings');

    // A blocked stream must not repaint the cards it already rendered.
    await chat.evaluate(() => {
      window.__answerCardsOriginalWrapper = document.querySelector('.answer-cards');
      window.__answerCardsOriginalSummary = document.querySelector('.answer-card--summary');
    });
    const disclosure = cards.locator('.answer-card-summary');
    await disclosure.locator('summary').click();
    expect(await disclosure.evaluate((element) => element.open)).toBe(false);

    answerServer.release();
    const filter = cards.getByRole('searchbox', { name: 'Filter comparison rows' });
    await expect(filter).toBeVisible();
    await filter.fill('Alpha');
    const sort = cards.getByRole('button', { name: 'Sort by Option' });
    await sort.click();
    await expect(sort.locator('xpath=..')).toHaveAttribute('aria-sort', 'ascending');
    await expect(cards.locator('tbody tr:visible')).toHaveCount(1);
    await expect(cards.locator('tbody tr:visible')).toContainText('Alpha hydro');
    await expect
      .poll(() =>
        chat.evaluate(
          () =>
            document.querySelector('.answer-cards') === window.__answerCardsOriginalWrapper &&
            document.querySelector('.answer-card--summary') === window.__answerCardsOriginalSummary
        )
      )
      .toBe(true);

    answerServer.release();
    await expect(cards.locator('.answer-card--key_values')).toContainText('Balances supply');
    await expect(sort).toBeFocused();
    await expect(filter).toHaveValue('Alpha');

    answerServer.release();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
      timeout: 45000,
    });
    await expect(sort).toBeFocused();
    await expect(filter).toHaveValue('Alpha');
    await expect(cards.locator('tbody tr:visible')).toHaveCount(1);
    await expect(disclosure).not.toHaveAttribute('open', '');
    await expect(sort.locator('xpath=..')).toHaveAttribute('aria-sort', 'ascending');
    await expect(bubble.locator('.answer-text-fallback')).toContainText(
      'Readable stream answer stays available throughout.'
    );
    await expect(bubble.locator('.llm-content-area')).not.toContainText('promptpaul-cards');
    await cards.getByRole('button', { name: 'Reset table' }).click();
    await expect(filter).toHaveValue('');
    await expect(cards.locator('tbody tr:visible')).toHaveCount(2);
    await expectAnswerCopy(chat, 'Readable stream answer stays available throughout.');

    // One request only: the attached page is sent once per run.
    const requests = answerServer.requests();
    expect(requests).toHaveLength(1);
    const content = lastUserContent(requests[0]);
    expect(content.match(/Energy storage is therefore the linchpin/g) || []).toHaveLength(1);

    // A follow-up button prefills the composer and sends nothing.
    await bubble
      .locator('.answer-followups')
      .getByRole('button', { name: 'Explain key findings' })
      .click();
    await expect(chat.locator('#user-input')).toHaveValue(
      'Explain the key findings in more detail.'
    );
    await expect(chat.locator('#answer-followup-context')).toContainText(
      'Follow-up uses original answer context'
    );
    expect(answerServer.requests()).toHaveLength(1);
  } finally {
    answerServer.release();
  }
});

test('untrusted labels render as text and cannot add markup or unsafe links', async () => {
  const payload = {
    version: 1,
    blocks: [
      {
        type: 'key_values',
        title: '<img src=x onerror=alert(1)>',
        items: [{ label: '<script>bad()</script>', value: 'javascript:alert(1)' }],
      },
    ],
  };
  const readableMarkdown = [
    'Readable fallback.',
    '<div id="fixture-fake-answer-cards" class="answer-cards" style="color: rgb(1, 2, 3)">',
    'Fake card wrapper prose.',
    '<div id="fixture-fake-answer-followups" class="answer-followups">Fake follow-up prose.</div>',
    '<div id="fixture-fake-answer-text-fallback" class="answer-text-fallback" style="border: 2px solid rgb(4, 5, 6)">',
    'Fake fallback prose.',
    '</div>',
    '</div>',
  ].join('\n');
  answerServer.reset([
    `${readableMarkdown}\n\`\`\`promptpaul-cards\n${JSON.stringify(payload)}\n\`\`\``,
  ]);
  const { chat, article } = await preparePageChat();

  try {
    const originalSource = await shared.harness.evaluate(
      (url) => window.pageActionHarness.findTab(url),
      article.url()
    );
    const otherPage = await shared.context.newPage();
    await otherPage.goto(fixtureUrl(fixtureServer, 'plan-b.html'));
    await otherPage.bringToFront();
    expect(originalSource?.id).toEqual(expect.any(Number));

    answerServer.holdAfter(1);
    await runCardAction(chat, 'Summary cards');
    await expect.poll(() => answerServer.requests().length).toBe(1);
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'streaming');
    // The run stays bound to the attached article tab, not the active tab.
    const runPointer = await chat.evaluate(async () => {
      const value = await chrome.storage.session.get('promptPaulActiveRunV1');
      return value.promptPaulActiveRunV1;
    });
    expect(runPointer?.sourceTabId).toBe(originalSource.id);
    answerServer.release();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
      timeout: 45000,
    });

    const message = chat.locator('.llm-message').last();
    const content = message.locator('.llm-content-area');
    const hostCards = message.locator(':scope > .answer-cards');
    const hostFallback = message.locator(':scope > .answer-text-fallback');
    await expect(hostCards).toHaveCount(1);
    await expect(hostFallback).toHaveCount(1);
    // Markup inside the answer is inert text, never a live element.
    await expect(message.locator(':scope > #fixture-fake-answer-cards')).toHaveCount(0);
    await expect(message.locator(':scope > #fixture-fake-answer-followups')).toHaveCount(0);

    await hostFallback.locator(':scope > summary').click();
    const fakeCards = content.locator('#fixture-fake-answer-cards');
    await expect(fakeCards).toContainText('Fake card wrapper prose.');
    expect(await fakeCards.getAttribute('style')).toContain('color: rgb(1, 2, 3)');
    expect((await hostCards.getAttribute('style')) || '').not.toContain('rgb(1, 2, 3)');
    await expect(content.locator('img, script, a')).toHaveCount(0);

    const card = hostCards.locator('.answer-card--key_values');
    await expect(card).toContainText('<img src=x onerror=alert(1)>');
    await expect(card).toContainText('<script>bad()</script>');
    await expect(card.locator('img, script, a')).toHaveCount(0);
    expect(answerServer.requests()).toHaveLength(1);
  } finally {
    answerServer.release();
  }
});

test('malformed final data and Stop clear provisional cards but keep the answer', async () => {
  // Phase 1: a partial card envelope renders progressively, then Stop clears it.
  const provisional = {
    type: 'summary',
    title: 'Provisional before Stop',
    text: 'This block is not a completed answer.',
    points: [],
  };
  answerServer.reset([
    [
      'Readable text remains after Stop.',
      '```promptpaul-cards',
      `{"version":1,"blocks":[${JSON.stringify(provisional)},`,
    ].join('\n'),
    '{}]}\n```',
  ]);
  answerServer.holdAfter(1);
  const { chat } = await preparePageChat();

  try {
    await runCardAction(chat, 'Summary cards');
    let bubble = chat.locator('.llm-message').last();
    await expect(bubble.locator('.answer-card--summary')).toContainText('Provisional before Stop');
    await expect(bubble.locator('.llm-content-area')).toContainText(
      'Readable text remains after Stop.'
    );
    // Partial fence syntax never reaches the reader while streaming.
    await expect(bubble.locator('.llm-content-area')).not.toContainText('promptpaul-cards');
    await bubble.locator('[data-inline-stop]').click();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'stopped', {
      timeout: 20000,
    });
    await expect(bubble.locator('.answer-cards')).toHaveCount(0);
    await expect(bubble.locator('.llm-content-area')).toContainText(
      'Readable text remains after Stop.'
    );
    await expect(bubble.locator('.llm-content-area')).not.toContainText('promptpaul-cards');
    expect(answerServer.requests()).toHaveLength(1);

    // Phase 2: an invalid final envelope withdraws the cards it already showed.
    answerServer.reset([
      [
        'Readable answer survives invalid final data.',
        '```promptpaul-cards',
        `{"version":1,"blocks":[${JSON.stringify(provisional)},`,
      ].join('\n'),
      JSON.stringify({ type: 'unknown_action', title: 'Not allowed' }),
      ']}\n```',
    ]);
    answerServer.holdAfter(1, 2);
    await runCardAction(chat, 'Summary cards');
    bubble = chat.locator('.llm-message').last();
    await expect(bubble.locator('.answer-card--summary')).toContainText('Provisional before Stop');
    answerServer.release();
    await expect(bubble.locator('.answer-cards')).toHaveCount(0);
    await expect(bubble.locator('.llm-content-area')).toContainText(
      'Readable answer survives invalid final data.'
    );
    await expect(bubble.locator('.llm-content-area')).not.toContainText('promptpaul-cards');
    answerServer.release();
    await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
      timeout: 45000,
    });
    await expect(bubble.locator('.answer-cards')).toHaveCount(0);
    // No repair request: one request per run, malformed or not.
    expect(answerServer.requests()).toHaveLength(1);
  } finally {
    answerServer.release();
  }
});
