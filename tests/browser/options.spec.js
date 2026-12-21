/**
 * @fileoverview Real-browser coverage for the Options page: trusted unsaved-edit
 * protection (reload prompt, per-section independence, profile-switch guard),
 * visible status feedback (the Bootstrap `.toast` cascade regression), the
 * background-routed Improve Instruction flow, and the System theme.
 *
 * Every wait is an auto-retrying assertion or a dialog event; the page's own
 * async storage load is awaited through the rendered control value.
 * @module optionsBrowserSpec
 */

const { expect, test } = require('@playwright/test');
const {
  closeSharedBrowserContext,
  createSharedBrowserContext,
  resetExtensionState,
} = require('./browserTestSupport.js');

let shared;

test.beforeAll(async () => {
  shared = await createSharedBrowserContext('prompt-paul-options-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
});

/**
 * Open the Options page after its own asynchronous profile load settled: a
 * populated endpoint control is the last write of that load, so the clean
 * baseline it establishes is in place before the test edits anything.
 */
async function openOptions() {
  const extensionId = new URL(shared.harness.url()).hostname;
  const options = await shared.context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await expect.poll(() => options.locator('#llmEndpoint').inputValue()).not.toBe('');
  await expect(options.locator('#unsaved-banner')).toBeHidden();
  return options;
}

/** Two API profiles so a switch never needs a provider round trip. */
function seedProfiles() {
  return shared.harness.evaluate(
    () =>
      new Promise((resolve) =>
        chrome.storage.local.set(
          {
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
          },
          resolve
        )
      )
  );
}

test('trusted edits guard reload and stay independent per section and profile', async () => {
  await seedProfiles();
  const options = await openOptions();
  await expect(options.locator('#llmEndpoint')).toHaveValue('https://a.example.com/v1');

  // A trusted edit arms the beforeunload guard.
  await options.locator('#llmEndpoint').fill('https://edited.example.com/v1');
  await expect(options.locator('#unsaved-banner')).toBeVisible();

  // Cancelling the prompt keeps the draft in place.
  const cancelEvent = options.waitForEvent('dialog', { timeout: 5_000 });
  const canceledReload = options.reload().catch((error) => error);
  const cancelDialog = await cancelEvent;
  expect(cancelDialog.type()).toBe('beforeunload');
  await cancelDialog.dismiss();
  // A canceled reload can leave Playwright's navigation promise pending even
  // though the original document stays live; absorb any late rejection.
  void canceledReload;
  await expect(options.locator('#llmEndpoint')).toHaveValue('https://edited.example.com/v1');
  await expect(options.locator('#unsaved-banner')).toBeVisible();

  // Accepting it discards the draft and reloads the saved value.
  const acceptEvent = options.waitForEvent('dialog', { timeout: 5_000 });
  const acceptedReload = options.reload().catch((error) => error);
  const acceptDialog = await acceptEvent;
  await acceptDialog.accept();
  const accepted = await acceptedReload;
  if (accepted instanceof Error) throw accepted;
  await expect(options.locator('#llmEndpoint')).toHaveValue('https://a.example.com/v1');
  await expect(options.locator('#unsaved-banner')).toBeHidden();

  // Sections track their own drafts: saving Privacy does not clear the notch.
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

  // Switching profiles never silently discards an unsaved connection draft.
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

  // Saving releases the guard, so a later reload prompts for nothing.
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

  // Empty form: the only feedback is the toast, and it must be on screen.
  await options.locator('#saveSkill').click();
  const errorToast = options.locator('.ext-toast.error');
  await expect(errorToast).toBeVisible();
  await expect(errorToast).toContainText('All fields are required.');
  // Bootstrap's own toast component must stay hidden: the fix must not leak
  // display onto the `.toast` class it ships with.
  await expect(options.locator('#statusToast')).toBeHidden();

  await options.fill('#skillName', 'feedback-probe');
  await options.fill('#skillDescription', 'Skill used to check Options feedback');
  await options.fill('#skillContent', 'Do the probe thing.');
  await options.locator('#saveSkill').click();
  await expect(options.locator('.ext-toast.success', { hasText: 'Skill added.' })).toBeVisible();
  await expect(options.locator('#skillsTable tbody tr', { hasText: 'feedback-probe' })).toHaveCount(
    1
  );

  // A Codex profile has no OpenAI-shaped endpoint, so Improve must answer with a
  // capability message from the background and leave the editor untouched.
  await shared.harness.evaluate(
    () =>
      new Promise((resolve) =>
        chrome.storage.local.set(
          {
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
              {
                id: 'instr-1',
                name: 'Draft',
                content: 'tell me a story',
                tags: [],
                modalities: [],
              },
            ],
          },
          resolve
        )
      )
  );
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
  await shared.harness.evaluate(
    (limit) =>
      new Promise((resolve) => {
        const customSkills = Array.from({ length: limit }, (_, index) => ({
          name: `seed-${index}`,
          skillMd: `---\nname: seed-${index}\ndescription: Seed skill ${index}\n---\n\nSeed body ${index}.`,
          lastUpdated: '2026-01-01T00:00:00.000Z',
        }));
        chrome.storage.local.set({ customSkills }, resolve);
      }),
    count
  );
  const options = await openOptions();
  await options.locator('#tab-prompts').click();
  await options.locator('[data-bs-target="#skillsCollapse"]').click();
  await expect(
    options.locator('#skillsTable tbody tr').filter({ hasText: 'seed-0' }).first()
  ).toBeVisible({ timeout: 60_000 });

  const readStored = () =>
    shared.harness.evaluate(() =>
      chrome.storage.local.get(['customSkills']).then(({ customSkills = [] }) => customSkills)
    );

  // A new record at the cap is refused before the write, not silently sliced off.
  await options.fill('#skillName', 'overflow-probe');
  await options.fill('#skillDescription', 'Overflow probe');
  await options.fill('#skillContent', 'Should not be stored.');
  await options.locator('#saveSkill').click();
  await expect(options.locator('.ext-toast.error', { hasText: 'full (500)' })).toBeVisible();
  const atCap = await readStored();
  expect(atCap).toHaveLength(count);
  expect(atCap.some((skill) => skill.name === 'overflow-probe')).toBe(false);

  // A new record cannot shadow a built-in identity, exact or normalized.
  await options.fill('#skillName', 'humanizer');
  await options.locator('#saveSkill').click();
  await expect(
    options.locator('.ext-toast.error', { hasText: "built-in skill 'humanizer'" })
  ).toBeVisible();
  expect(await readStored()).toHaveLength(count);

  // An existing record still updates at the cap and every other record stays.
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
