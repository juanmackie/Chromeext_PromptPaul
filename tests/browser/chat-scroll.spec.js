const http = require('http');
const { expect, test } = require('@playwright/test');
const { setStorage, setupSharedBrowserSuite } = require('./browserTestSupport.js');
let streamServer;
let requestCount = 0;
const timings = { responseFinishedAt: 0 };
const answer = Array.from(
  { length: 100 },
  (_, index) => `Paragraph ${index + 1}: observation ${index * 7919} has value ${index ** 3}.`
).join('\n\n');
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
          const last = { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
          response.end(`data: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`, () => {
            timings.responseFinishedAt = Date.now();
          });
          return;
        }
        const content = `${index === 0 ? '' : '\n\n'}${paragraphs[index]}`;
        const delta = { ...(index === 0 ? { role: 'assistant' } : {}), content };
        const chunk = { ...base, choices: [{ index: 0, delta, finish_reason: null }] };
        response.write(`data: ${JSON.stringify(chunk)}\n\n`);
        index += 1;
      }, 25);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}
const { shared } = setupSharedBrowserSuite(test, 'prompt-paul-chat-scroll-', {
  withFixtureServer: false,
  beforeAll: async () => {
    streamServer = await startStreamServer();
  },
  afterAll: async () => {
    await new Promise((resolve) => streamServer.close(resolve));
  },
});
test('a long streamed response finishes promptly and stays scrollable after idle', async () => {
  const endpoint = `http://127.0.0.1:${streamServer.address().port}/chat`;
  await setStorage(shared.harness, {
    profiles: [
      {
        id: 'scroll-fixture',
        name: 'Scroll fixture',
        provider: 'api',
        llmEndpoint: endpoint,
        apiKey: 'fixture-placeholder',
        modelName: 'fixture-model',
      },
    ],
    lastSelectedProfileId: 'scroll-fixture',
  });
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
    .toHaveAttribute('data-run-state', 'complete', { timeout: 45_000 })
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
test('scopes content visibility to old transcript messages while streaming and scrolling', async () => {
  const endpoint = `http://127.0.0.1:${streamServer.address().port}/chat`;
  await setStorage(shared.harness, {
    profiles: [
      {
        id: 'scroll-fixture',
        name: 'Scroll fixture',
        provider: 'api',
        llmEndpoint: endpoint,
        apiKey: 'fixture-placeholder',
        modelName: 'fixture-model',
      },
    ],
    lastSelectedProfileId: 'scroll-fixture',
  });
  requestCount = 0;
  timings.responseFinishedAt = 0;
  const chat = await shared.context.newPage();
  await chat.setViewportSize({ width: 380, height: 720 });
  const pageErrors = [];
  chat.on('pageerror', (error) => pageErrors.push(error.message));
  await chat.goto(`chrome-extension://${new URL(shared.harness.url()).hostname}/chat.html`);
  await expect(chat.locator('#quick-actions-row')).toBeVisible();
  await chat.locator('#chat-area').evaluate((area) => {
    for (let index = 0; index < 100; index += 1) {
      const message = document.createElement('div');
      message.className = 'message llm-message';
      message.dataset.oldIndex = String(index);
      const body = document.createElement('div');
      body.className = 'llm-content-area';
      const paragraph = document.createElement('p');
      paragraph.textContent = `Old transcript message ${index}. `.repeat(30);
      const pre = document.createElement('pre');
      pre.className = 'fake-code';
      const code = document.createElement('code');
      code.textContent = `const oldMessage${index} = true;\n`.repeat(12);
      pre.appendChild(code);
      body.append(paragraph, pre);
      message.append(body);
      area.appendChild(message);
    }
    area.scrollTo({ top: area.scrollHeight, behavior: 'instant' });
  });
  await expect
    .poll(() =>
      chat
        .locator('#chat-area > .message')
        .first()
        .evaluate((element) => getComputedStyle(element).contentVisibility)
    )
    .toBe('auto');
  await chat.locator('#user-input').fill('Give me the observations.');
  await chat.locator('#send-button').click();
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'streaming', {
    timeout: 15_000,
  });
  const streaming = chat.locator('#chat-area .message[data-streaming="true"]');
  await expect(streaming).toHaveCount(1);
  await expect
    .poll(() => streaming.locator('.llm-content-area').innerText())
    .toContain('Paragraph 2');
  await expect
    .poll(() => streaming.evaluate((element) => getComputedStyle(element).contentVisibility))
    .toBe('visible');
  const duringStream = await chat.evaluate(() => {
    const messages = Array.from(document.querySelectorAll('#chat-area > .message'));
    return messages.map((element) => ({
      contentVisibility: getComputedStyle(element).contentVisibility,
      streaming: element.dataset.streaming === 'true',
      oldIndex: element.dataset.oldIndex ?? null,
    }));
  });
  expect(duringStream).toHaveLength(100);
  expect(duringStream[0].oldIndex).toBe('2');
  for (const [index, message] of duringStream.entries()) {
    const expected = index < duringStream.length - 3 ? 'auto' : 'visible';
    expect(message.contentVisibility, `message ${index} visibility`).toBe(expected);
  }
  expect(duringStream.at(-1).streaming).toBe(true);
  const transcript = chat.locator('#chat-area');
  await transcript.evaluate((element) => element.scrollTo({ top: 0, behavior: 'instant' }));
  await expect.poll(() => transcript.evaluate((element) => element.scrollTop)).toBeLessThan(40);
  await expect
    .poll(() => streaming.locator('.llm-content-area').innerText(), { timeout: 10_000 })
    .toContain('Paragraph 8');
  expect(await transcript.evaluate((element) => element.scrollTop)).toBeLessThan(40);
  await transcript.evaluate((element) => {
    element.scrollTo({ top: element.scrollHeight, behavior: 'instant' });
  });
  await expect
    .poll(() =>
      transcript.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop
      )
    )
    .toBeLessThan(80);
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
    timeout: 45_000,
  });
  expect(requestCount).toBe(1);
  await expect(chat.locator('#chat-area .message[data-streaming="true"]')).toHaveCount(0);
  const afterComplete = await chat.evaluate(() => {
    const messages = Array.from(document.querySelectorAll('#chat-area > .message'));
    return messages.map((element) => getComputedStyle(element).contentVisibility);
  });
  expect(afterComplete).toHaveLength(100);
  expect(afterComplete.slice(0, 97)).toEqual(Array(97).fill('auto'));
  expect(afterComplete.slice(-3)).toEqual(['visible', 'visible', 'visible']);
  const firstOld = chat.locator('#chat-area > .message').first();
  await firstOld.evaluate((element) =>
    element.scrollIntoView({ behavior: 'instant', block: 'start' })
  );
  await chat.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  const rendered = await firstOld.evaluate((element) => {
    const messageRect = element.getBoundingClientRect();
    const pre = element.querySelector('.fake-code');
    const preRect = pre.getBoundingClientRect();
    return {
      contentVisibility: getComputedStyle(element).contentVisibility,
      height: element.offsetHeight,
      preWidth: preRect.width,
      preHeight: preRect.height,
      preLeft: preRect.left,
      preRight: preRect.right,
      messageLeft: messageRect.left,
      messageRight: messageRect.right,
    };
  });
  expect(rendered.contentVisibility).toBe('auto');
  expect(rendered.height).toBeGreaterThan(200);
  expect(rendered.preWidth).toBeGreaterThan(0);
  expect(rendered.preHeight).toBeGreaterThan(20);
  expect(rendered.preLeft).toBeGreaterThanOrEqual(rendered.messageLeft - 1);
  expect(rendered.preRight).toBeLessThanOrEqual(rendered.messageRight + 1);
  expect(pageErrors).toEqual([]);
});
