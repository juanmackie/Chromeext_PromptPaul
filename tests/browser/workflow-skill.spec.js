/**
 * @fileoverview Real-browser coverage for saving a finished workflow as a
 * reusable skill: the dialog edits only name, description, and instruction
 * text, previews permissions without granting any, persists a canonical
 * SKILL.md, and can start the saved workflow in one action.
 * @module workflowSkillBrowserSpec
 */

const http = require('http');
const { expect, test } = require('@playwright/test');
const {
  closeSharedBrowserContext,
  createSharedBrowserContext,
  openAiSsePayload,
  resetExtensionState,
} = require('./browserTestSupport.js');

let shared;
let providerServer;

test.beforeAll(async () => {
  shared = await createSharedBrowserContext('prompt-paul-workflow-skill-');
});

test.afterAll(async () => {
  await closeSharedBrowserContext(shared);
});

test.beforeEach(async () => {
  await resetExtensionState(shared.context, shared.harness);
  providerServer = await startProviderServer();
  await seedProfile(providerServer.endpoint);
});

test.afterEach(async () => {
  await providerServer?.close();
  providerServer = null;
});

/** Local scripted provider: records each chat body, answers with one SSE reply. */
async function startProviderServer() {
  const state = { chatRequests: [], sockets: new Set() };
  const server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && requestUrl.pathname === '/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          data: [{ id: 'fixture-model', supported_parameters: ['tools', 'temperature'] }],
        })
      );
      return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/chat') {
      let raw = '';
      request.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 1_000_000) request.destroy();
      });
      request.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(raw);
        } catch (_) {
          // A malformed request is still recorded for the assertion.
        }
        state.chatRequests.push(body);
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        response.end(openAiSsePayload('Fixture reply.'));
      });
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'Not found.' }));
  });
  server.on('connection', (socket) => {
    state.sockets.add(socket);
    socket.once('close', () => state.sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    endpoint: `http://127.0.0.1:${port}/chat`,
    state,
    close: async () => {
      for (const socket of state.sockets) {
        try {
          socket.destroy();
        } catch (_) {
          // Already closed.
        }
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function seedProfile(endpoint) {
  await shared.harness.evaluate(
    (endpointUrl) =>
      chrome.storage.local.get(['profiles']).then(({ profiles = [] }) => {
        const next = profiles.filter((profile) => profile.id !== 'workflow-skill-fixture');
        next.push({
          id: 'workflow-skill-fixture',
          name: 'Workflow skill fixture',
          provider: 'api',
          llmEndpoint: endpointUrl,
          // Fixture-only placeholder; never a real credential.
          apiKey: 'pp-local-fixture-not-a-real-key',
          modelName: 'fixture-model',
        });
        return chrome.storage.local.set({
          profiles: next,
          lastSelectedProfileId: 'workflow-skill-fixture',
        });
      }),
    endpoint
  );
}

async function openChat() {
  const extensionId = new URL(shared.harness.url()).hostname;
  const chat = await shared.context.newPage();
  await chat.goto(`chrome-extension://${extensionId}/chat.html`);
  await chat.waitForSelector('#user-input', { timeout: 20000 });
  await chat.waitForFunction(
    () => {
      const row = document.querySelector('#quick-actions-row');
      return Boolean(row && !row.hidden && row.children.length > 0);
    },
    { timeout: 20000 }
  );
  return chat;
}

async function sendAndWait(chat, instruction, expectedRequests) {
  await expect(chat.locator('#send-button')).toBeEnabled({ timeout: 20000 });
  await chat.locator('#user-input').fill(instruction);
  await chat.locator('#send-button').click();
  await expect.poll(() => providerServer.state.chatRequests.length).toBe(expectedRequests);
}

function storedSkills() {
  return shared.harness.evaluate(() =>
    chrome.storage.local.get(['customSkills']).then(({ customSkills = [] }) => customSkills)
  );
}

function seedCustomSkills(count) {
  return shared.harness.evaluate(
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
}

function sendSkillMessage(message) {
  return shared.harness.evaluate(
    (payload) =>
      new Promise((resolve) => {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ success: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response);
          }
        });
      }),
    message
  );
}

test('saves a finished workflow as an editable skill and can run it in one action', async () => {
  test.setTimeout(120_000);
  const chat = await openChat();
  const instruction = 'Archive failed builds and summarize them.';

  await sendAndWait(chat, instruction, 1);
  await chat
    .locator('.llm-message')
    .last()
    .locator('.message-actions button')
    .filter({ hasText: 'Save as skill' })
    .click();

  const dialog = chat.locator('[data-workflow-skill-dialog]');
  await expect(dialog).toBeVisible();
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
  // Every editable field is real input: the saved skill uses the edits, not the draft.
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

  // A second workflow can be saved and started in one action. The successor
  // request carries the skill's instructions in the system prompt.
  await sendAndWait(chat, 'Check the newest release notes.', 2);
  await chat
    .locator('.llm-message')
    .last()
    .locator('.message-actions button')
    .filter({ hasText: 'Save as skill' })
    .click();
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-skill-name]').fill('release-notes-check');
  // The per-run input is separate from the saved instructions and starts empty.
  await expect(dialog.locator('[data-skill-run-input]')).toHaveValue('');
  await dialog.locator('[data-skill-save-run]').click();

  await expect.poll(() => providerServer.state.chatRequests.length).toBe(3);
  const systemPrompt = providerServer.state.chatRequests[2].messages[0].content;
  expect(systemPrompt).toContain('release-notes-check');
  expect(systemPrompt).toContain('Check the newest release notes.');
  // With no run input the skill still needs a fresh user turn: the previous
  // assistant answer must never be the last message (Hermes rejects it, and
  // Anthropic reads it as a prefill). The neutral instruction is sent once and
  // never repeats the stored skill instruction or an earlier workflow intent.
  const runMessages = providerServer.state.chatRequests[2].messages;
  const lastMessage = runMessages.at(-1);
  expect(lastMessage.role).toBe('user');
  expect(lastMessage.content.trim()).not.toBe('');
  expect(lastMessage.content).not.toContain('Check the newest release notes.');
  expect(lastMessage.content).not.toContain(instruction);
  expect(
    runMessages.filter(
      (message) => message.role === 'user' && message.content === lastMessage.content
    )
  ).toHaveLength(1);
  expect(
    runMessages.filter(
      (message) => message.role === 'user' && message.content === 'Check the newest release notes.'
    )
  ).toHaveLength(1);
  expect((await storedSkills()).map((skill) => skill.name)).toContain('release-notes-check');

  // A different per-run input is sent exactly once as the user turn while the
  // saved skill keeps its own instructions.
  await sendAndWait(chat, 'Triage the open bugs.', 4);
  await chat
    .locator('.llm-message')
    .last()
    .locator('.message-actions button')
    .filter({ hasText: 'Save as skill' })
    .click();
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-skill-name]').fill('bug-triage');
  await dialog.locator('[data-skill-run-input]').fill('Only summarize the blockers.');
  await dialog.locator('[data-skill-save-run]').click();

  await expect.poll(() => providerServer.state.chatRequests.length).toBe(5);
  const triageMessages = providerServer.state.chatRequests[4].messages;
  expect(triageMessages[0].content).toContain('Triage the open bugs.');
  expect(triageMessages.at(-1).role).toBe('user');
  expect(triageMessages.at(-1).content).toBe('Only summarize the blockers.');
  expect(
    triageMessages.filter(
      (message) => message.role === 'user' && message.content === 'Only summarize the blockers.'
    )
  ).toHaveLength(1);
  const savedTriage = (await storedSkills()).find((skill) => skill.name === 'bug-triage');
  expect(savedTriage.skillMd).toContain('Triage the open bugs.');
  expect(savedTriage.skillMd).not.toContain('Only summarize the blockers.');
});

test('background saves refuse the cap and built-in identity but update existing records', async () => {
  test.setTimeout(120_000);
  const count = 500;
  await seedCustomSkills(count);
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

  // The save waited for the catalog reload, so the next lookup sees the edit.
  const catalog = await sendSkillMessage({ action: 'getSkills' });
  expect(catalog.skills.find((skill) => skill.name === 'seed-0').description).toBe(
    'Revised description'
  );
});

test('a credential pasted into the instruction is warned about and never saved', async () => {
  test.setTimeout(120_000);
  const chat = await openChat();
  // Synthetic credential shape, never a real key.
  const credential = 'sk-test-1234567890abcdef';
  await sendAndWait(chat, `${credential} archive the failed builds`, 1);
  await chat
    .locator('.llm-message')
    .last()
    .locator('.message-actions button')
    .filter({ hasText: 'Save as skill' })
    .click();

  const dialog = chat.locator('[data-workflow-skill-dialog]');
  await expect(dialog).toBeVisible();
  const name = await dialog.locator('[data-skill-name]').inputValue();
  const description = await dialog.locator('[data-skill-description]').inputValue();
  expect(name).not.toContain(credential);
  expect(description).not.toContain(credential);
  await expect(dialog.locator('[data-skill-secret-warning]')).toBeVisible();

  await dialog.locator('[data-skill-save]').click();
  await expect(dialog.locator('[data-skill-error]')).toContainText('credential or secret');
  await expect(dialog).toBeVisible();
  expect(await storedSkills()).toHaveLength(0);

  // The editable instruction is the recovery path: removing the credential enables saving.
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
  // Valid procedure v1: semantic steps and one parameterized slot, no page data.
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
  await shared.harness.evaluate(
    (procedureBlock) =>
      new Promise((resolve) => {
        chrome.storage.local.set(
          {
            customSkills: [
              {
                name: 'fast-path-fixture',
                skillMd: `---\nname: fast-path-fixture\ndescription: Fixture fast path\n---\n\nUse the saved steps.\n\n${procedureBlock}`,
                lastUpdated: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
          resolve
        );
      }),
    block
  );

  const chat = await openChat();
  await chat.locator('#user-input').fill('/skill fast-path-fixture');
  await chat.locator('#send-button').click();

  const card = chat.locator('[data-procedure-preview]');
  await expect(card).toBeVisible();
  await expect(card).toContainText('https://example.com');
  await expect(card).toContainText('Apply filter');
  await expect(card).toContainText('Search query');
  const slot = card.locator('[data-procedure-slot]');
  const run = card.locator('[data-procedure-run]');
  // A stored slot is required by its step, so the fast path waits for a value.
  await expect(run).toBeDisabled();
  await slot.fill('annual report');
  await expect(run).toBeEnabled();
  // The typed value never appears in the card's text.
  await expect(card).not.toContainText('annual report');
  // The preview itself starts no provider request.
  expect(providerServer.state.chatRequests).toHaveLength(0);

  await card.locator('[data-procedure-run-model]').click();
  await expect.poll(() => providerServer.state.chatRequests.length).toBe(1);
  await expect(card).toHaveCount(0);
  expect(providerServer.state.chatRequests[0].messages[0].content).toContain('fast-path-fixture');
});
