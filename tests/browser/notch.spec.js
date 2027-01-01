const { expect, test } = require('@playwright/test');
const {
  abortRun,
  fixtureUrl,
  getStorage,
  getToolResult,
  harnessCall,
  openOptionsPage,
  openPage,
  pageToolRunner,
  setStorage,
  setupSharedBrowserSuite,
} = require('./browserTestSupport.js');
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-notch-', {});
const host = () => '[data-prompt-paul-notch-host]';
test('shows an isolated quick-action notch, persists its position and dictates', async () => {
  const target = await openPage(shared.context, fixtureUrl(fixtureServer, 'form.html'));
  await expect(target.locator(host())).toHaveCount(0);
  await setStorage(shared.harness, { themePreference: 'light', darkTheme: false }, 'sync');
  const pins = [
    ['summarize', 'Summarize cleanly', 'Summarize this.'],
    ['proofread', 'Proofread text', 'Proofread this.'],
    ['explain', 'Explain simply', 'Explain this.'],
    ['formal', 'Make formal', 'Make this formal.'],
    ['short', 'Shorten text', 'Shorten this.'],
  ];
  await setStorage(shared.harness, {
    profiles: [
      { id: 'default', provider: 'api', modelName: 'openrouter/free', reasoningLevel: 'high' },
    ],
    lastSelectedProfileId: 'default',
    instructions: pins.map(([id, name, content]) => ({ id: `pinned-${id}`, name, content })),
    pinnedQuickActions: pins.map(([id]) => `pinned-${id}`),
  });
  const options = await openOptionsPage(shared.context, shared.harness, 'tab-act');
  await options.locator('#notchEnabledToggle').check();
  await options.locator('#saveNotch').click();
  await expect(options.locator('#notchSaveStatus')).toHaveText('Notch is on.');
  const notchHost = target.locator(host());
  await expect(notchHost).toHaveCount(1);
  const shell = notchHost.locator('.notch-shell');
  await expect(shell).toHaveAttribute('data-theme', 'light');
  await expect(notchHost.locator('.notch-model-status')).toHaveText('API · openrouter/free · high');
  await setStorage(shared.harness, { themePreference: 'dark', darkTheme: true }, 'sync');
  await expect(shell).toHaveAttribute('data-theme', 'dark');
  await setStorage(shared.harness, { themePreference: 'system', darkTheme: false }, 'sync');
  await target.emulateMedia({ colorScheme: 'dark' });
  await expect(shell).toHaveAttribute('data-theme', 'dark');
  await target.emulateMedia({ colorScheme: 'light' });
  await expect(shell).toHaveAttribute('data-theme', 'light');
  const hostBox = await notchHost.boundingBox();
  expect(hostBox).not.toBeNull();
  const initialCenter = hostBox.x + hostBox.width / 2;
  const viewportWidth = target.viewportSize()?.width || (await target.evaluate(() => innerWidth));
  expect(initialCenter).toBeCloseTo(viewportWidth / 2, 0);
  expect(hostBox.y).toBeLessThan(50);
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
  const storedPosition = (await getStorage(shared.harness, 'notchPosition')).notchPosition;
  expect(storedPosition).toBeGreaterThan(50);
  await target.reload();
  await expect(notchHost).toHaveCount(1);
  await expect.poll(centerOf).toBeGreaterThan(initialCenter + 100);
  const toggle = notchHost.locator('.notch-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(notchHost.locator('.notch-panel')).toBeVisible();
  const panelPaint = await notchHost.evaluate((element) => {
    const shadow = element.shadowRoot;
    const shell = shadow.querySelector('.notch-shell');
    const rail = shadow.querySelector('.notch-rail');
    const panel = shadow.querySelector('.notch-panel');
    return {
      shellFilter: getComputedStyle(shell).filter,
      railBackdropFilter: getComputedStyle(rail).backdropFilter,
      panelBackdropFilter: getComputedStyle(panel).backdropFilter,
      panelBoxShadow: getComputedStyle(panel).boxShadow,
    };
  });
  expect(panelPaint.shellFilter).toBe('none');
  expect(panelPaint.railBackdropFilter).toBe('none');
  expect(panelPaint.panelBackdropFilter).toBe('none');
  expect(panelPaint.panelBoxShadow).not.toBe('none');
  const settledClipPath = await notchHost.evaluate((element) => {
    const panel = element.shadowRoot.querySelector('.notch-panel');
    for (const animation of panel.getAnimations()) animation.finish();
    return getComputedStyle(panel).clipPath;
  });
  expect(settledClipPath).toContain('-72px');
  await expect(notchHost.locator('.notch-pinned-action')).toHaveCount(4);
  await expect(notchHost.locator('.notch-pinned-action').first()).toContainText(
    'Summarize cleanly'
  );
  await expect(notchHost.locator('.notch-pinned-more')).toHaveText('+ 1 more in All actions');
  await expect(notchHost.locator('[data-notch-action="summarizePage"]')).toBeVisible();
  const targetTabId = (await harnessCall(shared.harness, 'findTab', target.url()))?.id ?? null;
  expect(targetTabId).not.toBeNull();
  await shared.harness.evaluate(
    (tabId) =>
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: () => {
          class MockSpeechRecognition {
            constructor() {
              Object.assign(this, { onresult: null, onerror: null, onend: null });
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
  const recognitionReady = () =>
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
    );
  await expect.poll(recognitionReady, { timeout: 10_000 }).toBe(true);
  await shared.harness.evaluate(
    (tabId) =>
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: () => {
          const recognition = self.__notchMockRecognition;
          const result = Object.assign([{ transcript: 'Summarize this page' }], { isFinal: true });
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
        chrome.tabs
          .sendMessage(tabId, { action: 'notchActRunState', active, runId })
          .catch(() => {}),
      { tabId: targetTabId, active, runId }
    );
    await expect(target.locator('[data-prompt-paul-act-glow]')).toHaveCount(expected);
    await expect(shell).toHaveAttribute('data-act-running', String(expected === 1));
    if (expected === 1) {
      const energy = await notchHost.evaluate((element) => {
        const shadow = element.shadowRoot;
        const bar = shadow.querySelector('.notch-energy-bar');
        if (!bar) return null;
        const frames = [];
        for (const sheet of shadow.styleSheets) {
          for (const rule of sheet.cssRules) {
            if (rule.type !== CSSRule.KEYFRAMES_RULE || rule.name !== 'notch-energy-flow') {
              continue;
            }
            for (const frame of rule.cssRules) {
              frames.push({
                transform: frame.style.transform,
                backgroundPosition: frame.style.backgroundPosition,
              });
            }
          }
        }
        return { animationName: getComputedStyle(bar, '::before').animationName, frames };
      });
      expect(energy?.animationName).toBe('notch-energy-flow');
      expect(energy.frames.length).toBeGreaterThan(0);
      expect(energy.frames.every((frame) => frame.transform && !frame.backgroundPosition)).toBe(
        true
      );
    }
  }
  await notchHost.locator('[data-notch-action="openActions"]').click();
  await expect(notchHost.locator('.notch-panel')).toBeHidden();
  await options.locator('#notchEnabledToggle').uncheck();
  await options.locator('#saveNotch').click();
  await expect(options.locator('#notchSaveStatus')).toHaveText('Notch is off.');
  await expect(notchHost).toHaveCount(0);
  await setStorage(shared.harness, { notchEnabled: false });
  await setStorage(shared.harness, { notchEnabled: true });
  await expect(notchHost).toHaveCount(1);
  const laterPage = await openPage(shared.context, fixtureUrl(fixtureServer, 'form.html'));
  await expect(laterPage.locator(host())).toHaveCount(1);
  await setStorage(shared.harness, { notchEnabled: false });
  await expect(notchHost).toHaveCount(0);
  await expect(laterPage.locator(host())).toHaveCount(0);
});
test('gates Explain from cheap selection state and only serializes text when sending', async () => {
  const target = await openPage(shared.context, fixtureUrl(fixtureServer, 'article.html'));
  await setStorage(shared.harness, { notchEnabled: true });
  const notchHost = target.locator(host());
  await expect(notchHost).toHaveCount(1);
  const targetTabId = (await harnessCall(shared.harness, 'findTab', target.url()))?.id ?? null;
  expect(targetTabId).not.toBeNull();
  await shared.harness.evaluate(
    (tabId) =>
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: () => {
          self.__notchToStringCalls = 0;
          const original = window.Selection.prototype.toString;
          window.Selection.prototype.toString = function patchedToString(...args) {
            self.__notchToStringCalls += 1;
            return original.apply(this, args);
          };
        },
      }),
    targetTabId
  );
  const toStringCalls = () =>
    shared.harness.evaluate(
      (tabId) =>
        chrome.scripting
          .executeScript({
            target: { tabId },
            world: 'ISOLATED',
            func: () => self.__notchToStringCalls,
          })
          .then((results) => results?.[0]?.result ?? 0),
      targetTabId
    );
  await notchHost.locator('.notch-toggle').click();
  const explain = notchHost.locator('[data-notch-action="explainSelection"]');
  await expect(explain).toBeDisabled();
  await expect(explain.locator('.notch-action-hint')).toHaveText('Select text to enable');
  // Simulate a drag selection: 300 growing ranges, each firing selectionchange.
  const dragState = await shared.harness.evaluate(
    (tabId) =>
      chrome.scripting
        .executeScript({
          target: { tabId },
          world: 'ISOLATED',
          func: () => {
            const node = document.querySelector('#intro p').firstChild;
            const total = node.length;
            const selection = window.getSelection();
            for (let step = 1; step <= 300; step += 1) {
              const range = document.createRange();
              range.setStart(node, 0);
              range.setEnd(node, Math.max(1, Math.min(total, Math.floor((total * step) / 300))));
              selection.removeAllRanges();
              selection.addRange(range);
              document.dispatchEvent(new Event('selectionchange'));
            }
            return {
              calls: self.__notchToStringCalls,
              rangeCount: selection.rangeCount,
              collapsed: selection.isCollapsed,
            };
          },
        })
        .then((results) => results?.[0]?.result),
    targetTabId
  );
  expect(dragState).toEqual({ calls: 0, rangeCount: 1, collapsed: false });
  await expect(explain).toBeEnabled();
  await expect(explain.locator('.notch-action-hint')).toHaveText(
    'Use the text currently selected on this page'
  );
  // Clearing the selection disables it again without reading text.
  await shared.harness.evaluate(
    (tabId) =>
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: () => {
          window.getSelection().removeAllRanges();
          document.dispatchEvent(new Event('selectionchange'));
        },
      }),
    targetTabId
  );
  await expect(explain).toBeDisabled();
  expect(await toStringCalls()).toBe(0);
  // Selecting again and sending materializes the text exactly once.
  await shared.harness.evaluate(
    (tabId) =>
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func: () => {
          const range = document.createRange();
          range.selectNodeContents(document.querySelector('#intro p'));
          window.getSelection().addRange(range);
          document.dispatchEvent(new Event('selectionchange'));
        },
      }),
    targetTabId
  );
  await expect(explain).toBeEnabled();
  expect(await toStringCalls()).toBe(0);
  await explain.click();
  await expect.poll(toStringCalls).toBeGreaterThan(0);
});
test('shows Act activity feedback on demand while the notch stays disabled', async () => {
  const targetUrl = fixtureUrl(fixtureServer, 'form.html');
  const target = await openPage(shared.context, targetUrl);
  expect(await target.locator(host()).count()).toBe(0);
  const started = await harnessCall(shared.harness, 'startRun', targetUrl, false, { messages: [] });
  expect(started.runId).toBeTruthy();
  const runId = started.runId;
  const tool = pageToolRunner(shared.harness, runId);
  const wait = { condition: 'text', text: 'Act feedback sentinel is absent', timeoutMs: 1_000 };
  try {
    const inspected = await tool('feedback-inspect', 'page_get_state');
    expect(inspected.result?.snapshot).toBeTruthy();
    await tool.launch('feedback-wait', 'page_wait', wait);
    await expect(target.locator('[data-prompt-paul-act-glow]')).toHaveCount(1);
    await expect.poll(() => getToolResult(shared.harness, runId, 'feedback-wait')).not.toBeNull();
    await expect(target.locator('[data-prompt-paul-act-glow]')).toHaveCount(1);
    await expect(target.locator(host())).toHaveCount(0);
  } finally {
    await abortRun(shared.harness, runId);
  }
  await expect(target.locator('[data-prompt-paul-act-glow]')).toHaveCount(0);
});
