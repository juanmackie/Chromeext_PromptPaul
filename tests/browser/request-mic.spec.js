const { expect, test } = require('@playwright/test');
const { getStorage, setStorage, setupSharedBrowserSuite } = require('./browserTestSupport.js');
const { shared } = setupSharedBrowserSuite(test, 'prompt-paul-request-mic-', {
  withFixtureServer: false,
});
test('voice input opens the microphone permission tab, stores the grant, and resumes dictation', async () => {
  test.setTimeout(60_000);
  await shared.context.addInitScript(() => {
    if (location.pathname.endsWith('/request-mic.html')) {
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
        },
      });
      return;
    }
    if (location.pathname.endsWith('/chat.html')) {
      class FakeSpeechRecognition {
        start() {
          window.__recognitionStarted = true;
          this.onstart?.();
        }
        stop() {}
        abort() {}
      }
      window.SpeechRecognition = FakeSpeechRecognition;
      window.webkitSpeechRecognition = FakeSpeechRecognition;
      window.__sidePanelMicRequests = 0;
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: async () => {
            window.__sidePanelMicRequests += 1;
            return { getTracks: () => [{ stop() {} }] };
          },
        },
      });
      Object.defineProperty(navigator, 'permissions', {
        configurable: true,
        value: {
          query: async ({ name }) => {
            if (name !== 'microphone') return { state: 'prompt' };
            const stored = await new Promise((resolve) => {
              chrome.storage.local.get(['voiceInputPermissionState'], (result) => {
                resolve(result?.voiceInputPermissionState || 'unknown');
              });
            });
            return { state: stored === 'granted' ? 'granted' : 'prompt' };
          },
        },
      });
    }
  });
  await setStorage(shared.harness, {
    voiceInputEnabled: true,
    voiceInputPermissionState: 'unknown',
  });
  const chat = await shared.openChat();
  const voiceToggle = chat.locator('#voice-toggle-button');
  await expect(voiceToggle).toBeEnabled();
  const permissionPagePromise = shared.context.waitForEvent('page');
  await voiceToggle.click();
  const permissionPage = await permissionPagePromise;
  await permissionPage.waitForLoadState('domcontentloaded');
  expect(permissionPage.url()).toContain('/request-mic.html');
  await expect(permissionPage.locator('#allowMicButton')).toBeVisible();
  await permissionPage.locator('#allowMicButton').click();
  await expect(permissionPage.locator('#micPermissionStatus')).toContainText(
    'Microphone access granted'
  );
  await expect
    .poll(() => getStorage(shared.harness, ['voiceInputEnabled', 'voiceInputPermissionState']))
    .toMatchObject({ voiceInputEnabled: true, voiceInputPermissionState: 'granted' });
  await expect(chat.locator('.ext-toast.info')).toContainText('Microphone permission is required');
  await expect.poll(() => permissionPage.isClosed()).toBe(true);
  await voiceToggle.click();
  await expect.poll(() => chat.evaluate(() => window.__recognitionStarted === true)).toBe(true);
  await expect(voiceToggle).toHaveClass(/listening/);
  expect(await chat.evaluate(() => window.__sidePanelMicRequests)).toBe(0);
});
