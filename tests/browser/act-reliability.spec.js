/**
 * @fileoverview Real-browser Act reliability regressions: already-satisfied
 * fields skip redundant confirmations while real edits still confirm, and
 * shadow-DOM text waits, nested scrolling, and busy settlement work across open
 * shadow roots.
 * @module actReliabilityBrowserSpec
 */

const { expect, test } = require('@playwright/test');
const {
  abortRun,
  closeSharedBrowserContext,
  createSharedBrowserContext,
  fixtureUrl,
  resetExtensionState,
  setActStrictMode,
  startAndInspect,
  startFixtureServer,
} = require('./browserTestSupport.js');

let fixtureServer;
let shared;

test.beforeAll(async () => {
  fixtureServer = await startFixtureServer();
  shared = await createSharedBrowserContext('prompt-paul-act-reliability-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
  await fixtureServer?.close();
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
});

function directAction(url, runId, action, args = {}) {
  return shared.harness.evaluate(
    ({ url, runId, action, args }) =>
      window.pageActionHarness.directAction(url, runId, action, args),
    { url, runId, action, args }
  );
}

function executeTool(runId, id, name, args = {}) {
  return shared.harness.evaluate(
    ({ runId, id, name, args }) => window.pageActionHarness.executeTool(runId, id, name, args),
    { runId, id, name, args }
  );
}

test('an already-satisfied field skips confirmation while a real change still confirms', async () => {
  await setActStrictMode(shared.harness);
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=prefilled-form');
  const target = await shared.context.newPage();
  await target.goto(url);
  await target.bringToFront();
  const started = await startAndInspect(shared.harness, url, 'noop');

  try {
    const name = started.snapshot.elements.find((entry) => entry.label === 'Name');
    const team = started.snapshot.elements.find((entry) => entry.label === 'Team');
    expect(name, JSON.stringify(started.snapshot.elements)).toBeTruthy();
    expect(team, JSON.stringify(started.snapshot.elements)).toBeTruthy();

    const noop = await executeTool(started.runId, 'noop-name', 'page_input', {
      snapshotId: started.snapshot.snapshotId,
      index: name.index,
      text: 'Ada',
    });
    expect(noop.result).toMatchObject({
      alreadySatisfied: true,
      pageChanged: false,
      actionReceipt: {
        disposition: 'not_delivered',
        evidence: { kind: 'already_satisfied' },
      },
    });
    expect(
      await shared.harness.evaluate(
        (id) => window.pageActionHarness.getConfirmation(id),
        started.runId
      )
    ).toBeNull();
    await expect(target.locator('input[aria-label="Name"]')).toHaveValue('Ada');
    expect(await target.locator('input[aria-label="Name"]').getAttribute('data-edits')).toBe('0');

    // Real edits remain confirmation-gated and are not dispatched before a decision.
    const changedPromise = executeTool(started.runId, 'change-team', 'page_input', {
      snapshotId: started.snapshot.snapshotId,
      index: team.index,
      text: 'Cedar',
    });
    await expect
      .poll(() =>
        shared.harness.evaluate((id) => window.pageActionHarness.getConfirmation(id), started.runId)
      )
      .toMatchObject({ action: 'page_input' });
    expect(await target.locator('input[aria-label="Team"]').getAttribute('data-edits')).toBe('0');
    const denied = await shared.harness.evaluate(
      ({ url, runId }) => window.pageActionHarness.resolveConfirmation(url, runId, false),
      { url, runId: started.runId }
    );
    expect(denied).toMatchObject({ success: true });
    const changed = await changedPromise;
    expect(changed.result.error).toBe('PAGE_ACTION_DENIED');
    await expect(target.locator('input[aria-label="Team"]')).toHaveValue('Birch');
    expect(await target.locator('input[aria-label="Team"]').getAttribute('data-edits')).toBe('0');
  } finally {
    await abortRun(shared.harness, started.runId);
  }
});

test('autonomous mode applies a low-risk field edit without a confirmation card', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=prefilled-form');
  const target = await shared.context.newPage();
  await target.goto(url);
  await target.bringToFront();
  const started = await startAndInspect(shared.harness, url, 'autonomous');

  try {
    const team = started.snapshot.elements.find((entry) => entry.label === 'Team');
    expect(team, JSON.stringify(started.snapshot.elements)).toBeTruthy();
    const changed = await executeTool(started.runId, 'auto-team', 'page_input', {
      snapshotId: started.snapshot.snapshotId,
      index: team.index,
      text: 'Cedar',
    });
    expect(changed.result).toMatchObject({
      actionReceipt: { disposition: 'delivered_verified' },
    });
    await expect(target.locator('input[aria-label="Team"]')).toHaveValue('Cedar');
    expect(
      await shared.harness.evaluate(
        (id) => window.pageActionHarness.getConfirmation(id),
        started.runId
      )
    ).toBeNull();
  } finally {
    await abortRun(shared.harness, started.runId);
  }
});

test('an empty input is refused before any confirmation or dispatch', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=prefilled-form');
  const target = await shared.context.newPage();
  await target.goto(url);
  await target.bringToFront();
  const started = await startAndInspect(shared.harness, url, 'empty-input');

  try {
    const name = started.snapshot.elements.find((entry) => entry.label === 'Name');
    expect(name, JSON.stringify(started.snapshot.elements)).toBeTruthy();
    const field = target.locator('input[aria-label="Name"]');
    await expect(field).toHaveValue('Ada');
    const editsBefore = await field.getAttribute('data-edits');

    const refused = await executeTool(started.runId, 'empty-input', 'page_input', {
      snapshotId: started.snapshot.snapshotId,
      index: name.index,
      text: '',
    });
    expect(refused.result.error).toBe('PAGE_ACTION_INVALID');
    expect(
      await shared.harness.evaluate(
        (id) => window.pageActionHarness.getConfirmation(id),
        started.runId
      )
    ).toBeNull();
    await expect(field).toHaveValue('Ada');
    expect(await field.getAttribute('data-edits')).toBe(editsBefore);
  } finally {
    await abortRun(shared.harness, started.runId);
  }
});

test('a control changed after the snapshot is never reported as already satisfied', async () => {
  const url = fixtureUrl(fixtureServer, 'act-benchmark.html?case=prefilled-form');
  const target = await shared.context.newPage();
  await target.goto(url);
  await target.bringToFront();
  const started = await startAndInspect(shared.harness, url, 'stale-noop');

  try {
    const name = started.snapshot.elements.find((entry) => entry.label === 'Name');
    expect(name, JSON.stringify(started.snapshot.elements)).toBeTruthy();
    const field = target.locator('input[aria-label="Name"]');
    await expect(field).toHaveValue('Ada');

    // Same document and URL: only the control's value changes after the snapshot.
    await field.fill('Grace');
    const editsAfterFill = await field.getAttribute('data-edits');

    const stale = await executeTool(started.runId, 'stale-noop', 'page_input', {
      snapshotId: started.snapshot.snapshotId,
      index: name.index,
      text: 'Ada',
    });
    expect(stale.result.alreadySatisfied).toBeUndefined();
    expect(stale.result.error).toBe('PAGE_STATE_STALE');
    // The stale snapshot must never overwrite the newer value or claim completion.
    await expect(field).toHaveValue('Grace');
    expect(await field.getAttribute('data-edits')).toBe(editsAfterFill);
  } finally {
    await abortRun(shared.harness, started.runId);
  }
});

test('shadow-DOM waits, nested shadow scrolling, and busy settlement are observed', async () => {
  test.setTimeout(60_000);
  const shadowUrl = fixtureUrl(fixtureServer, 'act-benchmark.html?case=shadow-control');
  const shadowTarget = await shared.context.newPage();
  await shadowTarget.goto(shadowUrl);
  await shadowTarget.bringToFront();
  const waited = await directAction(shadowUrl, 'shadow-wait', 'page_wait', {
    condition: 'text',
    text: 'Choose blue',
    timeoutMs: 0,
  });
  expect(waited.satisfied, JSON.stringify(waited)).toBe(true);

  const nestedUrl = fixtureUrl(fixtureServer, 'act-benchmark.html?case=shadow-nested-scroll');
  const nestedTarget = await shared.context.newPage();
  await nestedTarget.goto(nestedUrl);
  await nestedTarget.bringToFront();
  const initial = await directAction(nestedUrl, 'shadow-scroll', 'page_get_state');
  expect(
    initial.snapshot.scrollContainers.some((entry) => entry.label === 'Shadow activity panel'),
    JSON.stringify(initial.snapshot.scrollContainers)
  ).toBe(true);
  const scrolled = await directAction(nestedUrl, 'shadow-scroll', 'page_scroll', {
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
  const afterScroll = await directAction(nestedUrl, 'shadow-scroll', 'page_get_state');
  const choose = afterScroll.snapshot.elements.find(
    (entry) => entry.label === 'Select Shadow Cedar'
  );
  expect(choose, JSON.stringify(afterScroll.snapshot.elements)).toBeTruthy();
  const clicked = await directAction(nestedUrl, 'shadow-scroll', 'page_click', {
    snapshotId: afterScroll.snapshot.snapshotId,
    index: choose.index,
  });
  expect(clicked.success, JSON.stringify(clicked)).toBe(true);
  await expect(nestedTarget.locator('body')).toHaveAttribute('data-shadow-selection', 'cedar');

  const busyUrl = fixtureUrl(fixtureServer, 'act-benchmark.html?case=shadow-busy-settle');
  const busyTarget = await shared.context.newPage();
  await busyTarget.goto(busyUrl);
  await busyTarget.bringToFront();
  const busyState = await directAction(busyUrl, 'shadow-busy', 'page_get_state');
  const start = busyState.snapshot.elements.find((entry) => entry.label === 'Start shadow work');
  expect(start, JSON.stringify(busyState.snapshot.elements)).toBeTruthy();
  const busyClick = await directAction(busyUrl, 'shadow-busy', 'page_click', {
    snapshotId: busyState.snapshot.snapshotId,
    index: start.index,
  });
  expect(busyClick.success, JSON.stringify(busyClick)).toBe(true);
  expect(busyClick.settle?.waitedMs).toBeGreaterThanOrEqual(700);
  await expect(busyTarget.locator('body')).toHaveAttribute('data-shadow-busy-done', 'true');
});
