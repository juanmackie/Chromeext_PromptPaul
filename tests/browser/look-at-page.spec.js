const { expect, test } = require('@playwright/test');
const {
  fixtureUrl,
  openPage,
  seedBrowserProfile,
  sendChatMessage,
  setupSharedBrowserSuite,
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
      const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
      chrome.tabs.captureVisibleTab = () =>
        Promise.resolve(`data:image/png;base64,${btoa(binary)}`);
    },
    { fail }
  );
}
const offeredTools = (request) => (request.body?.tools || []).map((tool) => tool.function?.name);
const messagesOf = (request) => request.body?.messages || [];
async function withVisibleSourcePage(run) {
  const source = await openPage(shared.context, fixtureUrl(fixtureServer, 'article.html'));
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
    await sendChatMessage(chat, 'what do you see on this page');
    const recorded = fixtureServer.mockRequests();
    expect(recorded.length).toBeGreaterThanOrEqual(2);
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
    await sendChatMessage(chat, 'what do you see on this page');
    const recorded = fixtureServer.mockRequests();
    expect(recorded.length).toBeGreaterThanOrEqual(2);
    const followUp = messagesOf(recorded[recorded.length - 1]);
    const toolMessage = followUp.find((message) => message.role === 'tool');
    expect(toolMessage.content).toContain('SCREENSHOT_UNAVAILABLE');
    const lastUser = followUp.filter((message) => message.role === 'user').at(-1);
    expect(lastUser.content).toBe('what do you see on this page');
  });
});
