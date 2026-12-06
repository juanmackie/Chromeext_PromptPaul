/**
 * @fileoverview Real-browser coverage for document drop attachments. A dropped
 * .txt/.md/.csv/.json file attaches as a bounded text document in the composer
 * tray without any provider request; it is sent only when the user sends a
 * prompt, through the structured `document` context; a second drop asks for an
 * explicit Replace or Keep choice. All waits are deterministic (selectors,
 * run-state attributes, and polling) — no fixed sleeps.
 * @module documentDropBrowserSpec
 */

const { expect, test } = require('@playwright/test');
const {
  closeSharedBrowserContext,
  createSharedBrowserContext,
  fixtureUrl,
  resetExtensionState,
  startFixtureServer,
} = require('./browserTestSupport.js');

/** Maximum document characters mirrored from ChatMedia (200k). */
const MAX_DOCUMENT_CHARS = 200_000;
let fixtureServer;
let shared;

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
  shared = await createSharedBrowserContext('prompt-paul-document-drop-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
});

/** Open the chat surface once its composer and drop listener are ready. */
async function openChat() {
  const extensionId = new URL(shared.harness.url()).hostname;
  const chat = await shared.context.newPage();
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

/**
 * Deliver files to the chat drop handler with a synthetic event that carries the
 * File objects in `e.dataTransfer.files` (Chromium does not populate `.files` on
 * spread DataTransfer objects for programmatic drops).
 */
function dispatchDocumentDrop(page, files) {
  return page.evaluate(
    (payload) => {
      const dropped = payload.files.map(({ name, type, text, bytes }) => {
        const content = typeof bytes === 'number' ? new Uint8Array(bytes) : text;
        return new File([content], name, { type });
      });
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { files: dropped } });
      document.dispatchEvent(event);
    },
    { files }
  );
}

/** Track page-initiated fetch/XHR URLs so a test can assert zero network use. */
async function trackNetworkCalls(chat) {
  await chat.evaluate(() => {
    window.__ppNetworkCalls = [];
    const originalFetch = window.fetch && window.fetch.bind(window);
    if (originalFetch) {
      window.fetch = (...args) => {
        const target = args[0];
        window.__ppNetworkCalls.push(String(target && target.url ? target.url : target));
        return originalFetch(...args);
      };
    }
    const originalOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      window.__ppNetworkCalls.push(String(url));
      return originalOpen.apply(this, arguments);
    };
  });
}

/** Seed a usable API profile pointing at the local fixture server. */
async function seedLocalProfile(chat, endpointUrl) {
  await chat.evaluate((endpoint) => {
    return chrome.storage.local.get(['profiles']).then(({ profiles = [] }) => {
      const next = profiles.filter((profile) => profile.id !== 'doc-drop-e2e');
      next.push({
        id: 'doc-drop-e2e',
        name: 'Doc drop fixture',
        provider: 'api',
        llmEndpoint: endpoint,
        // Fixture-only placeholder; never a real credential.
        apiKey: 'pp-local-fixture-not-a-real-key',
        modelName: 'fixture-model',
      });
      return chrome.storage.local.set({
        profiles: next,
        lastSelectedProfileId: 'doc-drop-e2e',
      });
    });
  }, endpointUrl);
}

/** Read the structured request identity bound to the latest user message. */
async function readLastUserIdentity(chat) {
  return chat.evaluate(() => {
    const messages = document.querySelectorAll('.message.user-message');
    const request = messages[messages.length - 1].requestIdentity;
    return {
      instruction: request.instruction,
      contextType: request.context ? request.context.type : null,
      documentName:
        request.context && request.context.metadata ? request.context.metadata.name : null,
      hasDocumentText:
        Boolean(request.context) &&
        typeof request.context.text === 'string' &&
        request.context.text.length > 0,
    };
  });
}

test('a dropped document attaches locally, is sent as structured context, and can be removed', async () => {
  const chat = await openChat();
  await trackNetworkCalls(chat);
  fixtureServer.resetMockRequests();
  const before = await chat.evaluate(() => window.__ppNetworkCalls.length);

  await dispatchDocumentDrop(chat, [
    { name: 'notes.txt', type: 'text/plain', text: 'line one\nline two\nline three' },
  ]);
  const strip = chat.locator('#document-strip');
  await expect(strip).toBeVisible();
  await expect(chat.locator('#document-title')).toHaveText('notes.txt');
  await expect(chat.locator('#document-details')).toContainText('3 lines');
  await expect(chat.locator('#document-details')).not.toContainText('truncated');
  await expect(chat.locator('#document-remove-button')).toBeVisible();

  // Dropping never starts a run: the composer stays idle and nothing is fetched.
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'idle');
  expect(await chat.evaluate(() => window.__ppNetworkCalls.length)).toBe(before);
  expect(fixtureServer.mockRequests()).toEqual([]);
  // A pending document counts as attached context: no starter actions.
  await expect(chat.locator('#quick-actions-row')).not.toContainText('Summarize page');

  // Remove detaches the pending document and its empty tray.
  await chat.locator('#document-remove-button').click();
  await expect(strip).toBeHidden();
  await expect(chat.locator('#context-tray')).toBeHidden();

  // The fixture endpoint only serves GETs, so the run POST fails fast: the
  // deterministic, credential-free "failed submission" case.
  await seedLocalProfile(chat, fixtureUrl(fixtureServer, 'fixture-model'));
  await dispatchDocumentDrop(chat, [
    { name: 'notes.txt', type: 'text/plain', text: 'Diego owns the migration.' },
  ]);
  await expect(chat.locator('#document-title')).toHaveText('notes.txt');
  await chat.locator('#user-input').fill('Who owns the migration?');
  await chat.locator('#send-button').click();
  await expect(chat.locator('#input-area')).toHaveAttribute('data-run-state', 'error', {
    timeout: 45000,
  });
  await expect(chat.locator('.message.user-message').last()).toContainText(
    'Who owns the migration?'
  );
  // The bound identity is the structured document context, composed through
  // composeUserPrompt: metadata name plus bounded text.
  expect(await readLastUserIdentity(chat)).toEqual({
    instruction: 'Who owns the migration?',
    contextType: 'document',
    documentName: 'notes.txt',
    hasDocumentText: true,
  });
  // A failed submission retains the attachment for the next send.
  await expect(strip).toBeVisible();
  await expect(chat.locator('#document-title')).toHaveText('notes.txt');

  await dispatchDocumentDrop(chat, [{ name: 'other.txt', type: 'text/plain', text: 'ignored' }]);
  await expect(chat.locator('#document-title')).toHaveText('Replace attached document?');
  await chat.locator('#document-keep-button').click();
  await expect(chat.locator('#document-title')).toHaveText('notes.txt');
});

test('a second document needs an explicit choice, and invalid or oversized files never attach', async () => {
  const chat = await openChat();
  await dispatchDocumentDrop(chat, [{ name: 'first.txt', type: 'text/plain', text: 'one' }]);
  await expect(chat.locator('#document-title')).toHaveText('first.txt');

  // A second drop must not silently replace the attached document.
  await dispatchDocumentDrop(chat, [{ name: 'second.txt', type: 'text/plain', text: 'two' }]);
  await expect(chat.locator('#document-title')).toHaveText('Replace attached document?');
  await expect(chat.locator('#document-replace-button')).toBeVisible();
  await chat.locator('#document-replace-button').click();
  await expect(chat.locator('#document-title')).toHaveText('second.txt');
  await expect(chat.locator('#document-conflict-actions')).toBeHidden();

  // Unsupported binary with an empty MIME type (a typical Windows drop).
  await chat.locator('#document-remove-button').click();
  await dispatchDocumentDrop(chat, [{ name: 'app.exe', type: '', text: 'MZ' }]);
  await expect(
    chat.locator('.message.system-message').filter({ hasText: 'Unsupported file type' })
  ).toBeVisible();
  await expect(chat.locator('#document-strip')).toBeHidden();

  // Beyond the 20 MB ceiling.
  await dispatchDocumentDrop(chat, [
    { name: 'big.csv', type: 'text/csv', bytes: 21 * 1024 * 1024 },
  ]);
  await expect(
    chat.locator('.message.system-message').filter({ hasText: 'max 20 MB' })
  ).toBeVisible();
  await expect(chat.locator('#document-strip')).toBeHidden();

  // Beyond the text budget but inside the size ceiling: attach truncated, and
  // say so instead of silently cutting the document.
  await dispatchDocumentDrop(chat, [
    { name: 'big.md', type: 'text/markdown', text: 'x'.repeat(MAX_DOCUMENT_CHARS + 500) },
  ]);
  await expect(chat.locator('#document-strip')).toBeVisible();
  await expect(chat.locator('#document-title')).toHaveText('big.md');
  await expect(chat.locator('#document-details')).toContainText(
    'truncated to fit the context budget'
  );
});
