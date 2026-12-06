/**
 * @fileoverview Browser coverage for reading a completed chat response: a long
 * streamed answer must finish promptly, stay scrollable in both directions after
 * the UI settles, and reserve enough bottom padding that the fixed composer does
 * not cover the end of the answer.
 * @module chatScrollBrowserSpec
 */

const http = require('http');
const { expect, test } = require('@playwright/test');
const {
  closeSharedBrowserContext,
  createSharedBrowserContext,
  resetExtensionState,
} = require('./browserTestSupport.js');

let shared;
let streamServer;
let requestCount = 0;
const timings = { responseFinishedAt: 0 };

const answer = Array.from(
  { length: 100 },
  (_, index) => `Paragraph ${index + 1}: observation ${index * 7919} has value ${index ** 3}.`
).join('\n\n');

/** Stream 100 paragraphs in order so the panel fills while it renders. */
function startStreamServer() {
  const paragraphs = answer.split('\n\n');
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requestCount += 1;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = {
        id: 'chatcmpl-scroll',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fixture-model',
      };
      let index = 0;
      const streamTimer = setInterval(() => {
        if (response.destroyed) {
          clearInterval(streamTimer);
          return;
        }
        if (index === paragraphs.length) {
          clearInterval(streamTimer);
          response.end(
            `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
            () => {
              timings.responseFinishedAt = Date.now();
            }
          );
          return;
        }
        const content = `${index === 0 ? '' : '\n\n'}${paragraphs[index]}`;
        response.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [
              {
                index: 0,
                delta: { ...(index === 0 ? { role: 'assistant' } : {}), content },
                finish_reason: null,
              },
            ],
          })}\n\n`
        );
        index += 1;
      }, 25);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test.beforeAll(async () => {
  streamServer = await startStreamServer();
  shared = await createSharedBrowserContext('prompt-paul-chat-scroll-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await new Promise((resolve) => streamServer.close(resolve));
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
});

test('a long streamed response finishes promptly and stays scrollable after idle', async () => {
  const endpoint = `http://127.0.0.1:${streamServer.address().port}/chat`;
  await shared.harness.evaluate(
    (url) =>
      chrome.storage.local.set({
        profiles: [
          {
            id: 'scroll-fixture',
            name: 'Scroll fixture',
            provider: 'api',
            llmEndpoint: url,
            apiKey: 'fixture-placeholder',
            modelName: 'fixture-model',
          },
        ],
        lastSelectedProfileId: 'scroll-fixture',
      }),
    endpoint
  );
  requestCount = 0;
  timings.responseFinishedAt = 0;

  const chat = await shared.context.newPage();
  await chat.setViewportSize({ width: 380, height: 720 });
  const pageErrors = [];
  chat.on('pageerror', (error) => pageErrors.push(error.message));
  await chat.goto(`chrome-extension://${new URL(shared.harness.url()).hostname}/chat.html`);
  await expect(chat.locator('#quick-actions-row')).toBeVisible();
  await expect(chat.locator('#sidebar-model-status')).toHaveAttribute(
    'aria-label',
    /fixture-model/
  );
  await chat.locator('#user-input').fill('Give me the observations.');
  await chat.locator('#send-button').click();
  await expect(chat.locator('#input-area'))
    .toHaveAttribute('data-run-state', 'complete', { timeout: 45000 })
    .catch(async (error) => {
      throw new Error(
        `${error.message}\nMock requests: ${requestCount}\nPage errors: ${pageErrors.join(' | ')}`
      );
    });
  expect(requestCount).toBe(1);
  const terminalLagMs = Date.now() - timings.responseFinishedAt;
  expect(
    terminalLagMs,
    `terminal UI lagged ${terminalLagMs}ms after the stream ended`
  ).toBeLessThan(5000);
  await expect(chat.locator('.llm-content-area')).toContainText('Paragraph 100');

  const transcript = chat.locator('#chat-area');
  const metrics = await transcript.evaluate((element) => ({
    height: element.scrollHeight,
    viewport: element.clientHeight,
  }));
  expect(metrics.height).toBeGreaterThan(metrics.viewport + 1000);

  // The composer is fixed over the transcript, so the reserved bottom padding
  // must match its real height. A stale reservation hides the end of the answer
  // behind the composer with no scroll range left to reveal it.
  const reserved = await chat.evaluate(async () => {
    const element = document.getElementById('chat-area');
    const composer = document.getElementById('input-area');
    element.scrollTo({ top: element.scrollHeight, behavior: 'instant' });
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    return {
      composerHeight: composer.offsetHeight,
      paddingBottom: parseFloat(getComputedStyle(element).paddingBottom),
      lastMessageBottom: element.lastElementChild.getBoundingClientRect().bottom,
      composerTop: composer.getBoundingClientRect().top,
    };
  });
  expect(reserved.paddingBottom).toBeGreaterThanOrEqual(reserved.composerHeight);
  expect(reserved.lastMessageBottom).toBeLessThanOrEqual(reserved.composerTop + 1);

  const box = await transcript.boundingBox();
  await chat.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 200));
  const scrollBothDirections = async () => {
    const before = await transcript.evaluate((element) => element.scrollTop);
    await chat.mouse.wheel(0, -1000);
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollTop))
      .toBeLessThan(before - 300);
    const scrolledUp = await transcript.evaluate((element) => element.scrollTop);
    await chat.mouse.wheel(0, 500);
    await expect
      .poll(() => transcript.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(scrolledUp + 100);
  };
  await expect
    .poll(() =>
      transcript.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop
      )
    )
    .toBeLessThan(80);
  await scrollBothDirections();

  // Keep the panel at the bottom, as a reader watching a streamed answer does,
  // and wait for the layout to stop changing instead of sleeping on it. A late
  // reflow or scroll-anchoring loop shows up here as an unsettled measurement.
  await transcript.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const settled = async () => {
    const first = await transcript.evaluate((element) => ({
      height: element.scrollHeight,
      top: element.scrollTop,
    }));
    await chat.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    const second = await transcript.evaluate((element) => ({
      height: element.scrollHeight,
      top: element.scrollTop,
    }));
    return first.height === second.height && first.top === second.top;
  };
  await expect.poll(settled).toBe(true);
  await scrollBothDirections();
});
