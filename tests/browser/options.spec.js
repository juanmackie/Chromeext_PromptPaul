const { expect, test } = require('@playwright/test');
const {
  getStorage,
  openOptionsPage,
  seedSkillRecords,
  setStorage,
  setupSharedBrowserSuite,
} = require('./browserTestSupport.js');
const { shared } = setupSharedBrowserSuite(test, 'prompt-paul-options-', {
  withFixtureServer: false,
});
async function openOptions() {
  const options = await openOptionsPage(shared.context, shared.harness);
  await expect.poll(() => options.locator('#llmEndpoint').inputValue()).not.toBe('');
  await expect(options.locator('#unsaved-banner')).toBeHidden();
  return options;
}
const seedProfiles = () =>
  setStorage(shared.harness, {
    profiles: [
      {
        id: 'default',
        name: 'Default',
        provider: 'api',
        llmEndpoint: 'https://a.example.com/v1',
        modelName: 'openrouter/free',
        reasoningLevel: 'high',
      },
      {
        id: 'alt',
        name: 'Alt',
        provider: 'api',
        llmEndpoint: 'https://b.example.com/v1',
        modelName: 'openrouter/free',
      },
    ],
    lastSelectedProfileId: 'default',
    notchEnabled: true,
    notchPlacement: 'top',
  });
test('trusted edits guard reload and stay independent per section and profile', async () => {
  await seedProfiles();
  const options = await openOptions();
  await expect(options.locator('#llmEndpoint')).toHaveValue('https://a.example.com/v1');
  await options.locator('#llmEndpoint').fill('https://edited.example.com/v1');
  await expect(options.locator('#unsaved-banner')).toBeVisible();
  const cancelEvent = options.waitForEvent('dialog', { timeout: 5_000 });
  const canceledReload = options.reload().catch((error) => error);
  const cancelDialog = await cancelEvent;
  expect(cancelDialog.type()).toBe('beforeunload');
  await cancelDialog.dismiss();
  void canceledReload;
  await expect(options.locator('#llmEndpoint')).toHaveValue('https://edited.example.com/v1');
  await expect(options.locator('#unsaved-banner')).toBeVisible();
  const acceptEvent = options.waitForEvent('dialog', { timeout: 5_000 });
  const acceptedReload = options.reload().catch((error) => error);
  const acceptDialog = await acceptEvent;
  await acceptDialog.accept();
  const accepted = await acceptedReload;
  if (accepted instanceof Error) throw accepted;
  await expect(options.locator('#llmEndpoint')).toHaveValue('https://a.example.com/v1');
  await expect(options.locator('#unsaved-banner')).toBeHidden();
  await options.locator('#tab-act').click();
  await options.locator('#notchEnabledToggle').click();
  await options.locator('#notchPlacementSelect').selectOption('right');
  await expect(options.locator('#unsaved-banner')).toBeVisible();
  await options.locator('#tab-data').click();
  await options.locator('#savePrivacy').click();
  await expect(options.locator('#unsaved-banner')).toBeVisible();
  await options.locator('#tab-act').click();
  await options.locator('#saveNotch').click();
  await expect(options.locator('#unsaved-banner')).toBeHidden();
  await options.locator('#tab-connection').click();
  let dialogs = 0;
  options.on('dialog', (dialog) => {
    dialogs += 1;
    if (dialogs === 1) {
      void dialog.dismiss();
    } else {
      void dialog.accept();
    }
  });
  await options.locator('#llmEndpoint').fill('https://draft.example.com/v1');
  await expect(options.locator('#unsaved-banner')).toBeVisible();
  await options.locator('#profileSelect').selectOption('alt');
  await expect.poll(() => dialogs).toBe(1);
  await expect(options.locator('#profileSelect')).toHaveValue('default');
  await expect(options.locator('#llmEndpoint')).toHaveValue('https://draft.example.com/v1');
  await options.locator('#profileSelect').selectOption('alt');
  await expect.poll(() => dialogs).toBe(2);
  await expect(options.locator('#llmEndpoint')).toHaveValue('https://b.example.com/v1');
  await options.locator('#tab-act').click();
  await options.locator('#notchEnabledToggle').click();
  await expect(options.locator('#unsaved-banner')).toBeVisible();
  await options.locator('#saveNotch').click();
  await expect(options.locator('#unsaved-banner')).toBeHidden();
  await options.reload();
  await expect
    .poll(() => options.locator('#llmEndpoint').inputValue())
    .toBe('https://b.example.com/v1');
  expect(dialogs).toBe(2);
  await expect(options.locator('#unsaved-banner')).toBeHidden();
});
test('skill feedback is visible and Improve Instruction stays background-routed', async () => {
  const options = await openOptions();
  await options.locator('#tab-prompts').click();
  await options.locator('[data-bs-target="#skillsCollapse"]').click();
  await options.locator('#saveSkill').click();
  const errorToast = options.locator('.ext-toast.error');
  await expect(errorToast).toBeVisible();
  await expect(errorToast).toContainText('All fields are required.');
  await expect(options.locator('#statusToast')).toBeHidden();
  await options.fill('#skillName', 'feedback-probe');
  await options.fill('#skillDescription', 'Skill used to check Options feedback');
  await options.fill('#skillContent', 'Do the probe thing.');
  await options.locator('#saveSkill').click();
  await expect(options.locator('.ext-toast.success', { hasText: 'Skill added.' })).toBeVisible();
  await expect(options.locator('#skillsTable tbody tr', { hasText: 'feedback-probe' })).toHaveCount(
    1
  );
  await setStorage(shared.harness, {
    profiles: [
      {
        id: 'codexprof',
        name: 'Codex Test',
        provider: 'codex',
        modelName: 'gpt-5.1',
        reasoningLevel: 'high',
      },
    ],
    lastSelectedProfileId: 'codexprof',
    instructions: [
      { id: 'instr-1', name: 'Draft', content: 'tell me a story', tags: [], modalities: [] },
    ],
  });
  await options.reload();
  await options.locator('#tab-prompts').click();
  const improveButton = options.locator('.improve-btn[data-id="instr-1"]').first();
  await expect(improveButton).toHaveCount(1);
  await expect(options.locator('#instructionContent')).toHaveValue('');
  await improveButton.click();
  const capabilityToast = options.locator('.ext-toast.error', { hasText: 'Codex' });
  await expect(capabilityToast).toBeVisible();
  await expect(capabilityToast).toContainText('Failed to improve instruction');
  await expect(options.locator('#instructionContent')).toHaveValue('');
});
test('refuses a new skill at the cap or against a built-in name, and updates in place', async () => {
  test.setTimeout(120_000);
  const count = 500;
  await setStorage(shared.harness, { customSkills: seedSkillRecords(count) });
  const options = await openOptions();
  await options.locator('#tab-prompts').click();
  await options.locator('[data-bs-target="#skillsCollapse"]').click();
  await expect(
    options.locator('#skillsTable tbody tr').filter({ hasText: 'seed-0' }).first()
  ).toBeVisible({ timeout: 60_000 });
  const readStored = async () =>
    (await getStorage(shared.harness, 'customSkills')).customSkills || [];
  await options.fill('#skillName', 'overflow-probe');
  await options.fill('#skillDescription', 'Overflow probe');
  await options.fill('#skillContent', 'Should not be stored.');
  await options.locator('#saveSkill').click();
  await expect(options.locator('.ext-toast.error', { hasText: 'full (500)' })).toBeVisible();
  const atCap = await readStored();
  expect(atCap).toHaveLength(count);
  expect(atCap.some((skill) => skill.name === 'overflow-probe')).toBe(false);
  await options.fill('#skillName', 'humanizer');
  await options.locator('#saveSkill').click();
  await expect(
    options.locator('.ext-toast.error', { hasText: "built-in skill 'humanizer'" })
  ).toBeVisible();
  expect(await readStored()).toHaveLength(count);
  const seedRow = options.locator('#skillsTable tbody tr').filter({ hasText: 'seed-0' }).first();
  await seedRow.locator('.edit-skill-btn').click();
  await expect(options.locator('#skillName')).toHaveValue('seed-0');
  await expect(options.locator('#skillName')).toBeDisabled();
  await options.fill('#skillContent', 'Updated seed body.');
  await options.locator('#saveSkill').click();
  await expect(options.locator('.ext-toast.success', { hasText: 'Skill updated.' })).toBeVisible();
  const updated = await readStored();
  expect(updated).toHaveLength(count);
  expect(updated.find((skill) => skill.name === 'seed-0').skillMd).toContain('Updated seed body.');
  expect(updated.some((skill) => skill.name === 'seed-499')).toBe(true);
});
test('options startup batches local reads while preserving dirty and setup state', async () => {
  await seedProfiles();
  await setStorage(shared.harness, {
    instructions: [
      {
        id: 'batched-inst-1',
        name: 'Batched instruction',
        content: 'Loaded through the startup storage batch.',
        tags: [],
        tool_choice: 'none',
        modalities: ['text'],
      },
    ],
    promptPaulTools: [
      {
        id: 'batched-tool-1',
        name: 'batched_tool',
        description: 'Loaded through the startup storage batch.',
        parameters: '',
        endpointUrl: '',
        httpMethod: 'POST',
      },
    ],
    customSkills: [],
  });
  const page = await shared.context.newPage();
  await page.addInitScript(() => {
    window.__ppLocalGetCalls = [];
    const originalGet = chrome.storage.local.get.bind(chrome.storage.local);
    chrome.storage.local.get = (keys, callback) => {
      window.__ppLocalGetCalls.push(keys);
      if (typeof callback === 'function') return originalGet(keys, callback);
      return originalGet(keys).then((result) => result);
    };
  });
  const url = `chrome-extension://${new URL(shared.harness.url()).hostname}/options.html`;
  await page.goto(url);
  await expect(page.locator('#llmEndpoint')).toHaveValue('https://a.example.com/v1');
  await expect(page.locator('#setup-status-text')).toContainText('Not configured yet');
  await expect(
    page.locator('#instructionsTable tbody tr', { hasText: 'Batched instruction' })
  ).toHaveCount(1);
  await expect(page.locator('#unsaved-banner')).toBeHidden();
  const getCalls = await page.evaluate(() => window.__ppLocalGetCalls);
  expect(getCalls).toHaveLength(1);
  expect(getCalls[0]).toEqual(
    expect.arrayContaining(['profiles', 'instructions', 'promptPaulTools', 'customSkills'])
  );
  await page.locator('#tab-prompts').click();
  await page.locator('#instructionContent').fill('Draft change');
  await expect(page.locator('#unsaved-banner')).toBeVisible();
  await page.locator('#instructionContent').fill('');
  await expect(page.locator('#unsaved-banner')).toBeHidden();
  await page.close();
});
test('follows the system theme when System is selected', async () => {
  const options = await openOptions();
  await options.emulateMedia({ colorScheme: 'dark' });
  await options.locator('summary', { hasText: 'Appearance' }).click();
  const selector = options.locator('#themePreference');
  await selector.selectOption('system');
  await expect(selector).toHaveValue('system');
  await expect(options.locator('html')).toHaveAttribute('data-theme', 'dark');
  await options.emulateMedia({ colorScheme: 'light' });
  await expect(options.locator('html')).toHaveAttribute('data-theme', 'light');
  await selector.selectOption('dark');
  await expect(options.locator('html')).toHaveAttribute('data-theme', 'dark');
});
