/**
 * @fileoverview Real-browser coverage for bounded page actions: frame and
 * shadow-DOM routing, target safety (stale, occluded, disabled), the bridge
 * contract for representative controls, dialog and unresponsive-page pauses,
 * privileged-message refusal, bridge recovery, navigation and owned-tab reuse,
 * and dialog-dismissal receipts.
 *
 * One Chromium context serves the whole file (`createSharedBrowserContext`).
 * Only the hidden-tab settlement gate and the service-worker restart launch
 * their own browser, because they change tab visibility and worker identity for
 * the lifetime of the context.
 * @module pageActionsBrowserSpec
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect, test } = require('@playwright/test');
const {
  abortRun,
  closeSharedBrowserContext,
  createSharedBrowserContext,
  fixtureUrl,
  launchTestBrowser,
  openHarness,
  removeUserDataDir,
  resetExtensionState,
  startAndInspect,
  startFixtureServer,
} = require('./browserTestSupport.js');

let fixtureServer;
let shared;

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
  shared = await createSharedBrowserContext('prompt-paul-page-actions-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
});

const harness = () => shared.harness;

/** Open a fixture tab in the shared context. */
async function openTarget(url) {
  const target = await shared.context.newPage();
  await target.goto(url);
  return target;
}

/**
 * Run `fn` against a browser that owns its own context and profile, for the two
 * cases a shared context cannot isolate: hidden tabs and worker restarts.
 * @param {string} tmpPrefix
 * @param {object} options
 * @param {Function} fn
 */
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
  await harness().evaluate(() => window.pageActionHarness.setTrustedMode(true));
  let runId;

  try {
    const started = await startAndInspect(harness(), url, 'frames');
    runId = started.runId;
    expect(started.snapshot.content).toContain('main page');
    expect(started.snapshot.content).toContain(childUrl.origin);
    // A payment frame is never indexed and is reported as an omission instead.
    expect(started.snapshot.content).toContain('omitted by safety policy');
    expect(started.snapshot.content).not.toContain('Card number');
    expect(
      started.snapshot.elements.some((element) => /card number/i.test(element.label || ''))
    ).toBe(false);

    const crossOriginControl = started.snapshot.elements.find(
      (element) => element.label === 'Frame action' && element.frameOrigin === childUrl.origin
    );
    expect(crossOriginControl, JSON.stringify(started.snapshot.elements)).toBeTruthy();
    const action = await harness().evaluate(
      ({ runId, snapshotId, index }) =>
        window.pageActionHarness.executeTool(runId, 'cross-frame-click', 'page_click', {
          snapshotId,
          index,
        }),
      { runId, snapshotId: started.snapshot.snapshotId, index: crossOriginControl.index }
    );
    expect(action.result.actionReceipt.disposition, JSON.stringify(action)).toBe(
      'delivered_verified'
    );
    await expect(target.frameLocator('iframe').nth(2).locator('#frame-clicked')).toHaveText('1');

    // A blocked frame origin is refused at inspection, not routed and then refused.
    await abortRun(harness(), runId);
    runId = null;
    await harness().evaluate(
      (origin) => chrome.storage.local.set({ pageActionSitePolicies: { [origin]: 'block' } }),
      childUrl.origin
    );
    const blocked = await startAndInspect(harness(), url, 'frames-blocked');
    runId = blocked.runId;
    expect(
      blocked.snapshot.elements.some((element) => element.frameOrigin === childUrl.origin)
    ).toBe(false);
    expect(blocked.snapshot.content).toContain('omitted by safety policy');
  } finally {
    await abortRun(harness(), runId);
  }
});

test('discovers and routes an iframe inside an open shadow root', async () => {
  const url = fixtureUrl(fixtureServer, 'act-frame-shadow.html');
  const target = await openTarget(url);
  let runId;

  try {
    await expect
      .poll(() => target.frames().some((frame) => frame.url().includes('act-frame-child.html')))
      .toBe(true);
    await harness().evaluate(() => window.pageActionHarness.setTrustedMode(true));
    const started = await startAndInspect(harness(), url, 'shadow-frame');
    runId = started.runId;
    const frame = target
      .frames()
      .find((candidate) => candidate.url().includes('act-frame-child.html'));
    expect(frame, 'the shadow-root iframe must be present').toBeTruthy();
    const control = started.snapshot.elements.find(
      (element) => element.label === 'Frame action' && element.frameOrigin === new URL(url).origin
    );
    expect(control, JSON.stringify(started.snapshot.elements)).toBeTruthy();
    const result = await harness().evaluate(
      ({ runId, snapshotId, index }) =>
        window.pageActionHarness.executeTool(runId, 'shadow-frame-click', 'page_click', {
          snapshotId,
          index,
        }),
      { runId, snapshotId: started.snapshot.snapshotId, index: control.index }
    );
    expect(result.result.actionReceipt.disposition).toBe('delivered_verified');
    await expect(frame.locator('#frame-clicked')).toHaveText('1');
  } finally {
    await abortRun(harness(), runId);
  }
});

test('refuses a blocked origin before extraction and fails fast without a content script', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  const target = await openTarget(url);
  const tab = await harness().evaluate(
    (targetUrl) => window.pageActionHarness.findTab(targetUrl),
    url
  );
  expect(tab?.id).toBeTruthy();

  const blocked = await harness().evaluate(async (url) => {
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
  // Refusal happens before any extraction: no snapshot comes back at all.
  expect(blocked).toMatchObject({ success: false, code: 'PAGE_ACTION_SITE_BLOCKED' });
  expect(blocked.snapshot).toBeUndefined();

  // A document with no content script answers at once instead of retrying.
  await target.goto('about:blank');
  const disconnected = await harness().evaluate(
    (tabId) => window.pageActionHarness.pingTabId(tabId),
    tab.id
  );
  expect(disconnected.success).toBe(false);
  expect(disconnected.code).toBe('PAGE_ACTION_NO_CONTENT_SCRIPT');
  expect(disconnected.error).not.toContain('Maximum tool call retries exceeded');
});

test('refuses stale, occluded and disabled targets without dispatching a click', async () => {
  const dynamicUrl = fixtureUrl(fixtureServer, 'dynamic-page.html');
  const target = await openTarget(dynamicUrl);

  const initial = await harness().evaluate(
    (url) => window.pageActionHarness.directAction(url, 'dynamic-page', 'page_get_state'),
    dynamicUrl
  );
  const dynamicTarget = initial.snapshot.elements.find(
    (element) => element.label === 'Run dynamic action'
  );
  expect(dynamicTarget).toBeTruthy();

  // The control is replaced by a new node with the same label.
  await target.evaluate(() => window.replaceDynamicTarget());
  const rebound = await harness().evaluate(
    ({ url, snapshotId, index }) =>
      window.pageActionHarness.directAction(url, 'dynamic-page', 'page_click', {
        snapshotId,
        index,
      }),
    { url: dynamicUrl, snapshotId: initial.snapshot.snapshotId, index: dynamicTarget.index }
  );
  expect(rebound.code).toBe('PAGE_STATE_STALE');
  await expect(target.locator('#status')).toHaveText('Idle');

  // Fresh inspection exposes the replacement and the click lands.
  const fresh = await harness().evaluate(
    (url) => window.pageActionHarness.directAction(url, 'dynamic-page', 'page_get_state'),
    dynamicUrl
  );
  const replacement = fresh.snapshot.elements.find(
    (element) => element.label === 'Run dynamic action'
  );
  expect(replacement.index).not.toBe(dynamicTarget.index);
  const delivered = await harness().evaluate(
    ({ url, snapshotId, index }) =>
      window.pageActionHarness.directAction(url, 'dynamic-page', 'page_click', {
        snapshotId,
        index,
      }),
    { url: dynamicUrl, snapshotId: fresh.snapshot.snapshotId, index: replacement.index }
  );
  expect(delivered.success).toBe(true);
  await expect(target.locator('#status')).toHaveText('Dynamic action completed');

  // A full-viewport cover makes the control unreachable for a real user, so the
  // click is withheld and reported instead of being dispatched into the cover.
  const current = await harness().evaluate(
    (url) => window.pageActionHarness.directAction(url, 'dynamic-page', 'page_get_state'),
    dynamicUrl
  );
  const currentTarget = current.snapshot.elements.find(
    (element) => element.label === 'Run dynamic action'
  );
  await target.evaluate(() => window.coverDynamicTarget());
  await target.evaluate(() => {
    document.getElementById('status').textContent = 'Idle';
  });
  const covered = await harness().evaluate(
    ({ url, snapshotId, index }) =>
      window.pageActionHarness.directAction(url, 'dynamic-page', 'page_click', {
        snapshotId,
        index,
      }),
    { url: dynamicUrl, snapshotId: current.snapshot.snapshotId, index: currentTarget.index }
  );
  expect(covered.success).toBe(false);
  expect(covered.code).toBe('PAGE_ACTION_TARGET_OCCLUDED');
  expect(covered.preDispatch).toBe(true);
  expect(covered.occluder).toMatchObject({ tag: 'div' });
  await expect(target.locator('#status')).toHaveText('Idle');

  // A disabled control is refused while its enabled sibling still works.
  const listUrl = fixtureUrl(fixtureServer, 'gmail-list.html');
  await target.goto(listUrl);
  await harness().evaluate(() => window.pageActionHarness.setTrustedMode(true));
  let runId;
  try {
    const inspected = await startAndInspect(harness(), listUrl, 'gmail-list');
    runId = inspected.runId;
    const disabled = inspected.snapshot.elements.find((element) => element.disabled === true);
    expect(disabled, JSON.stringify(inspected.snapshot.elements)).toBeTruthy();
    const refused = await harness().evaluate(
      ({ runId, snapshotId, index }) =>
        window.pageActionHarness.executeTool(runId, 'gmail-list-disabled', 'page_click', {
          snapshotId,
          index,
        }),
      { runId, snapshotId: inspected.snapshot.snapshotId, index: disabled.index }
    );
    expect(refused.result?.error, JSON.stringify(refused)).toBe('PAGE_ACTION_TARGET_DISABLED');
    expect(refused.result?.message).toContain('disabled');

    const enabled = inspected.snapshot.elements.find(
      (element) => element.disabled !== true && element.tag === 'button'
    );
    expect(enabled, JSON.stringify(inspected.snapshot.elements)).toBeTruthy();
    const clicked = await harness().evaluate(
      ({ runId, snapshotId, index }) =>
        window.pageActionHarness.executeTool(runId, 'gmail-list-enabled', 'page_click', {
          snapshotId,
          index,
        }),
      { runId, snapshotId: inspected.snapshot.snapshotId, index: enabled.index }
    );
    expect(clicked.error, JSON.stringify(clicked)).toBeUndefined();
    expect(clicked.result?.actionReceipt?.disposition).toBeTruthy();
  } finally {
    await abortRun(harness(), runId);
  }
});

test('writes range, date, custom-slider, option and contenteditable values with verified receipts', async () => {
  await harness().evaluate(() => window.pageActionHarness.setTrustedMode(true));
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=range-date');
  const target = await openTarget(url);
  let runId;

  try {
    await target.evaluate(() => {
      const notes = document.createElement('textarea');
      notes.setAttribute('aria-label', 'Notes');
      notes.value = 'Start';
      const body = document.createElement('div');
      body.contentEditable = 'true';
      body.setAttribute('aria-label', 'Body');
      body.textContent = 'Start';
      document.querySelector('main').append(notes, body);
      for (const [type, label, value] of [
        ['number', 'Quantity', '2'],
        ['time', 'Time', '09:00'],
        ['color', 'Color', '#000000'],
      ]) {
        const control = document.createElement('input');
        control.type = type;
        control.setAttribute('aria-label', label);
        control.value = value;
        document.querySelector('main').append(control);
      }
      const slider = document.createElement('div');
      slider.setAttribute('role', 'slider');
      slider.setAttribute('aria-label', 'Custom volume');
      slider.setAttribute('aria-valuenow', '20');
      slider.setAttribute('aria-valuemin', '0');
      slider.setAttribute('aria-valuemax', '100');
      slider.tabIndex = 0;
      slider.textContent = 'Volume widget';
      document.querySelector('main').append(slider);
    });
    const started = await startAndInspect(harness(), url, 'set-value');
    runId = started.runId;
    let snapshot = (
      await harness().evaluate(
        (id) => window.pageActionHarness.executeTool(id, 'set-observe', 'page_get_state', {}),
        runId
      )
    ).result.snapshot;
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
      const entry = snapshot.elements.find((candidate) => candidate.label === label);
      expect(entry, `missing ${label} in the snapshot`).toBeTruthy();
      const action = ['Notes', 'Body'].includes(label) ? 'page_input' : 'page_set_value';
      const args = {
        snapshotId: snapshot.snapshotId,
        index: entry.index,
        ...(action === 'page_input' ? { text: value, mode: 'append' } : { value }),
      };
      const result = await harness().evaluate(
        ({ id, label, action, args }) =>
          window.pageActionHarness.executeTool(id, 'set-' + label, action, args),
        { id: runId, label, action, args }
      );
      expect(result.result.error, JSON.stringify(result)).toBeUndefined();
      expect(result.result.actionReceipt.disposition).toBe('delivered_verified');
      snapshot = result.result.snapshot;
    }
    await expect(target.locator('#volume')).toHaveValue('75');
    await expect(target.locator('#date')).toHaveValue('2026-10-05');
    await expect(target.locator('textarea')).toHaveValue('Start plus');
    await expect(target.locator('[contenteditable]')).toHaveText('Start plus');
    // Journals record actions, never the values a user typed.
    expect(
      JSON.stringify(
        await harness().evaluate((id) => window.pageActionHarness.getJournal(id), runId)
      )
    ).not.toContain('Start plus');
  } finally {
    await abortRun(harness(), runId);
  }

  // A disclosed option label resolves to the exact option, and a missing one fails.
  const selectUrl = fixtureUrl(fixtureServer, 'act-select-label.html');
  await target.goto(selectUrl);
  const inspect = () =>
    harness().evaluate(
      (url) => window.pageActionHarness.directAction(url, 'select-label', 'page_get_state'),
      selectUrl
    );
  const selectOption = ({ snapshotId, index, option }) =>
    harness().evaluate(
      (args) =>
        window.pageActionHarness.directAction(args.url, 'select-label', 'page_select', {
          snapshotId: args.snapshotId,
          index: args.index,
          option: args.option,
        }),
      { url: selectUrl, snapshotId, index, option }
    );
  const initial = await inspect();
  expect(initial.success, JSON.stringify(initial)).toBe(true);
  // The snapshot discloses 'North America' for an option whose text is 'NA'.
  expect(
    initial.snapshot.elements.some(
      (element) => element.tag === 'option' && element.label === 'North America'
    ),
    JSON.stringify(initial.snapshot.elements)
  ).toBe(true);
  const optionIndex = initial.snapshot.elements.find((element) => element.tag === 'option')?.index;
  const wrongTarget = await selectOption({
    snapshotId: initial.snapshot.snapshotId,
    index: optionIndex,
    option: 'North America',
  });
  expect(wrongTarget.success).toBe(false);
  expect(String(wrongTarget.error)).toContain('Use the index of the <select> control itself');
  const select = initial.snapshot.elements.find((element) => element.tag === 'select');
  const missing = await selectOption({
    snapshotId: initial.snapshot.snapshotId,
    index: select.index,
    option: 'Atlantis',
  });
  expect(JSON.stringify(missing)).toContain('not found');
  await expect(target.locator('#region')).toHaveValue('na');
  const refreshed = await inspect();
  const refreshedSelect = refreshed.snapshot.elements.find((element) => element.tag === 'select');
  const chosen = await selectOption({
    snapshotId: refreshed.snapshot.snapshotId,
    index: refreshedSelect.index,
    option: 'North America',
  });
  expect(chosen.success, JSON.stringify(chosen)).toBe(true);
  expect(chosen.actionReceipt).toMatchObject({
    disposition: 'delivered_verified',
    evidence: { kind: 'selected_option_match', matched: true },
  });
  await expect(target.locator('#region')).toHaveValue('na');

  // A compose surface indexes its contenteditable body as an editable field.
  const composeUrl = fixtureUrl(fixtureServer, 'gmail-compose.html');
  await target.goto(composeUrl);
  let composeRun;
  try {
    const inspected = await startAndInspect(harness(), composeUrl, 'gmail-compose');
    composeRun = inspected.runId;
    const body = inspected.snapshot.elements.find(
      (element) => element.editable === true && element.label === 'Message body'
    );
    expect(body, JSON.stringify(inspected.snapshot.elements)).toBeTruthy();
    const written = await harness().evaluate(
      ({ runId, snapshotId, index }) =>
        window.pageActionHarness.executeTool(runId, 'gmail-compose-input', 'page_input', {
          snapshotId,
          index,
          text: 'gmail browser draft',
        }),
      { runId: composeRun, snapshotId: inspected.snapshot.snapshotId, index: body.index }
    );
    expect(written.error, JSON.stringify(written)).toBeUndefined();
    await expect(target.locator('#gmail-body')).toContainText('gmail browser draft');
  } finally {
    await abortRun(harness(), composeRun);
  }
});

test('collects, finds and clicks an open shadow-root control', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=shadow-control');
  const target = await openTarget(url);
  const state = await harness().evaluate(
    (url) => window.pageActionHarness.directAction(url, 'shadow', 'page_get_state'),
    url
  );
  const control = state.snapshot.elements.find((entry) => entry.label === 'Choose blue');
  expect(control, JSON.stringify(state.snapshot.elements)).toBeTruthy();
  const found = await harness().evaluate(
    (url) =>
      window.pageActionHarness.directAction(url, 'shadow', 'page_find_text', {
        query: 'Choose blue',
      }),
    url
  );
  expect(found.found).toBe(true);
  const clicked = await harness().evaluate(
    ({ url, snapshotId, index }) =>
      window.pageActionHarness.directAction(url, 'shadow', 'page_click', { snapshotId, index }),
    { url, snapshotId: state.snapshot.snapshotId, index: control.index }
  );
  expect(clicked.success, JSON.stringify(clicked)).toBe(true);
  await expect(target.locator('body')).toHaveAttribute('data-selection', 'blue');
});

test('delivers focused Escape, indexed Enter and an approved submit, refusing changed focus', async () => {
  const url = fixtureUrl(fixtureServer, 'act-keyboard.html');
  const target = await openTarget(url);
  await harness().evaluate(() => window.pageActionHarness.setTrustedMode(true));
  let runId;

  try {
    const started = await startAndInspect(harness(), url, 'keyboard');
    runId = started.runId;
    const keyResult = await harness().evaluate(
      (id) =>
        window.pageActionHarness.executeTool(id, 'escape-key', 'page_keypress', { key: 'Escape' }),
      runId
    );
    expect(keyResult.result.error).toBeUndefined();
    await expect(target.locator('#dialog')).toBeHidden();

    let state = await harness().evaluate(
      (id) => window.pageActionHarness.executeTool(id, 'search-state', 'page_get_state', {}),
      runId
    );
    const search = state.result.snapshot.elements.find((entry) => entry.label === 'Search');
    const input = await harness().evaluate(
      ({ id, args }) =>
        window.pageActionHarness.executeTool(id, 'search-input', 'page_input', args),
      {
        id: runId,
        args: { snapshotId: state.result.snapshot.snapshotId, index: search.index, text: 'Cedar' },
      }
    );
    const enter = await harness().evaluate(
      ({ id, args }) =>
        window.pageActionHarness.executeTool(id, 'search-enter', 'page_keypress', args),
      {
        id: runId,
        args: { snapshotId: input.result.snapshot.snapshotId, index: search.index, key: 'Enter' },
      }
    );
    expect(enter.result.snapshot.content).toContain('Found Cedar');

    // Submitting the form is high risk: no delivery before an explicit decision.
    state = await harness().evaluate(
      (id) => window.pageActionHarness.executeTool(id, 'message-state', 'page_get_state', {}),
      runId
    );
    const message = state.result.snapshot.elements.find((entry) => entry.label === 'Message');
    await harness().evaluate(
      ({ id, args }) => (
        void window.pageActionHarness.executeTool(id, 'send-input', 'page_input', args),
        true
      ),
      {
        id: runId,
        args: {
          snapshotId: state.result.snapshot.snapshotId,
          index: message.index,
          text: 'Hello',
          submit: true,
        },
      }
    );
    await expect
      .poll(() => harness().evaluate((id) => window.pageActionHarness.getConfirmation(id), runId))
      .toMatchObject({ action: 'page_input', risk: 'high' });
    expect(await target.locator('body').getAttribute('data-sent')).toBeNull();
    await harness().evaluate(
      ({ url, id }) => window.pageActionHarness.resolveConfirmation(url, id, true, false),
      { url, id: runId }
    );
    await expect(target.locator('body')).toHaveAttribute('data-sent', 'Hello');

    // A key press must go to the element the snapshot indexed, not to whatever
    // holds focus when the action runs.
    await harness().evaluate(
      (id) => window.pageActionHarness.executeTool(id, 'focus-state', 'page_get_state', {}),
      runId
    );
    await target.locator('#search').focus();
    const stale = await harness().evaluate(
      (id) =>
        window.pageActionHarness.executeTool(id, 'stale-focus', 'page_keypress', {
          key: 'Escape',
        }),
      runId
    );
    expect(stale.result.error).toBe('PAGE_STATE_STALE');
    expect(keyResult.success).toBe(true);
  } finally {
    await abortRun(harness(), runId);
  }
});

test('scrolls an indexed or focused nested panel instead of the window', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=nested-scroll');
  const target = await openTarget(url);
  const noMovement = await harness().evaluate(
    (url) =>
      window.pageActionHarness.directAction(url, 'scroll', 'page_scroll', {
        direction: 'up',
        pages: 1,
      }),
    url
  );
  expect(noMovement.message).toMatch(/page did not move/i);
  expect(noMovement.actionReceipt.disposition).toBe('delivered_unverified');

  const state = await harness().evaluate(
    (url) => window.pageActionHarness.directAction(url, 'scroll', 'page_get_state'),
    url
  );
  const panel = state.snapshot.elements.find((entry) => entry.label === 'Activity panel');
  expect(panel, JSON.stringify(state.snapshot.elements)).toBeTruthy();
  const first = await harness().evaluate(
    ({ url, snapshotId, index }) =>
      window.pageActionHarness.directAction(url, 'scroll', 'page_scroll', {
        snapshotId,
        index,
        direction: 'down',
        pages: 1,
      }),
    { url, snapshotId: state.snapshot.snapshotId, index: panel.index }
  );
  expect(first.actionReceipt.disposition).toBe('delivered_verified');
  const indexed = await target.locator('#scroll-list').evaluate((node) => node.scrollTop);
  expect(indexed).toBeGreaterThan(0);

  // An unscoped scroll with focus inside the panel must move the panel, not the window.
  await target.locator('#scroll-list').focus();
  await harness().evaluate(
    (url) =>
      window.pageActionHarness.directAction(url, 'scroll', 'page_scroll', {
        direction: 'down',
        pages: 1,
      }),
    url
  );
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
      // The ordinary Playwright page driver emulates focus and visibility.
      // Disable its defaults and create the target explicitly inactive.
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

      const state = await harnessPage.evaluate(
        (url) => window.pageActionHarness.directAction(url, 'hidden-settle', 'page_get_state'),
        targetUrl
      );
      expect(state.success, JSON.stringify(state)).toBe(true);
      const notes = state.snapshot.elements.find((element) => element.label === 'Notes');
      expect(notes).toBeTruthy();
      // The settlement gate must answer inside the action budget, not wait for
      // a visibility change that never comes in a background tab.
      const input = await harnessPage.evaluate(
        ({ url, args }) =>
          Promise.race([
            window.pageActionHarness.directAction(url, 'hidden-settle', 'page_input', args),
            new Promise((resolve) =>
              setTimeout(() => resolve({ success: false, code: 'HIDDEN_SETTLE_TIMEOUT' }), 5_000)
            ),
          ]),
        {
          url: targetUrl,
          args: {
            snapshotId: state.snapshot.snapshotId,
            index: notes.index,
            text: 'Background note',
          },
        }
      );
      expect(input.success, JSON.stringify(input)).toBe(true);
      expect(input.actionReceipt.disposition).toBe('delivered_verified');
      expect(await inspectTarget()).toMatchObject({
        value: 'Background note',
        visibility: 'hidden',
      });

      const started = await harnessPage.evaluate(
        (url) => window.pageActionHarness.startRun(url),
        targetUrl
      );
      const runId = started.runId;
      expect(runId, JSON.stringify(started)).toBeTruthy();
      try {
        await harnessPage.evaluate(
          (id) => window.pageActionHarness.executeTool(id, 'hidden-state', 'page_get_state', {}),
          runId
        );
        const scroll = await harnessPage.evaluate(
          (id) =>
            window.pageActionHarness.executeTool(id, 'hidden-scroll', 'page_scroll', {
              direction: 'down',
              pages: 0.5,
            }),
          runId
        );
        expect(scroll.success, JSON.stringify(scroll)).toBe(true);
        expect((await inspectTarget()).scrollY).toBeGreaterThan(0);
        expect((await inspectTarget()).visibility).toBe('hidden');
        const fresh = await harnessPage.evaluate(
          (id) =>
            window.pageActionHarness.executeTool(id, 'after-hidden-scroll', 'page_get_state', {}),
          runId
        );
        expect(fresh.result?.snapshot, JSON.stringify(fresh)).toBeTruthy();
      } finally {
        await abortRun(harnessPage, runId);
      }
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
      const button = document.createElement('button');
      button.textContent = 'Show alert';
      button.addEventListener('click', () => {
        button.dataset.clicks = String(Number(button.dataset.clicks || 0) + 1);
        alert('Confirm this action');
      });
      document.body.append(button);
    });
    const started = await startAndInspect(harness(), url, 'dialog-run');
    runId = started.runId;
    const button = started.snapshot.elements.find((element) => element.label === 'Show alert');
    expect(button).toBeTruthy();
    target.once('dialog', (pendingDialog) => {
      dialog = pendingDialog;
    });
    const action = harness().evaluate(
      ({ runId, snapshotId, index }) =>
        window.pageActionHarness.executeTool(runId, 'dialog-click', 'page_click', {
          snapshotId,
          index,
        }),
      { runId, snapshotId: started.snapshot.snapshotId, index: button.index }
    );
    await expect
      .poll(
        async () =>
          Boolean(dialog) ||
          Boolean(
            await harness().evaluate((id) => window.pageActionHarness.getConfirmation(id), runId)
          ),
        { timeout: 8_000 }
      )
      .toBe(true);
    const confirmation = await harness().evaluate(
      (id) => window.pageActionHarness.getConfirmation(id),
      runId
    );
    if (confirmation) {
      const decision = await harness().evaluate(
        ({ url, runId }) => window.pageActionHarness.resolveConfirmation(url, runId, true),
        { url, runId }
      );
      expect(decision.success).toBe(true);
    }
    await expect.poll(() => Boolean(dialog), { timeout: 8_000 }).toBe(true);
    await expect
      .poll(
        () => harness().evaluate((id) => window.pageActionHarness.getManualIntervention(id), runId),
        { timeout: 20_000 }
      )
      .toMatchObject({ state: 'paused', question: expect.stringContaining('browser dialog') });
    await dialog.accept();
    const resumed = await harness().evaluate(
      (id) => window.pageActionHarness.resumeManualIntervention(id),
      runId
    );
    expect(resumed.success).toBe(true);
    const result = await action;
    expect(result.result.actionReceipt).toEqual({
      disposition: 'delivered_unverified',
      evidence: { kind: 'page_unresponsive' },
    });
    expect(result.result.snapshot.snapshotId).toBeTruthy();
    await expect(target.locator('button').filter({ hasText: 'Show alert' })).toHaveAttribute(
      'data-clicks',
      '1'
    );
  } finally {
    if (dialog) await dialog.accept().catch(() => {});
    await abortRun(harness(), runId);
  }
});

test('pauses for user intervention after a state-changing action leaves the page unresponsive', async () => {
  test.setTimeout(60_000);
  const url = fixtureUrl(fixtureServer, 'hang.html');
  await openTarget(url);
  let runId;

  try {
    await harness().evaluate(() => window.pageActionHarness.setTrustedMode(true));
    const inspected = await startAndInspect(harness(), url, 'freeze');
    runId = inspected.runId;
    const button = inspected.snapshot.elements.find((element) => element.label === 'Freeze me');
    expect(button, JSON.stringify(inspected.snapshot.elements)).toBeTruthy();
    const action = harness().evaluate(
      ({ runId, snapshotId, index }) =>
        window.pageActionHarness.executeTool(runId, 'freeze-click', 'page_click', {
          snapshotId,
          index,
        }),
      { runId, snapshotId: inspected.snapshot.snapshotId, index: button.index }
    );
    await expect
      .poll(
        () => harness().evaluate((id) => window.pageActionHarness.getManualIntervention(id), runId),
        { timeout: 25_000 }
      )
      .toMatchObject({ state: 'paused', question: expect.stringContaining('browser dialog') });
    await abortRun(harness(), runId);
    runId = null;
    await action.catch(() => undefined);
  } finally {
    await abortRun(harness(), runId);
  }
});

test('rejects privileged runtime requests from a content script', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  await openTarget(url);
  const tab = await harness().evaluate(
    (targetUrl) => window.pageActionHarness.findTab(targetUrl),
    url
  );
  expect(tab?.id).toBeTruthy();

  const extraction = await harness().evaluate(
    ({ tabId }) =>
      window.pageActionHarness.sendFromContentScript(tabId, {
        action: 'getTabContent',
        tabId: 999999,
      }),
    { tabId: tab.id }
  );
  expect(extraction.success).toBe(false);
  expect(extraction.error).toContain('Prompt Paul');

  const run = await harness().evaluate(
    (tabId) =>
      window.pageActionHarness.sendFromContentScript(tabId, {
        action: 'startRun',
        config: { pageActions: true, sourceTabId: tabId },
      }),
    tab.id
  );
  expect(run.error).toContain('Prompt Paul page');

  for (const message of [
    { action: 'getActModelSupport' },
    { action: 'setPageActionSitePolicy', origin: new URL(url).origin, policy: 'allow_low_risk' },
  ]) {
    const denied = await harness().evaluate(
      ({ tabId, message }) => window.pageActionHarness.sendFromContentScript(tabId, message),
      { tabId: tab.id, message }
    );
    expect(denied.success).toBe(false);
    expect(denied.error).toContain('Prompt Paul');
  }
  expect(
    await harness().evaluate(
      async () =>
        (await chrome.storage.local.get(['pageActionSitePolicies'])).pageActionSitePolicies || {}
    )
  ).toEqual({});
});

test('recovers page-action messaging after the extension service worker is restarted', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  await withIsolatedBrowser('prompt-paul-worker-restart-', {}, async (context) => {
    const target = await context.newPage();
    await target.goto(url);
    const harnessPage = await openHarness(context);
    let runId;
    try {
      await harnessPage.evaluate(() => window.pageActionHarness.setTrustedMode(true));
      const first = await startAndInspect(harnessPage, url, 'worker-before');
      runId = first.runId;
      const cdp = await context.newCDPSession(target);
      const targets = await cdp.send('Target.getTargets');
      const worker = targets.targetInfos.find(
        (entry) => entry.type === 'service_worker' && entry.url.includes('chrome-extension://')
      );
      expect(worker, 'Prompt Paul service worker was not discoverable').toBeTruthy();
      await cdp.send('Target.closeTarget', { targetId: worker.targetId });
      await abortRun(harnessPage, runId);
      runId = null;

      let recovered;
      await expect
        .poll(
          async () => {
            recovered = await harnessPage.evaluate(
              (url) => window.pageActionHarness.startRun(url),
              url
            );
            return recovered;
          },
          { timeout: 15_000 }
        )
        .toMatchObject({ runId: expect.any(String) });
      runId = recovered.runId;
      const state = await harnessPage.evaluate(
        ({ runId }) =>
          window.pageActionHarness.executeTool(runId, 'worker-after-state', 'page_get_state', {}),
        { runId }
      );
      expect(state.result?.snapshot?.elements?.length).toBeGreaterThan(0);
    } finally {
      await abortRun(harnessPage, runId);
    }
  });
});

test('reconnects the page-action bridge after a same-URL document reload', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  const target = await openTarget(url);
  let runId;

  try {
    const initial = await startAndInspect(harness(), url, 'same-url-reload');
    runId = initial.runId;
    await target.reload();
    await expect(target).toHaveURL(url);
    const refreshed = await harness().evaluate(
      (id) =>
        window.pageActionHarness.executeTool(id, 'same-url-after-reload', 'page_get_state', {}),
      runId
    );
    expect(refreshed.result?.snapshot, JSON.stringify(refreshed)).toBeTruthy();
    expect(refreshed.result.snapshot.url).toBe(url);
  } finally {
    await abortRun(harness(), runId);
  }
});

test('follows a same-tab link and navigates a blank-target link without opening a tab', async () => {
  const url = fixtureUrl(fixtureServer, 'links.html');
  const landingUrl = fixtureUrl(fixtureServer, 'landing.html');
  const target = await openTarget(url);
  let runId;

  try {
    const inspected = await startAndInspect(harness(), url, 'same-link');
    runId = inspected.runId;
    const link = inspected.snapshot.elements.find((element) => element.label === 'Open same tab');
    expect(link?.href).toBe(landingUrl);
    const actionStarted = await harness().evaluate(
      ({ runId, snapshotId, index }) => (
        void window.pageActionHarness.executeTool(runId, 'same-link-click', 'page_click', {
          snapshotId,
          index,
        }),
        true
      ),
      { runId, snapshotId: inspected.snapshot.snapshotId, index: link.index }
    );
    expect(actionStarted).toBe(true);
    await expect(target).toHaveURL(landingUrl);
    await expect
      .poll(() =>
        harness().evaluate(
          ({ runId }) => window.pageActionHarness.getToolResult(runId, 'same-link-click'),
          { runId }
        )
      )
      .toMatchObject({ result: { navigated: true } });
    await abortRun(harness(), runId);
    runId = null;

    // A _blank link is followed in the current tab: no extra tab is created.
    await target.goto(url);
    const pagesBefore = shared.context.pages().length;
    const blankRun = await harness().evaluate(
      ({ url }) => window.pageActionHarness.startRun(url, true),
      { url }
    );
    runId = blankRun.runId;
    const state = await harness().evaluate(
      ({ runId }) =>
        window.pageActionHarness.executeTool(runId, 'blank-state', 'page_get_state', {}),
      { runId }
    );
    const blankLink = state.result.snapshot.elements.find(
      (element) => element.label === 'Open new tab'
    );
    expect(blankLink?.target).toBe('_blank');
    await harness().evaluate(
      ({ runId, snapshotId, index }) => (
        void window.pageActionHarness.executeTool(runId, 'blank-link', 'page_open_link', {
          snapshotId,
          index,
        }),
        true
      ),
      { runId, snapshotId: state.result.snapshot.snapshotId, index: blankLink.index }
    );
    await expect
      .poll(() =>
        harness().evaluate(
          ({ runId }) => window.pageActionHarness.getToolResult(runId, 'blank-link'),
          { runId }
        )
      )
      .toMatchObject({ success: true });
    await expect.poll(() => target.url()).toContain('/landing.html');
    expect(shared.context.pages().map((page) => page.url())).toHaveLength(pagesBefore);
    await expect(target.locator('#destination')).toHaveText('Landing destination');
  } finally {
    await abortRun(harness(), runId);
  }
});

test('reuses an owned tab when the same destination is opened again', async () => {
  const url = fixtureUrl(fixtureServer, 'form.html');
  const destinationUrl = fixtureUrl(fixtureServer, 'links.html');
  await openTarget(url);
  const started = await harness().evaluate(
    ({ url }) => window.pageActionHarness.startRun(url, true),
    { url }
  );
  const runId = started.runId;
  let first;

  try {
    first = await harness().evaluate(
      ({ runId, url }) =>
        window.pageActionHarness.executeTool(runId, 'reuse-open-1', 'page_open_tab', {
          url: `${url}?filter=books`,
          background: true,
        }),
      { runId, url: destinationUrl }
    );
    expect(first.result?.ready, JSON.stringify(first)).toBe(true);
    expect(first.result?.reused).toBeUndefined();

    const second = await harness().evaluate(
      ({ runId, url }) =>
        window.pageActionHarness.executeTool(runId, 'reuse-open-2', 'page_open_tab', {
          url: `${url}?filter=newest`,
        }),
      { runId, url: destinationUrl }
    );
    expect(second.result, JSON.stringify(second)).toMatchObject({
      openedTabId: first.result.openedTabId,
      ready: true,
      reused: true,
    });
    const tabs = await harness().evaluate(
      (id) => window.pageActionHarness.executeTool(id, 'reuse-tabs', 'page_list_tabs', {}),
      runId
    );
    expect(tabs.result.tabs.filter((tab) => tab.url.includes('/links.html'))).toHaveLength(1);
    const groupId = await harness().evaluate(async (tabId) => {
      const tab = await chrome.tabs.get(tabId);
      return tab.groupId;
    }, first.result.openedTabId);
    expect(groupId).toBeGreaterThanOrEqual(0);
  } finally {
    await abortRun(harness(), runId);
  }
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
  await harness().evaluate(() => window.pageActionHarness.setTrustedMode(true));
  let runId;

  try {
    const started = await startAndInspect(harness(), caseUrl.href, 'dialog-dismissal');
    runId = started.runId;
    const control = started.snapshot.elements.find((element) => element.label === 'Close dialog');
    expect(control, JSON.stringify(started.snapshot.elements)).toBeTruthy();
    const result = await harness().evaluate(
      ({ runId, snapshotId, index }) =>
        window.pageActionHarness.executeTool(runId, 'dialog-dismissal-click', 'page_click', {
          snapshotId,
          index,
        }),
      { runId, snapshotId: started.snapshot.snapshotId, index: control.index }
    );
    // The receipt is read back from the page, not assumed from the click.
    expect(result.result.actionReceipt).toMatchObject({
      disposition: 'delivered_verified',
      evidence: { kind: 'dialog_dismissed' },
    });
    expect(await target.locator('[role="dialog"]').isVisible()).toBe(false);
    expect(await target.locator('body').getAttribute('data-dismissed')).toBe('true');
    expect(await target.evaluate(() => window.__dismissDialogDispatches)).toBe(1);
  } finally {
    await abortRun(harness(), runId);
  }
});

test('a denied high-risk click leaves its dialog visible and undispatched', async () => {
  const url = fixtureUrl(fixtureServer, 'links.html');
  const target = await openTarget(url);
  await target.evaluate(() => {
    document.body.replaceChildren();
    window.__dialogDismissClicks = 0;
    const dialog = document.createElement('section');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', 'Sensitive action');
    dialog.dataset.dialogId = 'own';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Delete record';
    button.addEventListener('click', () => {
      window.__dialogDismissClicks += 1;
      dialog.hidden = true;
    });
    dialog.append(button);
    document.body.append(dialog);
  });
  await harness().evaluate(() => window.pageActionHarness.setTrustedMode(true));
  let runId;

  try {
    const started = await startAndInspect(harness(), url, 'dialog-denied');
    runId = started.runId;
    const control = started.snapshot.elements.find((element) => element.label === 'Delete record');
    expect(control, JSON.stringify(started.snapshot.elements)).toBeTruthy();
    await harness().evaluate(
      ({ runId, snapshotId, index }) => {
        void window.pageActionHarness.executeTool(runId, 'dialog-denied-click', 'page_click', {
          snapshotId,
          index,
        });
        return true;
      },
      { runId, snapshotId: started.snapshot.snapshotId, index: control.index }
    );
    await expect
      .poll(() => harness().evaluate((id) => window.pageActionHarness.getConfirmation(id), runId))
      .toMatchObject({ action: 'page_click' });
    await harness().evaluate(
      ({ url, runId }) => window.pageActionHarness.resolveConfirmation(url, runId, false),
      { url, runId }
    );
    await expect
      .poll(() =>
        harness().evaluate(
          (args) => window.pageActionHarness.getToolResult(args.runId, args.toolId),
          { runId, toolId: 'dialog-denied-click' }
        )
      )
      .toMatchObject({ result: { error: 'PAGE_ACTION_DENIED' } });
    const result = await harness().evaluate(
      (args) => window.pageActionHarness.getToolResult(args.runId, args.toolId),
      { runId, toolId: 'dialog-denied-click' }
    );
    expect(result.result.actionReceipt).toBeUndefined();
    expect(await target.locator('[data-dialog-id="own"]').isVisible()).toBe(true);
    expect(await target.evaluate(() => window.__dialogDismissClicks)).toBe(0);
  } finally {
    await abortRun(harness(), runId);
  }
});

test('refuses a link whose live destination changes during pointer events', async () => {
  const url = fixtureUrl(fixtureServer, 'mutating-link.html');
  const target = await openTarget(url);
  const initial = await harness().evaluate(
    (url) => window.pageActionHarness.directAction(url, 'mutating-link', 'page_get_state'),
    url
  );
  const link = initial.snapshot.elements.find((element) => element.label === 'Open mutating link');
  expect(link?.href).toBe(fixtureUrl(fixtureServer, 'landing.html'));

  const clicked = await harness().evaluate(
    ({ url, snapshotId, index }) =>
      window.pageActionHarness.directAction(url, 'mutating-link', 'page_click', {
        snapshotId,
        index,
      }),
    { url, snapshotId: initial.snapshot.snapshotId, index: link.index }
  );
  expect(clicked.success).toBe(false);
  expect(clicked.code).toBe('PAGE_STATE_STALE');
  expect(clicked.preDispatch).toBe(true);
  await expect(target.locator('#click-count')).toHaveText('0');
  expect(target.url()).toBe(url);
});

test('refuses a form submit whose action changes during input events', async () => {
  const url = fixtureUrl(fixtureServer, 'mutating-form.html');
  const target = await openTarget(url);
  const initial = await harness().evaluate(
    (url) => window.pageActionHarness.directAction(url, 'mutating-form', 'page_get_state'),
    url
  );
  const message = initial.snapshot.elements.find((element) => element.label === 'Message');
  expect(message, JSON.stringify(initial.snapshot.elements)).toBeTruthy();

  const submitted = await harness().evaluate(
    ({ url, snapshotId, index }) =>
      window.pageActionHarness.directAction(url, 'mutating-form', 'page_input', {
        snapshotId,
        index,
        text: 'hello',
        submit: true,
      }),
    { url, snapshotId: initial.snapshot.snapshotId, index: message.index }
  );
  expect(submitted.success).toBe(false);
  expect(submitted.code).toBe('PAGE_STATE_STALE');
  expect(submitted.preDispatch).toBe(true);
  expect(target.url()).toBe(url);
});
