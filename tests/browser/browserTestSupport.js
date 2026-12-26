const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const { execFileSync, spawn } = require('child_process');
const path = require('path');
const { chromium, expect } = require('@playwright/test');
const repoRoot = path.resolve(__dirname, '../..');
function extensionLoadPath() {
  const target = process.env.PROMPT_PAUL_LOAD_EXTENSION_DIR || 'dist-dev';
  return path.resolve(repoRoot, target);
}
const fixtureRoot = path.join(__dirname, 'fixtures');
let diagnosticsCaptureIndex = 0;
const knownExtensionIds = new WeakMap();
function shouldCaptureDiagnostics() {
  return process.env.PROMPT_PAUL_CAPTURE_DIAGNOSTICS === 'true';
}
function diagnosticsDirectory() {
  return path.resolve(
    process.env.PROMPT_PAUL_DIAGNOSTICS_DIR ||
      path.join(repoRoot, 'artifacts', 'browser-diagnostics')
  );
}
async function captureBrowserDiagnostics(context) {
  if (!shouldCaptureDiagnostics()) return;
  for (const worker of context.serviceWorkers()) {
    if (!(await isPromptPaulWorker(worker))) continue;
    try {
      const trace = await worker.evaluate(async () => globalThis.promptPaulDevDiagnostics?.get?.());
      const dir = diagnosticsDirectory();
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(
        dir,
        `trace-${process.pid}-${String(++diagnosticsCaptureIndex).padStart(3, '0')}.json`
      );
      fs.writeFileSync(file, JSON.stringify(trace || { schemaVersion: 1, entries: [] }, null, 2));
    } catch (_) {
      // The worker may be gone during browser shutdown; test cleanup remains best effort.
    }
    return;
  }
}
function browserLaunchOptions(userDataDir) {
  const headless = process.env.PROMPT_PAUL_HEADLESS === 'true';
  return {
    // Chromium needs full headless mode for extensions; headed is the default.
    headless,
    channel: headless ? 'chromium' : undefined,
    args: [
      `--disable-extensions-except=${extensionLoadPath()}`,
      `--load-extension=${extensionLoadPath()}`,
      '--disable-background-networking',
      '--no-first-run',
      '--no-default-browser-check',
    ],
    viewport: { width: 1280, height: 900 },
    userDataDir,
  };
}
function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}
function getBrandedExecutable(requested) {
  if (process.env.PROMPT_PAUL_BROWSER_EXECUTABLE) return process.env.PROMPT_PAUL_BROWSER_EXECUTABLE;
  const suffix =
    requested === 'edge'
      ? 'Microsoft/Edge/Application/msedge.exe'
      : 'Google/Chrome/Application/chrome.exe';
  return ['C:/Program Files', 'C:/Program Files (x86)']
    .map((base) => `${base}/${suffix}`)
    .find((candidate) => fs.existsSync(candidate));
}
function wrapContextClose(context, afterClose) {
  const closeContext = context.close.bind(context);
  context.close = async () => {
    await captureBrowserDiagnostics(context);
    await closeContext();
    await afterClose?.();
  };
  return context;
}
async function launchTestBrowser(userDataDir, options = {}) {
  const requested = String(
    process.env.PROMPT_PAUL_BROWSER || process.env.PROMPT_PAUL_BROWSER_CHANNEL || ''
  ).toLowerCase();
  if (!requested && !process.env.PROMPT_PAUL_BROWSER_EXECUTABLE && !options.realVisibility) {
    const context = await chromium.launchPersistentContext(
      userDataDir,
      browserLaunchOptions(userDataDir)
    );
    return { context: wrapContextClose(context) };
  }
  const browserName = requested === 'edge' ? 'edge' : 'chrome';
  const executable =
    !requested && !process.env.PROMPT_PAUL_BROWSER_EXECUTABLE && options.realVisibility
      ? chromium.executablePath()
      : getBrandedExecutable(browserName);
  if (!executable) {
    const label = browserName === 'edge' ? 'Microsoft Edge' : 'Google Chrome';
    throw new Error(
      `No ${label} executable was found. ` +
        'Set PROMPT_PAUL_BROWSER_EXECUTABLE to an installed browser.'
    );
  }
  const port = await getFreePort();
  // No display server on headless boxes; Chrome 109+ loads extensions in new headless mode.
  const headlessArgs = process.env.PROMPT_PAUL_HEADLESS === 'true' ? ['--headless=new'] : [];
  const processHandle = spawn(
    executable,
    [
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${port}`,
      '--no-first-run',
      '--no-default-browser-check',
      // Raw CDP lacks Playwright defaults: CI needs no-sandbox and small /dev/shm.
      '--no-sandbox',
      '--disable-dev-shm-usage',
      ...headlessArgs,
    ],
    { stdio: 'ignore', windowsHide: true }
  );
  let browser;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
        noDefaults: options.realVisibility === true,
      });
      break;
    } catch (_) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  if (!browser) {
    processHandle.kill();
    throw new Error(`Could not connect to ${executable} over Chrome DevTools Protocol.`);
  }
  // Chrome/Edge 137+ reject --load-extension, so load unpacked over CDP Extensions.
  const browserCdp = await browser.newBrowserCDPSession();
  const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: extensionLoadPath() });
  const context = browser.contexts()[0];
  if (typeof loaded?.id === 'string' && loaded.id) knownExtensionIds.set(context, loaded.id);
  wrapContextClose(context, async () => {
    await browser.close();
    if (process.platform !== 'win32') {
      processHandle.kill('SIGKILL');
      return;
    }
    try {
      execFileSync('taskkill', ['/pid', String(processHandle.pid), '/t', '/f'], {
        stdio: 'ignore',
      });
    } catch (_) {
      // The browser process is already gone.
    }
  });
  return { context };
}
const MOCK_CHAT_PATH = '/mock-chat';
const MOCK_CHAT_REPLY = 'Mock provider reply: the attached context was received.';
function readMockRequestBody(request) {
  return new Promise((resolve, reject) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        request.destroy();
        reject(new Error('Mock chat request body exceeded 1 MB.'));
      }
    });
    request.on('end', () => resolve(raw));
    request.on('error', reject);
  });
}
function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}
function ssePayload(delta, finishReason) {
  const base = {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture-model',
  };
  const chunk = { ...base, choices: [{ index: 0, delta, finish_reason: null }] };
  const last = { ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] };
  return `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`;
}
function openAiSsePayload(content) {
  return ssePayload({ role: 'assistant', content }, 'stop');
}
function openAiToolCallSsePayload(name, rawArguments = '{}') {
  const call = {
    index: 0,
    id: 'call-mock-1',
    type: 'function',
    function: { name, arguments: rawArguments },
  };
  return ssePayload({ role: 'assistant', tool_calls: [call] }, 'tool_calls');
}
function serveMockChat(request, response, state, requestUrl) {
  const query = requestUrl.searchParams;
  readMockRequestBody(request)
    .then((raw) => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch (_) {
        // Malformed body stays null for the recorded request.
      }
      state.mockRequests.push({
        url: requestUrl.pathname + requestUrl.search,
        hasAuthorization: Boolean(request.headers.authorization),
        body,
      });
      if (
        query.get('reject_named_tools') === '1' &&
        body?.tool_choice &&
        typeof body.tool_choice === 'object'
      ) {
        sendJson(response, 400, { error: { message: 'Named tool choice is unsupported.' } });
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const scriptedTool = query.get('tool');
      if (scriptedTool && state.toolCallsEmitted === 0) {
        state.toolCallsEmitted += 1;
        response.end(openAiToolCallSsePayload(scriptedTool, query.get('tool_args') || '{}'));
        return;
      }
      if (query.get('hold') === '1') {
        state.holdRelease = () => {
          response.write(openAiSsePayload(MOCK_CHAT_REPLY));
          response.end();
        };
        return;
      }
      response.end(openAiSsePayload(MOCK_CHAT_REPLY));
    })
    .catch(() => {
      try {
        response.writeHead(500);
        response.end();
      } catch (_) {
        // Socket already gone; nothing to recover.
      }
    });
}
function sendText(response, status, text) {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  response.end(text);
}
function serveFixture(request, response, state) {
  const requestUrl = new URL(request.url, 'http://127.0.0.1');
  if (request.method === 'POST' && requestUrl.pathname === MOCK_CHAT_PATH) {
    return serveMockChat(request, response, state, requestUrl);
  }
  if (request.method !== 'GET') return sendText(response, 405, 'Method not allowed');
  const requestPath = requestUrl.pathname;
  if (requestPath === '/models') {
    const models = [
      ['fixture-model', 'Fixture tool model (simulated)', ['tools']],
      ['fixture-text-only', 'Fixture text model (simulated)', ['temperature']],
      ['fixture-unknown', 'Fixture unknown model (simulated)'],
    ];
    const data = models.map(([id, name, supported_parameters]) =>
      supported_parameters ? { id, name, supported_parameters } : { id, name }
    );
    sendJson(response, 200, { data });
    return;
  }
  if (requestPath === '/act-site-redirect') {
    response.writeHead(302, { location: `http://localhost:${request.socket.localPort}/form.html` });
    response.end();
    return;
  }
  const fileName = path.basename(requestPath);
  const filePath = path.join(fixtureRoot, fileName);
  const stat =
    fileName.length > 0 && filePath.startsWith(fixtureRoot)
      ? fs.statSync(filePath, { throwIfNoEntry: false })
      : null;
  if (!stat?.isFile()) return sendText(response, 404, 'Not found');
  const headers = fileName.endsWith('.json.gz')
    ? { 'content-type': 'application/json; charset=utf-8', 'content-encoding': 'gzip' }
    : { 'content-type': 'text/html; charset=utf-8' };
  response.writeHead(200, headers);
  response.end(fs.readFileSync(filePath));
}
async function startFixtureServer() {
  const state = { mockRequests: [], holdRelease: null, toolCallsEmitted: 0 };
  const server = http.createServer((request, response) => serveFixture(request, response, state));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: (name) => `http://127.0.0.1:${address.port}/${name}`,
    close: () => new Promise((resolve) => server.close(resolve)),
    mockRequests: () => state.mockRequests.map((entry) => ({ ...entry })),
    resetMockRequests: () => Object.assign(state, { mockRequests: [], toolCallsEmitted: 0 }),
    releaseMockChat: () => {
      const release = state.holdRelease;
      state.holdRelease = null;
      if (release) release();
    },
  };
}
async function isPromptPaulWorker(serviceWorker) {
  if (!serviceWorker) return false;
  try {
    const manifest = await serviceWorker.evaluate(() => chrome.runtime.getManifest());
    return manifest?.name?.includes('Prompt Paul');
  } catch (_) {
    return false;
  }
}
async function getExtensionId(context) {
  const known = knownExtensionIds.get(context);
  if (known) return known;
  for (const serviceWorker of context.serviceWorkers()) {
    if (await isPromptPaulWorker(serviceWorker)) return new URL(serviceWorker.url()).hostname;
  }
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const serviceWorker = await context.waitForEvent('serviceworker', {
      timeout: Math.max(1, deadline - Date.now()),
    });
    if (await isPromptPaulWorker(serviceWorker)) return new URL(serviceWorker.url()).hostname;
  }
  throw new Error('Prompt Paul service worker did not start; check the extension loaded.');
}
async function openHarness(context) {
  try {
    const extensionId = await getExtensionId(context);
    const harness = await context.newPage();
    await harness.goto(`chrome-extension://${extensionId}/tests/browser/extension-harness.html`);
    await expect(harness.locator('#status')).toHaveAttribute('data-ready', 'true');
    if (shouldCaptureDiagnostics()) {
      const config = {
        promptPaulDevDiagnosticsConfigV1: { enabled: true, expiresAt: Date.now() + 86_400_000 },
      };
      await setStorage(harness, config, 'session');
    }
    return harness;
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}
async function startAndInspect(harness, targetUrl, prefix, options = {}) {
  const { multiTab = false, config = {} } = options;
  const started = await harnessCall(harness, 'startRun', targetUrl, multiTab, config);
  expect(started.runId, JSON.stringify(started)).toBeTruthy();
  const state = await runPageTool(harness, started.runId, `${prefix}-state`, 'page_get_state');
  expect(state.error, JSON.stringify(state)).toBeUndefined();
  expect(state.result?.snapshot, JSON.stringify(state)).toBeTruthy();
  return { runId: started.runId, snapshot: state.result.snapshot };
}
async function abortRun(harness, runId) {
  if (!runId) return;
  await harness.evaluate((id) => window.pageActionHarness.abortRun(id), runId);
}
function removeUserDataDir(userDataDir) {
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (_) {
    // Profile lock release may lag CDP disconnect; cleanup failure is non-fatal.
  }
}
async function resetExtensionState(context, harness) {
  await harness.evaluate(() => window.pageActionHarness.abortAllRuns()).catch(() => {});
  for (const page of context.pages()) if (page !== harness) await page.close().catch(() => {});
  await harness.evaluate(async () => {
    await chrome.storage.session.clear();
    await chrome.storage.local.clear();
    await chrome.storage.sync.clear();
  });
}
async function createSharedBrowserContext(tmpPrefix = 'prompt-paul-shared-', options = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  let context;
  try {
    ({ context } = await launchTestBrowser(userDataDir, options));
    const harness = await openHarness(context);
    await resetExtensionState(context, harness);
    return { context, harness, userDataDir };
  } catch (error) {
    if (context) await context.close().catch(() => {});
    removeUserDataDir(userDataDir);
    throw error;
  }
}
async function setActStrictMode(harness, enabled = true) {
  await setStorage(harness, { pageActionsStrictMode: Boolean(enabled) });
}
async function seedBrowserProfile(target, endpoint, options = {}) {
  const {
    profileId = 'fixture-profile',
    name = 'Fixture profile',
    modelName = 'fixture-model',
    apiKey = 'pp-local-fixture-not-a-real-key',
    extra = {},
  } = options;
  await target.evaluate(
    ({ profileId, name, endpoint, apiKey, modelName, extra }) =>
      chrome.storage.local.get(['profiles']).then(({ profiles = [] }) => {
        const next = profiles.filter((profile) => profile.id !== profileId);
        next.push(
          Object.assign(
            { id: profileId, name, provider: 'api', llmEndpoint: endpoint },
            { apiKey, modelName },
            extra
          )
        );
        return chrome.storage.local.set({ profiles: next, lastSelectedProfileId: profileId });
      }),
    { profileId, name, endpoint, apiKey, modelName, extra }
  );
}
function runPageTool(harness, runId, id, name, args = {}) {
  return harness.evaluate(
    ({ runId, id, name, args }) => window.pageActionHarness.executeTool(runId, id, name, args),
    { runId, id, name, args }
  );
}
function runDirectPageAction(harness, url, runId, action, args = {}) {
  return harness.evaluate(
    ({ url, runId, action, args }) =>
      window.pageActionHarness.directAction(url, runId, action, args),
    { url, runId, action, args }
  );
}
function pageToolRunner(harness, runId) {
  const run = (id, name, args = {}) => runPageTool(harness, runId, id, name, args);
  run.click = (id, snapshot, element, extra) =>
    run(id, 'page_click', targetArgs(snapshot, element, extra));
  run.input = (id, snapshot, element, text, extra) =>
    run(id, 'page_input', targetArgs(snapshot, element, { text, ...extra }));
  run.setValue = (id, snapshot, element, value, extra) =>
    run(id, 'page_set_value', targetArgs(snapshot, element, { value, ...extra }));
  run.keypress = (id, snapshot, element, key, extra) =>
    run(id, 'page_keypress', targetArgs(snapshot, element, { key, ...extra }));
  run.launch = (id, name, args = {}) => launchPageTool(harness, runId, id, name, args);
  run.launchClick = (id, snapshot, element, extra) =>
    run.launch(id, 'page_click', targetArgs(snapshot, element, extra));
  run.launchInput = (id, snapshot, element, text, extra) =>
    run.launch(id, 'page_input', targetArgs(snapshot, element, { text, ...extra }));
  return run;
}
function directRunner(harness, url, runId) {
  const run = (action, args = {}) => runDirectPageAction(harness, url, runId, action, args);
  run.state = () => run('page_get_state');
  run.click = (snapshot, element, extra) => run('page_click', targetArgs(snapshot, element, extra));
  run.input = (snapshot, element, text, extra) =>
    run('page_input', targetArgs(snapshot, element, { text, ...extra }));
  run.setValue = (snapshot, element, value, extra) =>
    run('page_set_value', targetArgs(snapshot, element, { value, ...extra }));
  run.keypress = (snapshot, element, key, extra) =>
    run('page_keypress', targetArgs(snapshot, element, { key, ...extra }));
  return run;
}
function getToolResult(harness, runId, toolId) {
  return harnessCall(harness, 'getToolResult', runId, toolId);
}
function launchPageTool(harness, runId, id, name, args = {}) {
  return harness.evaluate(
    ({ runId, id, name, args }) => {
      void window.pageActionHarness.executeTool(runId, id, name, args);
      return true;
    },
    { runId, id, name, args }
  );
}
async function waitForToolResult(harness, runId, toolId, expected = {}) {
  await expect.poll(() => getToolResult(harness, runId, toolId)).toMatchObject(expected);
  return getToolResult(harness, runId, toolId);
}
async function startScriptedProvider(options = {}) {
  const {
    reply = 'Fixture reply.',
    recordAuthorization = false,
    chatMode = 'ok',
    path = '/chat',
    mode = 'normal',
    buildResponse = null,
    summarize = null,
  } = options;
  const state = {
    chatMode,
    mode,
    modelRequests: 0,
    recordAuthorization,
    reply,
    chatRequests: [],
    requests: [],
  };
  const held = [];
  const buildPayload = (entry) =>
    buildResponse ? buildResponse(entry) : openAiSsePayload(state.reply);
  const SSE = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
  function handleChat(body, request, response) {
    state.chatRequests.push(
      state.recordAuthorization
        ? { hasAuthorization: Boolean(request.headers.authorization), body }
        : body
    );
    const entry = { index: state.requests.length, mode: state.mode, body };
    if (summarize) Object.assign(entry, summarize(body));
    state.requests.push(entry);
    if (state.chatMode === 'fail' || state.mode === 'fail') {
      sendJson(response, 401, { error: { message: 'Simulated provider failure.' } });
      return;
    }
    if (state.mode === 'disconnect') {
      request.socket.destroy();
      return;
    }
    if (state.mode === 'held') {
      response.on('error', () => {});
      response.writeHead(200, { ...SSE, connection: 'keep-alive' });
      response.flushHeaders?.();
      held.push({ entry, response, released: false });
      return;
    }
    try {
      const payload = buildPayload(entry);
      response.writeHead(200, SSE);
      response.end(payload);
    } catch (error) {
      entry.error = error.message;
      if (!response.headersSent) sendJson(response, 500, { error: error.message });
      else response.end();
    }
  }
  const server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && requestUrl.pathname === '/models') {
      state.modelRequests += 1;
      sendJson(response, 200, {
        data: [{ id: 'fixture-model', supported_parameters: ['tools', 'temperature'] }],
      });
      return;
    }
    if (request.method !== 'POST' || requestUrl.pathname !== path) {
      sendJson(response, 404, { error: 'Not found.' });
      return;
    }
    readMockRequestBody(request)
      .then((raw) => handleChat(JSON.parse(raw), request, response))
      .catch(() => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  function releaseHeld() {
    let sent = 0;
    for (const holder of held) {
      if (holder.released) continue;
      holder.released = true;
      const { response } = holder;
      if (response.destroyed || response.closed || response.writableEnded) continue;
      try {
        response.end(buildPayload(holder.entry));
        sent += 1;
      } catch (error) {
        holder.entry.error = error.message;
      }
    }
    return sent;
  }
  async function close() {
    for (const holder of held) holder.response.destroy();
    server.closeAllConnections?.();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2_000).unref?.();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return {
    endpoint: `http://127.0.0.1:${port}${path}`,
    state,
    requests: state.requests,
    setMode: (nextMode) => (state.mode = nextMode),
    releaseHeld,
    close,
  };
}
function scriptedProviderSuite(options = {}) {
  const {
    providerOptions = {},
    profileId = 'fixture-profile',
    name = 'Fixture profile',
    seed = true,
  } = options;
  const state = { server: null, shared: null };
  const seedProfile = (overrides = {}) =>
    seedBrowserProfile(state.shared.harness, state.server.endpoint, {
      profileId,
      name,
      ...overrides,
    });
  return {
    get state() {
      return state.server?.state;
    },
    seedProfile,
    beforeEach: async ({ shared }) => {
      state.shared = shared;
      state.server = await startScriptedProvider(providerOptions);
      if (seed) await seedProfile();
    },
    afterEach: async () => {
      await state.server?.close();
      state.server = null;
    },
  };
}
function harnessCall(harness, method, ...args) {
  return harness.evaluate(({ method, args }) => window.pageActionHarness[method](...args), {
    method,
    args,
  });
}
async function waitForConfirmation(harness, runId, expected = {}) {
  await expect.poll(() => harnessCall(harness, 'getConfirmation', runId)).toMatchObject(expected);
  return harnessCall(harness, 'getConfirmation', runId);
}
function resolveConfirmation(
  harness,
  url,
  runId,
  approved = true,
  approveAll = false,
  overrides = {}
) {
  return harnessCall(harness, 'resolveConfirmation', url, runId, approved, approveAll, overrides);
}
async function openPage(context, url) {
  const page = await context.newPage();
  if (url) await page.goto(url);
  return page;
}
async function openOptionsPage(context, harness, tabId = null) {
  const url = `chrome-extension://${new URL(harness.url()).hostname}/options.html`;
  const page = await openPage(context, url);
  if (tabId) await page.locator(`#${tabId}`).click();
  return page;
}
function setStorage(target, values, area = 'local') {
  return target.evaluate(
    ({ values, area }) => new Promise((resolve) => chrome.storage[area].set(values, resolve)),
    { values, area }
  );
}
function getStorage(target, keys, area = 'local') {
  return target.evaluate(({ keys, area }) => chrome.storage[area].get(keys), { keys, area });
}
function findElement(snapshot, predicate, message = JSON.stringify(snapshot?.elements)) {
  const element = snapshot?.elements?.find(predicate);
  expect(element, message).toBeTruthy();
  return element;
}
function elementByLabel(snapshot, label, message) {
  return findElement(snapshot, (element) => element.label === label, message);
}
function targetArgs(snapshot, element, extra = {}) {
  return { snapshotId: snapshot.snapshotId, index: element.index, ...extra };
}
function waitForChatState(chat, state, timeout) {
  const options = timeout === undefined ? undefined : { timeout };
  return expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', state, options);
}
async function sendChatMessage(chat, text, { state = 'complete', timeout = 45_000 } = {}) {
  if (text !== null) await chat.locator('#user-input').fill(text);
  await chat.locator('#send-button').click();
  if (state) await waitForChatState(chat, state, timeout);
}
function lastUserText(request) {
  const messages = request.body?.messages || request.messages || [];
  const content = [...messages].reverse().find((message) => message.role === 'user')?.content;
  if (typeof content === 'string') return content;
  return (content || [])
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}
function dispatchDocumentDrop(page, files) {
  return page.evaluate(
    (payload) => {
      const dropped = payload.files.map(
        ({ name, type, text, bytes }) =>
          new File([typeof bytes === 'number' ? new Uint8Array(bytes) : text], name, { type })
      );
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { files: dropped } });
      document.dispatchEvent(event);
    },
    { files }
  );
}
function seedSkillRecords(count) {
  return Array.from({ length: count }, (_, index) => ({
    name: `seed-${index}`,
    skillMd: `---\nname: seed-${index}\ndescription: Seed skill ${index}\n---\n\nSeed body ${index}.`,
    lastUpdated: '2026-01-01T00:00:00.000Z',
  }));
}
async function openChatPage(context, harness) {
  const chat = await openPage(
    context,
    `chrome-extension://${new URL(harness.url()).hostname}/chat.html`
  );
  await chat.waitForSelector('#user-input', { timeout: 20000 });
  await expect(chat.locator('#quick-actions-row')).not.toBeHidden({ timeout: 20000 });
  await expect(chat.locator('#quick-actions-row > *').first()).toBeAttached({ timeout: 20000 });
  return chat;
}
function setupSharedBrowserSuite(test, prefix, hooks = {}) {
  const state = { shared: null, fixtureServer: null };
  const shared = {
    get context() {
      return state.shared.context;
    },
    get harness() {
      return state.shared.harness;
    },
    openChat: () => openChatPage(state.shared.context, state.shared.harness),
  };
  const fixtureServer =
    hooks.withFixtureServer === false
      ? null
      : new Proxy({}, { get: (_, prop) => state.fixtureServer[prop] });
  const hookContext = { shared, fixtureServer };
  test.beforeAll(async () => {
    if (fixtureServer) state.fixtureServer = await startFixtureServer();
    state.shared = await createSharedBrowserContext(prefix);
    await hooks.beforeAll?.(hookContext);
  });
  test.afterAll(async () => {
    await closeSharedBrowserContext(state.shared);
    await state.fixtureServer?.close();
    await hooks.afterAll?.(hookContext);
  });
  test.beforeEach(async () => {
    await resetExtensionState(state.shared.context, state.shared.harness);
    await hooks.beforeEach?.(hookContext);
  });
  test.afterEach(async () => {
    await resetExtensionState(state.shared.context, state.shared.harness);
    await hooks.afterEach?.(hookContext);
  });
  return { shared, fixtureServer };
}
async function closeSharedBrowserContext(shared) {
  if (!shared) return;
  await shared.context?.close().catch(() => {});
  removeUserDataDir(shared.userDataDir);
}
module.exports = {
  abortRun,
  directRunner,
  dispatchDocumentDrop,
  elementByLabel,
  findElement,
  fixtureUrl: (server, name) => server.url(name),
  getStorage,
  getToolResult,
  harnessCall,
  lastUserText,
  launchPageTool,
  launchTestBrowser,
  openAiSsePayload,
  openAiToolCallSsePayload,
  openHarness,
  openOptionsPage,
  openPage,
  pageToolRunner,
  removeUserDataDir,
  resolveConfirmation,
  runDirectPageAction,
  runPageTool,
  scriptedProviderSuite,
  seedBrowserProfile,
  seedSkillRecords,
  sendChatMessage,
  setActStrictMode,
  setStorage,
  setupSharedBrowserSuite,
  startAndInspect,
  startScriptedProvider,
  startFixtureServer,
  targetArgs,
  waitForChatState,
  waitForConfirmation,
  waitForToolResult,
};
