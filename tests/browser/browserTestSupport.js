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
// Extension ids returned by Extensions.loadUnpacked, so a test never has to
// win a race against a service worker that may start lazily.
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
  const workers = context.serviceWorkers();
  for (const worker of workers) {
    if (!(await isPromptPaulWorker(worker))) continue;
    try {
      const trace = await worker.evaluate(async () => globalThis.promptPaulDevDiagnostics?.get?.());
      fs.mkdirSync(diagnosticsDirectory(), { recursive: true });
      const fileName = `trace-${process.pid}-${String(++diagnosticsCaptureIndex).padStart(3, '0')}.json`;
      fs.writeFileSync(
        path.join(diagnosticsDirectory(), fileName),
        JSON.stringify(trace || { schemaVersion: 1, entries: [] }, null, 2)
      );
    } catch (_) {
      // The worker may be gone during browser shutdown; test cleanup remains best effort.
    }
    return;
  }
}
function browserLaunchOptions(userDataDir) {
  return {
    // Chromium disables extension service workers in legacy headless mode.
    // Keep headed mode as the default for real extension coverage. Headless
    // runs use the full Chromium build (new headless mode), which loads
    // extensions; the default headless shell does not.
    headless: process.env.PROMPT_PAUL_HEADLESS === 'true' ? true : false,
    channel: process.env.PROMPT_PAUL_HEADLESS === 'true' ? 'chromium' : undefined,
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
  if (process.env.PROMPT_PAUL_BROWSER_EXECUTABLE) {
    return process.env.PROMPT_PAUL_BROWSER_EXECUTABLE;
  }
  const candidates =
    requested === 'edge'
      ? [
          'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        ]
      : [
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
        ];
  return candidates.find((candidate) => fs.existsSync(candidate));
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
    const closeContext = context.close.bind(context);
    context.close = async () => {
      await captureBrowserDiagnostics(context);
      await closeContext();
    };
    return { context };
  }
  const executable =
    !requested && !process.env.PROMPT_PAUL_BROWSER_EXECUTABLE && options.realVisibility
      ? chromium.executablePath()
      : getBrandedExecutable(requested === 'edge' ? 'edge' : 'chrome');
  if (!executable) {
    throw new Error(
      `No ${requested === 'edge' ? 'Microsoft Edge' : 'Google Chrome'} executable was found. ` +
        'Set PROMPT_PAUL_BROWSER_EXECUTABLE to an installed browser.'
    );
  }
  const port = await getFreePort();
  const headlessArgs =
    process.env.PROMPT_PAUL_HEADLESS === 'true'
      ? // No display server (for example a headless Linux box without
        // Xvfb). Chrome 109+ supports extensions in the new headless
        // mode, so the benchmark and browser tests can load Prompt Paul.
        ['--headless=new']
      : [];
  const processHandle = spawn(
    executable,
    [
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${port}`,
      '--no-first-run',
      '--no-default-browser-check',
      // The raw CDP path does not inherit Playwright's launch defaults. CI
      // containers disable user namespaces and have a small /dev/shm.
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
  // Chrome 137+ and equivalent Edge builds reject --load-extension for
  // security reasons. The CDP Extensions domain is the supported path for
  // loading an unpacked directory in those real browsers.
  const browserCdp = await browser.newBrowserCDPSession();
  const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: extensionLoadPath() });
  const context = browser.contexts()[0];
  if (typeof loaded?.id === 'string' && loaded.id) knownExtensionIds.set(context, loaded.id);
  const closeContext = context.close.bind(context);
  context.close = async () => {
    await captureBrowserDiagnostics(context);
    await closeContext();
    await browser.close();
    if (process.platform === 'win32') {
      // Best effort: browser.close() usually exits the process first, and
      // taskkill reports an already-dead pid as a non-zero status. Teardown
      // must never fail a test whose assertions already passed.
      try {
        execFileSync('taskkill', ['/pid', String(processHandle.pid), '/t', '/f'], {
          stdio: 'ignore',
        });
      } catch (_) {
        // The browser process is already gone.
      }
    } else {
      processHandle.kill('SIGKILL');
    }
  };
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
function openAiSsePayload(content) {
  const base = {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture-model',
  };
  const first = {
    ...base,
    choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
  };
  const last = { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
  return `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`;
}
function openAiToolCallSsePayload(name, rawArguments = '{}') {
  const base = {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture-model',
  };
  const call = {
    ...base,
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call-mock-1',
              type: 'function',
              function: { name, arguments: rawArguments },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
  const last = { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] };
  return `data: ${JSON.stringify(call)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`;
}
function serveMockChat(request, response, state, requestUrl) {
  readMockRequestBody(request)
    .then((raw) => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch (_) {
        body = null;
      }
      state.mockRequests.push({
        url: requestUrl.pathname + requestUrl.search,
        hasAuthorization: Boolean(request.headers.authorization),
        body,
      });
      if (
        requestUrl.searchParams.get('reject_named_tools') === '1' &&
        body?.tool_choice &&
        typeof body.tool_choice === 'object'
      ) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Named tool choice is unsupported.' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const scriptedTool = requestUrl.searchParams.get('tool');
      if (scriptedTool && state.toolCallsEmitted === 0) {
        // One scripted call, then the ordinary reply: the harness exercises the
        // real loop instead of a single canned turn.
        state.toolCallsEmitted += 1;
        response.end(
          openAiToolCallSsePayload(scriptedTool, requestUrl.searchParams.get('tool_args') || '{}')
        );
        return;
      }
      if (requestUrl.searchParams.get('hold') === '1') {
        // Hold the stream open so tests can observe in-flight run state;
        // releaseMockChat() completes the deterministic reply.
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
function serveFixture(request, response, state) {
  const requestUrl = new URL(request.url, 'http://127.0.0.1');
  if (request.method === 'POST' && requestUrl.pathname === MOCK_CHAT_PATH) {
    serveMockChat(request, response, state, requestUrl);
    return;
  }
  if (request.method !== 'GET') {
    response.writeHead(405);
    response.end('Method not allowed');
    return;
  }
  const requestPath = requestUrl.pathname;
  if (requestPath === '/models') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        data: [
          {
            id: 'fixture-model',
            name: 'Fixture tool model (simulated)',
            supported_parameters: ['tools'],
          },
          {
            id: 'fixture-text-only',
            name: 'Fixture text model (simulated)',
            supported_parameters: ['temperature'],
          },
          { id: 'fixture-unknown', name: 'Fixture unknown model (simulated)' },
        ],
      })
    );
    return;
  }
  if (requestPath === '/act-site-redirect') {
    response.writeHead(302, { location: `http://localhost:${request.socket.localPort}/form.html` });
    response.end();
    return;
  }
  const fileName = path.basename(requestPath);
  const filePath = path.join(fixtureRoot, fileName);
  let isFile;
  try {
    isFile =
      fileName.length > 0 &&
      filePath.startsWith(fixtureRoot) &&
      fs.existsSync(filePath) &&
      fs.statSync(filePath).isFile();
  } catch (_) {
    isFile = false;
  }
  if (!isFile) {
    response.writeHead(404);
    response.end('Not found');
    return;
  }
  if (fileName.endsWith('.json.gz')) {
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-encoding': 'gzip',
    });
  } else {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  }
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
    resetMockRequests: () => {
      state.mockRequests = [];
      state.toolCallsEmitted = 0;
    },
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
  throw new Error(
    'Prompt Paul service worker did not start; verify the browser loaded the unpacked extension.'
  );
}
async function openHarness(context) {
  try {
    const extensionId = await getExtensionId(context);
    const harness = await context.newPage();
    await harness.goto(`chrome-extension://${extensionId}/tests/browser/extension-harness.html`);
    await expect(harness.locator('#status')).toHaveAttribute('data-ready', 'true');
    if (shouldCaptureDiagnostics()) {
      await harness.evaluate(async () => {
        await chrome.storage.session.set({
          promptPaulDevDiagnosticsConfigV1: {
            enabled: true,
            expiresAt: Date.now() + 24 * 60 * 60 * 1_000,
          },
        });
      });
    }
    return harness;
  } catch (error) {
    // A browser whose harness never opened cannot be driven by the test, and
    // several callers invoke openHarness before their try/finally. Close it
    // here so one failed test cannot leak a process and starve later launches.
    await context.close().catch(() => {});
    throw error;
  }
}
async function startAndInspect(harness, targetUrl, prefix) {
  const started = await harness.evaluate(
    ({ targetUrl }) => window.pageActionHarness.startRun(targetUrl),
    { targetUrl }
  );
  expect(started.runId, JSON.stringify(started)).toBeTruthy();
  const state = await harness.evaluate(
    ({ runId, prefix }) =>
      window.pageActionHarness.executeTool(runId, `${prefix}-state`, 'page_get_state', {}),
    { runId: started.runId, prefix }
  );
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
    // Chrome may release profile locks just after the CDP disconnect. The
    // profile is disposable test data, so cleanup failure is non-fatal.
  }
}
async function resetExtensionState(context, harness) {
  await harness.evaluate(() => window.pageActionHarness.abortAllRuns()).catch(() => {});
  // Close first so no closing page writes storage after the clear below.
  await Promise.all(
    context
      .pages()
      .filter((page) => page !== harness)
      .map((page) => page.close().catch(() => {}))
  );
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
  await harness.evaluate(
    (value) => chrome.storage.local.set({ pageActionsStrictMode: Boolean(value) }),
    enabled
  );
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
        next.push({
          id: profileId,
          name,
          provider: 'api',
          llmEndpoint: endpoint,
          apiKey,
          modelName,
          ...extra,
        });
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
async function startScriptedProvider(options = {}) {
  const {
    reply = 'Fixture reply.',
    recordAuthorization = false,
    modelsMode = 'ok',
    chatMode = 'ok',
  } = options;
  const state = {
    modelsMode,
    chatMode,
    modelRequests: 0,
    recordAuthorization,
    reply,
    chatRequests: [],
    sockets: new Set(),
  };
  const server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && requestUrl.pathname === '/models') {
      state.modelRequests += 1;
      if (state.modelsMode === 'fail') {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Invalid API key.' } }));
        return;
      }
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
          // Malformed fixture requests still record their presence for assertions.
        }
        if (state.recordAuthorization) {
          state.chatRequests.push({
            hasAuthorization: Boolean(request.headers.authorization),
            body,
          });
        } else {
          state.chatRequests.push(body);
        }
        if (state.chatMode === 'fail') {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'Simulated provider failure.' } }));
          return;
        }
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        response.end(openAiSsePayload(state.reply));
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
function harnessCall(harness, method, ...args) {
  return harness.evaluate(({ method, args }) => window.pageActionHarness[method](...args), {
    method,
    args,
  });
}
async function openChatPage(context, harness) {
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
function setupSharedBrowserSuite(test, prefix, hooks = {}) {
  const state = { shared: null, fixtureServer: null };
  const context = {
    get shared() {
      return state.shared;
    },
    get fixtureServer() {
      return state.fixtureServer;
    },
  };
  test.beforeAll(async () => {
    if (hooks.withFixtureServer !== false) state.fixtureServer = await startFixtureServer();
    state.shared = await createSharedBrowserContext(prefix);
    await hooks.beforeAll?.(context);
  });
  test.afterAll(async () => {
    await closeSharedBrowserContext(state.shared);
    await state.fixtureServer?.close();
    await hooks.afterAll?.(context);
  });
  test.beforeEach(async () => {
    await resetExtensionState(state.shared.context, state.shared.harness);
    await hooks.beforeEach?.(context);
  });
  if (hooks.afterEach) test.afterEach(async () => hooks.afterEach(context));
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
      : {
          url: (name) => state.fixtureServer.url(name),
          mockRequests: () => state.fixtureServer.mockRequests(),
          resetMockRequests: () => state.fixtureServer.resetMockRequests(),
          releaseMockChat: () => state.fixtureServer.releaseMockChat(),
          close: () => state.fixtureServer.close(),
        };
  return { shared, fixtureServer };
}
async function closeSharedBrowserContext(shared) {
  if (!shared) return;
  await shared.context?.close().catch(() => {});
  removeUserDataDir(shared.userDataDir);
}
module.exports = {
  abortRun,
  closeSharedBrowserContext,
  createSharedBrowserContext,
  extensionLoadPath,
  fixtureUrl: (server, name) => server.url(name),
  getBrandedExecutable,
  harnessCall,
  launchTestBrowser,
  openAiSsePayload,
  openAiToolCallSsePayload,
  openChatPage,
  openHarness,
  removeUserDataDir,
  resetExtensionState,
  runDirectPageAction,
  runPageTool,
  seedBrowserProfile,
  setActStrictMode,
  setupSharedBrowserSuite,
  startAndInspect,
  startScriptedProvider,
  startFixtureServer,
};
