/** @fileoverview Run journal and durable Act mission recovery: retry gating, */
/** @module ChatRunRecovery */
import {
  clearPageActionCheckpoint,
  listPageActionCheckpoints,
  safeTabOrigin,
  UNCERTAIN_PAGE_ACTION_CHECKPOINT_STATUSES,
} from '../utils/pageActionCheckpoint.js';
import { isLiveRunStatus } from '../utils/runState.js';
import { el, btn, pEl, strongEl, divEl, setDisabled } from './ChatDom.js';
const ACTIVE_RUN_KEY = 'promptPaulActiveRunV1';
const REASON_LABELS = {
  sign_in_required: 'sign-in required',
  captcha: 'CAPTCHA needs manual work',
  needs_confirmation: 'confirmation needed',
  declined: 'you declined an action',
  ambiguous: 'completion not verified',
  loop_detected: 'repeated-action guard',
  budget_exhausted: 'run budget exhausted',
  site_blocked: 'site policy blocked work',
};
export function shouldGateActRetry(state = {}) {
  const s = state || {};
  const disposition = s.disposition || s.lastReceipt?.disposition;
  return Boolean(
    s.unverified === true ||
    disposition === 'delivered_unverified' ||
    disposition === 'in_flight' ||
    s.status === 'in_flight' ||
    s.status === 'uncertain_delivery'
  );
}
// prettier-ignore
export function selectActRecoveryOutcome(state = {}) {
  const s = state || {};
  const waiting = s.waiting || null;
  const live = isLiveRunStatus(s.status);
  const terminal = !live;
  const verifiedCount = (Number(s.completedSteps) || 0) + (s.verified === true ? 1 : 0);
  const blockedSteps = Number(s.blockedSteps) || 0;
  const remainingSteps = Number(s.remainingSteps) || 0;
  const unresolved = [];
  if (s.unverified === true) unresolved.push('unverified-mutation');
  if (s.notDelivered === true) unresolved.push('not-delivered');
  if (blockedSteps > 0) unresolved.push('blocked-steps');
  if ((remainingSteps > 0 || s.taskComplete !== true) && s.unverified !== true) unresolved.push('unfinished-steps');
  if (waiting) unresolved.push(`waiting-${waiting}`);
  let recoveryAction = 'finished';
  let recoveryMessage = 'No recovery is needed — this run finished with no unresolved work.';
  if ((s.active === true || live) && !s.taskComplete && !waiting) {
    recoveryAction = 'watch';
    recoveryMessage = 'The task is still running. Watch run to follow its live progress.';
  } else if (waiting === 'approval') {
    recoveryAction = 'approve';
    recoveryMessage = 'A page action is awaiting approval. Approve or deny it to continue.';
  } else if (waiting === 'answer') {
    recoveryAction = 'answer';
    recoveryMessage = 'A question is awaiting your answer. Respond to continue.';
  } else if (waiting === 'manual') {
    recoveryAction = 'resume';
    recoveryMessage = 'A manual step is paused. Complete it in the tab, then Resume.';
  } else if (s.unverified === true) {
    recoveryAction = 'fresh-inspection';
    recoveryMessage = 'The last page action may or may not have applied. Re-running it could duplicate the change — inspect the page fresh before continuing.';
  } else if (blockedSteps > 0) {
    recoveryAction = 'fresh-inspection';
    recoveryMessage = 'A planner step was blocked. Re-inspect the page before retrying it.';
  } else if (remainingSteps > 0 && !s.taskComplete && terminal) {
    recoveryAction = 'retry-or-continue';
    recoveryMessage = 'The task stopped before finishing. Continue from where it left off.';
  } else if (!(verifiedCount > 0) && terminal && !s.taskComplete) {
    recoveryAction = 'retry';
    recoveryMessage = 'Nothing was changed on the page, so retrying the request is safe.';
  }
  return {
    hasVerifiedWork: verifiedCount > 0,
    verifiedCount,
    unresolved,
    recoveryAction,
    recoveryMessage,
    gated: recoveryAction === 'fresh-inspection',
  };
}
export function setActiveRun(runId, sourceTabId = null) {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return Promise.resolve();
  if (!runId) return clearActiveRun();
  return chrome.storage.session.set({
    [ACTIVE_RUN_KEY]: {
      runId: String(runId),
      sourceTabId: sourceTabId ?? null,
      savedAt: Date.now(),
    },
  });
}
export function clearActiveRun() {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return Promise.resolve();
  return chrome.storage.session.remove([ACTIVE_RUN_KEY]);
}
export async function loadActiveRunJournal() {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return null;
  const result = await chrome.storage.session.get([ACTIVE_RUN_KEY]);
  const pointer = result?.[ACTIVE_RUN_KEY];
  if (!pointer?.runId) return null;
  const response = await chrome.runtime.sendMessage({
    action: 'getRunJournal',
    runId: pointer.runId,
  });
  if (!response?.success || !response.journal) return null;
  return {
    pointer,
    journal: response.journal,
    active: response.active === true,
    ownerToken: response.active ? String(response.ownerToken || '') : '',
  };
}
export async function inspectRunLiveness(runId) {
  const normalizedRunId = String(runId || '').trim();
  if (!normalizedRunId || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage)
    return { state: 'unknown', journal: null };
  let response;
  try {
    response = await chrome.runtime.sendMessage({
      action: 'getRunJournal',
      runId: normalizedRunId,
    });
  } catch (_) {
    return { state: 'unknown', journal: null };
  }
  if (!response?.success) return { state: 'unknown', journal: null };
  return {
    state: response.active === true ? 'active' : 'inactive',
    journal: response.journal || null,
  };
}
// prettier-ignore
export function renderRunRecoveryNotice(chatArea, recovery, onDismiss, onWatch, onTerminal) {
  const journal = recovery?.journal;
  if (!chatArea || !journal) return null;
  const existing = chatArea.querySelector('[data-run-recovery]');
  if (existing) return existing;
  const card = el('div', {
    className: 'message system-message run-recovery-notice',
    dataset: { runRecovery: 'true' },
    role: 'status',
  });
  card.appendChild(strongEl(journal.terminal ? 'Previous run recovered' : 'Run reconnect available'));
  const objective = String(journal?.objective || '').trim();
  const status = String(journal?.status || 'paused');
  card.appendChild(pEl(objective ? `${status}: ${objective.slice(0, 220)}` : `${status}: activity restored from the background worker.`));
  const isActiveRun = recovery.active === true && !journal?.terminal;
  const outcome = journal?.outcome || {};
  const next = selectActRecoveryOutcome({
    status: journal?.status,
    active: isActiveRun,
    waiting: journal?.waiting || outcome.waiting || null,
    taskComplete: outcome.taskComplete === true || outcome.status === 'done',
    unverified: outcome.unverified === true || journal?.receipt?.disposition === 'delivered_unverified',
    verified: outcome.verified === true,
    completedSteps: outcome.completedSteps,
    blockedSteps: outcome.blockedSteps,
    remainingSteps: outcome.remainingSteps,
  });
  card.appendChild(pEl(`Next: ${next.recoveryMessage}`));
  const dismiss = btn(isActiveRun ? 'Watch run' : 'Dismiss', 'btn btn-outline-secondary btn-sm', async () => {
    if (isActiveRun && typeof onWatch === 'function') {
      setDisabled(dismiss, true);
      try {
        await onWatch(recovery, card);
        card.remove();
      } catch (_) {
        setDisabled(dismiss, false);
      }
      return;
    }
    if (journal?.terminal) {
      void clearActiveRun();
      onTerminal?.(recovery);
    }
    onDismiss?.(card);
  });
  card.appendChild(dismiss);
  chatArea.appendChild(card);
  return card;
}
// prettier-ignore
export async function loadActRecovery() {
  const recovery = await loadActiveRunJournal();
  const checkpoints = await listPageActionCheckpoints();
  const activeRunId = recovery?.active ? recovery?.pointer?.runId : null;
  const eligible = checkpoints.filter((entry) => entry.runId !== activeRunId).sort((left, right) => Number(right.savedAt || 0) - Number(left.savedAt || 0));
  if (!recovery && eligible.length === 0) return null;
  return { ...(recovery || {}), checkpoint: eligible[0] || null, checkpoints: eligible };
}
// prettier-ignore
export function resolveActMissionRunId(selection) {
  if (typeof selection === 'string') return selection.trim();
  if (!selection || typeof selection !== 'object') return '';
  return String(selection.runId || selection.checkpointRunId || selection.missionRunId || '').trim();
}
export async function loadSelectedActCheckpoint(selection) {
  const runId = resolveActMissionRunId(selection);
  if (!runId)
    throw new Error(
      "Paul can't tell which Act task this belongs to, so it won't resume a different task. Open the saved task from the inbox, or start a fresh Act task."
    );
  const checkpoint =
    (await listPageActionCheckpoints()).find((entry) => entry.runId === runId) || null;
  if (!checkpoint)
    throw new Error(
      `Act task ${runId.slice(0, 128)} is no longer available. Paul won't substitute a different task — open the saved tasks or start a fresh Act task.`
    );
  return checkpoint;
}
function formatMissionAge(savedAt) {
  const minutes = Math.floor(Math.max(0, Date.now() - (Number(savedAt) || Date.now())) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}
// prettier-ignore
function renderMissionCard(chatArea, mission, onResume, onSettled) {
  if (!chatArea || !mission) return null;
  chatArea.querySelectorAll('[data-act-mission]').forEach((card) => {
    if (card.dataset?.actMission === mission.runId) card.remove();
  });
  const goals = Array.isArray(mission?.planner?.subGoals) ? mission.planner.subGoals : [];
  const completed = goals.filter((goal) => goal?.status === 'completed').length;
  const blocked = goals.filter((goal) => goal?.status === 'skipped').length;
  const remaining = goals.filter((goal) => ['pending', 'in_progress'].includes(goal?.status)).length;
  const uncertain =
    UNCERTAIN_PAGE_ACTION_CHECKPOINT_STATUSES.includes(mission.status) || ['in_flight', 'delivered_unverified'].includes(mission.receipt?.disposition);
  const next = selectActRecoveryOutcome({
    status: 'paused',
    unverified: uncertain,
    completedSteps: completed,
    blockedSteps: blocked,
    remainingSteps: remaining,
    taskComplete: false,
  });
  const card = el('div', {
    className: 'message system-message run-recovery-notice act-mission',
    dataset: { actMission: mission.runId },
    role: 'status',
  });
  card.appendChild(strongEl(uncertain ? 'Interrupted Act task' : 'Unfinished Act task'));
  card.appendChild(
    pEl(
      String(mission.instruction || 'Saved Act task')
        .trim()
        .slice(0, 200)
    )
  );
  const parts = [`Saved ${formatMissionAge(mission.savedAt)}`];
  if (goals.length > 0) {
    parts.push(`${completed} of ${goals.length} steps verified`);
    if (blocked > 0) parts.push(`${blocked} blocked`);
  }
  if (mission.outcome?.status && mission.outcome.status !== 'done') {
    const reason = REASON_LABELS[mission.outcome.reason];
    parts.push(`Last result: ${mission.outcome.status}${reason ? ` (${reason})` : ''}`);
  }
  card.appendChild(pEl(parts.join(' · ')));
  card.appendChild(pEl(`Next: ${next.recoveryMessage}`));
  const resume = btn(
    uncertain ? 'Resume safely' : 'Resume task',
    'btn btn-primary btn-sm',
    async () => {
      setDisabled(resume, true);
      setDisabled(discard, true);
      try {
        await onResume?.(mission);
      } catch (_) {
        setDisabled(resume, false);
        setDisabled(discard, false);
        return;
      }
      try {
        if (typeof onSettled === 'function') await onSettled(mission);
        else card.remove();
      } catch (_) {
        card.remove();
      }
    },
    { dataset: { action: 'resume' } }
  );
  const discard = btn(
    'Discard',
    'btn btn-outline-secondary btn-sm',
    async () => {
      setDisabled(discard, true);
      try {
        await discardActMission(mission.runId);
      } catch (error) {
        setDisabled(discard, false);
        if (!card.querySelector('[data-mission-error]'))
          card.appendChild(
            pEl(error?.message || 'This Act task could not be discarded.', '', {
              dataset: { missionError: 'true' },
            })
          );
        return;
      }
      try {
        if (typeof onSettled === 'function') await onSettled(mission);
        else card.remove();
      } catch (_) {
        card.remove();
      }
      if (chatArea.ownerDocument?.activeElement === chatArea.ownerDocument?.body) {
        const target = chatArea.querySelector('[data-act-mission] [data-action="resume"]') || chatArea.ownerDocument?.getElementById('user-input');
        target?.focus?.();
      }
    },
    { dataset: { action: 'discard' } }
  );
  card.appendChild(divEl('message-actions', resume, discard));
  chatArea.appendChild(card);
  return card;
}
// prettier-ignore
export function renderMissionCards(chatArea, missions, onResume, onSettled) {
  if (!chatArea) return [];
  const active = chatArea.ownerDocument?.activeElement;
  const focusedAction = active?.dataset?.action || null;
  const focusedMission = active?.dataset?.actMission || active?.closest?.('[data-act-mission]')?.dataset?.actMission || null;
  chatArea.querySelectorAll('[data-act-mission]').forEach((card) => card.remove());
  const list = Array.isArray(missions) ? missions.filter(Boolean) : [];
  const cards = list.map((mission) => renderMissionCard(chatArea, mission, onResume, onSettled)).filter(Boolean);
  if (focusedMission && focusedAction) {
    const card = cards.find((entry) => entry.dataset.actMission === focusedMission);
    card?.querySelector(`[data-action="${focusedAction}"]`)?.focus?.();
  }
  return cards;
}
// prettier-ignore
export async function refreshActMissionCards(chatArea, onResume) {
  const recovery = await loadActRecovery();
  renderMissionCards(chatArea, recovery?.checkpoints || [], onResume, () => refreshActMissionCards(chatArea, onResume));
}
function describeDestination(tab) {
  if (!tab) return 'another page';
  const title = String(tab.title || '')
    .trim()
    .slice(0, 80);
  const origin = safeTabOrigin(tab.url);
  if (title && origin) return `${title} (${origin})`;
  return title || origin || 'another page';
}
export function renderDestinationChoice(chatArea, choice, onConfirm, onCancel) {
  if (!chatArea || !choice) return null;
  chatArea.querySelectorAll('[data-destination-choice]').forEach((card) => card.remove());
  const card = el('div', {
    className: 'message system-message run-recovery-notice act-mission',
    dataset: { destinationChoice: 'true' },
    role: 'alertdialog',
    'aria-label': 'Choose where to continue the Act task',
  });
  card.appendChild(strongEl('Choose where to continue'));
  const saved = describeDestination(choice.savedTab);
  card.appendChild(
    pEl(
      choice.reason === 'changed'
        ? `This task was saved on ${saved}, but that page now shows a different site.`
        : `This task was saved on ${saved}, but that page is no longer open.`
    )
  );
  const proposed = choice.proposedTab;
  if (proposed) card.appendChild(pEl(`Continue on: ${describeDestination(proposed)}`));
  const confirm = btn(
    'Continue on this page',
    'btn btn-primary btn-sm',
    async () => {
      setDisabled(confirm, true);
      setDisabled(cancel, true);
      try {
        await onConfirm?.(proposed.id);
        card.remove();
      } catch (_) {
        setDisabled(confirm, false);
        setDisabled(cancel, false);
      }
    },
    { dataset: { action: 'continue' } }
  );
  confirm.disabled = !proposed;
  const cancel = btn(
    'Cancel',
    'btn btn-outline-secondary btn-sm',
    () => {
      card.remove();
      onCancel?.();
    },
    { dataset: { action: 'cancel' } }
  );
  card.appendChild(divEl('message-actions', confirm, cancel));
  chatArea.appendChild(card);
  return card;
}
export async function discardActMission(runId) {
  const id = String(runId || '').trim();
  if (!id) throw new Error('A saved task id is required to discard it.');
  if ((await inspectRunLiveness(id)).state === 'active')
    throw new Error('This Act task is still running. Stop it first, then discard it.');
  await clearPageActionCheckpoint(id);
}
// prettier-ignore
export async function restoreRunJournal(chatArea, onResume, onWatch, onTerminal) {
  try {
    const recovery = await loadActRecovery();
    if (recovery?.journal) {
      if (recovery.journal?.terminal && typeof onTerminal === 'function') onTerminal(recovery);
      else renderRunRecoveryNotice(chatArea, recovery, (card) => card.remove(), onWatch, onTerminal);
    }
    renderMissionCards(chatArea, recovery?.checkpoints || [], onResume, () => refreshActMissionCards(chatArea, onResume));
  } catch (error) {
    console.warn('Chat: run journal recovery failed:', error.message);
  }
}
