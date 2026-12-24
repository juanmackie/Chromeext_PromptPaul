const { expect, test } = require('@playwright/test');
const {
  fixtureUrl,
  setupSharedBrowserSuite,
  seedBrowserProfile,
} = require('./browserTestSupport.js');
const MAX_SCREENSHOT_CHARS = 140_000;
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-look-at-page-', {});
const seedProfile = (endpointUrl, modelName) =>
  seedBrowserProfile(shared.harness, endpointUrl, {
    profileId: 'look-at-page-e2e',
    name: 'Look at page fixture',
    modelName,
  });
async function stubWorkerCapture({ fail = false } = {}) {
  const worker =
    shared.context.serviceWorkers()[0] ?? (await shared.context.waitForEvent('serviceworker'));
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
async function sendMessage(chat, text) {
  await chat.locator('#user-input').fill(text);
  await chat.locator('#send-button').click();
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
    timeout: 45000,
  });
}
function offeredTools(request) {
  return (request.body?.tools || []).map((tool) => tool.function?.name);
}
function messagesOf(request) {
  return request.body?.messages || [];
}
async function withVisibleSourcePage(run) {
  const source = await shared.context.newPage();
  await source.goto(fixtureUrl(fixtureServer, 'article.html'));
  const chat = await shared.openChat();
  try {
    await run({ chat, source });
  } finally {
    await chat.close().catch(() => {});
  }
}
test('a model-requested look attaches a bounded screenshot to the follow-up turn', async () => {
  await withVisibleSourcePage(async ({ chat, source }) => {
    await seedProfile(fixtureUrl(fixtureServer, 'mock-chat?tool=look_at_page'), 'gpt-4o');
    await stubWorkerCapture();
    fixtureServer.resetMockRequests();
    await source.bringToFront();
    await sendMessage(chat, 'what do you see on this page');
    const recorded = fixtureServer.mockRequests();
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
test('a refused capture still finishes the run and reports the refusal', async () => {
  await withVisibleSourcePage(async ({ chat, source }) => {
    await seedProfile(fixtureUrl(fixtureServer, 'mock-chat?tool=look_at_page'), 'gpt-4o');
    await stubWorkerCapture({ fail: true });
    fixtureServer.resetMockRequests();
    await source.bringToFront();
    await sendMessage(chat, 'what do you see on this page');
    const recorded = fixtureServer.mockRequests();
    expect(recorded.length).toBeGreaterThanOrEqual(2);
    const followUp = messagesOf(recorded[recorded.length - 1]);
    const toolMessage = followUp.find((message) => message.role === 'tool');
    expect(toolMessage.content).toContain('SCREENSHOT_UNAVAILABLE');
    // No image part was invented, and the run still reached a normal answer.
    const lastUser = followUp.filter((message) => message.role === 'user').at(-1);
    expect(lastUser.content).toBe('what do you see on this page');
  });
});
