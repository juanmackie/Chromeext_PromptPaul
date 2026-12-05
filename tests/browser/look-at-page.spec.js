/**
 * @fileoverview Real-browser coverage for the model-decided page look. The mock
 * provider asks for `look_at_page`, the shipped tool loop captures the visible
 * tab, and the follow-up turn must carry the image. A text-only model never
 * gets the tool, and a refused capture still completes the run.
 *
 * Screen capture is stubbed in the extension service worker with a generated
 * PNG so the test asserts the gate and the wiring, not the operating system.
 * @module lookAtPageBrowserSpec
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect, test } = require('@playwright/test');
const {
  fixtureUrl,
  launchTestBrowser,
  openHarness,
  removeUserDataDir,
  startFixtureServer,
} = require('./browserTestSupport.js');

let fixtureServer;

/** Mirrors VISION_CAPS.maxBase64Chars in src/vision/index.js. */
const MAX_SCREENSHOT_CHARS = 140_000;

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
});

test.afterAll(async () => {
  await fixtureServer?.close();
});

/** Open the side-panel chat page and wait for its deterministic idle state. */
async function openChat(context, harness) {
  const extensionId = new URL(harness.url()).hostname;
  const chat = await context.newPage();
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

/** Seed a usable API profile with the given model name against the fixture server. */
async function seedProfile(chat, endpointUrl, modelName) {
  await chat.evaluate(
    ({ endpoint, model }) => {
      const existing = new Promise((resolve) => {
        chrome.storage.local.get(['profiles'], (result) => resolve(result));
      });
      return existing.then(({ profiles = [] }) => {
        const next = profiles.filter((p) => p.id !== 'look-at-page-e2e');
        next.push({
          id: 'look-at-page-e2e',
          name: 'Look at page fixture',
          provider: 'api',
          llmEndpoint: endpoint,
          // Fixture-only placeholder; never a real credential.
          apiKey: 'pp-local-fixture-not-a-real-key',
          modelName: model,
        });
        return chrome.storage.local.set({
          profiles: next,
          lastSelectedProfileId: 'look-at-page-e2e',
        });
      });
    },
    { endpoint: endpointUrl, model: modelName }
  );
}

/**
 * Replace the browser screen capture inside the extension service worker, where
 * the run's tool loop executes it.
 * @param {object} context - Browser context.
 * @param {{fail?: boolean}} [options] - Fail the way a missing permission does.
 */
async function stubWorkerCapture(context, { fail = false } = {}) {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  await worker.evaluate(
    async ({ fail }) => {
      if (fail) {
        chrome.tabs.captureVisibleTab = () =>
          Promise.reject(new Error('Either the <all_urls> or activeTab permission is required.'));
        return;
      }
      const canvas = new OffscreenCanvas(900, 600);
      const context2d = canvas.getContext('2d');
      context2d.fillStyle = '#ffffff';
      context2d.fillRect(0, 0, 900, 600);
      context2d.fillStyle = '#111111';
      context2d.font = '24px sans-serif';
      context2d.fillText('Fixture page for look_at_page', 32, 64);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let index = 0; index < bytes.length; index += 1) {
        binary += String.fromCharCode(bytes[index]);
      }
      const dataUrl = `data:image/png;base64,${btoa(binary)}`;
      chrome.tabs.captureVisibleTab = () => Promise.resolve(dataUrl);
    },
    { fail }
  );
}

/** Send one typed message through the shipped composer and wait for the run. */
async function sendMessage(chat, text) {
  await chat.locator('#user-input').fill(text);
  await chat.locator('#send-button').click();
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
    timeout: 45000,
  });
}

/** Recorded provider requests, in call order. */
function requests() {
  return fixtureServer.mockRequests();
}

/** Tool names offered in one recorded request. */
function offeredTools(request) {
  return (request.body?.tools || []).map((tool) => tool.function?.name);
}

/** Messages of one recorded request. */
function messagesOf(request) {
  return request.body?.messages || [];
}

/**
 * Launch a browser with a visible source page, then type into the chat while the
 * source page stays in front (a side panel is a background surface).
 */
async function withVisibleSourcePage(run) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-paul-browser-'));
  const { context } = await launchTestBrowser(userDataDir);
  const harness = await openHarness(context);
  const source = await context.newPage();
  await source.goto(fixtureUrl(fixtureServer, 'article.html'));
  const chat = await openChat(context, harness);
  try {
    await run({ chat, source, context });
  } finally {
    await context.close();
    removeUserDataDir(userDataDir);
  }
}

test('a model-requested look attaches a bounded screenshot to the follow-up turn', async () => {
  await withVisibleSourcePage(async ({ chat, source, context }) => {
    await seedProfile(chat, fixtureUrl(fixtureServer, 'mock-chat?tool=look_at_page'), 'gpt-4o');
    await stubWorkerCapture(context);
    fixtureServer.resetMockRequests();
    await source.bringToFront();

    await sendMessage(chat, 'what do you see on this page');

    const recorded = requests();
    expect(recorded.length).toBeGreaterThanOrEqual(2);
    // The tool is offered to a vision model, and the loop asked for it.
    expect(offeredTools(recorded[0])).toContain('look_at_page');

    const followUp = messagesOf(recorded[recorded.length - 1]);
    const toolMessage = followUp.find((message) => message.role === 'tool');
    expect(toolMessage.content).toContain('"attached":true');

    const screenshotMessage = followUp.filter((message) => message.role === 'user').at(-1);
    expect(Array.isArray(screenshotMessage.content)).toBe(true);
    const imagePart = screenshotMessage.content.find((part) => part.type === 'image_url');
    expect(imagePart).toBeTruthy();
    expect(imagePart.image_url.url).toMatch(/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/);
    expect(imagePart.image_url.url.length).toBeLessThanOrEqual(MAX_SCREENSHOT_CHARS);
  });
});

test('a text-only model is never offered the tool', async () => {
  await withVisibleSourcePage(async ({ chat, source, context }) => {
    await seedProfile(chat, fixtureUrl(fixtureServer, 'mock-chat'), 'fixture-text-only');
    await stubWorkerCapture(context);
    fixtureServer.resetMockRequests();
    await source.bringToFront();

    await sendMessage(chat, 'what do you see on this page');

    const recorded = requests();
    expect(recorded).toHaveLength(1);
    expect(offeredTools(recorded[0])).not.toContain('look_at_page');
    await expect(chat.locator('.message.llm-message').last()).toBeVisible();
  });
});

test('a refused capture still finishes the run and reports the refusal', async () => {
  await withVisibleSourcePage(async ({ chat, source, context }) => {
    await seedProfile(chat, fixtureUrl(fixtureServer, 'mock-chat?tool=look_at_page'), 'gpt-4o');
    await stubWorkerCapture(context, { fail: true });
    fixtureServer.resetMockRequests();
    await source.bringToFront();

    await sendMessage(chat, 'what do you see on this page');

    const recorded = requests();
    expect(recorded.length).toBeGreaterThanOrEqual(2);
    const followUp = messagesOf(recorded[recorded.length - 1]);
    const toolMessage = followUp.find((message) => message.role === 'tool');
    expect(toolMessage.content).toContain('SCREENSHOT_UNAVAILABLE');
    // No image part was invented, and the run still reached a normal answer.
    const lastUser = followUp.filter((message) => message.role === 'user').at(-1);
    expect(lastUser.content).toBe('what do you see on this page');
  });
});
