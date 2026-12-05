/**
 * @fileoverview Real-browser coverage for the visual-review screenshot: a
 * question about how the visible page looks carries a page screenshot when the
 * selected model can read images, and stays text-only (without failing) when it
 * cannot, when capture is refused, or when the question is about content.
 *
 * Screen capture is stubbed with a 1x1 PNG so the test asserts the gate and the
 * media wiring, not the operating system's screen. The capture itself is a
 * Chrome API call guarded by the same try/catch the failure case covers.
 * @module visualReviewBrowserSpec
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

/** Mirrors VISUAL_REVIEW_MAX_CHARS in src/chat/VisualReview.js. */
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
        const next = profiles.filter((p) => p.id !== 'visual-review-e2e');
        next.push({
          id: 'visual-review-e2e',
          name: 'Visual review fixture',
          provider: 'api',
          llmEndpoint: endpoint,
          // Fixture-only placeholder; never a real credential.
          apiKey: 'pp-local-fixture-not-a-real-key',
          modelName: model,
        });
        return chrome.storage.local.set({
          profiles: next,
          lastSelectedProfileId: 'visual-review-e2e',
        });
      });
    },
    { endpoint: endpointUrl, model: modelName }
  );
}

/**
 * Count and answer screen-capture attempts with a generated PNG instead of
 * reading the real screen.
 * @param {object} chat - Chat page.
 * @param {{fail?: boolean, width?: number, height?: number}} [options] - Capture shape.
 */
async function stubScreenCapture(chat, { fail = false, width = 900, height = 600 } = {}) {
  await chat.evaluate(
    async ({ fail, width, height }) => {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, width, height);
      context.fillStyle = '#111111';
      context.font = '24px sans-serif';
      context.fillText('Fixture page for visual review', 32, 64);
      const blob = await canvas.convertToBlob({ type: 'image/png' });
      const dataUrl = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsDataURL(blob);
      });
      window.__ppCaptureCalls = 0;
      chrome.tabs.captureVisibleTab = () => {
        window.__ppCaptureCalls += 1;
        return fail
          ? Promise.reject(new Error('Either the <all_urls> or activeTab permission is required.'))
          : Promise.resolve(dataUrl);
      };
    },
    { fail, width, height }
  );
}

/** Number of screen-capture attempts made by the chat page. */
function captureCalls(chat) {
  return chat.evaluate(() => window.__ppCaptureCalls);
}

/**
 * Stub capture with a wide, incompressible PNG so the payload crosses the
 * shrink threshold, and report how large the raw capture was.
 * @param {object} chat - Chat page.
 * @returns {Promise<number>} Raw capture length in characters.
 */
async function stubOversizedCapture(chat) {
  return chat.evaluate(async () => {
    const canvas = new OffscreenCanvas(2400, 1400);
    const context = canvas.getContext('2d');
    const pixels = context.createImageData(canvas.width, canvas.height);
    let seed = 123456789;
    for (let index = 0; index < pixels.data.length; index += 1) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      pixels.data[index] = seed & 0xff;
    }
    context.putImageData(pixels, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsDataURL(blob);
    });
    window.__ppCaptureCalls = 0;
    chrome.tabs.captureVisibleTab = () => {
      window.__ppCaptureCalls += 1;
      return Promise.resolve(dataUrl);
    };
    return dataUrl.length;
  });
}

/** Send one typed message through the shipped composer and wait for the run. */
async function sendMessage(chat, text) {
  await chat.locator('#user-input').fill(text);
  await chat.locator('#send-button').click();
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
    timeout: 45000,
  });
}

/** The user content part of the single recorded provider request. */
function lastUserContent() {
  const requests = fixtureServer.mockRequests();
  expect(requests).toHaveLength(1);
  const messages = requests[0].body?.messages;
  expect(Array.isArray(messages)).toBe(true);
  const lastUser = messages[messages.length - 1];
  expect(lastUser.role).toBe('user');
  return lastUser.content;
}

/**
 * Launch a browser with a visible source page, then type into the chat while
 * the source page stays in front (the side panel is a background surface).
 */
async function withVisibleSourcePage(run) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-paul-browser-'));
  const { context } = await launchTestBrowser(userDataDir);
  const harness = await openHarness(context);
  const source = await context.newPage();
  await source.goto(fixtureUrl(fixtureServer, 'article.html'));
  const chat = await openChat(context, harness);
  try {
    await run({ chat, source });
  } finally {
    await context.close();
    removeUserDataDir(userDataDir);
  }
}

test('a visual question on a vision model sends a page screenshot', async () => {
  await withVisibleSourcePage(async ({ chat, source }) => {
    await seedProfile(chat, fixtureUrl(fixtureServer, 'mock-chat'), 'gpt-4o');
    await stubScreenCapture(chat);
    fixtureServer.resetMockRequests();
    await source.bringToFront();

    await sendMessage(chat, 'Does this page look right?');

    expect(await captureCalls(chat)).toBe(1);
    const content = lastUserContent();
    const textPart = content.find((part) => part.type === 'text');
    expect(textPart.text).toBe('Does this page look right?');
    const imagePart = content.find((part) => part.type === 'image_url');
    expect(imagePart).toBeTruthy();
    expect(imagePart.image_url.url).toMatch(/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/);
    expect(imagePart.image_url.url.length).toBeLessThanOrEqual(MAX_SCREENSHOT_CHARS);
    await expect(chat.locator('.message.system-message').last()).toContainText(
      'Attached a screenshot of the visible page'
    );
  });
});

test('an oversized capture is re-encoded smaller before it is sent', async () => {
  await withVisibleSourcePage(async ({ chat, source }) => {
    await seedProfile(chat, fixtureUrl(fixtureServer, 'mock-chat'), 'gpt-4o');
    const rawLength = await stubOversizedCapture(chat);
    fixtureServer.resetMockRequests();
    await source.bringToFront();

    await sendMessage(chat, 'Does this page look right?');

    // The raw capture is far over the transcript ceiling; the sent image is a
    // bounded JPEG, so the provider never receives the full-size capture.
    expect(rawLength).toBeGreaterThan(1_200_000);
    const content = lastUserContent();
    const imagePart = content.find((part) => part.type === 'image_url');
    expect(imagePart.image_url.url).toMatch(/^data:image\/jpeg;base64,/);
    expect(imagePart.image_url.url.length).toBeLessThanOrEqual(MAX_SCREENSHOT_CHARS);
    // The question survives with the image: the transcript clamp never fires.
    const textPart = content.find((part) => part.type === 'text');
    expect(textPart.text).toBe('Does this page look right?');
  });
});

test('a refused capture stays text-only and does not fail the run', async () => {
  await withVisibleSourcePage(async ({ chat, source }) => {
    await seedProfile(chat, fixtureUrl(fixtureServer, 'mock-chat'), 'gpt-4o');
    await stubScreenCapture(chat, { fail: true });
    fixtureServer.resetMockRequests();
    await source.bringToFront();

    await sendMessage(chat, 'Does this page look right?');

    expect(await captureCalls(chat)).toBe(1);
    expect(lastUserContent()).toBe('Does this page look right?');
    await expect(chat.locator('.message.system-message')).toHaveCount(0);
  });
});

test('a visual question on a text-only model never captures the screen', async () => {
  await withVisibleSourcePage(async ({ chat, source }) => {
    await seedProfile(chat, fixtureUrl(fixtureServer, 'mock-chat'), 'fixture-text-only');
    await stubScreenCapture(chat);
    fixtureServer.resetMockRequests();
    await source.bringToFront();

    await sendMessage(chat, 'Does this page look right?');

    expect(await captureCalls(chat)).toBe(0);
    expect(lastUserContent()).toBe('Does this page look right?');
    await expect(chat.locator('.message.llm-message').last()).toBeVisible();
  });
});

test('a content question on a vision model never captures the screen', async () => {
  await withVisibleSourcePage(async ({ chat, source }) => {
    await seedProfile(chat, fixtureUrl(fixtureServer, 'mock-chat'), 'gpt-4o');
    await stubScreenCapture(chat);
    fixtureServer.resetMockRequests();
    await source.bringToFront();

    await sendMessage(chat, 'Summarize this page');

    expect(await captureCalls(chat)).toBe(0);
    expect(lastUserContent()).toBe('Summarize this page');
  });
});
