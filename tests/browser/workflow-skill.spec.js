const { expect, test } = require('@playwright/test');
const {
  getStorage,
  seedBrowserProfile,
  seedSkillRecords,
  sendChatMessage,
  setStorage,
  setupSharedBrowserSuite,
  startScriptedProvider,
} = require('./browserTestSupport.js');
let providerServer;
const { shared } = setupSharedBrowserSuite(test, 'prompt-paul-workflow-skill-', {
  withFixtureServer: false,
  beforeEach: async () => {
    providerServer = await startScriptedProvider();
    await seedProfile(providerServer.endpoint);
  },
});
test.afterEach(async () => {
  await providerServer?.close();
  providerServer = null;
});
const seedProfile = (endpoint) =>
  seedBrowserProfile(shared.harness, endpoint, {
    profileId: 'workflow-skill-fixture',
    name: 'Workflow skill fixture',
  });
async function sendAndWait(chat, instruction, expectedRequests) {
  await expect(chat.locator('#send-button')).toBeEnabled({ timeout: 20_000 });
  await sendChatMessage(chat, instruction, { state: null });
  await expect.poll(() => providerServer.state.chatRequests.length).toBe(expectedRequests);
}
const storedSkills = async () =>
  (await getStorage(shared.harness, 'customSkills')).customSkills || [];
function sendSkillMessage(message) {
  return shared.harness.evaluate(
    (payload) =>
      new Promise((resolve) => {
        chrome.runtime.sendMessage(payload, (response) =>
          resolve(
            chrome.runtime.lastError
              ? { success: false, error: chrome.runtime.lastError.message }
              : response
          )
        );
      }),
    message
  );
}
async function openSaveDialog(chat) {
  await chat
    .locator('.llm-message')
    .last()
    .locator('.message-actions button')
    .filter({ hasText: 'Save as skill' })
    .click();
  const dialog = chat.locator('[data-workflow-skill-dialog]');
  await expect(dialog).toBeVisible();
  return dialog;
}
const countUser = (messages, content) =>
  messages.filter((message) => message.role === 'user' && message.content === content).length;
test('saves a finished workflow as an editable skill and can run it in one action', async () => {
  test.setTimeout(120_000);
  const chat = await shared.openChat();
  const instruction = 'Archive failed builds and summarize them.';
  await sendAndWait(chat, instruction, 1);
  const dialog = await openSaveDialog(chat);
  const nameInput = dialog.locator('[data-skill-name]');
  const instructions = dialog.locator('[data-skill-instructions]');
  await expect(nameInput).toHaveValue('archive-failed-builds-and-summarize-them');
  await expect(instructions).toHaveValue(instruction);
  await expect(dialog.locator('[data-skill-permissions]')).toContainText('grants no approvals');
  await expect(dialog.locator('[data-skill-capture-note]')).toContainText(
    'Name and description are generated with URLs and credentials removed'
  );
  await expect(dialog.locator('[data-skill-capture-note]')).toContainText(
    'approvals are not captured'
  );
  await nameInput.fill('archive-builds');
  await dialog.locator('[data-skill-description]').fill('Archives failed builds.');
  const editedInstruction = 'Archive failed builds, then summarize the failures in one paragraph.';
  await instructions.fill(editedInstruction);
  await dialog.locator('[data-skill-save]').click();
  await expect(dialog).toHaveCount(0);
  const saved = await storedSkills();
  expect(saved).toHaveLength(1);
  expect(saved[0].name).toBe('archive-builds');
  expect(saved[0].skillMd).toContain(editedInstruction);
  expect(saved[0].skillMd).not.toContain(instruction);
  expect(saved[0].skillMd).not.toMatch(/https?:\/\//);
  await sendAndWait(chat, 'Check the newest release notes.', 2);
  const secondDialog = await openSaveDialog(chat);
  await expect(secondDialog).toBeVisible();
  await secondDialog.locator('[data-skill-name]').fill('release-notes-check');
  await expect(secondDialog.locator('[data-skill-run-input]')).toHaveValue('');
  await secondDialog.locator('[data-skill-save-run]').click();
  await expect.poll(() => providerServer.state.chatRequests.length).toBe(3);
  const systemPrompt = providerServer.state.chatRequests[2].messages[0].content;
  expect(systemPrompt).toContain('release-notes-check');
  expect(systemPrompt).toContain('Check the newest release notes.');
  const runMessages = providerServer.state.chatRequests[2].messages;
  const lastMessage = runMessages.at(-1);
  expect(lastMessage.role).toBe('user');
  expect(lastMessage.content.trim()).not.toBe('');
  expect(lastMessage.content).not.toContain('Check the newest release notes.');
  expect(lastMessage.content).not.toContain(instruction);
  expect(countUser(runMessages, lastMessage.content)).toBe(1);
  expect(countUser(runMessages, 'Check the newest release notes.')).toBe(1);
  expect((await storedSkills()).map((skill) => skill.name)).toContain('release-notes-check');
  await sendAndWait(chat, 'Triage the open bugs.', 4);
  const thirdDialog = await openSaveDialog(chat);
  await expect(thirdDialog).toBeVisible();
  await thirdDialog.locator('[data-skill-name]').fill('bug-triage');
  await thirdDialog.locator('[data-skill-run-input]').fill('Only summarize the blockers.');
  await thirdDialog.locator('[data-skill-save-run]').click();
  await expect.poll(() => providerServer.state.chatRequests.length).toBe(5);
  const triageMessages = providerServer.state.chatRequests[4].messages;
  expect(triageMessages[0].content).toContain('Triage the open bugs.');
  expect(triageMessages.at(-1).role).toBe('user');
  expect(triageMessages.at(-1).content).toBe('Only summarize the blockers.');
  expect(countUser(triageMessages, 'Only summarize the blockers.')).toBe(1);
  const savedTriage = (await storedSkills()).find((skill) => skill.name === 'bug-triage');
  expect(savedTriage.skillMd).toContain('Triage the open bugs.');
  expect(savedTriage.skillMd).not.toContain('Only summarize the blockers.');
});
test('background saves refuse the cap and built-in identity but update existing records', async () => {
  test.setTimeout(120_000);
  const count = 500;
  await setStorage(shared.harness, { customSkills: seedSkillRecords(count) });
  const skillMd = (name, description, body) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;
  const overflow = await sendSkillMessage({
    action: 'saveCustomSkill',
    skillMd: skillMd('overflow-probe', 'Overflow probe', 'Should not be stored.'),
  });
  expect(overflow.success).toBe(false);
  expect(overflow.error).toContain('full (500)');
  let stored = await storedSkills();
  expect(stored).toHaveLength(count);
  expect(stored.some((skill) => skill.name === 'overflow-probe')).toBe(false);
  const builtIn = await sendSkillMessage({
    action: 'saveCustomSkill',
    skillMd: skillMd('human-izer', 'Built-in shadow', 'Should not be stored.'),
  });
  expect(builtIn.success).toBe(false);
  expect(builtIn.error).toContain("built-in skill 'humanizer'");
  expect(await storedSkills()).toHaveLength(count);
  const updated = await sendSkillMessage({
    action: 'saveCustomSkill',
    skillMd: skillMd('seed-0', 'Revised description', 'Revised body.'),
  });
  expect(updated).toMatchObject({ success: true, name: 'seed-0', updated: true });
  stored = await storedSkills();
  expect(stored).toHaveLength(count);
  expect(stored.find((skill) => skill.name === 'seed-0').skillMd).toContain('Revised body.');
  expect(stored.some((skill) => skill.name === 'seed-499')).toBe(true);
  const catalog = await sendSkillMessage({ action: 'getSkills' });
  expect(catalog.skills.find((skill) => skill.name === 'seed-0').description).toBe(
    'Revised description'
  );
});
test('a credential pasted into the instruction is warned about and never saved', async () => {
  test.setTimeout(120_000);
  const chat = await shared.openChat();
  const credential = 'sk-test-1234567890abcdef';
  await sendAndWait(chat, `${credential} archive the failed builds`, 1);
  const dialog = await openSaveDialog(chat);
  const name = await dialog.locator('[data-skill-name]').inputValue();
  const description = await dialog.locator('[data-skill-description]').inputValue();
  expect(name).not.toContain(credential);
  expect(description).not.toContain(credential);
  await expect(dialog.locator('[data-skill-secret-warning]')).toBeVisible();
  await dialog.locator('[data-skill-save]').click();
  await expect(dialog.locator('[data-skill-error]')).toContainText('credential or secret');
  await expect(dialog).toBeVisible();
  expect(await storedSkills()).toHaveLength(0);
  await dialog.locator('[data-skill-instructions]').fill('Archive the failed builds.');
  await expect(dialog.locator('[data-skill-secret-warning]')).toBeHidden();
  await dialog.locator('[data-skill-save]').click();
  await expect(dialog).toHaveCount(0);
  const saved = await storedSkills();
  expect(saved).toHaveLength(1);
  expect(saved[0].skillMd).toContain('Archive the failed builds.');
  expect(saved[0].skillMd).not.toContain(credential);
});
test('a saved fast path previews value-free steps and falls back to a normal run', async () => {
  test.setTimeout(120_000);
  const procedure = {
    version: 1,
    origin: 'https://example.com',
    createdAt: '2026-01-01T00:00:00.000Z',
    steps: [
      {
        index: 0,
        tool: 'page_click',
        role: 'button',
        label: 'Apply filter',
        valueSlot: null,
        expect: null,
        riskClass: 'low',
      },
      {
        index: 1,
        tool: 'page_input',
        role: 'textbox',
        label: 'Search',
        valueSlot: { key: 'query', label: 'Search query', sensitive: false },
        expect: null,
        riskClass: 'medium',
      },
    ],
  };
  const block = `\`\`\`promptpaul-procedure\n${JSON.stringify(procedure, null, 2)}\n\`\`\``;
  await setStorage(shared.harness, {
    customSkills: [
      {
        name: 'fast-path-fixture',
        skillMd: `---\nname: fast-path-fixture\ndescription: Fixture fast path\n---\n\nUse the saved steps.\n\n${block}`,
        lastUpdated: '2026-01-01T00:00:00.000Z',
      },
    ],
  });
  const chat = await shared.openChat();
  await chat.locator('#user-input').fill('/skill fast-path-fixture');
  await chat.locator('#send-button').click();
  const card = chat.locator('[data-procedure-preview]');
  await expect(card).toBeVisible();
  await expect(card).toContainText('https://example.com');
  await expect(card).toContainText('Apply filter');
  await expect(card).toContainText('Search query');
  const slot = card.locator('[data-procedure-slot]');
  const run = card.locator('[data-procedure-run]');
  await expect(run).toBeDisabled();
  await slot.fill('annual report');
  await expect(run).toBeEnabled();
  await expect(card).not.toContainText('annual report');
  expect(providerServer.state.chatRequests).toHaveLength(0);
  await card.locator('[data-procedure-run-model]').click();
  await expect.poll(() => providerServer.state.chatRequests.length).toBe(1);
  await expect(card).toHaveCount(0);
  expect(providerServer.state.chatRequests[0].messages[0].content).toContain('fast-path-fixture');
});
