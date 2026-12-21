/**
 * @fileoverview Real-browser coverage for the optional page-scoped notch: the
 * quick-action panel, pinned actions, theme following, drag persistence and
 * dictation, plus the Act activity feedback that must appear on demand while the
 * notch stays disabled. No fixed sleeps: the dictation path waits for the page's
 * speech-recognition instance to exist before it delivers a transcript.
 * @module notchBrowserSpec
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
  shared = await createSharedBrowserContext('prompt-paul-notch-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
});

const host = () => '[data-prompt-paul-notch-host]';

test('shows an isolated quick-action notch, persists its position and dictates', async () => {
  const target = await shared.context.newPage();
  await target.goto(fixtureUrl(fixtureServer, 'form.html'));
  await expect(target.locator(host())).toHaveCount(0);
  await shared.harness.evaluate(
    () =>
      new Promise((resolve) =>
        chrome.storage.sync.set({ themePreference: 'light', darkTheme: false }, resolve)
      )
  );
  await shared.harness.evaluate(
    () =>
      new Promise((resolve) =>
        chrome.storage.local.set(
          {
            profiles: [
              {
                id: 'default',
                provider: 'api',
                modelName: 'openrouter/free',
                reasoningLevel: 'high',
              },
            ],
            lastSelectedProfileId: 'default',
            instructions: [
              { id: 'pinned-summarize', name: 'Summarize cleanly', content: 'Summarize this.' },
              { id: 'pinned-proofread', name: 'Proofread text', content: 'Proofread this.' },
              { id: 'pinned-explain', name: 'Explain simply', content: 'Explain this.' },
              { id: 'pinned-formal', name: 'Make formal', content: 'Make this formal.' },
              { id: 'pinned-short', name: 'Shorten text', content: 'Shorten this.' },
            ],
            pinnedQuickActions: [
              'pinned-summarize',
              'pinned-proofread',
              'pinned-explain',
              'pinned-formal',
              'pinned-short',
            ],
          },
          resolve
        )
      )
  );

  const options = await shared.context.newPage();
  await options.goto(`chrome-extension://${new URL(shared.harness.url()).hostname}/options.html`);
  await options.locator('#tab-act').click();
  await options.locator('#notchEnabledToggle').check();
  await options.locator('#saveNotch').click();
  await expect(options.locator('#notchSaveStatus')).toHaveText('Notch is on.');

  const notchHost = target.locator(host());
  await expect(notchHost).toHaveCount(1);
  const shell = notchHost.locator('.notch-shell');
  await expect(shell).toHaveAttribute('data-theme', 'light');
  await expect(notchHost.locator('.notch-model-status')).toHaveText('API · openrouter/free · high');

  // The notch follows the saved theme, including the system preference.
  await shared.harness.evaluate(
    () =>
      new Promise((resolve) =>
        chrome.storage.sync.set({ themePreference: 'dark', darkTheme: true }, resolve)
      )
  );
  await expect(shell).toHaveAttribute('data-theme', 'dark');
  await shared.harness.evaluate(
    () =>
      new Promise((resolve) =>
        chrome.storage.sync.set({ themePreference: 'system', darkTheme: false }, resolve)
      )
  );
  await target.emulateMedia({ colorScheme: 'dark' });
  await expect(shell).toHaveAttribute('data-theme', 'dark');
  await target.emulateMedia({ colorScheme: 'light' });
  await expect(shell).toHaveAttribute('data-theme', 'light');

  // Horizontal centering, resolved from the viewport the browser actually gave us.
  const hostBox = await notchHost.boundingBox();
  expect(hostBox).not.toBeNull();
  const initialCenter = hostBox.x + hostBox.width / 2;
  const viewportWidth = target.viewportSize()?.width || (await target.evaluate(() => innerWidth));
  expect(initialCenter).toBeCloseTo(viewportWidth / 2, 0);
  expect(hostBox.y).toBeLessThan(50);

  // Dragging the rail stores the new position and survives a reload.
  const rail = notchHost.locator('.notch-rail');
  const dragRailBox = await rail.boundingBox();
  expect(dragRailBox).not.toBeNull();
  await target.mouse.move(
    dragRailBox.x + dragRailBox.width / 2,
    dragRailBox.y + dragRailBox.height / 2
  );
  await target.mouse.down();
  await target.mouse.move(
    dragRailBox.x + dragRailBox.width / 2 + 220,
    dragRailBox.y + dragRailBox.height / 2,
    { steps: 5 }
  );
  await target.mouse.up();
  const centerOf = async () => {
    const box = await notchHost.boundingBox();
    return box ? box.x + box.width / 2 : 0;
  };
  await expect.poll(centerOf).toBeGreaterThan(initialCenter + 100);
  const storedPosition = await shared.harness.evaluate(
    () =>
      new Promise((resolve) =>
        chrome.storage.local.get('notchPosition', (result) => resolve(result.notchPosition))
      )
  );
  expect(storedPosition).toBeGreaterThan(50);
  await target.reload();
  await expect(notchHost).toHaveCount(1);
  await expect.poll(centerOf).toBeGreaterThan(initialCenter + 100);

  // The panel lists the four pinned actions plus a pointer to the rest.
  const toggle = notchHost.locator('.notch-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(notchHost.locator('.notch-panel')).toBeVisible();
  await expect(notchHost.locator('.notch-pinned-action')).toHaveCount(4);
  await expect(notchHost.locator('.notch-pinned-action').first()).toContainText(
    'Summarize cleanly'
  );
  await expect(notchHost.locator('.notch-pinned-more')).toHaveText('+ 1 more in All actions');
  await expect(notchHost.locator('[data-notch-action="summarizePage"]')).toBeVisible();

  // Dictation: the mock recognition is installed first, and the transcript is
  // delivered once the page has actually created its recognizer.
  const targetTabId = await shared.harness.evaluate(
    (targetUrl) =>
      new Promise((resolve) =>
        chrome.tabs.query({}, (tabs) =>
          resolve(tabs.find((tab) => tab.url === targetUrl)?.id || null)
        )
      ),
    target.url()
  );
  expect(targetTabId).not.toBeNull();
  await shared.harness.evaluate(
    (tabId) =>
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: () => {
          class MockSpeechRecognition {
            constructor() {
              this.onresult = null;
              this.onerror = null;
              this.onend = null;
            }

            start() {
              self.__notchMockRecognition = this;
            }

            stop() {
              this.onend?.();
            }
          }

          self.SpeechRecognition = MockSpeechRecognition;
          self.webkitSpeechRecognition = MockSpeechRecognition;
        },
      }),
    targetTabId
  );
  await expect(notchHost.locator('.notch-dictation-action')).toBeVisible();
  await notchHost.locator('.notch-dictation-action').click();
  // The transcript is delivered only once the page has created its recognizer,
  // so the assertion is tied to the real lifecycle instead of a fixed sleep.
  await expect
    .poll(
      () =>
        shared.harness.evaluate(
          (tabId) =>
            chrome.scripting
              .executeScript({
                target: { tabId },
                world: 'ISOLATED',
                func: () => Boolean(self.__notchMockRecognition),
              })
              .then((results) => Boolean(results?.[0]?.result)),
          targetTabId
        ),
      { timeout: 10_000 }
    )
    .toBe(true);
  await shared.harness.evaluate(
    (tabId) =>
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: () => {
          const recognition = self.__notchMockRecognition;
          const result = [{ transcript: 'Summarize this page' }];
          result.isFinal = true;
          recognition?.onresult?.({ resultIndex: 0, results: [result] });
          recognition?.onend?.();
        },
      }),
    targetTabId
  );
  await expect(notchHost.locator('.notch-feedback')).not.toContainText(
    'may only be called in response to a user gesture'
  );
  await expect(notchHost.locator('.notch-panel')).toBeHidden();

  // Act activity feedback: the glow appears while a run is active and clears after.
  await toggle.click();
  await expect(notchHost.locator('.notch-panel')).toBeVisible();
  const actToggle = notchHost.locator('.notch-act-toggle');
  const actForm = notchHost.locator('.notch-act-form');
  await expect(actToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(actForm).toBeHidden();
  await actToggle.click();
  await expect(actToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(actForm).toBeVisible();
  await actToggle.click();
  await expect(actToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(actForm).toBeHidden();

  for (const [active, runId, expected] of [
    [true, 'browser-glow-run', 1],
    [true, 'newer-run', 1],
    [false, 'browser-glow-run', 1],
    [false, 'newer-run', 0],
  ]) {
    await shared.harness.evaluate(
      ({ tabId, active, runId }) =>
        new Promise((resolve) =>
          chrome.tabs.sendMessage(tabId, { action: 'notchActRunState', active, runId }, () => {
            void chrome.runtime.lastError;
            resolve();
          })
        ),
      { tabId: targetTabId, active, runId }
    );
    await expect(target.locator('[data-prompt-paul-act-glow]')).toHaveCount(expected);
    await expect(shell).toHaveAttribute('data-act-running', String(expected === 1));
  }

  await notchHost.locator('[data-notch-action="openActions"]').click();
  await expect(notchHost.locator('.notch-panel')).toBeHidden();

  // Turning the notch off removes it everywhere; turning it back on restores it.
  await options.locator('#notchEnabledToggle').uncheck();
  await options.locator('#saveNotch').click();
  await expect(options.locator('#notchSaveStatus')).toHaveText('Notch is off.');
  await expect(notchHost).toHaveCount(0);
  await shared.harness.evaluate(
    () =>
      new Promise((resolve) =>
        chrome.storage.local.set({ notchEnabled: false }, () =>
          chrome.storage.local.set({ notchEnabled: true }, resolve)
        )
      )
  );
  await expect(notchHost).toHaveCount(1);
  const laterPage = await shared.context.newPage();
  await laterPage.goto(fixtureUrl(fixtureServer, 'form.html'));
  await expect(laterPage.locator(host())).toHaveCount(1);
  await shared.harness.evaluate(
    () => new Promise((resolve) => chrome.storage.local.set({ notchEnabled: false }, resolve))
  );
  await expect(notchHost).toHaveCount(0);
  await expect(laterPage.locator(host())).toHaveCount(0);
});

test('shows Act activity feedback on demand while the notch stays disabled', async () => {
  const target = await shared.context.newPage();
  const targetUrl = fixtureUrl(fixtureServer, 'form.html');
  await target.goto(targetUrl);
  expect(await target.locator(host()).count()).toBe(0);

  const started = await shared.harness.evaluate(
    (url) => window.pageActionHarness.startRun(url, false, { messages: [] }),
    targetUrl
  );
  expect(started.runId).toBeTruthy();
  const runId = started.runId;

  try {
    const inspected = await shared.harness.evaluate(
      (id) => window.pageActionHarness.executeTool(id, 'feedback-inspect', 'page_get_state', {}),
      runId
    );
    expect(inspected.result?.snapshot).toBeTruthy();

    await shared.harness.evaluate(
      ({ id }) => {
        void window.pageActionHarness.executeTool(id, 'feedback-wait', 'page_wait', {
          condition: 'text',
          text: 'Act feedback sentinel is absent',
          timeoutMs: 1_000,
        });
        return true;
      },
      { id: runId }
    );
    await expect(target.locator('[data-prompt-paul-act-glow]')).toHaveCount(1);
    await expect
      .poll(() =>
        shared.harness.evaluate(
          ({ run, tool }) => window.pageActionHarness.getToolResult(run, tool),
          {
            run: runId,
            tool: 'feedback-wait',
          }
        )
      )
      .not.toBeNull();
    // The glow marks the page for the whole run, not one action: it stays after
    // the page action completes and clears when the run ends.
    await expect(target.locator('[data-prompt-paul-act-glow]')).toHaveCount(1);
    await expect(target.locator(host())).toHaveCount(0);
  } finally {
    await shared.harness.evaluate((id) => window.pageActionHarness.abortRun(id), runId);
  }
  await expect(target.locator('[data-prompt-paul-act-glow]')).toHaveCount(0);
});
