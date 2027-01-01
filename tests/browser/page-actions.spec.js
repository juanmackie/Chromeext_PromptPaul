const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect, test } = require('@playwright/test');
const {
  abortRun,
  directRunner,
  elementByLabel,
  findElement,
  fixtureUrl,
  getStorage,
  getToolResult,
  harnessCall,
  launchPageTool,
  launchTestBrowser,
  openHarness,
  openPage,
  pageToolRunner,
  removeUserDataDir,
  resolveConfirmation,
  runDirectPageAction,
  setupSharedBrowserSuite,
  startAndInspect,
  targetArgs,
  waitForConfirmation,
  waitForToolResult,
} = require('./browserTestSupport.js');
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-page-actions-', {});
const openTarget = (url) => openPage(shared.context, url);
const call = (method, ...args) => harnessCall(shared.harness, method, ...args);
const inspect = (url, prefix) => startAndInspect(shared.harness, url, prefix);
const resolve = (url, runId, approved = true, approveAll = false, overrides) =>
  resolveConfirmation(shared.harness, url, runId, approved, approveAll, overrides);
const stopRun = (runId) => abortRun(shared.harness, runId);
const actFor = (url, runId) => directRunner(shared.harness, url, runId);
const toolFor = (runId) => pageToolRunner(shared.harness, runId);
async function withIsolatedBrowser(tmpPrefix, options, fn) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  const { context } = await launchTestBrowser(userDataDir, options);
  try {
    await fn(context);
  } finally {
    await context.close().catch(() => {});
    removeUserDataDir(userDataDir);
  }
}
test('routes same- and cross-origin frame controls and omits payment frames', async () => {
  const url = fixtureUrl(fixtureServer, 'act-frame-host.html');
  const target = await openTarget(url);
  const parentUrl = new URL(url);
  const childUrl = new URL(fixtureUrl(fixtureServer, 'act-frame-child.html'));
  childUrl.hostname = parentUrl.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
  await target.evaluate((src) => {
    const frame = document.createElement('iframe');
    frame.title = 'Cross-origin frame';
    frame.src = src;
    document.body.append(frame);
  }, childUrl.href);
  await expect.poll(() => target.locator('iframe').count()).toBe(3);
  await call('setTrustedMode', true);
  const started = await inspect(url, 'frames');
  const runId = started.runId;
  expect(started.snapshot.content).toContain('main page');
  expect(started.snapshot.content).toContain(childUrl.origin);
  expect(started.snapshot.content).toContain('omitted by safety policy');
  expect(started.snapshot.content).not.toContain('Card number');
  expect(
    started.snapshot.elements.some((element) => /card number/i.test(element.label || ''))
  ).toBe(false);
  const control = findElement(
    started.snapshot,
    (element) => element.label === 'Frame action' && element.frameOrigin === childUrl.origin
  );
  const runTool = toolFor(runId);
  const action = await runTool.click('cross-frame-click', started.snapshot, control);
  expect(action.result.actionReceipt.disposition, JSON.stringify(action)).toBe(
    'delivered_verified'
  );
  await expect(target.frameLocator('iframe').nth(2).locator('#frame-clicked')).toHaveText('1');
  await stopRun(runId);
  await shared.harness.evaluate(
    (origin) => chrome.storage.local.set({ pageActionSitePolicies: { [origin]: 'block' } }),
    childUrl.origin
  );
  const blocked = await inspect(url, 'frames-blocked');
  expect(blocked.snapshot.elements.some((element) => element.frameOrigin === childUrl.origin)).toBe(
    false
  );
  expect(blocked.snapshot.content).toContain('omitted by safety policy');
});
test('discovers and routes an iframe inside an open shadow root', async () => {
  const url = fixtureUrl(fixtureServer, 'act-frame-shadow.html');
  const target = await openTarget(url);
  await expect
    .poll(() => target.frames().some((frame) => frame.url().includes('act-frame-child.html')))
    .toBe(true);
  await call('setTrustedMode', true);
  const started = await inspect(url, 'shadow-frame');
  const runId = started.runId;
  const frame = target
    .frames()
    .find((candidate) => candidate.url().includes('act-frame-child.html'));
  expect(frame, 'the shadow-root iframe must be present').toBeTruthy();
  const control = findElement(
    started.snapshot,
    (element) => element.label === 'Frame action' && element.frameOrigin === new URL(url).origin
  );
  const runTool = toolFor(runId);
  const result = await runTool.click('shadow-frame-click', started.snapshot, control);
  expect(result.result.actionReceipt.disposition).toBe('delivered_verified');
  await expect(frame.locator('#frame-clicked')).toHaveText('1');
});
test('refuses a blocked origin before extraction and fails fast without a content script', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  const target = await openTarget(url);
  const tab = await call('findTab', url);
  expect(tab?.id).toBeTruthy();
  const blocked = await shared.harness.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({})).find((entry) => entry.url === url);
    await window.pageActionHarness.ping(url);
    return chrome.tabs.sendMessage(tab.id, {
      action: 'pageAction',
      runId: 'blocked-direct',
      pageAction: 'page_get_state',
      args: {},
      blockedOrigins: [new URL(url).origin],
    });
  }, url);
  expect(blocked).toMatchObject({ success: false, code: 'PAGE_ACTION_SITE_BLOCKED' });
  expect(blocked.snapshot).toBeUndefined();
  await target.goto('about:blank');
  const disconnected = await call('pingTabId', tab.id);
  expect(disconnected.success).toBe(false);
  expect(disconnected.code).toBe('PAGE_ACTION_NO_CONTENT_SCRIPT');
  expect(disconnected.error).not.toContain('Maximum tool call retries exceeded');
});
test('refuses stale, occluded and disabled targets without dispatching a click', async () => {
  const dynamicUrl = fixtureUrl(fixtureServer, 'dynamic-page.html');
  const target = await openTarget(dynamicUrl);
  const dynamicAct = actFor(dynamicUrl, 'dynamic-page');
  const initial = await dynamicAct('page_get_state');
  const dynamicTarget = elementByLabel(initial.snapshot, 'Run dynamic action');
  await target.evaluate(() => window.replaceDynamicTarget());
  const rebound = await dynamicAct.click(initial.snapshot, dynamicTarget);
  expect(rebound.code).toBe('PAGE_STATE_STALE');
  await expect(target.locator('#status')).toHaveText('Idle');
  const fresh = await dynamicAct('page_get_state');
  const replacement = elementByLabel(fresh.snapshot, 'Run dynamic action');
  expect(replacement.index).not.toBe(dynamicTarget.index);
  const delivered = await dynamicAct.click(fresh.snapshot, replacement);
  expect(delivered.success).toBe(true);
  await expect(target.locator('#status')).toHaveText('Dynamic action completed');
  const current = await dynamicAct('page_get_state');
  const currentTarget = elementByLabel(current.snapshot, 'Run dynamic action');
  await target.evaluate(() => window.coverDynamicTarget());
  await target.evaluate(() => {
    document.getElementById('status').textContent = 'Idle';
  });
  const covered = await dynamicAct.click(current.snapshot, currentTarget);
  expect(covered).toMatchObject({ success: false, code: 'PAGE_ACTION_TARGET_OCCLUDED' });
  expect(covered.preDispatch).toBe(true);
  expect(covered.occluder).toMatchObject({ tag: 'div' });
  await expect(target.locator('#status')).toHaveText('Idle');
  const listUrl = fixtureUrl(fixtureServer, 'gmail-list.html');
  await target.goto(listUrl);
  await call('setTrustedMode', true);
  const inspected = await inspect(listUrl, 'gmail-list');
  const runId = inspected.runId;
  const runTool = toolFor(runId);
  const disabled = findElement(inspected.snapshot, (element) => element.disabled === true);
  const refused = await runTool.click('gmail-list-disabled', inspected.snapshot, disabled);
  expect(refused.result?.error, JSON.stringify(refused)).toBe('PAGE_ACTION_TARGET_DISABLED');
  expect(refused.result?.message).toContain('disabled');
  const enabled = findElement(
    inspected.snapshot,
    (element) => element.disabled !== true && element.tag === 'button'
  );
  const clicked = await runTool.click('gmail-list-enabled', inspected.snapshot, enabled);
  expect(clicked.error, JSON.stringify(clicked)).toBeUndefined();
  expect(clicked.result?.actionReceipt?.disposition).toBeTruthy();
});
test('writes range, date, custom-slider, option and contenteditable values with verified receipts', async () => {
  await call('setTrustedMode', true);
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=range-date');
  const target = await openTarget(url);
  await target.evaluate(() => {
    document
      .querySelector('main')
      .insertAdjacentHTML(
        'beforeend',
        `<textarea aria-label="Notes">Start</textarea><div contenteditable="true" aria-label="Body">Start</div><input type="number" aria-label="Quantity" value="2"><input type="time" aria-label="Time" value="09:00"><input type="color" aria-label="Color" value="#000000"><div role="slider" aria-label="Custom volume" aria-valuenow="20" aria-valuemin="0" aria-valuemax="100" tabindex="0">Volume widget</div>`
      );
  });
  const runId = (await inspect(url, 'set-value')).runId;
  const runTool = toolFor(runId);
  let snapshot = (await runTool('set-observe', 'page_get_state')).result.snapshot;
  for (const [label, value] of [
    ['Volume', '75'],
    ['Appointment date', '2026-10-05'],
    ['Quantity', '5'],
    ['Time', '11:30'],
    ['Color', '#336699'],
    ['Custom volume', '75'],
    ['Notes', ' plus'],
    ['Body', ' plus'],
  ]) {
    const entry = elementByLabel(snapshot, label, `missing ${label} in the snapshot`);
    const id = 'set-' + label;
    const result = ['Notes', 'Body'].includes(label)
      ? await runTool.input(id, snapshot, entry, value, { mode: 'append' })
      : await runTool.setValue(id, snapshot, entry, value);
    expect(result.result.error, JSON.stringify(result)).toBeUndefined();
    expect(result.result.actionReceipt.disposition).toBe('delivered_verified');
    snapshot = result.result.snapshot;
  }
  await expect(target.locator('#volume')).toHaveValue('75');
  await expect(target.locator('#date')).toHaveValue('2026-10-05');
  await expect(target.locator('textarea')).toHaveValue('Start plus');
  await expect(target.locator('[contenteditable]')).toHaveText('Start plus');
  expect(JSON.stringify(await call('getJournal', runId))).not.toContain('Start plus');
  const selectUrl = fixtureUrl(fixtureServer, 'act-select-label.html');
  await target.goto(selectUrl);
  const selectAct = actFor(selectUrl, 'select-label');
  const selectOption = (snapshotId, index, option) =>
    selectAct('page_select', { snapshotId, index, option });
  const initial = await selectAct.state();
  expect(initial.success, JSON.stringify(initial)).toBe(true);
  const option = findElement(
    initial.snapshot,
    (element) => element.tag === 'option' && element.label === 'North America'
  );
  const wrongTarget = await selectOption(
    initial.snapshot.snapshotId,
    option.index,
    'North America'
  );
  expect(wrongTarget.success).toBe(false);
  expect(String(wrongTarget.error)).toContain('Use the index of the <select> control itself');
  const select = initial.snapshot.elements.find((element) => element.tag === 'select');
  const missing = await selectOption(initial.snapshot.snapshotId, select.index, 'Atlantis');
  expect(JSON.stringify(missing)).toContain('not found');
  await expect(target.locator('#region')).toHaveValue('na');
  const refreshed = await selectAct.state();
  const next = refreshed.snapshot;
  const refreshedSelect = next.elements.find((element) => element.tag === 'select');
  const chosen = await selectOption(next.snapshotId, refreshedSelect.index, 'North America');
  expect(chosen.success, JSON.stringify(chosen)).toBe(true);
  expect(chosen.actionReceipt).toMatchObject({
    disposition: 'delivered_verified',
    evidence: { kind: 'selected_option_match', matched: true },
  });
  await expect(target.locator('#region')).toHaveValue('na');
  const composeUrl = fixtureUrl(fixtureServer, 'gmail-compose.html');
  await target.goto(composeUrl);
  const composed = await inspect(composeUrl, 'gmail-compose');
  const composeRun = composed.runId;
  const body = findElement(
    composed.snapshot,
    (element) => element.editable === true && element.label === 'Message body'
  );
  const compose = toolFor(composeRun);
  const draft = 'gmail browser draft';
  const written = await compose.input('gmail-compose-input', composed.snapshot, body, draft);
  expect(written.error, JSON.stringify(written)).toBeUndefined();
  await expect(target.locator('#gmail-body')).toContainText(draft);
});
test('collects, finds and clicks an open shadow-root control', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=shadow-control');
  const target = await openTarget(url);
  const shadowAct = actFor(url, 'shadow');
  const state = await shadowAct('page_get_state');
  const control = elementByLabel(state.snapshot, 'Choose blue');
  const found = await shadowAct('page_find_text', { query: 'Choose blue' });
  expect(found.found).toBe(true);
  const clicked = await shadowAct.click(state.snapshot, control);
  expect(clicked.success, JSON.stringify(clicked)).toBe(true);
  await expect(target.locator('body')).toHaveAttribute('data-selection', 'blue');
});
test('delivers focused Escape, indexed Enter and an approved submit, refusing changed focus', async () => {
  const url = fixtureUrl(fixtureServer, 'act-keyboard.html');
  const target = await openTarget(url);
  await call('setTrustedMode', true);
  const started = await inspect(url, 'keyboard');
  const runId = started.runId;
  const runTool = toolFor(runId);
  const keyResult = await runTool('escape-key', 'page_keypress', { key: 'Escape' });
  expect(keyResult.result.error).toBeUndefined();
  await expect(target.locator('#dialog')).toBeHidden();
  let state = await runTool('search-state', 'page_get_state');
  const search = elementByLabel(state.result.snapshot, 'Search');
  const input = await runTool.input('search-input', state.result.snapshot, search, 'Cedar');
  const enter = await runTool.keypress('search-enter', input.result.snapshot, search, 'Enter');
  expect(enter.result.snapshot.content).toContain('Found Cedar');
  state = await runTool('message-state', 'page_get_state');
  const message = elementByLabel(state.result.snapshot, 'Message');
  await launchPageTool(shared.harness, runId, 'send-input', 'page_input', {
    snapshotId: state.result.snapshot.snapshotId,
    index: message.index,
    text: 'Hello',
    submit: true,
  });
  await waitForConfirmation(shared.harness, runId, { action: 'page_input', risk: 'high' });
  expect(await target.locator('body').getAttribute('data-sent')).toBeNull();
  await resolve(url, runId, true, false);
  await expect(target.locator('body')).toHaveAttribute('data-sent', 'Hello');
  await runTool('focus-state', 'page_get_state');
  await target.locator('#search').focus();
  const stale = await runTool('stale-focus', 'page_keypress', { key: 'Escape' });
  expect(stale.result.error).toBe('PAGE_STATE_STALE');
  expect(keyResult.success).toBe(true);
});
test('scrolls an indexed or focused nested panel instead of the window', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=nested-scroll');
  const target = await openTarget(url);
  const scrollAct = actFor(url, 'scroll');
  const noMovement = await scrollAct('page_scroll', { direction: 'up', pages: 1 });
  expect(noMovement.message).toMatch(/page did not move/i);
  expect(noMovement.actionReceipt.disposition).toBe('delivered_unverified');
  const state = await scrollAct('page_get_state');
  const panel = elementByLabel(state.snapshot, 'Activity panel');
  const first = await scrollAct(
    'page_scroll',
    targetArgs(state.snapshot, panel, { direction: 'down', pages: 1 })
  );
  expect(first.actionReceipt.disposition).toBe('delivered_verified');
  const indexed = await target.locator('#scroll-list').evaluate((node) => node.scrollTop);
  expect(indexed).toBeGreaterThan(0);
  await target.locator('#scroll-list').focus();
  await scrollAct('page_scroll', { direction: 'down', pages: 1 });
  expect(await target.locator('#scroll-list').evaluate((node) => node.scrollTop)).toBeGreaterThan(
    indexed
  );
  expect(await target.evaluate(() => window.scrollY)).toBe(0);
});
test('settles input and scroll in a hidden tab without quarantining its bridge', async () => {
  const targetUrl = fixtureUrl(fixtureServer, 'act-hidden-settle.html');
  await withIsolatedBrowser(
    'prompt-paul-hidden-settle-',
    { realVisibility: true },
    async (context) => {
      const harnessPage = await openHarness(context);
      // Disable Playwright's emulated visibility and create the target explicitly inactive.
      const targetTabId = await harnessPage.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ url: location.href });
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        return (await chrome.tabs.create({ url, active: false, windowId: tab.windowId })).id;
      }, targetUrl);
      await expect
        .poll(() =>
          harnessPage.evaluate(async (id) => (await chrome.tabs.get(id)).status, targetTabId)
        )
        .toBe('complete');
      const inspectTarget = () =>
        harnessPage.evaluate(async (id) => {
          const [state] = await chrome.scripting.executeScript({
            target: { tabId: id },
            func: () => ({
              visibility: document.visibilityState,
              value: document.querySelector('#notes').value,
              scrollY: window.scrollY,
            }),
          });
          return state.result;
        }, targetTabId);
      expect((await inspectTarget()).visibility).toBe('hidden');
      const direct = (action, args = {}) =>
        runDirectPageAction(harnessPage, targetUrl, 'hidden-settle', action, args);
      const state = await direct('page_get_state');
      expect(state.success, JSON.stringify(state)).toBe(true);
      const notes = elementByLabel(state.snapshot, 'Notes');
      // Settlement must answer within budget, not wait for a visibility change in a background tab.
      const input = await harnessPage.evaluate(
        ({ url, args }) =>
          Promise.race([
            window.pageActionHarness.directAction(url, 'hidden-settle', 'page_input', args),
            new Promise((resolve) =>
              setTimeout(() => resolve({ success: false, code: 'HIDDEN_SETTLE_TIMEOUT' }), 5_000)
            ),
          ]),
        { url: targetUrl, args: targetArgs(state.snapshot, notes, { text: 'Background note' }) }
      );
      expect(input.success, JSON.stringify(input)).toBe(true);
      expect(input.actionReceipt.disposition).toBe('delivered_verified');
      expect(input.settle?.reason).toBe('hidden_fast');
      expect(input.settle?.skipped).toBe(true);
      expect(input.settle?.waitedMs).toBeLessThan(250);
      expect(await inspectTarget()).toMatchObject({
        value: 'Background note',
        visibility: 'hidden',
      });
      const directScroll = await direct('page_scroll', { direction: 'down', pages: 0.5 });
      expect(directScroll.success, JSON.stringify(directScroll)).toBe(true);
      expect(directScroll.settle?.reason).toBe('hidden_fast');
      expect(directScroll.settle?.skipped).toBe(true);
      expect(directScroll.settle?.waitedMs).toBeLessThan(250);
      const started = await harnessCall(harnessPage, 'startRun', targetUrl);
      const runId = started.runId;
      expect(runId, JSON.stringify(started)).toBeTruthy();
      const runTool = pageToolRunner(harnessPage, runId);
      const hiddenState = await runTool('hidden-state', 'page_get_state');
      expect(hiddenState.result?.snapshot, JSON.stringify(hiddenState)).toBeTruthy();
      const hiddenNotes = elementByLabel(hiddenState.result.snapshot, 'Notes');
      const hiddenInput = await runTool.input(
        'hidden-input',
        hiddenState.result.snapshot,
        hiddenNotes,
        'Run note'
      );
      expect(hiddenInput.success, JSON.stringify(hiddenInput)).toBe(true);
      expect(hiddenInput.result?.settle?.reason).toBe('hidden_fast');
      expect(hiddenInput.result?.settle?.skipped).toBe(true);
      expect(hiddenInput.result?.settle?.waitedMs).toBeLessThan(250);
      const afterHiddenInput = await runTool('hidden-after-input', 'page_get_state');
      expect(afterHiddenInput.success, JSON.stringify(afterHiddenInput)).toBe(true);
      expect(afterHiddenInput.result?.snapshot, JSON.stringify(afterHiddenInput)).toBeTruthy();
      const scroll = await runTool('hidden-scroll', 'page_scroll', {
        direction: 'down',
        pages: 0.5,
      });
      expect(scroll.success, JSON.stringify(scroll)).toBe(true);
      expect(scroll.result?.settle?.reason).toBe('hidden_fast');
      expect(scroll.result?.settle?.skipped).toBe(true);
      expect(scroll.result?.settle?.waitedMs).toBeLessThan(250);
      expect((await inspectTarget()).scrollY).toBeGreaterThan(0);
      expect((await inspectTarget()).visibility).toBe('hidden');
      const fresh = await runTool('after-hidden-scroll', 'page_get_state');
      expect(fresh.result?.snapshot, JSON.stringify(fresh)).toBeTruthy();
    }
  );
});
test('keeps hidden busy waits and requires fresh inspection after hidden-fast effects', async () => {
  test.setTimeout(90_000);
  const targetUrl = fixtureUrl(fixtureServer, 'act-hidden-effects.html');
  await withIsolatedBrowser(
    'prompt-paul-hidden-effects-',
    { realVisibility: true },
    async (context) => {
      const harnessPage = await openHarness(context);
      const targetTabId = await harnessPage.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ url: location.href });
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        return (await chrome.tabs.create({ url, active: false, windowId: tab.windowId })).id;
      }, targetUrl);
      await expect
        .poll(() =>
          harnessPage.evaluate(async (id) => (await chrome.tabs.get(id)).status, targetTabId)
        )
        .toBe('complete');
      const inspectTarget = () =>
        harnessPage.evaluate(async (id) => {
          const [state] = await chrome.scripting.executeScript({
            target: { tabId: id },
            func: () => ({
              visibility: document.visibilityState,
              instantClicked: document.body.dataset.instantClicked || '',
              notesValue: document.querySelector('#notes').value,
              lateAction: Boolean(document.querySelector('#late-action')),
              busy: Boolean(document.querySelector('#hidden-busy')),
              busyDone: document.body.dataset.busyDone || '',
              delayedDone: document.body.dataset.delayedDone || '',
              resourceDone: document.body.dataset.resourceDone || '',
              resourceFinished: Boolean(document.querySelector('#resource-done')),
            }),
          });
          return state.result;
        }, targetTabId);
      const direct = (action, args = {}) =>
        runDirectPageAction(harnessPage, targetUrl, 'hidden-effects', action, args);
      expect((await inspectTarget()).visibility).toBe('hidden');
      const state = await direct('page_get_state');
      expect(state.success, JSON.stringify(state)).toBe(true);
      const instant = elementByLabel(state.snapshot, 'Instant hidden click');
      const instantClick = await direct('page_click', targetArgs(state.snapshot, instant));
      expect(instantClick.success, JSON.stringify(instantClick)).toBe(true);
      expect(instantClick.settle).toMatchObject({ reason: 'hidden_fast', skipped: true });
      expect(instantClick.settle?.waitedMs).toBeLessThan(250);
      expect(await inspectTarget()).toMatchObject({ instantClicked: 'true' });
      const started = await harnessCall(harnessPage, 'startRun', targetUrl);
      const runId = started.runId;
      expect(runId, JSON.stringify(started)).toBeTruthy();
      const runTool = pageToolRunner(harnessPage, runId);
      const hiddenState = await runTool('hidden-effects-state', 'page_get_state');
      const delayedButton = elementByLabel(hiddenState.result.snapshot, 'Schedule delayed effect');
      const delayedClick = await runTool.click(
        'hidden-delayed-click',
        hiddenState.result.snapshot,
        delayedButton
      );
      expect(delayedClick.success, JSON.stringify(delayedClick)).toBe(true);
      expect(delayedClick.result?.settle).toMatchObject({ reason: 'hidden_fast', skipped: true });
      expect(delayedClick.result?.settle?.waitedMs).toBeLessThan(250);
      expect(delayedClick.result?.actionReceipt).toEqual({
        disposition: 'delivered_unverified',
        evidence: { kind: 'action_dispatched', settleSkipped: true },
      });
      const staleNotes = elementByLabel(delayedClick.result.snapshot, 'Notes');
      const blockedInput = await runTool.input(
        'hidden-stale-input',
        delayedClick.result.snapshot,
        staleNotes,
        'Must not dispatch'
      );
      expect(blockedInput.result?.error, JSON.stringify(blockedInput)).toBe(
        'PAGE_ACTION_INSPECTION_REQUIRED'
      );
      expect(blockedInput.result?.actionReceipt).toEqual({
        disposition: 'not_delivered',
        evidence: { kind: 'inspection_required' },
      });
      await expect
        .poll(async () => (await inspectTarget()).delayedDone, { timeout: 5_000 })
        .toBe('true');
      expect(await inspectTarget()).toMatchObject({ notesValue: '', lateAction: true });
      const inspected = await runTool('hidden-after-delay', 'page_get_state');
      expect(elementByLabel(inspected.result.snapshot, 'Late action').index).toBeGreaterThanOrEqual(
        0
      );
      const stale = await runTool.click(
        'hidden-delayed-stale',
        hiddenState.result.snapshot,
        delayedButton
      );
      expect(stale.result?.error, JSON.stringify(stale)).toBe('PAGE_STATE_STALE');
      expect(stale.result?.actionReceipt).toEqual({
        disposition: 'not_delivered',
        evidence: { kind: 'stale_snapshot' },
      });
      expect(stale.result?.snapshot, JSON.stringify(stale)).toBeTruthy();
      expect(elementByLabel(stale.result.snapshot, 'Late action').index).toBeGreaterThanOrEqual(0);
      const busyButton = elementByLabel(stale.result.snapshot, 'Start hidden work');
      const busyClick = await runTool.click('hidden-busy-click', stale.result.snapshot, busyButton);
      expect(busyClick.success, JSON.stringify(busyClick)).toBe(true);
      expect(busyClick.result?.settle?.reason).toBe('busy');
      expect(busyClick.result?.settle?.skipped).toBeUndefined();
      expect(busyClick.result?.settle?.waitedMs).toBeGreaterThanOrEqual(700);
      expect(await inspectTarget()).toMatchObject({ busy: false, busyDone: 'true' });
      const resourceButton = elementByLabel(busyClick.result.snapshot, 'Start hidden resource');
      const resourceClick = await runTool.click(
        'hidden-resource-click',
        busyClick.result.snapshot,
        resourceButton
      );
      expect(resourceClick.success, JSON.stringify(resourceClick)).toBe(true);
      expect(resourceClick.result?.settle).toMatchObject({ reason: 'hidden_fast', skipped: true });
      expect(resourceClick.result?.settle?.waitedMs).toBeLessThan(250);
      expect(resourceClick.result?.actionReceipt).toEqual({
        disposition: 'delivered_unverified',
        evidence: { kind: 'action_dispatched', settleSkipped: true },
      });
      const resourceBlocked = await runTool.click(
        'hidden-resource-blocked',
        resourceClick.result.snapshot,
        resourceButton
      );
      expect(resourceBlocked.result?.error, JSON.stringify(resourceBlocked)).toBe(
        'PAGE_ACTION_INSPECTION_REQUIRED'
      );
      await expect
        .poll(async () => (await inspectTarget()).resourceDone, { timeout: 5_000 })
        .toBe('true');
      expect(await inspectTarget()).toMatchObject({ notesValue: '', resourceFinished: true });
      const finalState = await runTool('hidden-after-resource', 'page_get_state');
      expect(
        elementByLabel(finalState.result.snapshot, 'Resource finished').index
      ).toBeGreaterThanOrEqual(0);
    }
  );
});
test('rechecks page_wait promptly on DOM mutations and honors hidden timeouts', async () => {
  test.setTimeout(90_000);
  const baseUrl = fixtureUrl(fixtureServer, 'act-wait-latency.html');
  await withIsolatedBrowser(
    'prompt-paul-wait-latency-',
    { realVisibility: true },
    async (context) => {
      const harnessPage = await openHarness(context);
      const visibleUrl = `${baseUrl}?tab=visible`;
      const hiddenUrl = `${baseUrl}?tab=hidden`;
      const hiddenTabId = await harnessPage.evaluate(async (url) => {
        const [harnessTab] = await chrome.tabs.query({ url: location.href });
        await chrome.tabs.update(harnessTab.id, { active: true });
        await chrome.windows.update(harnessTab.windowId, { focused: true });
        const hidden = await chrome.tabs.create({
          url,
          active: false,
          windowId: harnessTab.windowId,
        });
        return hidden.id;
      }, hiddenUrl);
      await expect
        .poll(() =>
          harnessPage.evaluate(async (id) => (await chrome.tabs.get(id)).status, hiddenTabId)
        )
        .toBe('complete');
      const visibleTarget = await openPage(context, visibleUrl);
      await visibleTarget.bringToFront();
      await expect
        .poll(() =>
          harnessPage.evaluate(
            async ({ visibleUrl, hiddenTabId }) => {
              const [visibleTab] = await chrome.tabs.query({ url: `${visibleUrl}*` });
              const read = async (id) => {
                const [result] = await chrome.scripting.executeScript({
                  target: { tabId: id },
                  func: () => document.visibilityState,
                });
                return result.result;
              };
              return { visible: await read(visibleTab.id), hidden: await read(hiddenTabId) };
            },
            { visibleUrl, hiddenTabId }
          )
        )
        .toEqual({ visible: 'visible', hidden: 'hidden' });
      const setStatus = (url, text) =>
        harnessPage.evaluate(
          async ({ url, text }) => {
            const [tab] = await chrome.tabs.query({ url: `${url}*` });
            await chrome.scripting.executeScript({
              target: { tabId: tab.id },
              func: (next) => {
                document.getElementById('status').textContent = next;
              },
              args: [text],
            });
          },
          { url, text }
        );
      const waitAndMutate = async ({ url, runId, args, mutate, delayMs }) => {
        const wait = harnessPage.evaluate(
          ({ url, runId, args }) => {
            const started = performance.now();
            return window.pageActionHarness
              .directAction(url, runId, 'page_wait', args)
              .then((response) => ({ response, wall: Math.round(performance.now() - started) }));
          },
          { url, runId, args }
        );
        if (mutate) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          await mutate();
        }
        return wait;
      };
      for (const [label, url, latencyLimit] of [
        ['visible', visibleUrl, 200],
        ['hidden', hiddenUrl, 400],
      ]) {
        await setStatus(url, 'Loading results');
        const appeared = await waitAndMutate({
          url,
          runId: `wait-${label}-appear`,
          args: { condition: 'text', text: 'ready', timeoutMs: 3_000 },
          delayMs: 50,
          mutate: () => setStatus(url, 'Ready results'),
        });
        expect(appeared.response, JSON.stringify(appeared)).toMatchObject({
          success: true,
          condition: 'text',
          satisfied: true,
          actionReceipt: {
            disposition: 'delivered_verified',
            evidence: { kind: 'wait_condition', matched: true },
          },
        });
        expect(appeared.response.waitedMs).toBeLessThan(latencyLimit);
        await setStatus(url, 'Loading results');
        const disappeared = await waitAndMutate({
          url,
          runId: `wait-${label}-gone`,
          args: { condition: 'text_gone', text: 'loading', timeoutMs: 3_000 },
          delayMs: 50,
          mutate: () => setStatus(url, ''),
        });
        expect(disappeared.response, JSON.stringify(disappeared)).toMatchObject({
          success: true,
          condition: 'text_gone',
          satisfied: true,
          actionReceipt: {
            disposition: 'delivered_verified',
            evidence: { kind: 'wait_condition', matched: true },
          },
        });
        expect(disappeared.response.waitedMs).toBeLessThan(latencyLimit);
      }
      await setStatus(hiddenUrl, 'Loading results');
      const timeout = await harnessPage.evaluate(async (url) => {
        const started = performance.now();
        const response = await window.pageActionHarness.directAction(
          url,
          'wait-hidden-timeout',
          'page_wait',
          { condition: 'text', text: 'neverpresent', timeoutMs: 700 }
        );
        return { response, wall: Math.round(performance.now() - started) };
      }, hiddenUrl);
      expect(timeout.response, JSON.stringify(timeout)).toMatchObject({
        success: true,
        condition: 'text',
        satisfied: false,
        waitedMs: 700,
        actionReceipt: {
          disposition: 'delivered_unverified',
          evidence: { kind: 'wait_condition', matched: false },
        },
      });
      // Static no-mutation waits remain bounded by Chrome's hidden-tab 1s timer wakeup grid.
      expect(timeout.wall).toBeLessThan(2_500);
      await setStatus(hiddenUrl, 'Loading results');
      const lateWait = harnessPage.evaluate(async (url) => {
        const started = performance.now();
        const response = await window.pageActionHarness.directAction(
          url,
          'wait-hidden-late-timeout',
          'page_wait',
          { condition: 'text', text: 'neverpresent', timeoutMs: 700 }
        );
        return { response, wall: Math.round(performance.now() - started) };
      }, hiddenUrl);
      await new Promise((resolve) => setTimeout(resolve, 750));
      await setStatus(hiddenUrl, 'Loading later');
      const lateTimeout = await lateWait;
      expect(lateTimeout.response, JSON.stringify(lateTimeout)).toMatchObject({
        satisfied: false,
        waitedMs: 700,
        actionReceipt: {
          disposition: 'delivered_unverified',
          evidence: { kind: 'wait_condition', matched: false },
        },
      });
      expect(lateTimeout.wall).toBeLessThan(1_300);
    }
  );
});
test('pauses when a page click opens a JavaScript dialog and resumes without replay', async () => {
  test.setTimeout(60_000);
  const url = fixtureUrl(fixtureServer, 'form.html');
  const target = await openTarget(url);
  let runId;
  let dialog;
  try {
    await target.evaluate(() => {
      const button = Object.assign(document.createElement('button'), { textContent: 'Show alert' });
      button.addEventListener('click', () => {
        button.dataset.clicks = String(Number(button.dataset.clicks || 0) + 1);
        alert('Confirm this action');
      });
      document.body.append(button);
    });
    const started = await inspect(url, 'dialog-run');
    runId = started.runId;
    const button = elementByLabel(started.snapshot, 'Show alert');
    target.once('dialog', (pendingDialog) => (dialog = pendingDialog));
    const action = toolFor(runId).click('dialog-click', started.snapshot, button);
    await expect
      .poll(async () => Boolean(dialog) || Boolean(await call('getConfirmation', runId)), {
        timeout: 8_000,
      })
      .toBe(true);
    const confirmation = await call('getConfirmation', runId);
    if (confirmation) {
      expect(await resolve(url, runId, true)).toMatchObject({ success: true });
    }
    await expect.poll(() => Boolean(dialog), { timeout: 8_000 }).toBe(true);
    await expect
      .poll(() => call('getManualIntervention', runId), { timeout: 20_000 })
      .toMatchObject({ state: 'paused', question: expect.stringContaining('browser dialog') });
    await dialog.accept();
    expect(await call('resumeManualIntervention', runId)).toMatchObject({ success: true });
    const result = await action;
    expect(result.result.actionReceipt).toEqual({
      disposition: 'delivered_unverified',
      evidence: { kind: 'page_unresponsive' },
    });
    expect(result.result.snapshot.snapshotId).toBeTruthy();
    const alertButton = target.locator('button').filter({ hasText: 'Show alert' });
    await expect(alertButton).toHaveAttribute('data-clicks', '1');
  } finally {
    if (dialog) await dialog.accept().catch(() => {});
  }
});
test('pauses for user intervention after a state-changing action leaves the page unresponsive', async () => {
  test.setTimeout(60_000);
  const url = fixtureUrl(fixtureServer, 'hang.html');
  await openTarget(url);
  await call('setTrustedMode', true);
  const inspected = await inspect(url, 'freeze');
  const runId = inspected.runId;
  const button = elementByLabel(inspected.snapshot, 'Freeze me');
  const action = toolFor(runId).click('freeze-click', inspected.snapshot, button);
  await expect
    .poll(() => call('getManualIntervention', runId), { timeout: 25_000 })
    .toMatchObject({ state: 'paused', question: expect.stringContaining('browser dialog') });
  await stopRun(runId);
  await action.catch(() => undefined);
});
test('rejects privileged runtime requests from a content script', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  await openTarget(url);
  const tab = await call('findTab', url);
  expect(tab?.id).toBeTruthy();
  const extraction = await call('sendFromContentScript', tab.id, {
    action: 'getTabContent',
    tabId: 999999,
  });
  expect(extraction.success).toBe(false);
  expect(extraction.error).toContain('Prompt Paul');
  const run = await call('sendFromContentScript', tab.id, {
    action: 'startRun',
    config: { pageActions: true, sourceTabId: tab.id },
  });
  expect(run.error).toContain('Prompt Paul page');
  for (const message of [
    { action: 'getActModelSupport' },
    { action: 'setPageActionSitePolicy', origin: new URL(url).origin, policy: 'allow_low_risk' },
  ]) {
    const denied = await call('sendFromContentScript', tab.id, message);
    expect(denied.success).toBe(false);
    expect(denied.error).toContain('Prompt Paul');
  }
  const storedPolicies = await getStorage(shared.harness, 'pageActionSitePolicies');
  expect(storedPolicies.pageActionSitePolicies || {}).toEqual({});
});
test('recovers page-action messaging after the extension service worker is restarted', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  await withIsolatedBrowser('prompt-paul-worker-restart-', {}, async (context) => {
    const target = await openPage(context, url);
    const harnessPage = await openHarness(context);
    const callPage = (method, ...args) => harnessCall(harnessPage, method, ...args);
    let runId;
    await callPage('setTrustedMode', true);
    const first = await startAndInspect(harnessPage, url, 'worker-before');
    runId = first.runId;
    const cdp = await context.newCDPSession(target);
    const worker = (await cdp.send('Target.getTargets')).targetInfos.find(
      (entry) => entry.type === 'service_worker' && entry.url.includes('chrome-extension://')
    );
    expect(worker, 'Prompt Paul service worker was not discoverable').toBeTruthy();
    await cdp.send('Target.closeTarget', { targetId: worker.targetId });
    await abortRun(harnessPage, runId);
    let recovered;
    await expect
      .poll(
        async () => {
          recovered = await callPage('startRun', url);
          return recovered;
        },
        { timeout: 15_000 }
      )
      .toMatchObject({ runId: expect.any(String) });
    runId = recovered.runId;
    const state = await pageToolRunner(harnessPage, runId)('worker-after-state', 'page_get_state');
    expect(state.result?.snapshot?.elements?.length).toBeGreaterThan(0);
  });
});
test('reconnects the page-action bridge after a same-URL document reload', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  const target = await openTarget(url);
  const runId = (await inspect(url, 'same-url-reload')).runId;
  await target.reload();
  await expect(target).toHaveURL(url);
  const refreshed = await toolFor(runId)('same-url-after-reload', 'page_get_state');
  expect(refreshed.result?.snapshot, JSON.stringify(refreshed)).toBeTruthy();
  expect(refreshed.result.snapshot.url).toBe(url);
});
test('follows a same-tab link and navigates a blank-target link without opening a tab', async () => {
  const url = fixtureUrl(fixtureServer, 'links.html');
  const landingUrl = fixtureUrl(fixtureServer, 'landing.html');
  const target = await openTarget(url);
  let runId;
  const inspected = await inspect(url, 'same-link');
  runId = inspected.runId;
  const link = elementByLabel(inspected.snapshot, 'Open same tab');
  expect(link?.href).toBe(landingUrl);
  const runTool = toolFor(runId);
  const actionStarted = runTool.launchClick('same-link-click', inspected.snapshot, link);
  expect(await actionStarted).toBe(true);
  await expect(target).toHaveURL(landingUrl);
  await expect
    .poll(() => getToolResult(shared.harness, runId, 'same-link-click'))
    .toMatchObject({ result: { navigated: true } });
  await stopRun(runId);
  runId = null;
  await target.goto(url);
  const pagesBefore = shared.context.pages().length;
  const blankRun = await call('startRun', url, true);
  runId = blankRun.runId;
  const blankTool = toolFor(runId);
  const state = await blankTool('blank-state', 'page_get_state');
  const blankLink = elementByLabel(state.result.snapshot, 'Open new tab');
  expect(blankLink?.target).toBe('_blank');
  const linkArgs = targetArgs(state.result.snapshot, blankLink);
  await blankTool.launch('blank-link', 'page_open_link', linkArgs);
  await expect
    .poll(() => getToolResult(shared.harness, runId, 'blank-link'))
    .toMatchObject({ success: true });
  await expect.poll(() => target.url()).toContain('/landing.html');
  expect(shared.context.pages().map((page) => page.url())).toHaveLength(pagesBefore);
  await expect(target.locator('#destination')).toHaveText('Landing destination');
});
test('reuses an owned tab when the same destination is opened again', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  const destinationUrl = fixtureUrl(fixtureServer, 'links.html');
  await openTarget(url);
  const started = await call('startRun', url, true);
  const runId = started.runId;
  const runTool = toolFor(runId);
  let first;
  first = await runTool('reuse-open-1', 'page_open_tab', {
    url: `${destinationUrl}?filter=books`,
    background: true,
  });
  expect(first.result?.ready, JSON.stringify(first)).toBe(true);
  expect(first.result?.reused).toBeUndefined();
  const second = await runTool('reuse-open-2', 'page_open_tab', {
    url: `${destinationUrl}?filter=newest`,
  });
  expect(second.result, JSON.stringify(second)).toMatchObject({
    openedTabId: first.result.openedTabId,
    ready: true,
    reused: true,
  });
  const tabs = await runTool('reuse-tabs', 'page_list_tabs');
  expect(tabs.result.tabs.filter((tab) => tab.url.includes('/links.html'))).toHaveLength(1);
  const groupId = await shared.harness.evaluate(async (tabId) => {
    const tab = await chrome.tabs.get(tabId);
    return tab.groupId;
  }, first.result.openedTabId);
  expect(groupId).toBeGreaterThanOrEqual(0);
});
test('verifies one click that hides its own visible dialog', async () => {
  const caseUrl = new URL(fixtureUrl(fixtureServer, 'act-benchmark.html'));
  caseUrl.searchParams.set('case', 'modal-dismissal');
  const target = await openTarget(caseUrl.href);
  await target.evaluate(() => {
    window.__dismissDialogDispatches = 0;
    document.querySelector('[role="dialog"] button').addEventListener(
      'click',
      () => {
        window.__dismissDialogDispatches += 1;
      },
      { capture: true }
    );
  });
  await call('setTrustedMode', true);
  const started = await inspect(caseUrl.href, 'dialog-dismissal');
  const runId = started.runId;
  const control = elementByLabel(started.snapshot, 'Close dialog');
  const runTool = toolFor(runId);
  const result = await runTool.click('dialog-dismissal-click', started.snapshot, control);
  expect(result.result.actionReceipt).toMatchObject({
    disposition: 'delivered_verified',
    evidence: { kind: 'dialog_dismissed' },
  });
  expect(await target.locator('[role="dialog"]').isVisible()).toBe(false);
  expect(await target.locator('body').getAttribute('data-dismissed')).toBe('true');
  expect(await target.evaluate(() => window.__dismissDialogDispatches)).toBe(1);
});
test('a denied high-risk click leaves its dialog visible and undispatched', async () => {
  const url = fixtureUrl(fixtureServer, 'links.html');
  const target = await openTarget(url);
  await target.evaluate(() => {
    document.body.innerHTML =
      '<section role="dialog" aria-modal="true" aria-label="Sensitive action" data-dialog-id="own"><button type="button">Delete record</button></section>';
    window.__dialogDismissClicks = 0;
    const dialog = document.querySelector('[data-dialog-id="own"]');
    dialog.querySelector('button').addEventListener('click', () => {
      window.__dialogDismissClicks += 1;
      dialog.hidden = true;
    });
  });
  await call('setTrustedMode', true);
  const started = await inspect(url, 'dialog-denied');
  const runId = started.runId;
  const control = elementByLabel(started.snapshot, 'Delete record');
  await toolFor(runId).launchClick('dialog-denied-click', started.snapshot, control);
  await waitForConfirmation(shared.harness, runId, { action: 'page_click' });
  await resolve(url, runId, false);
  const result = await waitForToolResult(shared.harness, runId, 'dialog-denied-click', {
    result: { error: 'PAGE_ACTION_DENIED' },
  });
  expect(result.result.actionReceipt).toBeUndefined();
  expect(await target.locator('[data-dialog-id="own"]').isVisible()).toBe(true);
  expect(await target.evaluate(() => window.__dialogDismissClicks)).toBe(0);
});
test('verifies page_click popup appearance while retained, closed and detached popups stay unverified', async () => {
  const url = fixtureUrl(fixtureServer, 'links.html');
  const target = await openTarget(url);
  await target.evaluate(() => {
    const root = document.createElement('section');
    root.id = 'popup-probe';
    root.innerHTML = `
      <button id="keep-popup" type="button">Keep popup open</button>
      <button id="open-menu" type="button">Open popup menu</button>
      <button id="close-menu" type="button">Close popup menu</button>
      <button id="detach-menu" type="button">Detach popup menu</button>
      <div id="retained-menu" role="menu" aria-label="Retained menu" style="min-height:8px;border:1px solid #000;padding:4px">Retained menu</div>
      <div id="closable-menu" role="menu" aria-label="Closable menu" style="min-height:8px;border:1px solid #000;padding:4px"></div>
      <div id="new-menu" role="menu" aria-label="New menu" style="min-height:8px;border:1px solid #000;padding:4px" hidden>New menu</div>
    `;
    document.querySelector('main').append(root);
    const newMenu = document.getElementById('new-menu');
    const closableMenu = document.getElementById('closable-menu');
    document.getElementById('open-menu').addEventListener('click', () => {
      newMenu.hidden = false;
    });
    document.getElementById('close-menu').addEventListener('click', () => {
      closableMenu.hidden = true;
    });
    document.getElementById('detach-menu').addEventListener('click', () => {
      newMenu.remove();
    });
  });
  const popupAct = actFor(url, 'popup-light');
  const state = await popupAct('page_get_state');
  const keepResult = await popupAct.click(
    state.snapshot,
    elementByLabel(state.snapshot, 'Keep popup open')
  );
  expect(keepResult.success, JSON.stringify(keepResult)).toBe(true);
  expect(keepResult.actionReceipt).toEqual({
    disposition: 'delivered_unverified',
    evidence: { kind: 'action_dispatched' },
  });
  const closeResult = await popupAct.click(
    keepResult.snapshot,
    elementByLabel(keepResult.snapshot, 'Close popup menu')
  );
  expect(closeResult.actionReceipt).toEqual({
    disposition: 'delivered_unverified',
    evidence: { kind: 'action_dispatched' },
  });
  const openResult = await popupAct.click(
    closeResult.snapshot,
    elementByLabel(closeResult.snapshot, 'Open popup menu')
  );
  expect(openResult.actionReceipt).toEqual({
    disposition: 'delivered_verified',
    evidence: { kind: 'popup_appeared' },
  });
  await expect(target.locator('#new-menu')).toBeVisible();
  const detachResult = await popupAct.click(
    openResult.snapshot,
    elementByLabel(openResult.snapshot, 'Detach popup menu')
  );
  expect(detachResult.actionReceipt).toEqual({
    disposition: 'delivered_verified',
    evidence: { kind: 'page_content_changed' },
  });
  await expect(target.locator('#new-menu')).toHaveCount(0);
});
test('keeps stale and occluded page_click failures unchanged while popups are visible', async () => {
  const url = fixtureUrl(fixtureServer, 'dynamic-page.html');
  const target = await openTarget(url);
  await target.evaluate(() => {
    const menu = document.createElement('div');
    menu.id = 'external-popup';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'External popup');
    menu.style.cssText = 'min-height:8px;border:1px solid #000;padding:4px';
    menu.textContent = 'External popup';
    document.body.append(menu);
  });
  const popupAct = actFor(url, 'popup-stale');
  const state = await popupAct('page_get_state');
  const control = elementByLabel(state.snapshot, 'Run dynamic action');
  await target.evaluate(() => window.replaceDynamicTarget());
  const stale = await popupAct.click(state.snapshot, control);
  expect(stale).toMatchObject({ success: false, code: 'PAGE_STATE_STALE', preDispatch: true });
  expect(stale.actionReceipt).toBeUndefined();
  const refreshed = await popupAct('page_get_state');
  const current = elementByLabel(refreshed.snapshot, 'Run dynamic action');
  await target.evaluate(() => window.coverDynamicTarget());
  const covered = await popupAct.click(refreshed.snapshot, current);
  expect(covered).toMatchObject({
    success: false,
    code: 'PAGE_ACTION_TARGET_OCCLUDED',
    preDispatch: true,
    occluder: { tag: 'div' },
  });
  expect(covered.actionReceipt).toBeUndefined();
  await expect(target.locator('#status')).toHaveText('Idle');
});
test('detects and dismisses shadow-root popups on page_click', async () => {
  const url = fixtureUrl(fixtureServer, 'links.html');
  const target = await openTarget(url);
  await target.evaluate(() => {
    const host = document.createElement('div');
    host.id = 'shadow-popup-host';
    document.body.append(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = 'Open shadow dialog';
    const noop = document.createElement('button');
    noop.type = 'button';
    noop.textContent = 'Noop shadow action';
    const dialog = document.createElement('section');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-label', 'Shadow notice');
    dialog.style.cssText = 'min-height:8px;border:1px solid #000;padding:4px';
    dialog.hidden = true;
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Close shadow dialog';
    close.addEventListener('click', () => {
      dialog.hidden = true;
    });
    dialog.append(close);
    open.addEventListener('click', () => {
      dialog.hidden = false;
    });
    shadow.append(open, noop, dialog);
    const lazyHost = document.createElement('div');
    lazyHost.id = 'lazy-shadow-host';
    document.body.append(lazyHost);
    const lazyOpen = document.createElement('button');
    lazyOpen.type = 'button';
    lazyOpen.textContent = 'Open lazy shadow dialog';
    lazyOpen.addEventListener('click', () => {
      const lazyShadow = lazyHost.attachShadow({ mode: 'open' });
      const lazyDialog = document.createElement('section');
      lazyDialog.setAttribute('role', 'dialog');
      lazyDialog.setAttribute('aria-label', 'Lazy shadow dialog');
      lazyDialog.style.cssText = 'min-height:8px;border:1px solid #000;padding:4px';
      lazyDialog.textContent = 'Lazy shadow dialog';
      lazyShadow.append(lazyDialog);
    });
    document.body.append(lazyOpen);
  });
  const shadowAct = actFor(url, 'shadow-popup');
  const state = await shadowAct('page_get_state');
  const opened = await shadowAct.click(
    state.snapshot,
    elementByLabel(state.snapshot, 'Open shadow dialog')
  );
  expect(opened.actionReceipt).toEqual({
    disposition: 'delivered_verified',
    evidence: { kind: 'popup_appeared' },
  });
  const retained = await shadowAct.click(
    opened.snapshot,
    elementByLabel(opened.snapshot, 'Noop shadow action')
  );
  expect(retained.actionReceipt).toEqual({
    disposition: 'delivered_unverified',
    evidence: { kind: 'action_dispatched' },
  });
  const closed = await shadowAct.click(
    retained.snapshot,
    elementByLabel(retained.snapshot, 'Close shadow dialog')
  );
  expect(closed.actionReceipt).toEqual({
    disposition: 'delivered_verified',
    evidence: { kind: 'dialog_dismissed', changed: true },
  });
  const lazyOpened = await shadowAct.click(
    closed.snapshot,
    elementByLabel(closed.snapshot, 'Open lazy shadow dialog')
  );
  expect(lazyOpened.actionReceipt).toEqual({
    disposition: 'delivered_verified',
    evidence: { kind: 'popup_appeared' },
  });
});
test('queries popups only for page_click actions', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  await openTarget(url);
  await call('ping', url);
  const tab = await call('findTab', url);
  expect(tab?.id).toBeTruthy();
  const installProbe = () =>
    shared.harness.evaluate(async (tabId) => {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const popupSelector = 'dialog[open], [role="dialog"], [role="menu"]';
          window.__ppPopupQueryCount = 0;
          window.__ppPopupQueryRestore = [];
          for (const proto of [Element.prototype, ShadowRoot.prototype, Document.prototype]) {
            const original = proto.querySelectorAll;
            if (typeof original !== 'function') continue;
            window.__ppPopupQueryRestore.push([proto, original]);
            proto.querySelectorAll = function (selector, ...rest) {
              if (selector === popupSelector) window.__ppPopupQueryCount += 1;
              return original.call(this, selector, ...rest);
            };
          }
          return true;
        },
      });
      return result;
    }, tab.id);
  const resetProbe = () =>
    shared.harness.evaluate(async (tabId) => {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          window.__ppPopupQueryCount = 0;
        },
      });
    }, tab.id);
  const readProbe = () =>
    shared.harness.evaluate(async (tabId) => {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => window.__ppPopupQueryCount,
      });
      return result;
    }, tab.id);
  const restoreProbe = () =>
    shared.harness.evaluate(async (tabId) => {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          for (const [proto, original] of window.__ppPopupQueryRestore || []) {
            proto.querySelectorAll = original;
          }
          window.__ppPopupQueryRestore = [];
        },
      });
    }, tab.id);
  const formAct = actFor(url, 'popup-scan-count');
  try {
    expect(await installProbe()).toBe(true);
    await resetProbe();
    const state = await formAct('page_get_state');
    expect(state.success, JSON.stringify(state)).toBe(true);
    expect(await readProbe()).toBe(0);
    await resetProbe();
    const input = await formAct.input(
      state.snapshot,
      elementByLabel(state.snapshot, 'Subject'),
      'hello'
    );
    expect(input.success, JSON.stringify(input)).toBe(true);
    expect(await readProbe()).toBe(0);
    await resetProbe();
    const scroll = await formAct('page_scroll', { direction: 'down', pages: 1 });
    expect(scroll.success, JSON.stringify(scroll)).toBe(true);
    expect(await readProbe()).toBe(0);
    await resetProbe();
    const clicked = await formAct.click(
      scroll.snapshot,
      elementByLabel(scroll.snapshot, 'Save draft')
    );
    expect(clicked.success, JSON.stringify(clicked)).toBe(true);
    expect(await readProbe()).toBe(2);
  } finally {
    await restoreProbe().catch(() => {});
  }
});
test('refuses a link whose live destination changes during pointer events', async () => {
  const url = fixtureUrl(fixtureServer, 'mutating-link.html');
  const target = await openTarget(url);
  const linkAct = actFor(url, 'mutating-link');
  const initial = await linkAct('page_get_state');
  const link = elementByLabel(initial.snapshot, 'Open mutating link');
  expect(link?.href).toBe(fixtureUrl(fixtureServer, 'landing.html'));
  const clicked = await linkAct.click(initial.snapshot, link);
  expect(clicked).toMatchObject({ success: false, code: 'PAGE_STATE_STALE', preDispatch: true });
  await expect(target.locator('#click-count')).toHaveText('0');
  expect(target.url()).toBe(url);
});
test('refuses a form submit whose action changes during input events', async () => {
  const url = fixtureUrl(fixtureServer, 'mutating-form.html');
  const target = await openTarget(url);
  const formAct = actFor(url, 'mutating-form');
  const initial = await formAct('page_get_state');
  const message = elementByLabel(initial.snapshot, 'Message');
  const result = await formAct.input(initial.snapshot, message, 'hello', { submit: true });
  expect(result).toMatchObject({ success: false, code: 'PAGE_STATE_STALE', preDispatch: true });
  expect(target.url()).toBe(url);
});
test('builds a bounded dense outline with matching omission count and DOM order', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=outline-dense');
  const target = await openTarget(url);
  await target.bringToFront();
  const state = await actFor(url, 'outline-dense').state();
  expect(state.success, JSON.stringify(state)).toBe(true);
  const snapshot = state.snapshot;
  const totalControls = 195;
  expect(snapshot.elements.length).toBeGreaterThan(0);
  expect(snapshot.elements.length).toBeLessThan(totalControls);
  const omitted = snapshot.header.match(/At least (\d+) further control\(s\) were not listed\./);
  expect(omitted, snapshot.header).toBeTruthy();
  expect(Number(omitted[1])).toBe(totalControls - snapshot.elements.length);
  expect(snapshot.elements.map((element) => element.index)).toEqual(
    Array.from({ length: snapshot.elements.length }, (_, index) => index)
  );
  const lines = snapshot.content.split('\n');
  expect(lines[0]).toBe('dialog "Outline modal"');
  const lineIndex = (pattern) => lines.findIndex((line) => pattern.test(line));
  const orderedLines = [
    /^ {2}heading 3: Modal heading$/,
    /^ {2}Modal body text$/,
    /^background$/,
    /^ {2}main$/,
    /^ {4}heading 2: Dense snapshot section$/,
    /^ {4}Intro paragraph for outline ordering\.$/,
    /^ {4}\[0\] <div role="button" label="Outer control"/,
    /^ {6}\[1\] <button label="Nested one"/,
    /^ {6}\[2\] <button label="Nested two"/,
    /^ {4}Shadow paragraph$/,
    /^ {4}\[3\] <button label="Shadow action"/,
  ].map(lineIndex);
  for (const index of orderedLines) expect(index).toBeGreaterThan(-1);
  expect(orderedLines).toEqual([...orderedLines].sort((left, right) => left - right));
  const recordIndices = [...snapshot.content.matchAll(/^\s*\[(\d+)\] </gm)].map((match) =>
    Number(match[1])
  );
  expect(recordIndices.length).toBeGreaterThan(0);
  for (const index of recordIndices) expect(index).toBeLessThan(snapshot.elements.length);
});
test('detects a modal attached to a body shadow root', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=outline-body-shadow-modal');
  const target = await openTarget(url);
  await target.bringToFront();
  const state = await actFor(url, 'outline-body-shadow-modal').state();
  expect(state.success, JSON.stringify(state)).toBe(true);
  const snapshot = state.snapshot;
  expect(snapshot.content.startsWith('dialog "Body shadow modal"\n')).toBe(true);
  expect(snapshot.content).toContain('  heading 3: Body shadow heading');
  expect(snapshot.content).toContain('  Body shadow body text');
  expect(snapshot.elements.some((element) => element.label === 'Body shadow confirm')).toBe(true);
});
test('detects a custom modal inside a shadow root and keeps outline edge predicates', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=outline-shadow-modal');
  const target = await openTarget(url);
  await target.bringToFront();
  const state = await actFor(url, 'outline-shadow-modal').state();
  expect(state.success, JSON.stringify(state)).toBe(true);
  const snapshot = state.snapshot;
  expect(snapshot.content.startsWith('dialog "Shadow modal"\n')).toBe(true);
  expect(snapshot.content).toContain('  heading 3: Shadow modal heading');
  expect(snapshot.content).toContain('  Shadow modal body text');
  expect(snapshot.content).toContain('\nbackground\n  main\n');
  expect(snapshot.content).toContain('    heading 4: Role heading');
  expect(snapshot.content).toContain('    Visible outline paragraph');
  expect(snapshot.content).not.toContain('SVG hidden outline text');
  expect(snapshot.content.match(/dialog "Shadow modal"/g)).toHaveLength(1);
  expect(snapshot.elements.some((element) => element.label === 'Shadow modal confirm')).toBe(true);
});
