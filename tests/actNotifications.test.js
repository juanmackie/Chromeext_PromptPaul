import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACT_NOTIFICATION_BADGES,
  ACT_NOTIFICATION_DONE_CLEAR_MS,
  createActNotificationController,
  safeNotificationHost,
} from '../src/background/actNotifications.js';
const eq = (actual, expected) => expect(actual).toBe(expected);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
function makeChrome(overrides = {}) {
  const clicked = [];
  const chrome = {
    action: {
      setBadgeText: vi.fn(async () => {}),
      setBadgeBackgroundColor: vi.fn(async () => {}),
    },
    notifications: {
      create: vi.fn(async () => 'ok'),
      clear: vi.fn(async () => true),
      onClicked: { addListener: vi.fn((listener) => clicked.push(listener)) },
      onClosed: { addListener: vi.fn() },
    },
    tabs: {
      get: vi.fn(async () => ({ windowId: 42 })),
      update: vi.fn(async () => {}),
    },
    windows: { update: vi.fn(async () => {}) },
    sidePanel: { open: vi.fn(async () => {}) },
    runtime: {
      getURL: vi.fn((path) => `chrome-extension://prompt-paul/${path}`),
      getContexts: vi.fn(async () => []),
    },
    ...overrides,
  };
  return { chrome, clicked };
}
const actRun = ({ pageActions = {}, ...overrides } = {}) => ({
  id: 'act-run-1',
  sourceTabId: 7,
  pageActions: {
    enabled: true,
    errand: false,
    targetTabId: null,
    currentTabOrigin: 'https://work.example.com/inbox?token=page-secret',
    ...pageActions,
  },
  ...overrides,
});
const badgeText = (chrome) => chrome.action.setBadgeText.mock.calls.at(-1)?.[0]?.text;
const badgeColor = (chrome) => chrome.action.setBadgeBackgroundColor.mock.calls.at(-1)?.[0]?.color;
const lastNotification = (chrome) => {
  const call = chrome.notifications.create.mock.calls.at(-1);
  return { id: call?.[0], options: call?.[1] };
};
const createdOptions = (chrome) => JSON.stringify(lastNotification(chrome).options);
afterEach(() => {
  vi.useRealTimers();
});
describe('safeNotificationHost', () => {
  it('keeps only a bounded http(s) hostname and rejects page text or other schemes', () => {
    eq(safeNotificationHost('https://user:pass@bank.example/path?q=secret'), 'bank.example');
    eq(safeNotificationHost('bank.example'), 'bank.example');
    eq(safeNotificationHost('javascript:alert(1)'), '');
    eq(safeNotificationHost('Enter password hunter2'), '');
    eq(safeNotificationHost(''), '');
  });
});
describe('Act notifications', () => {
  it('shows a running badge for live Act runs and ignores non-Act runs', () => {
    const { chrome } = makeChrome();
    const controller = createActNotificationController({ chrome, logger: { warn: vi.fn() } });
    controller.handleActActivity(
      { id: 'chat-run', sourceTabId: 1, pageActions: { enabled: false } },
      { type: 'content', data: 'hello' }
    );
    expect(chrome.action.setBadgeText).not.toHaveBeenCalled();
    controller.handleActActivity(actRun(), { type: 'page_action_state', state: 'running' });
    eq(badgeText(chrome), ACT_NOTIFICATION_BADGES.running.text);
    eq(badgeColor(chrome), ACT_NOTIFICATION_BADGES.running.color);
    expect(chrome.notifications.create).not.toHaveBeenCalled();
  });
  it('shows an amber waiting badge and a sanitized confirmation notification', () => {
    const { chrome } = makeChrome();
    const controller = createActNotificationController({ chrome, logger: { warn: vi.fn() } });
    controller.handleActActivity(actRun(), {
      type: 'page_action_confirmation',
      confirmationId: 'c-1',
      action: 'page_input',
      origin: 'https://user:secret@bank.example/account?token=tok123',
      siteOrigin: 'https://bank.example/account?token=tok123',
      summary: 'input password-hunter2',
      inputPreview: '4111 1111 1111 1111',
      target: { label: 'Account number 123456789' },
      reason: 'Password field',
      title: 'Confidential Page Title',
      args: { text: 'supersecret' },
    });
    eq(badgeText(chrome), ACT_NOTIFICATION_BADGES.waiting.text);
    eq(badgeColor(chrome), ACT_NOTIFICATION_BADGES.waiting.color);
    const { options } = lastNotification(chrome);
    eq(options.title, 'Approval needed');
    expect(options.message).toContain('bank.example');
    eq(options.type, 'basic');
    expect(options.message.length).toBeLessThanOrEqual(220);
    for (const forbidden of [
      'supersecret',
      '4111',
      'password-hunter2',
      'Account number',
      'Confidential Page Title',
      'secret',
      'tok123',
      'account',
    ])
      expect(createdOptions(chrome)).not.toContain(forbidden);
  });
  it('sanitizes user-input and manual-intervention notifications and clears waiting on progress', () => {
    const { chrome } = makeChrome();
    const controller = createActNotificationController({ chrome, logger: { warn: vi.fn() } });
    const run = actRun();
    controller.handleActActivity(run, {
      type: 'page_user_input_request',
      requestId: 'q-1',
      question: 'Enter your API key sk-live-secret',
      options: ['secret option'],
    });
    let { options } = lastNotification(chrome);
    eq(options.title, 'Input needed');
    expect(options.message).toContain('work.example.com');
    for (const forbidden of ['API key', 'sk-live-secret', 'secret option', 'inbox', 'page-secret'])
      expect(JSON.stringify(options)).not.toContain(forbidden);
    controller.handleActActivity(run, {
      type: 'page_manual_intervention_request',
      requestId: 'm-1',
      question: 'Complete the CAPTCHA in the visible tab',
      activeTab: {
        tabId: 9,
        title: 'Secret login title',
        origin: 'https://login.example:8443/private',
      },
    });
    ({ options } = lastNotification(chrome));
    eq(options.title, 'Action needed');
    expect(options.message).toContain('login.example');
    for (const forbidden of ['Secret login title', 'private', 'CAPTCHA', '8443'])
      expect(JSON.stringify(options)).not.toContain(forbidden);
    expect(chrome.notifications.clear).toHaveBeenCalled();
    controller.handleActActivity(run, { type: 'page_action_state', state: 'running' });
    eq(badgeText(chrome), ACT_NOTIFICATION_BADGES.running.text);
  });
  it('shows a green done badge, clears it after the window, and notifies errands', async () => {
    vi.useFakeTimers();
    const { chrome } = makeChrome();
    const controller = createActNotificationController({ chrome, logger: { warn: vi.fn() } });
    const run = actRun({
      id: 'errand-run',
      pageActions: {
        errand: true,
        targetTabId: 9,
        currentTabOrigin: 'https://errand.example/queue',
      },
    });
    await controller.handleActActivity(run, {
      type: 'complete',
      tabId: 9,
      actOutcome: { status: 'done', reason: null },
    });
    eq(badgeText(chrome), ACT_NOTIFICATION_BADGES.done.text);
    eq(badgeColor(chrome), ACT_NOTIFICATION_BADGES.done.color);
    const { options } = lastNotification(chrome);
    eq(options.title, 'Task finished');
    expect(options.message).toContain('errand.example');
    expect(options.message).not.toContain('queue');
    await vi.advanceTimersByTimeAsync(ACT_NOTIFICATION_DONE_CLEAR_MS);
    eq(badgeText(chrome), '');
  });
  it('suppresses the finished notification while the side panel is open and sends it when gone', async () => {
    const { chrome } = makeChrome();
    chrome.runtime.getContexts.mockResolvedValue([{ contextType: 'SIDE_PANEL' }]);
    const controller = createActNotificationController({ chrome, logger: { warn: vi.fn() } });
    await controller.handleActActivity(actRun(), {
      type: 'complete',
      actOutcome: { status: 'done', reason: null },
    });
    expect(chrome.notifications.create).not.toHaveBeenCalled();
    eq(badgeText(chrome), ACT_NOTIFICATION_BADGES.done.text);
    chrome.runtime.getContexts.mockResolvedValue([]);
    await controller.handleActActivity(actRun({ id: 'second-run' }), {
      type: 'complete',
      actOutcome: { status: 'done', reason: null },
    });
    expect(chrome.notifications.create).toHaveBeenCalledTimes(1);
    eq(badgeText(chrome), ACT_NOTIFICATION_BADGES.done.text);
  });
  it('shows amber blocked and red failed badges with resumable notifications', () => {
    const { chrome } = makeChrome();
    const controller = createActNotificationController({ chrome, logger: { warn: vi.fn() } });
    controller.handleActActivity(actRun(), {
      type: 'complete',
      actOutcome: { status: 'blocked', reason: 'needs_confirmation' },
    });
    eq(badgeText(chrome), ACT_NOTIFICATION_BADGES.blocked.text);
    eq(badgeColor(chrome), ACT_NOTIFICATION_BADGES.blocked.color);
    let { options } = lastNotification(chrome);
    expect(options.title).toBe('Task parked');
    expect(options.message).toContain('approval');
    expect(options.message).toContain('Mission Inbox');
    expect(options.message).toContain('work.example.com');
    expect(JSON.stringify(options)).not.toContain('page-secret');
    controller.handleActActivity(actRun({ id: 'failed-run' }), {
      type: 'error',
      actOutcome: { status: 'failed', reason: 'ambiguous' },
    });
    eq(badgeColor(chrome), ACT_NOTIFICATION_BADGES.failed.color);
    ({ options } = lastNotification(chrome));
    expect(options.title).toBe('Task stopped');
    expect(options.message).toContain('Mission Inbox');
  });
  it('focuses the task tab and window on notification click and clears the notification and badge', async () => {
    const { chrome, clicked } = makeChrome();
    const controller = createActNotificationController({ chrome, logger: { warn: vi.fn() } });
    const run = actRun({ id: 'click-run', pageActions: { targetTabId: 9 } });
    controller.handleActActivity(run, {
      type: 'page_user_input_request',
      requestId: 'u-1',
      question: 'Which option should I choose?',
    });
    eq(clicked.length, 1);
    const { id } = lastNotification(chrome);
    clicked[0](id);
    await flush();
    expect(chrome.notifications.clear).toHaveBeenCalledWith(id);
    eq(badgeText(chrome), '');
    expect(chrome.tabs.get).toHaveBeenCalledWith(9);
    expect(chrome.tabs.update).toHaveBeenCalledWith(9, { active: true });
    expect(chrome.windows.update).toHaveBeenCalledWith(42, { focused: true });
    expect(chrome.sidePanel.open).toHaveBeenCalledWith({ windowId: 42 });
  });
  it('no-ops safely when notification or action APIs are unavailable', () => {
    const controller = createActNotificationController({ chrome: {}, logger: { warn: vi.fn() } });
    expect(() =>
      controller.handleActActivity(actRun(), {
        type: 'page_action_confirmation',
        confirmationId: 'c-1',
        origin: 'bank.example',
      })
    ).not.toThrow();
    expect(() =>
      controller.handleActActivity(actRun(), {
        type: 'complete',
        actOutcome: { status: 'blocked', reason: 'sign_in_required' },
      })
    ).not.toThrow();
    expect(() => controller.handleNotificationClick('missing')).not.toThrow();
    const notificationsOnly = makeChrome({ action: undefined });
    const controllerWithNotifications = createActNotificationController({
      chrome: notificationsOnly.chrome,
      logger: { warn: vi.fn() },
    });
    expect(() =>
      controllerWithNotifications.handleActActivity(actRun(), {
        type: 'page_user_input_request',
        requestId: 'u-2',
        question: 'Pick one?',
      })
    ).not.toThrow();
    expect(notificationsOnly.chrome.notifications.create).toHaveBeenCalledTimes(1);
  });
});
