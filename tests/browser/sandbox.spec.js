/**
 * @fileoverview Real-browser proof for the sandboxed code runner.
 *
 * The chat page hosts the sandbox frame; a runtime request from the extension
 * harness page drives the same message path the background uses. The spec
 * asserts the security boundary empirically (opaque origin, no extension APIs,
 * no parent document, no storage, no network), that a runaway program is killed
 * by the deadline and the next program still runs in a fresh realm, and that
 * output stays bounded.
 * @module sandboxBrowserSpec
 */

const { expect, test } = require('@playwright/test');
const {
  closeSharedBrowserContext,
  createSharedBrowserContext,
  fixtureUrl,
  resetExtensionState,
  startFixtureServer,
} = require('./browserTestSupport.js');

let fixtureServer;
let shared;

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
  shared = await createSharedBrowserContext('prompt-paul-sandbox-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
});

/** Open the side-panel chat page and wait until its sandbox host is live. */
async function openChat() {
  const extensionId = new URL(shared.harness.url()).hostname;
  const chat = await shared.context.newPage();
  await chat.goto(`chrome-extension://${extensionId}/chat.html`);
  await chat.waitForSelector('#user-input', { timeout: 20000 });
  await chat.waitForSelector('#sandbox-host', { state: 'attached', timeout: 20000 });
  return chat;
}

/**
 * Ask the chat page to run one program, through the real runtime message path.
 * @param {string} code
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<object>}
 */
function runInPanel(code, options = {}) {
  return shared.harness.evaluate(
    ({ source, timeoutMs }) =>
      new Promise((resolve) => {
        chrome.runtime.sendMessage(
          {
            action: 'sandboxExecute',
            requestId: `spec-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            code: source,
            timeoutMs,
          },
          (response) => {
            const error = chrome.runtime.lastError;
            resolve(response || { ok: false, error: error?.message || 'NO_RESPONSE' });
          }
        );
      }),
    { source: code, timeoutMs: options.timeoutMs }
  );
}

/** The JSON a program returned, read from the `=> ` output line. */
function returnedJson(result) {
  const line = String(result.output || '')
    .split('\n')
    .find((entry) => entry.startsWith('=> '));
  expect(line, `missing return line in: ${result.output}`).toBeTruthy();
  return JSON.parse(line.slice(3));
}

test('the sandbox is an opaque origin with no extension, parent, storage, or network access', async () => {
  await openChat();
  const extensionOrigin = `chrome-extension://${new URL(shared.harness.url()).hostname}/`;

  const result = await runInPanel(`
    const probe = {};
    probe.origin = self.origin;
    probe.chrome = typeof chrome;
    probe.browser = typeof browser;
    probe.chromeKeys = typeof chrome === 'object' ? Object.keys(chrome).slice(0, 30) : [];
    probe.runtimeId = (() => { try { return chrome.runtime?.id || null; } catch (e) { return 'blocked:' + e.name; } })();
    probe.chromeStorage = (() => { try { return typeof chrome.storage; } catch (e) { return 'blocked:' + e.name; } })();
    probe.chromeTabs = (() => { try { return typeof chrome.tabs; } catch (e) { return 'blocked:' + e.name; } })();
    probe.chromeScripting = (() => { try { return typeof chrome.scripting; } catch (e) { return 'blocked:' + e.name; } })();
    probe.chromeSendMessage = (() => { try { return typeof chrome.runtime?.sendMessage; } catch (e) { return 'blocked:' + e.name; } })();
    probe.parentDocument = (() => { try { return typeof parent.document; } catch (e) { return 'blocked:' + e.name; } })();
    probe.topDocument = (() => { try { return typeof top.document; } catch (e) { return 'blocked:' + e.name; } })();
    probe.localStore = (() => { try { localStorage.length; return 'allowed'; } catch (e) { return 'blocked:' + e.name; } })();
    probe.indexedDb = (() => { try { indexedDB.open('probe'); return 'allowed'; } catch (e) { return 'blocked:' + e.name; } })();
    probe.fetch = await fetch('https://example.com/').then(() => 'allowed', (e) => 'blocked:' + e.name);
    return JSON.stringify(probe);
  `);

  expect(result.ok, JSON.stringify(result)).toBe(true);
  const probe = returnedJson(result);
  console.log('[sandbox] isolation probe:', probe);

  expect(probe.origin === 'null' || probe.origin === '').toBe(true);
  expect(probe.origin).not.toBe(extensionOrigin);
  // The sandboxed page still gets Chrome's metric stubs (loadTimes, csi), but
  // no extension API surface at all.
  expect(probe.runtimeId).toBeNull();
  expect(probe.chromeStorage).toBe('undefined');
  expect(probe.chromeTabs).toBe('undefined');
  expect(probe.chromeScripting).toBe('undefined');
  expect(probe.chromeSendMessage).toBe('undefined');
  expect(probe.parentDocument).toMatch(/^blocked:/);
  expect(probe.topDocument).toMatch(/^blocked:/);
  expect(probe.localStore).toMatch(/^blocked:/);
  expect(probe.fetch).toMatch(/^blocked:/);
});

test('a runaway program is killed at the deadline and the next program runs in a fresh realm', async () => {
  await openChat();

  const leaked = await runInPanel("globalThis.leaked = 'yes'; return 1;");
  expect(leaked.ok).toBe(true);

  const timedOut = await runInPanel('while (true) {}', { timeoutMs: 500 });
  expect(timedOut).toMatchObject({ ok: false, error: 'SANDBOX_TIMEOUT' });

  const after = await runInPanel("return typeof globalThis.leaked + ':' + (6 * 7);", {
    timeoutMs: 2000,
  });
  expect(after.ok).toBe(true);
  expect(after.output).toContain('=> undefined:42');
});

test('output is bounded and console floods stay small', async () => {
  await openChat();

  const result = await runInPanel(
    "for (let i = 0; i < 100000; i += 1) console.log('x'.repeat(200)); return 'done';"
  );

  expect(result.ok).toBe(true);
  expect(result.truncated).toBe(true);
  expect(result.output.length).toBeLessThanOrEqual(16000);
});

test('an error is reported with its captured output, and the bridge is fast', async () => {
  await openChat();

  const failed = await runInPanel("console.log('before'); throw new Error('boom');");
  expect(failed).toMatchObject({ ok: false, error: 'SANDBOX_SCRIPT_ERROR' });
  expect(failed.message).toContain('boom');
  expect(failed.output).toContain('before');

  const samples = [];
  for (let i = 0; i < 3; i += 1) {
    const startedAt = Date.now();
    const result = await runInPanel(`return ${i} + 1;`);
    samples.push(Date.now() - startedAt);
    expect(result.ok).toBe(true);
  }
  const median = samples.sort((a, b) => a - b)[1];
  console.log('[sandbox] round-trip ms (median):', median, samples);
  expect(median).toBeLessThan(1000);
});

/** Seed a usable API profile pointed at the local mock provider. */
async function seedProfile(endpointUrl, modelName = 'gpt-4o') {
  await shared.harness.evaluate(
    ({ endpoint, model }) =>
      chrome.storage.local.get(['profiles']).then(({ profiles = [] }) => {
        const next = profiles.filter((profile) => profile.id !== 'sandbox-e2e');
        next.push({
          id: 'sandbox-e2e',
          name: 'Sandbox fixture',
          provider: 'api',
          llmEndpoint: endpoint,
          // Fixture-only placeholder; never a real credential.
          apiKey: 'pp-local-fixture-not-a-real-key',
          modelName: model,
        });
        return chrome.storage.local.set({
          profiles: next,
          lastSelectedProfileId: 'sandbox-e2e',
        });
      }),
    { endpoint: endpointUrl, model: modelName }
  );
}

/** Tool names offered in one recorded provider request. */
function offeredTools(request) {
  return (request.body?.tools || []).map((tool) => tool.function?.name);
}

/** Messages of one recorded provider request. */
function messagesOf(request) {
  return request.body?.messages || [];
}

test('a model-requested run_js runs in the sandbox and its result reaches the next turn', async () => {
  const chat = await openChat();
  const code = "const xs = [3, 1, 2]; xs.sort(); console.log('sorted'); return xs.join(',');";
  const toolArgs = encodeURIComponent(JSON.stringify({ code }));
  await seedProfile(`${fixtureUrl(fixtureServer, 'mock-chat')}?tool=run_js&tool_args=${toolArgs}`);
  fixtureServer.resetMockRequests();

  await chat.locator('#user-input').fill('sort these numbers exactly: 3,1,2');
  await chat.locator('#send-button').click();
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'complete', {
    timeout: 45000,
  });

  const recorded = fixtureServer.mockRequests();
  expect(recorded.length).toBeGreaterThanOrEqual(2);
  expect(offeredTools(recorded[0])).toContain('run_js');

  const followUp = messagesOf(recorded[recorded.length - 1]);
  const toolMessage = followUp.find((message) => message.role === 'tool');
  expect(toolMessage, 'tool result missing from the follow-up turn').toBeTruthy();
  expect(toolMessage.content).toContain('sorted');
  expect(toolMessage.content).toContain('1,2,3');
  await chat.close().catch(() => {});
});
