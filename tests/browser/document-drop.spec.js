const { expect, test } = require('@playwright/test');
const {
  fixtureUrl,
  setupSharedBrowserSuite,
  seedBrowserProfile,
} = require('./browserTestSupport.js');
const MAX_DOCUMENT_CHARS = 200_000;
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-document-drop-', {});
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
const seedLocalProfile = (chat, endpointUrl) =>
  seedBrowserProfile(chat, endpointUrl, { profileId: 'doc-drop-e2e', name: 'Doc drop fixture' });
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
  const chat = await shared.openChat();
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
  const chat = await shared.openChat();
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
