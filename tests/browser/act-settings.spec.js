/**
 * @fileoverview Real-browser Act site-policy, redirect and model-warning
 * contracts. Site trust persists as a low-risk allowance, Options can block and
 * remove it, an active run keeps its snapshot while a new run refuses a blocked
 * origin, an owned-tab redirect stops at the blocked landed origin, and Act
 * distinguishes unsupported, unknown and supported tool models.
 * @module actSettingsBrowserSpec
 */

const { expect, test } = require('@playwright/test');
const {
  abortRun,
  closeSharedBrowserContext,
  createSharedBrowserContext,
  resetExtensionState,
  setActStrictMode,
  startAndInspect,
  startFixtureServer,
} = require('./browserTestSupport.js');

let fixtureServer;
let shared;

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
  shared = await createSharedBrowserContext('prompt-paul-act-settings-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
  await setActStrictMode(shared.harness);
});

function runTool(runId, id, name, args = {}) {
  return shared.harness.evaluate(
    ({ runId, id, name, args }) => window.pageActionHarness.executeTool(runId, id, name, args),
    { runId, id, name, args }
  );
}

/** Render the shipped confirmation card and resolve it through the harness. */
async function showApproval(runId, url) {
  await shared.harness.evaluate(
    async ({ runId, url }) => {
      const { renderPageActionConfirmation } = await import(
        chrome.runtime.getURL('src/chat/ChatPageAutomation.js')
      );
      const area = document.createElement('div');
      document.body.append(area);
      renderPageActionConfirmation(
        area,
        window.pageActionHarness.getConfirmation(runId),
        async (confirmationId, approved, approveAll, allowSite) => {
          const response = await window.pageActionHarness.resolveConfirmation(
            url,
            runId,
            approved,
            approveAll,
            { confirmationId, allowSite }
          );
          if (!response?.success) throw new Error(response?.error || 'Decision failed.');
          return response;
        }
      );
    },
    { runId, url }
  );
}

async function openOptions(tabId = 'tab-connection') {
  const options = await shared.context.newPage();
  await options.goto(`chrome-extension://${new URL(shared.harness.url()).hostname}/options.html`);
  if (tabId !== 'tab-connection') {
    await options.locator(`#${tabId}`).click();
  }
  return options;
}

test('site approval persists low-risk trust while Options can block and remove it', async () => {
  const target = await shared.context.newPage();
  const url = fixtureServer.url('form.html');
  const origin = new URL(url).origin;
  const runs = [];

  try {
    await target.goto(url);
    const inspected = await startAndInspect(shared.harness, url, 'policy');
    runs.push(inspected.runId);
    const subject = inspected.snapshot.elements.find((entry) => entry.label === 'Subject');
    const firstInput = runTool(inspected.runId, 'first-input', 'page_input', {
      snapshotId: inspected.snapshot.snapshotId,
      index: subject.index,
      text: 'Site-approved subject',
    });
    await expect
      .poll(() =>
        shared.harness.evaluate(
          (id) => window.pageActionHarness.getConfirmation(id),
          inspected.runId
        )
      )
      .toMatchObject({ siteOrigin: origin });
    await showApproval(inspected.runId, url);
    await shared.harness
      .getByRole('button', { name: 'Always allow low-risk actions on this site', exact: true })
      .click();
    expect(await firstInput).toMatchObject({
      result: { actionReceipt: { disposition: 'delivered_verified' } },
    });
    await expect(target.locator('#subject')).toHaveValue('Site-approved subject');
    expect(
      await shared.harness.evaluate(
        async () =>
          (await chrome.storage.local.get(['pageActionSitePolicies'])).pageActionSitePolicies
      )
    ).toEqual({ [origin]: 'allow_low_risk' });

    // The persisted trust covers later low-risk input without another card.
    let state = (await runTool(inspected.runId, 'fresh-input', 'page_get_state')).result.snapshot;
    const body = state.elements.find((entry) => entry.editable);
    expect(
      (
        await runTool(inspected.runId, 'trusted-input', 'page_input', {
          snapshotId: state.snapshotId,
          index: body.index,
          text: 'Low-risk site note',
        })
      ).result.actionReceipt.disposition
    ).toBe('delivered_verified');
    await expect(target.locator('#body')).toHaveText('Low-risk site note');
    expect(
      await shared.harness.evaluate(
        (id) => window.pageActionHarness.getConfirmation(id),
        inspected.runId
      )
    ).toBeNull();

    // High-risk actions always confirm, whatever the site allowance says.
    await target.locator('#continue').evaluate((button) => {
      button.textContent = 'Send';
    });
    state = (await runTool(inspected.runId, 'fresh-send', 'page_get_state')).result.snapshot;
    const send = state.elements.find((entry) => entry.label === 'Send');
    const highRisk = runTool(inspected.runId, 'send', 'page_click', {
      snapshotId: state.snapshotId,
      index: send.index,
    });
    await expect
      .poll(() =>
        shared.harness.evaluate(
          (id) => window.pageActionHarness.getConfirmation(id),
          inspected.runId
        )
      )
      .toMatchObject({ risk: 'high' });
    expect(
      await shared.harness.evaluate(
        ({ id, url }) => window.pageActionHarness.resolveConfirmation(url, id, false),
        { id: inspected.runId, url }
      )
    ).toMatchObject({ success: true });
    expect((await highRisk).result.error).toBe('PAGE_ACTION_DENIED');
    await expect(target.locator('#subject')).toHaveValue('Site-approved subject');

    // Options lists the trusted origin, blocks it, and removes it again.
    const options = await openOptions('tab-act');
    await expect(options.locator('#pageActionSitePolicyForm')).toBeVisible();
    const list = options.locator('#pageActionSitePoliciesList');
    await expect(list).toContainText(origin);
    await list.getByRole('button', { name: `Block ${origin}`, exact: true }).click();
    await expect(list).toContainText('Blocked');
    const blockedActiveRun = await runTool(inspected.runId, 'old-policy-read', 'page_get_state');
    expect(blockedActiveRun.result).toMatchObject({ error: 'PAGE_ACTION_SITE_BLOCKED' });
    expect(blockedActiveRun.result.snapshot).toBeUndefined();
    const started = await shared.harness.evaluate(
      (url) => window.pageActionHarness.startRun(url),
      url
    );
    runs.push(started.runId);
    const blocked = await runTool(started.runId, 'blocked-read', 'page_get_state');
    expect(blocked.result.error).toBe('PAGE_ACTION_SITE_BLOCKED');
    expect(blocked.result.snapshot).toBeUndefined();
    await list.getByRole('button', { name: `Remove ${origin}`, exact: true }).click();
    await expect(list).toContainText('No site policies');
    expect((await runTool(started.runId, 'still-blocked', 'page_get_state')).result.error).toBe(
      'PAGE_ACTION_SITE_BLOCKED'
    );
    const fresh = await startAndInspect(shared.harness, url, 'unblocked-new-run');
    runs.push(fresh.runId);
    expect(fresh.snapshot.url).toBe(url);
  } finally {
    for (const id of runs) await abortRun(shared.harness, id);
  }
});

test('an owned-tab redirect stops at the blocked landed origin', async () => {
  const target = await shared.context.newPage();
  const url = fixtureServer.url('form.html');
  await target.goto(url);
  const blockedOrigin = new URL(url.replace('127.0.0.1', 'localhost')).origin;
  expect(
    await shared.harness.evaluate(
      ({ origin }) =>
        chrome.runtime.sendMessage({
          action: 'setPageActionSitePolicy',
          origin,
          policy: 'block',
        }),
      { origin: blockedOrigin }
    )
  ).toMatchObject({ success: true });
  const inspected = await startAndInspect(shared.harness, url, 'redirect');

  try {
    const result = await runTool(inspected.runId, 'redirect-open', 'page_open_tab', {
      url: fixtureServer.url('act-site-redirect'),
    });
    // The redirect lands on a blocked origin: refuse it and return no content.
    expect(result.result.error).toBe('PAGE_ACTION_SITE_BLOCKED');
    expect(result.result.snapshot).toBeUndefined();
    expect(
      (await runTool(inspected.runId, 'redirect-followup', 'page_get_state')).result.error
    ).toBe('PAGE_ACTION_SITE_BLOCKED');
  } finally {
    await abortRun(shared.harness, inspected.runId);
  }
});

test('Options stores discovered tools and Act distinguishes unsupported, unknown and supported', async () => {
  await shared.harness.evaluate(
    (endpoint) =>
      chrome.storage.local.set({
        profiles: [
          {
            id: 'model-fixture',
            name: 'Model fixture (simulated)',
            provider: 'api',
            llmEndpoint: endpoint,
            apiKey: 'pp-local-fixture-not-a-real-key',
            modelName: 'fixture-model',
          },
          {
            // Pre-seed the starter profile so Options never writes a second
            // profile while the test is saving a model choice.
            id: 'default',
            name: 'Default',
            provider: 'api',
            llmEndpoint: endpoint,
            apiKey: 'pp-local-fixture-not-a-real-key',
            modelName: 'fixture-model',
          },
        ],
        lastSelectedProfileId: 'model-fixture',
      }),
    fixtureServer.url('mock-chat')
  );
  const options = await openOptions();
  const chat = await shared.context.newPage();

  try {
    for (const [model, support] of [
      ['fixture-text-only', false],
      ['fixture-unknown', null],
      ['fixture-model', true],
    ]) {
      await expect(options.locator(`#modelName option[value="${model}"]`)).toHaveCount(1);
      await options.locator('#modelName').selectOption(model);
      await options.locator('#save').click();
      await expect
        .poll(() =>
          shared.harness.evaluate(
            async () => (await chrome.storage.local.get(['profiles'])).profiles[0].modelName
          )
        )
        .toBe(model);
      expect(
        await shared.harness.evaluate(() =>
          chrome.runtime.sendMessage({ action: 'getActModelSupport' })
        )
      ).toMatchObject({ success: true, supportsTools: support });
      await shared.harness.evaluate(() => chrome.storage.local.set({ pageActionsEnabled: false }));
      await chat.goto(`chrome-extension://${new URL(shared.harness.url()).hostname}/chat.html`);
      await expect(chat.locator('#page-actions-toggle')).toHaveAttribute('aria-pressed', 'false');
      await chat
        .locator('#quick-actions-row')
        .getByRole('button', { name: 'Act on page', exact: true })
        .click();
      if (support === null) {
        await expect(chat.locator('.ext-toast.warning')).toContainText(
          'Tool support for this model is unknown'
        );
      } else if (!support) {
        await expect(chat.locator('.ext-toast.warning')).toContainText(
          'known not to support tools'
        );
      } else {
        await expect(chat.locator('.ext-toast.info')).toContainText(
          'Page actions enabled for this browser session'
        );
      }
    }
    // Enabling Act never contacts the provider: model support comes from Options.
    expect(fixtureServer.mockRequests()).toHaveLength(0);
  } finally {
    await chat.close().catch(() => {});
  }
});
