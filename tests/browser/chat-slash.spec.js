const { expect, test } = require('@playwright/test');
const {
  seedSkillRecords,
  setStorage,
  setupSharedBrowserSuite,
} = require('./browserTestSupport.js');

const { shared } = setupSharedBrowserSuite(test, 'prompt-paul-chat-slash-', {
  withFixtureServer: false,
});
const slashMenu = (chat) => chat.locator('#slash-command-menu');
const waitForMenu = async (chat, visible) => {
  await expect
    .poll(() => slashMenu(chat).getAttribute('aria-hidden'), { timeout: 10_000 })
    .toBe(visible ? null : 'true');
};
const candidateLabels = (chat) => slashMenu(chat).locator('.slash-menu-name').allTextContents();
const menuStyle = (chat) =>
  slashMenu(chat).evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      display: style.display,
      visibility: style.visibility,
      pointerEvents: style.pointerEvents,
      ariaHidden: element.getAttribute('aria-hidden'),
    };
  });
const cachedSkillRecords = () =>
  seedSkillRecords(2).map((record, index) => ({
    ...record,
    name: `cached-skill-${index}`,
    skillMd: `---\nname: cached-skill-${index}\ndescription: Cached skill ${index}\n---\n\nBody.`,
  }));

test('slash menu caches getSkills across opens and refreshes after customSkills changes', async () => {
  test.setTimeout(60_000);
  await setStorage(shared.harness, { customSkills: cachedSkillRecords() });
  const chat = await shared.openChat();
  await chat.evaluate(() => {
    window.__skillCalls = 0;
    window.__skillRevisions = [];
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    const record = (response) => {
      window.__skillRevisions.push(response?.revision ?? null);
      return response;
    };
    chrome.runtime.sendMessage = function (message, callback) {
      if (message && message.action === 'getSkills') {
        window.__skillCalls += 1;
        if (typeof callback === 'function')
          return sendMessage(message, (resp) => callback(record(resp)));
        return sendMessage(message).then(record);
      }
      return sendMessage(message, callback);
    };
  });

  const input = chat.locator('#user-input');
  for (let round = 0; round < 3; round += 1) {
    await input.fill('/');
    await waitForMenu(chat, true);
    await expect(slashMenu(chat)).toContainText('/cached-skill-0');
    await input.fill('');
    await waitForMenu(chat, false);
  }
  expect(await chat.evaluate(() => window.__skillCalls)).toBe(1);

  await input.fill('/cached');
  await waitForMenu(chat, true);
  const filtered = await candidateLabels(chat);
  expect(filtered).toEqual(['/cached-skill-0', '/cached-skill-1']);
  await input.press('ArrowDown');
  await input.press('Enter');
  expect(await input.inputValue()).toBe('/cached-skill-1 ');
  await waitForMenu(chat, false);

  await setStorage(shared.harness, {
    customSkills: [
      ...cachedSkillRecords(),
      {
        name: 'fresh-skill',
        skillMd: '---\nname: fresh-skill\ndescription: Fresh skill\n---\n\nFresh body.',
        lastUpdated: '2026-01-02T00:00:00.000Z',
      },
    ],
  });
  await expect
    .poll(
      async () => {
        await input.fill('');
        await input.fill('/fresh');
        await waitForMenu(chat, true);
        return (await candidateLabels(chat)).includes('/fresh-skill');
      },
      { timeout: 10_000 }
    )
    .toBe(true);
  expect(await chat.evaluate(() => window.__skillCalls)).toBeGreaterThan(1);

  // The background stamps every reply with a monotonic revision, and a reload raises it, so the
  // client can tell a pre-reload reply from a fresh one.
  const revisions = await chat.evaluate(() => window.__skillRevisions);
  expect(revisions.every((value) => typeof value === 'number')).toBe(true);
  expect(revisions[revisions.length - 1]).toBeGreaterThan(revisions[0]);
});

test('keeps the closed slash menu laid out but non-interactive', async () => {
  test.setTimeout(60_000);
  await setStorage(shared.harness, {
    customSkills: seedSkillRecords(1).map((record) => ({
      ...record,
      name: 'retained-skill',
      skillMd: '---\nname: retained-skill\ndescription: Retained skill\n---\n\nBody.',
    })),
  });
  const chat = await shared.openChat();
  const input = chat.locator('#user-input');
  await input.fill('/');
  await waitForMenu(chat, true);
  await expect(slashMenu(chat)).toBeVisible();
  await expect(slashMenu(chat).locator('.slash-menu-item').first()).toHaveAttribute(
    'tabindex',
    '-1'
  );
  const shown = await menuStyle(chat);
  expect(shown.visibility).toBe('visible');
  expect(shown.pointerEvents).toBe('auto');
  expect(shown.ariaHidden).toBeNull();

  await input.fill('');
  await waitForMenu(chat, false);
  const hidden = await menuStyle(chat);
  expect(hidden.display).toBe('block'); // layout retained instead of display:none
  expect(hidden.visibility).toBe('hidden');
  expect(hidden.pointerEvents).toBe('none');
  expect(hidden.ariaHidden).toBe('true');
  await expect(slashMenu(chat).locator('.slash-menu-item').first()).toBeHidden();

  const firstItem = slashMenu(chat).locator('.slash-menu-item').first();
  // A hidden candidate cannot take focus or absorb a click where it would be painted.
  expect(await firstItem.evaluate((item) => (item.focus(), document.activeElement === item))).toBe(
    false
  );
  const menuHit = await slashMenu(chat).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const x = Math.min(window.innerWidth - 1, Math.max(0, rect.left + rect.width / 2));
    const y = Math.min(window.innerHeight - 1, Math.max(0, rect.top + rect.height / 2));
    const top = document.elementFromPoint(x, y);
    return Boolean(top && element.contains(top));
  });
  expect(menuHit).toBe(false);
});
