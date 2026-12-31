const { expect, test } = require('@playwright/test');
const {
  directRunner,
  fixtureUrl,
  openPage,
  setupSharedBrowserSuite,
} = require('./browserTestSupport.js');

const { shared, fixtureServer } = setupSharedBrowserSuite(test, 'prompt-paul-snapshot-scan-', {});

test('preserves snapshot records, outline, scroll containers, notices, fixed/sticky, and shadow/slot behavior', async () => {
  const url = fixtureUrl(fixtureServer, 'act-snapshot-edge.html');
  await openPage(shared.context, url);
  const act = directRunner(shared.harness, url, 'snapshot-edge');
  const state = await act('page_get_state');
  expect(state.success, JSON.stringify(state)).toBe(true);
  const snapshot = state.snapshot;
  expect(snapshot.elements.map((element) => element.label)).toEqual([
    'Fixed header button',
    'Fixed link',
    'Sticky offscreen button',
    'Shadow first button',
    'Slotted light button',
    'Fixed offscreen control',
    'Sticky far control',
    'Focused far button',
  ]);
  expect(snapshot.elements[7]).toMatchObject({ focused: true, label: 'Focused far button' });
  expect(snapshot.content).toContain('header\n    [0] <button label="Fixed header button"');
  expect(snapshot.content).toContain('nav\n      nav 1');
  expect(snapshot.content).toContain('row 1');
  expect(snapshot.content).toContain('Shadow paragraph text');
  expect(snapshot.content.indexOf('Shadow first button')).toBeLessThan(
    snapshot.content.indexOf('Slotted light button')
  );
  for (const hidden of [
    'Hidden attr',
    'Inert button',
    'Aria hidden button',
    'Ignored button',
    'Display hidden',
    'Visibility hidden',
    'Transparent hidden',
  ]) {
    expect(snapshot.elements.some((element) => element.label === hidden)).toBe(false);
    expect(snapshot.content).not.toContain(hidden);
  }
  expect(snapshot.scrollContainers.map((entry) => entry.label)).toEqual([
    'Scroller',
    'Inline block span',
  ]);
  expect(snapshot.formNotices).toEqual([
    { kind: 'alert', text: 'Duplicate notice' },
    { kind: 'status', text: 'Second notice' },
    { kind: 'status', text: 'Polite notice' },
  ]);
});

test('keeps the huge-DOM snapshot bounded and deterministic', async () => {
  const url = fixtureUrl(fixtureServer, 'act-snapshot-huge.html');
  const page = await openPage(shared.context, url);
  const domCount = await page.evaluate(() => document.querySelectorAll('*').length);
  expect(domCount).toBeGreaterThan(60000);
  const act = directRunner(shared.harness, url, 'snapshot-huge');
  const first = await act('page_get_state');
  const second = await act('page_get_state');
  expect(first.success, JSON.stringify(first)).toBe(true);
  expect(second.success, JSON.stringify(second)).toBe(true);
  expect(first.snapshot.elements.length).toBeGreaterThan(0);
  expect(first.snapshot.elements.length).toBeLessThanOrEqual(200);
  expect(first.snapshot.elements.slice(0, 4).map((element) => element.label)).toEqual([
    'Btn 0',
    'Link 0',
    'Btn 1',
    'Link 1',
  ]);
  expect(first.snapshot.content.startsWith('Text 0\ninline\na\nb\n[0] <button')).toBe(true);
  expect(second.snapshot.content.replace(/ new=true/gu, '')).toBe(
    first.snapshot.content.replace(/ new=true/gu, '')
  );
});
