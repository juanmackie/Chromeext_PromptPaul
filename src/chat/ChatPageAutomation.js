/** @fileoverview Page-action opt-in state, toggle, approval/clarification cards, Act progress/activity */
/** @module ChatPageAutomation */
import { isLiveRunStatus } from '../utils/runState.js';
import { selectActRecoveryOutcome } from './ChatRunRecovery.js';
import {
  actionBtn,
  btn,
  cardEl,
  chromeStorageGet,
  chromeStorageSet,
  detailsEl,
  divEl,
  el,
  liEl,
  pEl,
  panelEl,
  qs,
  setDisabled,
  setText,
  strongEl,
} from './ChatDom.js';
const KEY = 'pageActionsEnabled';
const AREA = 'local';
const LEGACY_AREA = 'session';
const INPUT_WINDOW_MS = 120_000;
const P = 'page-task-progress-';
const A = 'page-action-';
const DISPOSITIONS = {
  delivered_verified: 'Verified',
  delivered_unverified: 'Performed - verification unavailable',
  not_delivered: 'Not performed',
};
const WAITING = {
  approval: 'Approval needed',
  answer: 'Answer needed',
  manual: 'Manual step required',
};
const REASONS = {
  sign_in_required: 'Sign-in required',
  captcha: 'CAPTCHA requires manual work',
  needs_confirmation: 'Confirmation needed',
  declined: 'User declined',
  ambiguous: 'Completion not verified',
  loop_detected: 'Repeated-action guard stopped work',
  budget_exhausted: 'Run budget exhausted',
  site_blocked: 'Site policy blocked work',
};
const STEP_MARKERS = { completed: '✓', blocked: '✗', current: '●', pending: '○' };
const APPROVAL_STATES = {
  approved: ['approved', 'Page action approved'],
  denied: ['denied', 'Page action denied'],
  session: ['approved-session', 'Page action approved; similar actions allowed for this run'],
  site: ['approved-site', 'Page action approved; low-risk site trust saved'],
  expired: ['expired', 'This page-action approval expired'],
  noAnswer: ['no-answer', 'No answer; page action was not performed'],
};
let toggleElement = null,
  armed = false,
  runActive = false,
  stateVersion = 0;
const activityCache = new WeakMap(),
  progressCache = new WeakMap(),
  progressPartsCache = new WeakMap();
const scrollIfNearBottom = (area) => {
  const height = area.scrollHeight;
  const remaining = height - area.scrollTop - (area.clientHeight || 0);
  if (!Number.isFinite(remaining)) {
    area.scrollTop = height;
    return;
  }
  if (remaining > 0 && remaining <= 40) area.scrollTop = height;
};
const updateText = (node, text) => {
  if (!node || node.textContent === text) return false;
  node.textContent = text;
  return true;
};
const updateHidden = (node, hidden) => {
  if (!node || node.hidden === Boolean(hidden)) return false;
  node.hidden = Boolean(hidden);
  return true;
};
const updateTextHidden = (node, text, hidden = !text) => {
  let changed = updateText(node, text);
  if (updateHidden(node, hidden)) changed = true;
  return changed;
};
const updateDisabled = (node, disabled) => {
  if (!node || node.disabled === Boolean(disabled)) return false;
  node.disabled = Boolean(disabled);
  return true;
};
function createProgressParts(nodes) {
  return {
    outcomeBody: null,
    outcomeText: null,
    outcomeBodyText: null,
    outcomeDeclined: null,
    outcomeDeclinedText: null,
    continueBtn: null,
    continueHandler: null,
    continueRunId: null,
    stepItems: [],
    ...nodes,
  };
}
function readProgressParts(card) {
  const part = (suffix) => qs(card, `.${P}${suffix}`);
  const steps = part('steps');
  return createProgressParts({
    status: part('status'),
    waiting: part('waiting'),
    controls: part('controls'),
    stop: part('stop'),
    change: part('change-task'),
    receipt: part('receipt'),
    outcome: part('outcome'),
    summary: part('work-summary'),
    steps,
    history: qs(card, `.${P}history .page-action-activity-list`),
    stepItems: steps?.children ? Array.from(steps.children) : [],
  });
}
function showError(card, message) {
  let error = qs(card, `.${A}inline-error`);
  if (!error) {
    error = pEl('', `${A}inline-error`, { role: 'alert' });
    card.appendChild(error);
  }
  setText(error, message);
}
async function readStorage(area) {
  const result = await chromeStorageGet(area, [KEY]);
  return {
    present: Object.prototype.hasOwnProperty.call(result, KEY),
    value: result?.[KEY],
  };
}
const renderToggle = () => toggleElement && applyToggle(toggleElement, armed);
/** Read persisted page-action opt-in state (legacy session fallback). */
export async function isPageActionsEnabled() {
  const local = await readStorage(AREA);
  if (local.present) return Boolean(local.value);
  const legacy = await readStorage(LEGACY_AREA);
  return legacy.present ? Boolean(legacy.value) : false;
}
/** Enable/disable page actions persistently; returns tool-support warning or ''. */
export function setPageActionsEnabled(enabled, feedback = null) {
  stateVersion += 1;
  armed = Boolean(enabled);
  renderToggle();
  return chromeStorageSet(AREA, { [KEY]: armed })
    .then(() => {
      try {
        chrome.storage[LEGACY_AREA].remove([KEY]);
      } catch (_) {
        /* ignore */
      }
    })
    .then(async () => {
      if (!enabled) return '';
      let support = null;
      try {
        support = (await chrome.runtime.sendMessage?.({ action: 'getActModelSupport' }))
          ?.supportsTools;
      } catch (_) {
        /* ignore */
      }
      if (support === true) return '';
      const warning =
        support === false
          ? 'This model is known not to support tools. Act may fail. Choose a tool-capable model in Options and save the connection.'
          : 'Tool support for this model is unknown. Act may fail. Check the model in Options, select one that supports tools, and save the connection.';
      feedback?.showToast?.(warning, 'warning');
      return warning;
    });
}
export function setPageActionsRunActive(active) {
  runActive = Boolean(active);
  renderToggle();
}
function cacheFor(cacheByArea, area) {
  let cache = cacheByArea.get(area);
  if (!cache) cacheByArea.set(area, (cache = new Map()));
  return cache;
}
function rememberCard(cache, runId, card) {
  cache.delete(runId);
  cache.set(runId, card);
  while (cache.size > 64) cache.delete(cache.keys().next().value);
}
function getCachedCard(area, runId, selector, cacheByArea) {
  if (!area) return null;
  const cache = cacheFor(cacheByArea, area);
  const cached = cache.get(runId);
  if (cached?.parentElement === area) return cached;
  cache.delete(runId);
  const card = Array.from(area.querySelectorAll(selector)).find(
    (c) => c.dataset.pageActionRunId === runId
  );
  if (card) rememberCard(cache, runId, card);
  return card || null;
}
const findConfirmation = (area, id) =>
  Array.from(area?.querySelectorAll?.('[data-page-action-confirmation]') || []).find(
    (c) => c.dataset.pageActionConfirmation === id
  );
const getActivity = (area, runId = '') =>
  getCachedCard(area, runId, '[data-page-action-activity]', activityCache);
const getProgress = (area, runId = '') =>
  getCachedCard(area, runId, '[data-page-task-progress]', progressCache);
export const formatPlainLanguageDisposition = (disposition) => DISPOSITIONS[disposition] || '';
/** Render/update the run-scoped readable Act progress card. */
export function updatePageTaskProgress(area, event = {}, runId = '', handlers = {}) {
  if (!area) return null;
  const runKey = String(runId || event.runId || '').slice(0, 128);
  let card = getProgress(area, runKey);
  let parts = card ? progressPartsCache.get(card) : null;
  let changed = false;
  if (!card) {
    const taskAction = (label, suffix, className, title, handlerName) =>
      btn(
        label,
        `btn ${className} btn-sm ${P}${suffix}`,
        () => {
          setDisabled(stop, true);
          setDisabled(change, true);
          card._handlers?.[handlerName]?.(runKey);
        },
        { title }
      );
    const stop = taskAction('Stop', 'stop', 'btn-outline-danger', 'Stop this task', 'onStop');
    const change = taskAction(
      'Change task',
      'change-task',
      'btn-outline-primary',
      'Stop this task and edit the instruction before sending a corrected task',
      'onChangeTask'
    );
    const status = pEl('', `${P}status`);
    const waiting = pEl('', `${P}waiting`);
    const controls = divEl(`${P}controls`, stop, change);
    const receipt = pEl('', `${P}receipt`);
    const outcome = divEl(`${P}outcome`);
    const summary = pEl('', `${P}work-summary`);
    const steps = el('ol', { className: `${P}steps`, 'aria-label': 'Planner steps' });
    const history = el('ol', { className: 'page-action-activity-list' });
    card = panelEl(
      'message system-message page-task-progress',
      { pageTaskProgress: 'true', pageActionRunId: runKey },
      { role: 'status', 'aria-live': 'polite' },
      strongEl('Act progress'),
      status,
      waiting,
      controls,
      receipt,
      outcome,
      summary,
      steps,
      detailsEl('Activity details', `${P}history`, null, history)
    );
    parts = createProgressParts({
      status,
      waiting,
      controls,
      stop,
      change,
      receipt,
      outcome,
      summary,
      steps,
      history,
    });
    progressPartsCache.set(card, parts);
    const cache = cacheFor(progressCache, area);
    rememberCard(cache, runKey, card);
    area.appendChild(card);
    changed = true;
  } else if (!parts) {
    parts = readProgressParts(card);
    progressPartsCache.set(card, parts);
  }
  const { status, waiting, controls, stop, change, receipt, outcome, summary, steps, history } =
    parts;
  const lines = [
    `Current: ${String(event.title || event.currentStep || event.currentAction || '').replace(/^page_/, '') || 'Inspecting page'}`,
  ];
  if (event.target?.label)
    lines.push(event.target.origin ? `Target: ${event.target.label}` : `On: ${event.target.label}`);
  if (updateText(status, lines.join(' · '))) changed = true;
  const waitingText = event.waiting ? `⏳ ${WAITING[event.waiting] || event.waiting}` : '';
  if (updateTextHidden(waiting, waitingText, !event.waiting)) changed = true;
  card._handlers = handlers || {};
  const canStop = typeof card._handlers.onStop === 'function';
  const canChange = typeof card._handlers.onChangeTask === 'function';
  const live = isLiveRunStatus(event.status) && (canStop || canChange);
  if (updateHidden(controls, !live)) changed = true;
  if (updateDisabled(stop, !live || !canStop)) changed = true;
  if (updateDisabled(change, !live || !canChange)) changed = true;
  const disposition = formatPlainLanguageDisposition(event.receipt?.disposition);
  let receiptText = '';
  if (disposition)
    receiptText = `Last action (${String(event.receipt.actionName || 'page action').replace(/^page_/, '')}): ${disposition}`;
  else if (event.taskComplete)
    receiptText = event.hasPlanner ? 'All planner steps resolved.' : 'Task complete.';
  if (updateTextHidden(receipt, receiptText)) changed = true;
  if (outcome && event.outcome && typeof event.outcome === 'object') {
    const computed = selectActRecoveryOutcome(event.outcome);
    const actStatus = event.actOutcome?.status;
    const reason = REASONS[event.actOutcome?.reason];
    const resultLine =
      actStatus && ['done', 'blocked', 'failed'].includes(actStatus)
        ? `${event.errand === true ? 'Errand result' : 'Result'}: ${actStatus}${reason ? ` — ${reason}` : ''}.`
        : event.errand === true && !isLiveRunStatus(event.status)
          ? `Errand result: ${String(event.status || 'finished').slice(0, 24)}.`
          : '';
    const bodyText = [
      resultLine,
      computed.hasVerifiedWork
        ? `Verified work: ${computed.verifiedCount} step${computed.verifiedCount === 1 ? '' : 's'} confirmed.`
        : 'Verified work: none.',
      computed.unresolved.length
        ? `Unresolved: ${computed.unresolved.join(', ')}.`
        : 'Unresolved: none.',
      `Next: ${computed.recoveryMessage}`,
    ]
      .filter(Boolean)
      .join(' ');
    const declinedText = event.outcome.declined
      ? 'Declined: the user denied the last requested action. The task is changing approach instead of repeating it.'
      : '';
    const resumeHandler =
      event.outcome.hasMission && typeof handlers.onResumeMission === 'function'
        ? handlers.onResumeMission
        : null;
    const missionRunId = resumeHandler ? String(event.runId || '').slice(0, 128) : '';
    if (!parts.outcomeBody && outcome.childElementCount > 0) {
      outcome.textContent = '';
      parts.outcomeDeclined = null;
      parts.outcomeDeclinedText = null;
      parts.continueBtn = null;
      parts.continueHandler = null;
      parts.continueRunId = null;
      changed = true;
    }
    if (!parts.outcomeBody || bodyText !== parts.outcomeBodyText) {
      if (!parts.outcomeBody) {
        const textNode = document.createTextNode(bodyText);
        parts.outcomeBody = el(
          'p',
          { className: `${P}outcome-body` },
          strongEl('Outcome — '),
          textNode
        );
        parts.outcomeText = textNode;
        outcome.appendChild(parts.outcomeBody);
      } else {
        parts.outcomeText.textContent = bodyText;
      }
      parts.outcomeBodyText = bodyText;
      changed = true;
    }
    if (!parts.outcomeDeclined || declinedText !== parts.outcomeDeclinedText) {
      if (!parts.outcomeDeclined) {
        parts.outcomeDeclined = pEl('', `${P}outcome-declined`, { role: 'status' });
        outcome.appendChild(parts.outcomeDeclined);
        changed = true;
      }
      if (updateTextHidden(parts.outcomeDeclined, declinedText, !declinedText)) changed = true;
      parts.outcomeDeclinedText = declinedText;
    }
    if (resumeHandler) {
      if (
        !parts.continueBtn ||
        parts.continueHandler !== resumeHandler ||
        parts.continueRunId !== missionRunId
      ) {
        if (parts.continueBtn) outcome.removeChild(parts.continueBtn);
        const resumeHandlers = handlers;
        const cont = actionBtn(
          'Continue task',
          'bs-primary',
          async () => {
            setDisabled(cont, true);
            try {
              await resumeHandlers.onResumeMission(missionRunId);
            } catch (_) {
              setDisabled(cont, false);
            }
          },
          {
            title:
              'Continue this task in a new run. The page is inspected fresh before any action.',
          }
        );
        parts.continueBtn = cont;
        parts.continueHandler = resumeHandler;
        parts.continueRunId = missionRunId;
        outcome.appendChild(cont);
        changed = true;
      }
    } else if (parts.continueBtn) {
      outcome.removeChild(parts.continueBtn);
      parts.continueBtn = null;
      parts.continueHandler = null;
      parts.continueRunId = null;
      changed = true;
    }
    if (updateHidden(outcome, false)) changed = true;
  } else if (outcome && outcome.childElementCount === 0) {
    if (updateHidden(outcome, true)) changed = true;
  }
  if (summary) {
    let summaryText = '';
    if (event.hasPlanner && Array.isArray(event.steps) && event.steps.length > 0) {
      const compact = (list, limit = 3) => {
        const labels = list.map((s) => String(s.label || '').trim()).filter(Boolean);
        const shown = labels.slice(0, limit).join('; ');
        return labels.length > limit ? `${shown} (+${labels.length - limit} more)` : shown;
      };
      const byStatus = (statuses) => event.steps.filter((s) => statuses.includes(s.status));
      const completed = byStatus(['completed']);
      const remaining = byStatus(['pending', 'current']);
      const blocked = byStatus(['blocked']);
      const items = [
        `Completed ${completed.length}/${event.steps.length}${completed.length ? `: ${compact(completed)}` : ''}`,
        `Remaining ${remaining.length ? `${remaining.length}: ${compact(remaining)}` : 'none'}`,
      ];
      if (blocked.length) items.push(`Blocked/skipped ${blocked.length}: ${compact(blocked)}`);
      summaryText = items.join(' · ').slice(0, 500);
    }
    if (updateTextHidden(summary, summaryText, !summaryText)) changed = true;
  }
  if (steps && history) {
    const showSteps = Boolean(event.hasPlanner && Array.isArray(event.steps));
    const stepList = showSteps ? event.steps.slice(0, 12) : [];
    const items = parts.stepItems;
    for (let i = 0; i < stepList.length; i += 1) {
      const step = stepList[i] || {};
      const stepStatus = step.status || 'pending';
      const text = `${STEP_MARKERS[step.status] || STEP_MARKERS.pending} ${String(step.label || '').slice(0, 220)}`;
      const item = items[i];
      if (!item) {
        const created = liEl(text, { stepStatus });
        steps.appendChild(created);
        items[i] = created;
        changed = true;
      } else {
        if (updateText(item, text)) changed = true;
        if (item.dataset.stepStatus !== stepStatus) {
          item.dataset.stepStatus = stepStatus;
          changed = true;
        }
      }
    }
    while (items.length > stepList.length) {
      const stale = items.pop();
      if (stale?.parentElement === steps) {
        steps.removeChild(stale);
        changed = true;
      }
    }
    if (steps.hidden !== !showSteps) {
      steps.hidden = !showSteps;
      changed = true;
    }
    if (event.currentAction || event.currentStep) {
      const target = event.target?.label ? ` on ${event.target.label}` : '';
      const disp = formatPlainLanguageDisposition(event.receipt?.disposition);
      const text = `${String(event.currentAction || event.currentStep || 'progress').replace(/^page_/, '')}${target}${disp ? ` - ${disp}` : ''}`;
      const key = `task-progress:${String(event.sequence || 'update')}`;
      const last = history.children[history.children.length - 1] || null;
      if (last && last.dataset.activityKey === key) {
        if (updateText(last, text)) changed = true;
      } else {
        history.appendChild(liEl(text, { activityKey: key }));
        while (history.children.length > 12) history.removeChild(history.firstElementChild);
        changed = true;
      }
    }
  }
  if (changed) scrollIfNearBottom(area);
  return card;
}
/** Render/update one compact activity card for the current page-action run. */
export function updatePageActionActivity(area, event = {}) {
  if (!area) return null;
  const runId = String(event.runId || '').slice(0, 128);
  let card = getActivity(area, runId);
  if (!card) {
    const cache = cacheFor(activityCache, area);
    card = panelEl(
      `message system-message ${A}activity`,
      { pageActionActivity: 'true', pageActionRunId: runId },
      { role: 'status', 'aria-live': 'polite' },
      strongEl('Page activity'),
      detailsEl(
        'Activity details',
        `${A}activity-details`,
        null,
        el('ol', { className: 'page-action-activity-list' })
      )
    );
    rememberCard(cache, runId, card);
    area.appendChild(card);
  }
  const list = qs(card, '.page-action-activity-list');
  if (!list) return card;
  const key = `${runId}:${String(event.sequence || `${event.action || 'action'}-${event.state || 'update'}`)}`;
  let item = Array.from(list.children).find((e) => e.dataset.activityKey === key);
  if (!item) {
    item = liEl('', { activityKey: key });
    list.appendChild(item);
  }
  const action = String(event.action || 'page action').replace(/^page_/, '');
  const target = event.target?.label ? `, ${event.target.label}` : '';
  const state = event.state || (event.type === 'page_action_warning' ? 'warning' : 'updated');
  const disposition = String(event.receipt?.disposition || '').replaceAll('_', ' ');
  item.textContent = `${action}${target}: ${state}${disposition ? `, ${disposition}` : ''}${event.message ? `, ${event.message}` : ''}`;
  while (list.children.length > 12) list.removeChild(list.firstElementChild);
  scrollIfNearBottom(area);
  return card;
}
function renderPageUserInputRequest(area, event, onSubmit) {
  if (!area || !event?.requestId) return null;
  const card = cardEl('message system-message page-user-input-request', {
    pageUserInput: event.requestId,
  });
  card.appendChild(pEl(String(event.question || 'Please provide clarification.').slice(0, 600)));
  const input = el('input', {
    type: 'text',
    maxLength: 2_000,
    className: 'form-control',
    'aria-label': 'Answer',
  });
  const controls = divEl(`${A}confirmation-controls`, input);
  for (const option of Array.isArray(event.options) ? event.options.slice(0, 6) : []) {
    const optionBtn = actionBtn(String(option).slice(0, 120), 'bs-outline-secondary', () => {
      input.value = optionBtn.textContent;
      input.focus();
    });
    controls.appendChild(optionBtn);
  }
  const submit = actionBtn('Send', 'bs-primary', async () => {
    setDisabled(submit, true);
    setDisabled(input, true);
    try {
      const response = await onSubmit?.(event.requestId, input.value);
      if (response?.success === false) {
        const failure = new Error(response.error || 'The answer was not sent.');
        failure.expired = response.expired === true;
        throw failure;
      }
      card.dataset.decision = 'sent';
      card._clearExpiryTimer?.();
    } catch (error) {
      if (error.expired) card.dataset.decision = 'expired';
      else {
        setDisabled(input, false);
        setDisabled(submit, false);
      }
      showError(card, error.message || 'The answer could not be sent. Try again.');
    }
  });
  controls.appendChild(submit);
  card.appendChild(controls);
  area.appendChild(card);
  input.focus();
  const timer = setTimeout(() => {
    if (card.dataset.decision) return;
    card.dataset.decision = 'expired';
    setDisabled(input, true);
    setDisabled(submit, true);
    showError(card, 'This question timed out. Send a new message to continue.');
  }, INPUT_WINDOW_MS);
  card._clearExpiryTimer = () => clearTimeout(timer);
  return card;
}
export async function resolveRunAuthPayload(resolveAuth, event, sourceTabId) {
  const auth = (await resolveAuth?.()) || { ownerToken: '', sourceTabId };
  return {
    ownerToken: auth.ownerToken || event?.ownerToken || '',
    sourceTabId: auth.sourceTabId ?? sourceTabId,
  };
}
export function dispatchPageUserInput(
  area,
  event,
  runId,
  resolveSourceTabId,
  { getRunAuth, refreshRunOwnerToken }
) {
  const sourceTabId =
    typeof resolveSourceTabId === 'function' ? resolveSourceTabId() : resolveSourceTabId;
  event.ownerToken = getRunAuth(runId).ownerToken;
  return handlePageUserInputRequest(area, event, runId, sourceTabId, async () => {
    await refreshRunOwnerToken(runId);
    const liveSourceTabId =
      typeof resolveSourceTabId === 'function' ? resolveSourceTabId() : resolveSourceTabId;
    return getRunAuth(runId, liveSourceTabId);
  });
}
export function createPageActionEventHandlers({
  area,
  onStop,
  onChangeTask,
  onResumeMission,
  onOutcome = null,
  onPageActionDecision,
  onHermesApproval,
  onAbort,
  onUserInput,
  normalizeStateEvent = (event, runId) => ({ ...event, runId }),
  decisionRunId = (_event, runId) => runId,
  warningEvent = (event, runId) => ({ ...event, runId, state: 'warning' }),
  noticeEvent = (event, runId) => ({ ...event, runId, state: 'notice' }),
}) {
  return {
    page_task_progress: (event, runId) => {
      updatePageTaskProgress(area, { ...event, runId }, runId, {
        onStop,
        onChangeTask,
        onResumeMission,
      });
      if (onOutcome && event.outcome && typeof event.outcome === 'object')
        onOutcome(runId, event.outcome);
    },
    page_action_state: (event, runId) =>
      updatePageActionActivity(area, normalizeStateEvent(event, runId)),
    page_action_warning: (event, runId) =>
      updatePageActionActivity(area, warningEvent(event, runId)),
    page_action_notice: (event, runId) => updatePageActionActivity(area, noticeEvent(event, runId)),
    page_action_decision: (event, runId) => {
      resolvePageActionConfirmation(area, event);
      updatePageActionActivity(area, {
        ...event,
        runId: decisionRunId(event, runId),
        action: event.action || 'page action',
        state: event.timedOut ? 'no answer' : event.approved ? 'approved' : 'declined',
      });
    },
    page_action_confirmation: (event, runId, sourceTabId) =>
      renderPageActionConfirmation(
        area,
        event,
        (confirmationId, approved, approveAll, allowSite = false) =>
          onPageActionDecision(
            runId,
            { confirmationId, approved, approveAll, allowSite },
            sourceTabId
          ),
        () => onAbort(runId)
      ),
    hermes_approval_required: (event, runId, sourceTabId) =>
      onHermesApproval(event, runId, sourceTabId),
    page_user_input_request: (event, runId, sourceTabId) => onUserInput(event, runId, sourceTabId),
    page_manual_intervention_request: (event, runId, sourceTabId) =>
      onUserInput(event, runId, sourceTabId),
  };
}
export function handlePageUserInputRequest(area, event, runId, sourceTabId, resolveAuth) {
  if (event?.type === 'page_manual_intervention_request') {
    return handlePageManualInterventionRequest(area, event, runId, sourceTabId, resolveAuth);
  }
  return renderPageUserInputRequest(area, event, async (requestId, answer) =>
    chrome.runtime.sendMessage({
      action: 'pageUserInputResponse',
      runId,
      requestId,
      answer,
      ...(await resolveRunAuthPayload(resolveAuth, event, sourceTabId)),
    })
  );
}
function handlePageManualInterventionRequest(area, event, runId, sourceTabId, resolveAuth) {
  if (!area || !event?.requestId) return null;
  const existing = area.querySelector(`[data-page-manual-intervention="${event.requestId}"]`);
  if (existing) return existing;
  const previousFocus = document.activeElement;
  const card = panelEl(
    `message system-message ${A}confirmation`,
    { pageManualIntervention: event.requestId },
    { role: 'alertdialog', 'aria-live': 'assertive', 'aria-modal': 'true' },
    strongEl('Manual step needed'),
    pEl(String(event.question || 'Complete the safe step in the visible tab.').slice(0, 600))
  );
  if (event.activeTab) {
    const title = String(event.activeTab.title || '').trim();
    const origin = String(event.activeTab.origin || '').trim();
    const tab = Number.isInteger(event.activeTab.tabId)
      ? `tab ${event.activeTab.tabId}`
      : 'active tab';
    card.appendChild(
      pEl(
        `Active ${tab}${title ? `, ${title}` : ''}${origin ? ` (${origin})` : ''}`,
        `${A}confirmation-context`
      )
    );
  }
  const restoreFocus = () => previousFocus?.focus?.();
  const settle = (state) => {
    setDisabled(resume, true);
    setDisabled(stop, true);
    card.dataset.decision = state;
    restoreFocus();
  };
  const authPayload = () => resolveRunAuthPayload(resolveAuth, event, sourceTabId);
  const resume = actionBtn('Resume', 'bs-primary', async () => {
    setDisabled(resume, true);
    setDisabled(stop, true);
    try {
      const response = await chrome.runtime.sendMessage({
        action: 'pageManualInterventionResume',
        runId,
        requestId: event.requestId,
        ...(await authPayload()),
      });
      if (response?.expired) {
        settle('expired');
        showError(card, response.error || 'This step is no longer waiting.');
        return;
      }
      if (!response?.success) throw new Error(response?.error || 'Resume was not accepted.');
      settle('resumed');
    } catch (error) {
      setDisabled(resume, false);
      setDisabled(stop, false);
      showError(card, error.message || 'Resume failed. Try again.');
    }
  });
  const stop = actionBtn('Stop', 'bs-outline-danger', async () => {
    settle('stopped');
    void chrome.runtime.sendMessage({ action: 'abortRun', runId, ...(await authPayload()) });
  });
  card._restorePageActionFocus = restoreFocus;
  card.appendChild(divEl(`${A}confirmation-controls`, resume, stop));
  area.appendChild(card);
  resume.focus();
  scrollIfNearBottom(area);
  return card;
}
function applyToggle(element, enabled) {
  if (!element) return;
  const active = Boolean(enabled) || runActive;
  element.setAttribute('aria-pressed', String(active));
  element.dataset.runActive = String(runActive);
  element.disabled = runActive;
  element.title = runActive
    ? 'Act is running. Page actions stay enabled for this run.'
    : active
      ? 'Page actions are on. Click to disable bounded page and tab actions.'
      : 'Page actions are off. Click to enable bounded page and tab actions.';
}
/** Wire the explicit current-page action permission toggle. */
export function initPageActionsToggle(element, loadingManagerRef) {
  if (!element) return;
  toggleElement = element;
  const version = stateVersion;
  isPageActionsEnabled().then((enabled) => {
    if (version !== stateVersion) return;
    armed = enabled;
    renderToggle();
  });
  element.addEventListener('click', async () => {
    const next = !armed;
    try {
      const warning = await setPageActionsEnabled(next);
      renderToggle();
      loadingManagerRef?.showToast?.(
        warning ||
          (next
            ? 'Page actions enabled. High-risk actions and sensitive origins still require approval.'
            : 'Page actions disabled.'),
        warning ? 'warning' : 'info'
      );
    } catch (error) {
      armed = !next;
      renderToggle();
      loadingManagerRef?.showToast?.(error.message || 'Could not update Act permission.', 'error');
    }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === AREA && changes[KEY]) {
      stateVersion += 1;
      armed = Boolean(changes[KEY].newValue);
      renderToggle();
    }
  });
}
/** Render an approval card using text nodes only (page text is never HTML). */
export function renderPageActionConfirmation(area, event, onDecision, onStop) {
  if (!area || !event?.confirmationId) return null;
  const existing = findConfirmation(area, event.confirmationId);
  if (existing) return existing;
  const previousFocus = document.activeElement;
  const card = panelEl(
    `message system-message ${A}confirmation`,
    { pageActionConfirmation: event.confirmationId },
    {
      role: 'alertdialog',
      'aria-live': 'assertive',
      'aria-modal': 'true',
      tabIndex: -1,
      'aria-label': `Approval needed for ${event.summary || event.action || 'page action'}`,
    },
    strongEl('Approval needed for page action')
  );
  if (event.origin || event.destinationOrigin || event.destination || event.title) {
    const parts = [event.title, event.origin ? `(${event.origin})` : ''].filter(Boolean).join(' ');
    card.appendChild(pEl(`On ${parts}`, `${A}confirmation-context`));
  }
  if (event.destination)
    card.appendChild(pEl(`Destination: ${event.destination}`, `${A}confirmation-destination`));
  if (typeof event.inputPreview === 'string' && event.inputPreview)
    card.appendChild(pEl(`Text to type: ${event.inputPreview}`, `${A}confirmation-input-preview`));
  card.appendChild(
    pEl(`${event.summary || event.action || 'Page action'} (${event.risk || 'risk unknown'})`)
  );
  card.appendChild(
    pEl(event.reason || 'This action may change the current page.', `${A}confirmation-reason`)
  );
  let buttons = [];
  const setButtonState = (disabled) => buttons.forEach((b) => setDisabled(b, disabled));
  const decide = async (approved, approveForSession = false, approveForSite = false) => {
    setButtonState(true);
    try {
      const response = await onDecision?.(
        event.confirmationId,
        approved,
        approveForSession,
        approveForSite
      );
      if (response?.success === false) {
        const error = new Error(response.error || 'Decision was not accepted.');
        error.expired = response.expired === true;
        throw error;
      }
      let [decision, label] = approved ? APPROVAL_STATES.approved : APPROVAL_STATES.denied;
      if (approveForSession) [decision, label] = APPROVAL_STATES.session;
      if (approveForSite) [decision, label] = APPROVAL_STATES.site;
      card.dataset.decision = decision;
      previousFocus?.focus?.();
      card.setAttribute('aria-label', label);
    } catch (error) {
      if (error.expired && !card.dataset.decision) {
        card.dataset.decision = APPROVAL_STATES.expired[0];
        card.setAttribute('aria-label', APPROVAL_STATES.expired[1]);
      }
      if (!card.dataset.decision) setButtonState(false);
      showError(card, error.message || 'The decision could not be sent. Try again.');
    }
  };
  const approve = actionBtn('Approve', 'bs-primary', () => decide(true));
  const approveAll = actionBtn(
    'Approve similar actions this run',
    'bs-outline-primary',
    () => decide(true, true),
    {
      title:
        'Approve allowed low/medium-risk actions and repeats of this same high-risk action for this run. Sensitive sites and credential controls still ask.',
    }
  );
  const deny = actionBtn('Deny', 'bs-outline-secondary', () => decide(false));
  const stop = actionBtn('Stop', 'bs-outline-danger', () => {
    setButtonState(true);
    card.dataset.decision = 'stopped';
    card.setAttribute('aria-label', 'Page action run stopped');
    previousFocus?.focus?.();
    onStop?.();
  });
  const allowSite = actionBtn(
    'Always allow low-risk actions on this site',
    'bs-outline-primary',
    () => decide(true, false, true),
    {
      title:
        'Approve this action once and save low-risk site trust. High-risk actions on other controls still ask.',
    }
  );
  allowSite.hidden = !event.siteOrigin || event.siteTrustAllowed === false;
  approveAll.hidden = event.siteTrustAllowed === false;
  if (event.siteTrustAllowed === false)
    card.appendChild(
      pEl(
        'Saved site trust and run-wide approvals are unavailable on this sensitive site.',
        `${A}sensitive-site-notice`
      )
    );
  buttons = [allowSite, approve, approveAll, deny, stop];
  card.appendChild(divEl(`${A}confirmation-controls`, approve, approveAll, allowSite, deny, stop));
  area.appendChild(card);
  card._restorePageActionFocus = () => previousFocus?.focus?.();
  card.focus();
  scrollIfNearBottom(area);
  return card;
}
/** Mark a confirmation card as resolved or cancelled. */
export function resolvePageActionConfirmation(area, event) {
  if (!area || !event?.confirmationId) return;
  const card = findConfirmation(area, event.confirmationId);
  if (!card) return;
  card.querySelectorAll('button').forEach((b) => setDisabled(b, true));
  const [decision, label] = event.timedOut
    ? APPROVAL_STATES.noAnswer
    : event.approveAll
      ? APPROVAL_STATES.session
      : event.approved
        ? APPROVAL_STATES.approved
        : APPROVAL_STATES.denied;
  card.dataset.decision = decision;
  card.setAttribute('aria-label', label);
  card._restorePageActionFocus?.();
}
/** Resolve all visible approval cards when a run is stopped. */
export function cancelPageActionConfirmations(area) {
  area
    ?.querySelectorAll('[data-page-action-confirmation], [data-page-manual-intervention]')
    .forEach((card) => {
      card.querySelectorAll('button').forEach((b) => setDisabled(b, true));
      card.dataset.decision = 'cancelled';
      card.setAttribute('aria-label', 'Page action confirmation cancelled');
      card._restorePageActionFocus?.();
    });
}
