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

test('slash menu caches getSkills across opens and refreshes after customSkills changes', async () => {
  test.setTimeout(60_000);
  await setStorage(shared.harness, {
    customSkills: seedSkillRecords(2).map((record, index) => ({
      ...record,
      name: `cached-skill-${index}`,
      skillMd: `---\nname: cached-skill-${index}\ndescription: Cached skill ${index}\n---\n\nBody.`,
    })),
  });
  const chat = await shared.openChat();
  await chat.evaluate(() => {
    window.__skillCalls = 0;
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = function (message, callback) {
      if (message && message.action === 'getSkills') window.__skillCalls += 1;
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
      ...seedSkillRecords(2).map((record, index) => ({
        ...record,
        name: `cached-skill-${index}`,
        skillMd: `---\nname: cached-skill-${index}\ndescription: Cached skill ${index}\n---\n\nBody.`,
      })),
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
});
