const { expect, test } = require('@playwright/test');
const {
  getStorage,
  harnessCall,
  openOptionsPage,
  openPage,
  pageToolRunner,
  resolveConfirmation,
  setActStrictMode,
  setStorage,
  setupSharedBrowserSuite,
  startAndInspect,
  waitForConfirmation,
} = require('./browserTestSupport.js');
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-act-settings-', {
  beforeEach: async ({ shared }) => {
    await setActStrictMode(shared.harness);
  },
});
const openOptions = (tabId) => openOptionsPage(shared.context, shared.harness, tabId);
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
test('site approval persists low-risk trust while Options can block and remove it', async () => {
  const url = fixtureServer.url('form.html');
  const origin = new URL(url).origin;
  const target = await openPage(shared.context, url);
  const inspected = await startAndInspect(shared.harness, url, 'policy');
  const act = pageToolRunner(shared.harness, inspected.runId);
  const subject = inspected.snapshot.elements.find((entry) => entry.label === 'Subject');
  const firstInput = act.input('first-input', inspected.snapshot, subject, 'Site-approved subject');
  await waitForConfirmation(shared.harness, inspected.runId, { siteOrigin: origin });
  await showApproval(inspected.runId, url);
  await shared.harness
    .getByRole('button', { name: 'Always allow low-risk actions on this site', exact: true })
    .click();
  expect(await firstInput).toMatchObject({
    result: { actionReceipt: { disposition: 'delivered_verified' } },
  });
  await expect(target.locator('#subject')).toHaveValue('Site-approved subject');
  const policies = await getStorage(shared.harness, 'pageActionSitePolicies');
  expect(policies.pageActionSitePolicies).toEqual({ [origin]: 'allow_low_risk' });
  let state = (await act('fresh-input', 'page_get_state')).result.snapshot;
  const body = state.elements.find((entry) => entry.editable);
  const trusted = await act.input('trusted-input', state, body, 'Low-risk site note');
  expect(trusted.result.actionReceipt.disposition).toBe('delivered_verified');
  await expect(target.locator('#body')).toHaveText('Low-risk site note');
  expect(await harnessCall(shared.harness, 'getConfirmation', inspected.runId)).toBeNull();
  await target.locator('#continue').evaluate((button) => {
    button.textContent = 'Delete';
  });
  state = (await act('fresh-send', 'page_get_state')).result.snapshot;
  const deleteControl = state.elements.find((entry) => entry.label === 'Delete');
  const highRisk = act('send', 'page_click', {
    snapshotId: state.snapshotId,
    index: deleteControl.index,
  });
  await waitForConfirmation(shared.harness, inspected.runId, { risk: 'high' });
  expect(await resolveConfirmation(shared.harness, url, inspected.runId, false)).toMatchObject({
    success: true,
  });
  expect((await highRisk).result.error).toBe('PAGE_ACTION_DENIED');
  await expect(target.locator('#subject')).toHaveValue('Site-approved subject');
  const options = await openOptions('tab-act');
  await expect(options.locator('#pageActionSitePolicyForm')).toBeVisible();
  const list = options.locator('#pageActionSitePoliciesList');
  await expect(list).toContainText(origin);
  await list.getByRole('button', { name: `Block ${origin}`, exact: true }).click();
  await expect(list).toContainText('Blocked');
  const blockedActiveRun = await act('old-policy-read', 'page_get_state');
  expect(blockedActiveRun.result).toMatchObject({ error: 'PAGE_ACTION_SITE_BLOCKED' });
  expect(blockedActiveRun.result.snapshot).toBeUndefined();
  const started = await harnessCall(shared.harness, 'startRun', url);
  const startedAct = pageToolRunner(shared.harness, started.runId);
  const blocked = await startedAct('blocked-read', 'page_get_state');
  expect(blocked.result.error).toBe('PAGE_ACTION_SITE_BLOCKED');
  expect(blocked.result.snapshot).toBeUndefined();
  await list.getByRole('button', { name: `Remove ${origin}`, exact: true }).click();
  await expect(list).toContainText('No site policies');
  expect((await startedAct('still-blocked', 'page_get_state')).result.error).toBe(
    'PAGE_ACTION_SITE_BLOCKED'
  );
  const fresh = await startAndInspect(shared.harness, url, 'unblocked-new-run');
  expect(fresh.snapshot.url).toBe(url);
});
test('an owned-tab redirect stops at the blocked landed origin', async () => {
  const url = fixtureServer.url('form.html');
  await openPage(shared.context, url);
  const blockedOrigin = new URL(url.replace('127.0.0.1', 'localhost')).origin;
  expect(
    await shared.harness.evaluate(
      ({ origin }) =>
        chrome.runtime.sendMessage({ action: 'setPageActionSitePolicy', origin, policy: 'block' }),
      { origin: blockedOrigin }
    )
  ).toMatchObject({ success: true });
  const inspected = await startAndInspect(shared.harness, url, 'redirect');
  const act = pageToolRunner(shared.harness, inspected.runId);
  const result = await act('redirect-open', 'page_open_tab', {
    url: fixtureServer.url('act-site-redirect'),
  });
  expect(result.result.error).toBe('PAGE_ACTION_SITE_BLOCKED');
  expect(result.result.snapshot).toBeUndefined();
  const followup = await act('redirect-followup', 'page_get_state');
  expect(followup.result.error).toBe('PAGE_ACTION_SITE_BLOCKED');
});
test('Options stores discovered tools and Act distinguishes unsupported, unknown and supported', async () => {
  const endpoint = fixtureServer.url('mock-chat');
  const base = {
    provider: 'api',
    llmEndpoint: endpoint,
    apiKey: 'pp-local-fixture-not-a-real-key',
    modelName: 'fixture-model',
  };
  await setStorage(shared.harness, {
    profiles: [
      { id: 'model-fixture', name: 'Model fixture (simulated)', ...base },
      { id: 'default', name: 'Default', ...base },
    ],
    lastSelectedProfileId: 'model-fixture',
  });
  const options = await openOptionsPage(shared.context, shared.harness);
  const chat = await openPage(shared.context);
  const chatUrl = `chrome-extension://${new URL(shared.harness.url()).hostname}/chat.html`;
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
        .poll(async () => (await getStorage(shared.harness, 'profiles')).profiles[0].modelName)
        .toBe(model);
      expect(
        await shared.harness.evaluate(() =>
          chrome.runtime.sendMessage({ action: 'getActModelSupport' })
        )
      ).toMatchObject({ success: true, supportsTools: support });
      await setStorage(shared.harness, { pageActionsEnabled: false });
      await chat.goto(chatUrl);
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
    expect(fixtureServer.mockRequests()).toHaveLength(0);
  } finally {
    await chat.close().catch(() => {});
  }
});
