const { expect, test } = require('@playwright/test');
const {
  directRunner,
  elementByLabel,
  fixtureUrl,
  harnessCall,
  openPage,
  pageToolRunner,
  resolveConfirmation,
  setActStrictMode,
  setupSharedBrowserSuite,
  startAndInspect,
  waitForConfirmation,
} = require('./browserTestSupport.js');
const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-act-reliability-', {});
const directFor = (url, runId) => directRunner(shared.harness, url, runId);
const toolFor = (runId) => pageToolRunner(shared.harness, runId);
test('an already-satisfied field skips confirmation while a real change still confirms', async () => {
  await setActStrictMode(shared.harness);
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=prefilled-form');
  const target = await openPage(shared.context, url);
  await target.bringToFront();
  const started = await startAndInspect(shared.harness, url, 'noop');
  const runTool = toolFor(started.runId);
  const name = elementByLabel(started.snapshot, 'Name');
  const team = elementByLabel(started.snapshot, 'Team');
  const noop = await runTool.input('noop-name', started.snapshot, name, 'Ada');
  expect(noop.result).toMatchObject({
    alreadySatisfied: true,
    pageChanged: false,
    actionReceipt: { disposition: 'not_delivered', evidence: { kind: 'already_satisfied' } },
  });
  expect(await harnessCall(shared.harness, 'getConfirmation', started.runId)).toBeNull();
  await expect(target.locator('input[aria-label="Name"]')).toHaveValue('Ada');
  expect(await target.locator('input[aria-label="Name"]').getAttribute('data-edits')).toBe('0');
  const changedPromise = runTool.input('change-team', started.snapshot, team, 'Cedar');
  await waitForConfirmation(shared.harness, started.runId, { action: 'page_input' });
  expect(await target.locator('input[aria-label="Team"]').getAttribute('data-edits')).toBe('0');
  const denied = await resolveConfirmation(shared.harness, url, started.runId, false);
  expect(denied).toMatchObject({ success: true });
  const changed = await changedPromise;
  expect(changed.result.error).toBe('PAGE_ACTION_DENIED');
  await expect(target.locator('input[aria-label="Team"]')).toHaveValue('Birch');
  expect(await target.locator('input[aria-label="Team"]').getAttribute('data-edits')).toBe('0');
});
test('autonomous mode applies a low-risk field edit without a confirmation card', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=prefilled-form');
  const target = await openPage(shared.context, url);
  await target.bringToFront();
  const started = await startAndInspect(shared.harness, url, 'autonomous');
  const team = elementByLabel(started.snapshot, 'Team');
  const changed = await toolFor(started.runId).input('auto-team', started.snapshot, team, 'Cedar');
  expect(changed.result).toMatchObject({ actionReceipt: { disposition: 'delivered_verified' } });
  await expect(target.locator('input[aria-label="Team"]')).toHaveValue('Cedar');
  expect(await harnessCall(shared.harness, 'getConfirmation', started.runId)).toBeNull();
});
test('an empty input is refused before any confirmation or dispatch', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=prefilled-form');
  const target = await openPage(shared.context, url);
  await target.bringToFront();
  const started = await startAndInspect(shared.harness, url, 'empty-input');
  const name = elementByLabel(started.snapshot, 'Name');
  const field = target.locator('input[aria-label="Name"]');
  await expect(field).toHaveValue('Ada');
  const editsBefore = await field.getAttribute('data-edits');
  const refused = await toolFor(started.runId).input('empty-input', started.snapshot, name, '');
  expect(refused.result.error).toBe('PAGE_ACTION_INVALID');
  expect(await harnessCall(shared.harness, 'getConfirmation', started.runId)).toBeNull();
  await expect(field).toHaveValue('Ada');
  expect(await field.getAttribute('data-edits')).toBe(editsBefore);
});
test('a control changed after the snapshot is never reported as already satisfied', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=prefilled-form');
  const target = await openPage(shared.context, url);
  await target.bringToFront();
  const started = await startAndInspect(shared.harness, url, 'stale-noop');
  const name = elementByLabel(started.snapshot, 'Name');
  const field = target.locator('input[aria-label="Name"]');
  await expect(field).toHaveValue('Ada');
  await field.fill('Grace');
  const editsAfterFill = await field.getAttribute('data-edits');
  const stale = await toolFor(started.runId).input('stale-noop', started.snapshot, name, 'Ada');
  expect(stale.result.alreadySatisfied).toBeUndefined();
  expect(stale.result.error).toBe('PAGE_STATE_STALE');
  await expect(field).toHaveValue('Grace');
  expect(await field.getAttribute('data-edits')).toBe(editsAfterFill);
});
test('shadow-DOM waits, nested shadow scrolling, and busy settlement are observed', async () => {
  test.setTimeout(60_000);
  const shadowUrl = fixtureUrl(fixtureServer, 'act-benchmark.html?case=shadow-control');
  const shadowTarget = await openPage(shared.context, shadowUrl);
  await shadowTarget.bringToFront();
  const waited = await directFor(shadowUrl, 'shadow-wait')('page_wait', {
    condition: 'text',
    text: 'Choose blue',
    timeoutMs: 0,
  });
  expect(waited.satisfied, JSON.stringify(waited)).toBe(true);
  const nestedUrl = fixtureUrl(fixtureServer, 'act-benchmark.html?case=shadow-nested-scroll');
  const nestedTarget = await openPage(shared.context, nestedUrl);
  await nestedTarget.bringToFront();
  const nestedAct = directFor(nestedUrl, 'shadow-scroll');
  const initial = await nestedAct.state();
  expect(
    initial.snapshot.scrollContainers.some((entry) => entry.label === 'Shadow activity panel'),
    JSON.stringify(initial.snapshot.scrollContainers)
  ).toBe(true);
  const scrolled = await nestedAct('page_scroll', {
    containerIndex: 0,
    direction: 'down',
    pages: 5,
  });
  expect(scrolled.actionReceipt.disposition, JSON.stringify(scrolled)).toBe('delivered_verified');
  const scrollTop = await nestedTarget.evaluate(() => {
    const host = document.querySelector('benchmark-scroll');
    return host?.shadowRoot?.querySelector('#shadow-scroll')?.scrollTop || 0;
  });
  expect(scrollTop).toBeGreaterThan(0);
  const afterScroll = await nestedAct.state();
  const choose = elementByLabel(afterScroll.snapshot, 'Select Shadow Cedar');
  const clicked = await nestedAct.click(afterScroll.snapshot, choose);
  expect(clicked.success, JSON.stringify(clicked)).toBe(true);
  await expect(nestedTarget.locator('body')).toHaveAttribute('data-shadow-selection', 'cedar');
  const busyUrl = fixtureUrl(fixtureServer, 'act-benchmark.html?case=shadow-busy-settle');
  const busyTarget = await openPage(shared.context, busyUrl);
  await busyTarget.bringToFront();
  const busyAct = directFor(busyUrl, 'shadow-busy');
  const busyState = await busyAct.state();
  const start = elementByLabel(busyState.snapshot, 'Start shadow work');
  const busyClick = await busyAct.click(busyState.snapshot, start);
  expect(busyClick.success, JSON.stringify(busyClick)).toBe(true);
  expect(busyClick.settle?.waitedMs).toBeGreaterThanOrEqual(700);
  await expect(busyTarget.locator('body')).toHaveAttribute('data-shadow-busy-done', 'true');
});
