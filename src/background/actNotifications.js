/** @fileoverview Act run badge and OS notification controller for walk-away tasks. @module actNotifications */

export const ACT_NOTIFICATION_BADGES = Object.freeze({
  running: Object.freeze({ text: '…', color: '#2563eb' }),
  waiting: Object.freeze({ text: '!', color: '#d97706' }),
  done: Object.freeze({ text: '✓', color: '#16a34a' }),
  blocked: Object.freeze({ text: '!', color: '#d97706' }),
  failed: Object.freeze({ text: '!', color: '#dc2626' }),
});
export const ACT_NOTIFICATION_DONE_CLEAR_MS = 15_000;
const MAX_TRACKED_NOTIFICATIONS = 32;
const MAX_TRACKED_RUNS = 64;
const NOTIFICATION_ICON = 'icons/icon128.png';
const TERMINAL_EVENTS = new Set(['complete', 'error', 'aborted']);
const WAITING_DEFINITIONS = Object.freeze({
  page_action_confirmation: Object.freeze({
    title: 'Approval needed',
    message: 'An Act task needs your approval',
  }),
  page_user_input_request: Object.freeze({
    title: 'Input needed',
    message: 'An Act task is waiting for your answer',
  }),
  page_manual_intervention_request: Object.freeze({
    title: 'Action needed',
    message: 'An Act task needs you to finish a step on the page',
  }),
});
const REASON_DETAILS = Object.freeze({
  needs_confirmation: 'It stopped at a step that needs your approval.',
  sign_in_required: 'It stopped at a sign-in page.',
  captcha: 'It stopped at a verification step.',
  declined: 'It stopped because a step was declined.',
  ambiguous: 'It stopped before the task could be confirmed complete.',
  loop_detected: 'It stopped to avoid repeating the same action.',
  budget_exhausted: 'It stopped at its step or time limit.',
  site_blocked: 'This site is blocked for Act tasks.',
});
const clipText = (value, max) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
export function safeNotificationHost(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.hostname.toLowerCase().slice(0, 80);
  } catch (_) {
    /* a bare hostname from an Act event, validated below */
  }
  if (
    text.length > 80 ||
    !/^(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+|\d{1,3}(?:\.\d{1,3}){3})$/i.test(text)
  )
    return '';
  return text.toLowerCase();
}
const positiveInt = (value) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
};
function notificationHost(run, event) {
  const candidates = [
    event?.activeTab?.origin,
    event?.origin,
    event?.siteOrigin,
    run?.pageActions?.currentTabOrigin,
    run?.config?.sourceTabOrigin,
  ];
  for (const value of candidates) {
    const host = safeNotificationHost(value);
    if (host) return host;
  }
  return '';
}
function notificationTarget(run, event) {
  const pa = run?.pageActions || {};
  return {
    tabId:
      positiveInt(event?.tabId) ?? positiveInt(pa.targetTabId) ?? positiveInt(run?.sourceTabId),
    windowId:
      positiveInt(event?.windowId) ??
      positiveInt(run?.windowId) ??
      positiveInt(run?.sourceWindowId) ??
      positiveInt(pa.windowId),
  };
}
export function createActNotificationController({
  chrome: chromeApi = globalThis.chrome,
  logger = console,
} = {}) {
  const api = chromeApi || {};
  const liveRuns = new Set();
  const waitingRuns = new Set();
  const notifications = new Map();
  const runNotifications = new Map();
  let sequence = 0;
  let lastTerminalBadge = null;
  let badgeClearTimer = null;
  const warn = (message, error) => {
    try {
      logger?.warn?.(message, error?.message || error);
    } catch (_) {
      /* logging must never fail the run */
    }
  };
  const trimSet = (set, max) => {
    while (set.size > max) set.delete(set.values().next().value);
  };
  const clearBadgeTimer = () => {
    if (badgeClearTimer) clearTimeout(badgeClearTimer);
    badgeClearTimer = null;
  };
  const applyBadge = (badge) => {
    const action = api.action;
    if (!action) return;
    try {
      if (typeof action.setBadgeText === 'function') {
        const result = action.setBadgeText({ text: badge?.text || '' });
        if (result && typeof result.catch === 'function')
          result.catch((error) => warn('[ActNotifications] Could not set badge text.', error));
      }
      if (badge?.color && typeof action.setBadgeBackgroundColor === 'function') {
        const result = action.setBadgeBackgroundColor({ color: badge.color });
        if (result && typeof result.catch === 'function')
          result.catch((error) => warn('[ActNotifications] Could not set badge color.', error));
      }
    } catch (error) {
      warn('[ActNotifications] Badge update failed.', error);
    }
  };
  const clearBadge = () => {
    clearBadgeTimer();
    lastTerminalBadge = null;
    applyBadge({ text: '' });
  };
  const refreshBadge = () => {
    if (waitingRuns.size > 0) return applyBadge(ACT_NOTIFICATION_BADGES.waiting);
    if (liveRuns.size > 0) return applyBadge(ACT_NOTIFICATION_BADGES.running);
    if (lastTerminalBadge) return applyBadge(lastTerminalBadge);
    return clearBadge();
  };
  const scheduleTerminalBadgeClear = () => {
    clearBadgeTimer();
    badgeClearTimer = setTimeout(() => {
      badgeClearTimer = null;
      if (liveRuns.size === 0 && waitingRuns.size === 0) clearBadge();
    }, ACT_NOTIFICATION_DONE_CLEAR_MS);
    if (typeof badgeClearTimer?.unref === 'function') badgeClearTimer.unref();
  };
  const notificationApi = () => api.notifications;
  const clearNotificationById = (id) => {
    const notificationsApi = notificationApi();
    if (typeof notificationsApi?.clear !== 'function') return;
    try {
      const result = notificationsApi.clear(id);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (_) {
      /* notification cleanup is best effort */
    }
  };
  const forgetNotification = (id) => {
    const entry = notifications.get(id);
    if (entry && runNotifications.get(entry.runId) === id) runNotifications.delete(entry.runId);
    notifications.delete(id);
  };
  const clearRunNotification = (runId) => {
    const id = runNotifications.get(runId);
    if (!id) return;
    runNotifications.delete(runId);
    notifications.delete(id);
    clearNotificationById(id);
  };
  const createNotification = ({ runId, kind, title, message, target }) => {
    const notificationsApi = notificationApi();
    if (typeof notificationsApi?.create !== 'function') return null;
    const previousId = runNotifications.get(runId);
    if (previousId) {
      notifications.delete(previousId);
      clearNotificationById(previousId);
    }
    const id = `act-${++sequence}`;
    const iconUrl =
      typeof api.runtime?.getURL === 'function'
        ? api.runtime.getURL(NOTIFICATION_ICON)
        : NOTIFICATION_ICON;
    notifications.set(id, { runId, kind, ...target });
    runNotifications.set(runId, id);
    while (notifications.size > MAX_TRACKED_NOTIFICATIONS) {
      const oldestId = notifications.keys().next().value;
      forgetNotification(oldestId);
    }
    try {
      const result = notificationsApi.create(id, {
        type: 'basic',
        iconUrl,
        title: clipText(title, 80),
        message: clipText(message, 220),
      });
      if (result && typeof result.catch === 'function')
        result.catch((error) => warn('[ActNotifications] Could not show notification.', error));
    } catch (error) {
      warn('[ActNotifications] Could not show notification.', error);
    }
    return id;
  };
  const panelIsReachable = async () => {
    const runtime = api.runtime;
    if (typeof runtime?.getContexts !== 'function') return false;
    try {
      const contexts = await runtime.getContexts({ contextTypes: ['SIDE_PANEL'] });
      return Array.isArray(contexts) && contexts.length > 0;
    } catch (_) {
      return false;
    }
  };
  const focusNotificationTarget = async (entry) => {
    let windowId = positiveInt(entry?.windowId);
    const tabId = positiveInt(entry?.tabId);
    if (tabId != null) {
      if (windowId == null && typeof api.tabs?.get === 'function') {
        try {
          const tab = await api.tabs.get(tabId);
          if (Number.isInteger(tab?.windowId)) windowId = tab.windowId;
        } catch (error) {
          warn('[ActNotifications] Could not read the task tab.', error);
        }
      }
      if (typeof api.tabs?.update === 'function') {
        try {
          await api.tabs.update(tabId, { active: true });
        } catch (error) {
          warn('[ActNotifications] Could not focus the task tab.', error);
        }
      }
    }
    if (windowId != null) {
      if (typeof api.windows?.update === 'function') {
        try {
          await api.windows.update(windowId, { focused: true });
        } catch (error) {
          warn('[ActNotifications] Could not focus the task window.', error);
        }
      }
      if (typeof api.sidePanel?.open === 'function') {
        try {
          await api.sidePanel.open({ windowId });
        } catch (error) {
          warn('[ActNotifications] Could not open the side panel.', error);
        }
      }
    }
  };
  const handleNotificationClick = (notificationId) => {
    const id = String(notificationId ?? '');
    const entry = notifications.get(id);
    if (!entry) return;
    forgetNotification(id);
    clearNotificationById(id);
    clearBadge();
    focusNotificationTarget(entry).catch((error) =>
      warn('[ActNotifications] Could not focus the task target.', error)
    );
  };
  const handleTerminalActivity = (run, event, runId) => {
    const pa = run.pageActions;
    const outcome = event?.actOutcome || pa?.actOutcome || null;
    const status =
      outcome?.status === 'done' || (event.type === 'complete' && !outcome?.status)
        ? 'done'
        : outcome?.status === 'blocked'
          ? 'blocked'
          : 'failed';
    const target = notificationTarget(run, event);
    const host = notificationHost(run, event);
    const reason = outcome?.reason || null;
    if (status === 'done') {
      lastTerminalBadge = ACT_NOTIFICATION_BADGES.done;
      scheduleTerminalBadgeClear();
      const title = 'Task finished';
      const message = host ? `Your Act task finished on ${host}.` : 'Your Act task finished.';
      if (pa?.errand === true) {
        createNotification({ runId, kind: 'done', title, message, target });
        return null;
      }
      return panelIsReachable().then((reachable) => {
        if (!reachable) createNotification({ runId, kind: 'done', title, message, target });
      });
    }
    lastTerminalBadge =
      status === 'blocked' ? ACT_NOTIFICATION_BADGES.blocked : ACT_NOTIFICATION_BADGES.failed;
    const detail = REASON_DETAILS[reason] || 'It stopped before finishing.';
    const stateLine = status === 'blocked' ? 'Task parked.' : 'Task stopped.';
    const message = `${detail}${host ? ` (${host})` : ''} ${stateLine} Resume it from the Mission Inbox.`;
    const title = status === 'blocked' ? 'Task parked' : 'Task stopped';
    createNotification({ runId, kind: status, title, message, target });
    return null;
  };
  function handleActActivity(run, event) {
    try {
      if (!run?.pageActions?.enabled || !run?.id || !event?.type) return;
      const runId = String(run.id).slice(0, 128);
      const type = String(event.type);
      if (TERMINAL_EVENTS.has(type)) {
        liveRuns.delete(runId);
        waitingRuns.delete(runId);
        clearRunNotification(runId);
        const pendingNotice = handleTerminalActivity(run, event, runId);
        refreshBadge();
        if (!pendingNotice) return;
        return pendingNotice.catch((error) =>
          warn('[ActNotifications] Terminal notification failed.', error)
        );
      }
      liveRuns.add(runId);
      trimSet(liveRuns, MAX_TRACKED_RUNS);
      const waiting = WAITING_DEFINITIONS[type];
      if (waiting) {
        waitingRuns.add(runId);
        trimSet(waitingRuns, MAX_TRACKED_RUNS);
        lastTerminalBadge = null;
        clearBadgeTimer();
        const host = notificationHost(run, event);
        const message = host ? `${waiting.message} on ${host}.` : `${waiting.message}.`;
        createNotification({
          runId,
          kind: 'waiting',
          title: waiting.title,
          message,
          target: notificationTarget(run, event),
        });
        refreshBadge();
        return;
      }
      const stillWaitingDecision = type === 'page_action_decision' && event.timedOut === true;
      if (!stillWaitingDecision && waitingRuns.delete(runId)) clearRunNotification(runId);
      if (lastTerminalBadge) {
        lastTerminalBadge = null;
        clearBadgeTimer();
      }
      refreshBadge();
    } catch (error) {
      warn('[ActNotifications] Act notification update failed.', error);
    }
  }
  const notificationsApi = notificationApi();
  if (typeof notificationsApi?.onClicked?.addListener === 'function') {
    notificationsApi.onClicked.addListener(handleNotificationClick);
  }
  if (typeof notificationsApi?.onClosed?.addListener === 'function') {
    notificationsApi.onClosed.addListener((id) => forgetNotification(String(id ?? '')));
  }
  return { handleActActivity, handleNotificationClick, clearBadge };
}
