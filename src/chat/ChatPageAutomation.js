/** @fileoverview Page-action opt-in state, toggle, approval/clarification cards, Act progress/activity */
/** @module ChatPageAutomation */
import { isLiveRunStatus } from '../utils/runState.js';
import { selectActRecoveryOutcome } from './ChatRunRecovery.js';
import { el, btn, pEl, strongEl, divEl, qs, setText, setHidden, setDisabled } from './ChatDom.js';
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
let toggleElement = null,
  armed = false,
  runActive = false,
  stateVersion = 0;
const activityCache = new WeakMap(),
  progressCache = new WeakMap();
const scrollIfNearBottom = (area) => {
  const remaining = area.scrollHeight - area.scrollTop - (area.clientHeight || 0);
  if (!Number.isFinite(remaining) || remaining <= 40) area.scrollTop = area.scrollHeight;
};
function showError(card, message) {
  let error = qs(card, `.${A}inline-error`);
  if (!error) {
    error = pEl('', `${A}inline-error`, { role: 'alert' });
    card.appendChild(error);
  }
  setText(error, message);
}
const storageFor = (area = AREA) => chrome.storage[area];
function readStorage(area) {
  return new Promise((resolve) => {
    const storage = storageFor(area);
    if (!storage?.get) return resolve({ present: false, value: undefined });
    storage.get([KEY], (result) => {
      resolve({
        present: Boolean(result && Object.prototype.hasOwnProperty.call(result, KEY)),
        value: result?.[KEY],
      });
    });
  });
}
const storageError = () => {
  const error = chrome.runtime?.lastError;
  return error ? new Error(error.message || 'Act permission storage failed.') : null;
};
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
  return new Promise((resolve, reject) => {
    storageFor().set({ [KEY]: armed }, () => {
      const error = storageError();
      if (error) return reject(error);
      try {
        chrome.storage?.[LEGACY_AREA]?.remove?.([KEY]);
      } catch (_) {
        /* ignore */
      }
      resolve();
    });
  }).then(async () => {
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
// prettier-ignore
function getCachedCard(area, runId, selector, cacheByArea) {
  if (!area) return null;
  let cache = cacheByArea.get(area);
  if (!cache) cacheByArea.set(area, (cache = new Map()));
  const cached = cache.get(runId);
  if (cached?.parentElement === area) return cached;
  cache.delete(runId);
  const card = Array.from(area.querySelectorAll(selector)).find((c) => c.dataset.pageActionRunId === runId);
  if (card) rememberCard(cache, runId, card);
  return card || null;
}
function rememberCard(cache, runId, card) {
  cache.delete(runId);
  cache.set(runId, card);
  while (cache.size > 64) cache.delete(cache.keys().next().value);
}
// prettier-ignore
const findConfirmation = (area, id) =>
  Array.from(area?.querySelectorAll?.('[data-page-action-confirmation]') || []).find((c) => c.dataset.pageActionConfirmation === id);
const getActivity = (area, runId = '') =>
  getCachedCard(area, runId, '[data-page-action-activity]', activityCache);
const getProgress = (area, runId = '') =>
  getCachedCard(area, runId, '[data-page-task-progress]', progressCache);
export const formatPlainLanguageDisposition = (disposition) => DISPOSITIONS[disposition] || '';
/** Render/update the run-scoped readable Act progress card. */
// prettier-ignore
export function updatePageTaskProgress(area, event = {}, runId = '', handlers = {}) {
  if (!area) return null;
  const runKey = String(runId || event.runId || '').slice(0, 128);
  let card = getProgress(area, runKey);
  if (!card) {
    const stop = btn(
      'Stop',
      `btn btn-outline-danger btn-sm ${P}stop`,
      () => {
        const cur = card._handlers || {};
        setDisabled(stop, true);
        setDisabled(change, true);
        if (typeof cur.onStop === 'function') cur.onStop(runKey);
      },
      { title: 'Stop this task' }
    );
    const change = btn(
      'Change task',
      `btn btn-outline-primary btn-sm ${P}change-task`,
      () => {
        const cur = card._handlers || {};
        setDisabled(stop, true);
        setDisabled(change, true);
        if (typeof cur.onChangeTask === 'function') cur.onChangeTask(runKey);
      },
      { title: 'Stop this task and edit the instruction before sending a corrected task' }
    );
    const cache = progressCache.get(area) || new Map();
    progressCache.set(area, cache);
    card = el(
      'div',
      {
        className: 'message system-message page-task-progress',
        dataset: { pageTaskProgress: 'true', pageActionRunId: runKey },
        role: 'status',
        'aria-live': 'polite',
      },
      strongEl('Act progress'),
      pEl('', `${P}status`),
      pEl('', `${P}waiting`),
      divEl(`${P}controls`, stop, change),
      pEl('', `${P}receipt`),
      divEl(`${P}outcome`),
      pEl('', `${P}work-summary`),
      el('ol', { className: `${P}steps`, 'aria-label': 'Planner steps' }),
      el('details', { className: `${P}history` }, el('summary', { text: 'Activity details' }), el('ol', { className: 'page-action-activity-list' }))
    );
    rememberCard(cache, runKey, card);
    area.appendChild(card);
  }
  const status = qs(card, `.${P}status`),
    waiting = qs(card, `.${P}waiting`),
    controls = qs(card, `.${P}controls`),
    stop = qs(card, `.${P}stop`),
    change = qs(card, `.${P}change-task`),
    receipt = qs(card, `.${P}receipt`),
    outcome = qs(card, `.${P}outcome`),
    summary = qs(card, `.${P}work-summary`),
    steps = qs(card, `.${P}steps`),
    history = qs(card, `.${P}history .page-action-activity-list`);
  const parts = [`Current: ${String(event.title || event.currentStep || event.currentAction || '').replace(/^page_/, '') || 'Inspecting page'}`];
  if (event.target?.label) parts.push(event.target.origin ? `Target: ${event.target.label}` : `On: ${event.target.label}`);
  setText(status, parts.join(' · '));
  setText(waiting, event.waiting ? `⏳ ${WAITING[event.waiting] || event.waiting}` : '');
  setHidden(waiting, !event.waiting);
  card._handlers = handlers || {};
  const canStop = typeof card._handlers.onStop === 'function',
    canChange = typeof card._handlers.onChangeTask === 'function',
    live = isLiveRunStatus(event.status) && (canStop || canChange);
  setHidden(controls, !live);
  setDisabled(stop, !live || !canStop);
  setDisabled(change, !live || !canChange);
  const disposition = formatPlainLanguageDisposition(event.receipt?.disposition);
  let receiptText = '';
  if (disposition) {
    receiptText = `Last action (${String(event.receipt.actionName || 'page action').replace(/^page_/, '')}): ${disposition}`;
  } else if (event.taskComplete) receiptText = event.hasPlanner ? 'All planner steps resolved.' : 'Task complete.';
  setText(receipt, receiptText);
  setHidden(receipt, !receiptText);
  if (outcome && event.outcome && typeof event.outcome === 'object') {
    const computed = selectActRecoveryOutcome(event.outcome);
    outcome.textContent = '';
    const lines = [];
    if (event.actOutcome && ['done', 'blocked', 'failed'].includes(event.actOutcome.status)) {
      const reason = REASONS[event.actOutcome.reason];
      lines.push(`${event.errand === true ? 'Errand result' : 'Result'}: ${event.actOutcome.status}${reason ? ` — ${reason}` : ''}.`);
    } else if (event.errand === true && !isLiveRunStatus(event.status)) {
      lines.push(`Errand result: ${String(event.status || 'finished').slice(0, 24)}.`);
    }
    lines.push(
      computed.hasVerifiedWork ? `Verified work: ${computed.verifiedCount} step${computed.verifiedCount === 1 ? '' : 's'} confirmed.` : 'Verified work: none.'
    );
    lines.push(computed.unresolved.length ? `Unresolved: ${computed.unresolved.join(', ')}.` : 'Unresolved: none.');
    lines.push(`Next: ${computed.recoveryMessage}`);
    const body = el('p', { className: `${P}outcome-body` }, strongEl('Outcome — '));
    body.appendChild(document.createTextNode(lines.join(' ')));
    outcome.appendChild(body);
    let declined = qs(outcome, `.${P}outcome-declined`);
    if (!declined) {
      declined = pEl('', `${P}outcome-declined`, { role: 'status' });
      outcome.appendChild(declined);
    }
    setText(
      declined,
      event.outcome.declined ? 'Declined: the user denied the last requested action. The task is changing approach instead of repeating it.' : ''
    );
    setHidden(declined, !event.outcome.declined);
    if (event.outcome.hasMission && typeof handlers.onResumeMission === 'function') {
      const cont = btn(
        'Continue task',
        'btn btn-primary btn-sm',
        async () => {
          setDisabled(cont, true);
          try {
            await handlers.onResumeMission(String(event.runId || '').slice(0, 128));
          } catch (_) {
            setDisabled(cont, false);
          }
        },
        { title: 'Continue this task in a new run. The page is inspected fresh before any action.' }
      );
      outcome.appendChild(cont);
    }
    setHidden(outcome, false);
  } else if (outcome && outcome.childElementCount === 0) setHidden(outcome, true);
  if (summary) {
    if (event.hasPlanner && Array.isArray(event.steps) && event.steps.length > 0) {
      const compact = (list, limit = 3) => {
        const labels = list.map((s) => String(s.label || '').trim()).filter(Boolean);
        const shown = labels.slice(0, limit).join('; ');
        return labels.length > limit ? `${shown} (+${labels.length - limit} more)` : shown;
      };
      const completed = event.steps.filter((s) => s.status === 'completed'),
        remaining = event.steps.filter((s) => s.status === 'pending' || s.status === 'current'),
        blocked = event.steps.filter((s) => s.status === 'blocked');
      const items = [
        `Completed ${completed.length}/${event.steps.length}${completed.length ? `: ${compact(completed)}` : ''}`,
        `Remaining ${remaining.length ? `${remaining.length}: ${compact(remaining)}` : 'none'}`,
      ];
      if (blocked.length) items.push(`Blocked/skipped ${blocked.length}: ${compact(blocked)}`);
      summary.textContent = items.join(' · ').slice(0, 500);
      summary.hidden = false;
    } else {
      summary.textContent = '';
      summary.hidden = true;
    }
  }
  if (steps && history) {
    steps.textContent = '';
    if (event.hasPlanner && Array.isArray(event.steps)) {
      steps.hidden = false;
      for (const s of event.steps.slice(0, 12)) {
        const marker = s.status === 'completed' ? '✓' : s.status === 'blocked' ? '✗' : s.status === 'current' ? '●' : '○';
        steps.appendChild(
          el('li', {
            dataset: { stepStatus: s.status || 'pending' },
            text: `${marker} ${String(s.label || '').slice(0, 220)}`,
          })
        );
      }
    } else steps.hidden = true;
    if (event.currentAction || event.currentStep) {
      const target = event.target?.label ? ` on ${event.target.label}` : '';
      const disp = formatPlainLanguageDisposition(event.receipt?.disposition);
      history.appendChild(
        el('li', {
          dataset: { activityKey: `task-progress:${String(event.sequence || 'update')}` },
          text: `${String(event.currentAction || event.currentStep || 'progress').replace(/^page_/, '')}${target}${disp ? ` - ${disp}` : ''}`,
        })
      );
      while (history.children.length > 12) history.removeChild(history.firstElementChild);
    }
  }
  scrollIfNearBottom(area);
  return card;
}
/** Render/update one compact activity card for the current page-action run. */
// prettier-ignore
export function updatePageActionActivity(area, event = {}) {
  if (!area) return null;
  const runId = String(event.runId || '').slice(0, 128);
  let card = getActivity(area, runId);
  if (!card) {
    const cache = activityCache.get(area) || new Map();
    activityCache.set(area, cache);
    card = el(
      'div',
      {
        className: `message system-message ${A}activity`,
        dataset: { pageActionActivity: 'true', pageActionRunId: runId },
        role: 'status',
        'aria-live': 'polite',
      },
      strongEl('Page activity'),
      el('details', { className: `${A}activity-details` }, el('summary', { text: 'Activity details' }), el('ol', { className: 'page-action-activity-list' }))
    );
    rememberCard(cache, runId, card);
    area.appendChild(card);
  }
  const list = qs(card, '.page-action-activity-list');
  if (!list) return card;
  const key = `${runId}:${String(event.sequence || `${event.action || 'action'}-${event.state || 'update'}`)}`;
  let item = Array.from(list.children).find((e) => e.dataset.activityKey === key);
  if (!item) {
    item = el('li', { dataset: { activityKey: key } });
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
export function renderPageUserInputRequest(area, event, onSubmit) {
  if (!area || !event?.requestId) return null;
  const card = el('div', {
    className: 'message system-message page-user-input-request',
    dataset: { pageUserInput: event.requestId },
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
    const optionBtn = btn(String(option).slice(0, 120), 'btn btn-outline-secondary btn-sm', () => {
      input.value = optionBtn.textContent;
      input.focus();
    });
    controls.appendChild(optionBtn);
  }
  const submit = btn('Send', 'btn btn-primary btn-sm', async () => {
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
export function handlePageUserInputRequest(area, event, runId, sourceTabId, resolveAuth) {
  if (event?.type === 'page_manual_intervention_request') {
    return handlePageManualInterventionRequest(area, event, runId, sourceTabId, resolveAuth);
  }
  return renderPageUserInputRequest(area, event, async (requestId, answer) => {
    const auth = (await resolveAuth?.()) || { ownerToken: event.ownerToken || '', sourceTabId };
    return chrome.runtime.sendMessage({
      action: 'pageUserInputResponse',
      runId,
      requestId,
      answer,
      ownerToken: auth.ownerToken || event.ownerToken || '',
      sourceTabId: auth.sourceTabId ?? sourceTabId,
    });
  });
}
// prettier-ignore
export function handlePageManualInterventionRequest(area, event, runId, sourceTabId, resolveAuth) {
  if (!area || !event?.requestId) return null;
  const existing = area.querySelector(`[data-page-manual-intervention="${event.requestId}"]`);
  if (existing) return existing;
  const previousFocus = document.activeElement;
  const card = el('div', {
    className: `message system-message ${A}confirmation`,
    dataset: { pageManualIntervention: event.requestId },
    role: 'alertdialog',
    'aria-live': 'assertive',
    'aria-modal': 'true',
  });
  card.appendChild(strongEl('Manual step needed'));
  card.appendChild(pEl(String(event.question || 'Complete the safe step in the visible tab.').slice(0, 600)));
  if (event.activeTab) {
    const title = String(event.activeTab.title || '').trim();
    const origin = String(event.activeTab.origin || '').trim();
    const tab = Number.isInteger(event.activeTab.tabId) ? `tab ${event.activeTab.tabId}` : 'active tab';
    card.appendChild(pEl(`Active ${tab}${title ? `, ${title}` : ''}${origin ? ` (${origin})` : ''}`, `${A}confirmation-context`));
  }
  const restoreFocus = () => previousFocus?.focus?.();
  const settle = (state) => {
    setDisabled(resume, true);
    setDisabled(stop, true);
    card.dataset.decision = state;
    restoreFocus();
  };
  const resume = btn('Resume', 'btn btn-primary btn-sm', async () => {
    setDisabled(resume, true);
    setDisabled(stop, true);
    try {
      const auth = (await resolveAuth?.()) || { ownerToken: '', sourceTabId };
      const response = await chrome.runtime.sendMessage({
        action: 'pageManualInterventionResume',
        runId,
        requestId: event.requestId,
        ownerToken: auth.ownerToken || event.ownerToken || '',
        sourceTabId: auth.sourceTabId ?? sourceTabId,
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
  const stop = btn('Stop', 'btn btn-outline-danger btn-sm', async () => {
    settle('stopped');
    const auth = (await resolveAuth?.()) || { ownerToken: '', sourceTabId };
    void chrome.runtime.sendMessage({
      action: 'abortRun',
      runId,
      ownerToken: auth.ownerToken || event.ownerToken || '',
      sourceTabId: auth.sourceTabId ?? sourceTabId,
    });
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
// prettier-ignore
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
        warning || (next ? 'Page actions enabled. High-risk actions and sensitive origins still require approval.' : 'Page actions disabled.'),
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
// prettier-ignore
export function renderPageActionConfirmation(area, event, onDecision, onStop) {
  if (!area || !event?.confirmationId) return null;
  const existing = findConfirmation(area, event.confirmationId);
  if (existing) return existing;
  const previousFocus = document.activeElement;
  const card = el('div', {
    className: `message system-message ${A}confirmation`,
    dataset: { pageActionConfirmation: event.confirmationId },
    role: 'alertdialog',
    'aria-live': 'assertive',
    'aria-modal': 'true',
    tabIndex: -1,
    'aria-label': `Approval needed for ${event.summary || event.action || 'page action'}`,
  });
  card.appendChild(strongEl('Approval needed for page action'));
  if (event.origin || event.destinationOrigin || event.destination || event.title) {
    const parts = [];
    if (event.title) parts.push(event.title);
    if (event.origin) parts.push(`(${event.origin})`);
    card.appendChild(pEl(`On ${parts.join(' ')}`, `${A}confirmation-context`));
  }
  if (event.destination) card.appendChild(pEl(`Destination: ${event.destination}`, `${A}confirmation-destination`));
  if (typeof event.inputPreview === 'string' && event.inputPreview) {
    card.appendChild(pEl(`Text to type: ${event.inputPreview}`, `${A}confirmation-input-preview`));
  }
  card.appendChild(pEl(`${event.summary || event.action || 'Page action'} (${event.risk || 'risk unknown'})`));
  card.appendChild(pEl(event.reason || 'This action may change the current page.', `${A}confirmation-reason`));
  const approve = btn('Approve', 'btn btn-primary btn-sm', () => decide(true));
  const approveAll = btn('Approve similar actions this run', 'btn btn-outline-primary btn-sm', () => decide(true, true), {
    title: 'Approve allowed low/medium-risk actions for this run. High-risk actions always ask.',
  });
  const deny = btn('Deny', 'btn btn-outline-secondary btn-sm', () => decide(false));
  const stop = btn('Stop', 'btn btn-outline-danger btn-sm', () => {
    disableAll();
    card.dataset.decision = 'stopped';
    card.setAttribute('aria-label', 'Page action run stopped');
    previousFocus?.focus?.();
    onStop?.();
  });
  const allowSite = btn('Always allow low-risk actions on this site', 'btn btn-outline-primary btn-sm', () => decide(true, false, true), {
    title: 'Approve this action once and save low-risk site trust. High-risk actions always ask.',
  });
  allowSite.hidden = !event.siteOrigin || event.siteTrustAllowed === false;
  approveAll.hidden = approveAll.hidden || event.siteTrustAllowed === false;
  if (event.siteTrustAllowed === false) {
    card.appendChild(pEl('Saved site trust and run-wide approvals are unavailable on this sensitive site.', `${A}sensitive-site-notice`));
  }
  const buttons = [allowSite, approve, approveAll, deny, stop];
  const disableAll = () => buttons.forEach((b) => setDisabled(b, true));
  const enableAll = () => buttons.forEach((b) => setDisabled(b, false));
  const decide = async (approved, approveForSession = false, approveForSite = false) => {
    disableAll();
    try {
      const response = await onDecision?.(event.confirmationId, approved, approveForSession, approveForSite);
      if (response?.success === false) {
        const error = new Error(response.error || 'Decision was not accepted.');
        error.expired = response.expired === true;
        throw error;
      }
      let decision = approved ? 'approved' : 'denied',
        label = approved ? 'Page action approved' : 'Page action denied';
      if (approveForSession) {
        decision = 'approved-session';
        label = 'Page action approved; similar low and medium-risk actions allowed for this run';
      }
      if (approveForSite) {
        decision = 'approved-site';
        label = 'Page action approved; low-risk site trust saved';
      }
      card.dataset.decision = decision;
      previousFocus?.focus?.();
      card.setAttribute('aria-label', label);
    } catch (error) {
      if (error.expired && !card.dataset.decision) {
        card.dataset.decision = 'expired';
        card.setAttribute('aria-label', 'This page-action approval expired');
      }
      if (!card.dataset.decision) enableAll();
      showError(card, error.message || 'The decision could not be sent. Try again.');
    }
  };
  card.appendChild(divEl(`${A}confirmation-controls`, approve, approveAll, allowSite, deny, stop));
  area.appendChild(card);
  card._restorePageActionFocus = () => previousFocus?.focus?.();
  card.focus();
  scrollIfNearBottom(area);
  return card;
}
/** Mark a confirmation card as resolved or cancelled. */
// prettier-ignore
export function resolvePageActionConfirmation(area, event) {
  if (!area || !event?.confirmationId) return;
  const card = findConfirmation(area, event.confirmationId);
  if (!card) return;
  card.querySelectorAll('button').forEach((b) => setDisabled(b, true));
  const [decision, label] = event.timedOut
    ? ['no-answer', 'No answer; page action was not performed']
    : event.approveAll
      ? ['approved-session', 'Page action approved; similar low and medium-risk actions allowed for this run']
      : event.approved
        ? ['approved', 'Page action approved']
        : ['denied', 'Page action denied'];
  card.dataset.decision = decision;
  card.setAttribute('aria-label', label);
  card._restorePageActionFocus?.();
}
/** Resolve all visible approval cards when a run is stopped. */
// prettier-ignore
export function cancelPageActionConfirmations(area) {
  area?.querySelectorAll('[data-page-action-confirmation], [data-page-manual-intervention]').forEach((card) => {
    card.querySelectorAll('button').forEach((b) => setDisabled(b, true));
    card.dataset.decision = 'cancelled';
    card.setAttribute('aria-label', 'Page action confirmation cancelled');
    card._restorePageActionFocus?.();
  });
}
