/** @fileoverview Run journal and durable Act mission recovery: retry gating, */
/** @module ChatRunRecovery */
import {
  clearPageActionCheckpoint,
  listPageActionCheckpoints,
  safeTabOrigin,
  UNCERTAIN_PAGE_ACTION_CHECKPOINT_STATUSES,
} from '../utils/pageActionCheckpoint.js';
import { isLiveRunStatus } from '../utils/runState.js';
import { actionBtn, divEl, pEl, panelEl, setDisabled, strongEl } from './ChatDom.js';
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
  if ((remainingSteps > 0 || s.taskComplete !== true) && s.unverified !== true)
    unresolved.push('unfinished-steps');
  if (waiting) unresolved.push(`waiting-${waiting}`);
  let recoveryAction = 'finished';
  let recoveryMessage = 'No recovery is needed — this run finished with no unresolved work.';
  const waitingRecovery = {
    approval: ['approve', 'A page action is awaiting approval. Approve or deny it to continue.'],
    answer: ['answer', 'A question is awaiting your answer. Respond to continue.'],
    manual: ['resume', 'A manual step is paused. Complete it in the tab, then Resume.'],
  };
  if ((s.active === true || live) && !s.taskComplete && !waiting) {
    recoveryAction = 'watch';
    recoveryMessage = 'The task is still running. Watch run to follow its live progress.';
  } else if (waitingRecovery[waiting]) {
    [recoveryAction, recoveryMessage] = waitingRecovery[waiting];
  } else if (s.unverified === true) {
    recoveryAction = 'fresh-inspection';
    recoveryMessage =
      'The last page action may or may not have applied. Re-running it could duplicate the change — inspect the page fresh before continuing.';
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
let activeRunQueue = Promise.resolve();
function enqueueActiveRunOp(task) {
  const next = activeRunQueue.then(task, task);
  activeRunQueue = next.catch(() => {});
  return next;
}
export function setActiveRun(runId, sourceTabId = null) {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return Promise.resolve();
  if (!runId) return clearActiveRun();
  return enqueueActiveRunOp(() =>
    chrome.storage.session.set({
      [ACTIVE_RUN_KEY]: {
        runId: String(runId),
        sourceTabId: sourceTabId ?? null,
        savedAt: Date.now(),
      },
    })
  );
}
export function clearActiveRun(expectedRunId = null) {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return Promise.resolve();
  const expected = expectedRunId ? String(expectedRunId) : '';
  return enqueueActiveRunOp(async () => {
    if (expected && typeof chrome.storage.session.get === 'function') {
      const stored = await chrome.storage.session.get([ACTIVE_RUN_KEY]);
      if (stored?.[ACTIVE_RUN_KEY]?.runId !== expected) return;
    }
    await chrome.storage.session.remove([ACTIVE_RUN_KEY]);
  });
}
async function requestRunJournal(runId) {
  const normalizedRunId = String(runId || '').trim();
  if (!normalizedRunId || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage)
    return null;
  try {
    const response = await chrome.runtime.sendMessage({
      action: 'getRunJournal',
      runId: normalizedRunId,
    });
    return response?.success ? response : null;
  } catch (_) {
    return null;
  }
}
export async function loadActiveRunJournal() {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return null;
  const result = await chrome.storage.session.get([ACTIVE_RUN_KEY]);
  const pointer = result?.[ACTIVE_RUN_KEY];
  if (!pointer?.runId) return null;
  const response = await requestRunJournal(pointer.runId);
  if (!response?.journal) return null;
  return {
    pointer,
    journal: response.journal,
    active: response.active === true,
    ownerToken: response.active ? String(response.ownerToken || '') : '',
  };
}
export async function inspectRunLiveness(runId) {
  const response = await requestRunJournal(runId);
  if (!response) return { state: 'unknown', journal: null };
  return {
    state: response.active === true ? 'active' : 'inactive',
    journal: response.journal || null,
  };
}
export function renderRunRecoveryNotice(chatArea, recovery, onDismiss, onWatch, onTerminal) {
  const journal = recovery?.journal;
  if (!chatArea || !journal) return null;
  const existing = chatArea.querySelector('[data-run-recovery]');
  if (existing) return existing;
  const objective = String(journal?.objective || '').trim();
  const status = String(journal?.status || 'paused');
  const card = panelEl(
    'message system-message run-recovery-notice',
    { runRecovery: 'true' },
    { role: 'status' },
    strongEl(journal.terminal ? 'Previous run recovered' : 'Run reconnect available'),
    pEl(
      objective
        ? `${status}: ${objective.slice(0, 220)}`
        : `${status}: activity restored from the background worker.`
    )
  );
  const isActiveRun = recovery.active === true && !journal?.terminal;
  const outcome = journal?.outcome || {};
  const next = selectActRecoveryOutcome({
    status: journal?.status,
    active: isActiveRun,
    waiting: journal?.waiting || outcome.waiting || null,
    taskComplete: outcome.taskComplete === true || outcome.status === 'done',
    unverified:
      outcome.unverified === true || journal?.receipt?.disposition === 'delivered_unverified',
    verified: outcome.verified === true,
    completedSteps: outcome.completedSteps,
    blockedSteps: outcome.blockedSteps,
    remainingSteps: outcome.remainingSteps,
  });
  card.appendChild(pEl(`Next: ${next.recoveryMessage}`));
  const dismiss = actionBtn(
    isActiveRun ? 'Watch run' : 'Dismiss',
    'bs-outline-secondary',
    async () => {
      if (isActiveRun && typeof onWatch === 'function') {
        setDisabled(dismiss, true);
        try {
          await onWatch(recovery, card);
          card.remove();
        } catch (error) {
          console.warn('Chat: failed to watch active run:', error?.message || error);
          setDisabled(dismiss, false);
        }
        return;
      }
      if (journal?.terminal) {
        const runId = String(recovery?.pointer?.runId || journal?.runId || '').trim();
        if (runId) void clearActiveRun(runId);
        onTerminal?.(recovery);
      }
      onDismiss?.(card);
    }
  );
  card.appendChild(dismiss);
  chatArea.appendChild(card);
  return card;
}
export async function loadActRecovery() {
  const recovery = await loadActiveRunJournal();
  const checkpoints = await listPageActionCheckpoints();
  const activeRunId = recovery?.active ? recovery?.pointer?.runId : null;
  const eligible = checkpoints
    .filter((entry) => entry.runId !== activeRunId)
    .sort((left, right) => Number(right.savedAt || 0) - Number(left.savedAt || 0));
  if (!recovery && eligible.length === 0) return null;
  return { ...(recovery || {}), checkpoint: eligible[0] || null, checkpoints: eligible };
}
export function resolveActMissionRunId(selection) {
  if (typeof selection === 'string') return selection.trim();
  if (!selection || typeof selection !== 'object') return '';
  return String(
    selection.runId || selection.checkpointRunId || selection.missionRunId || ''
  ).trim();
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
function renderMissionCard(chatArea, mission, onResume, onSettled) {
  if (!chatArea || !mission) return null;
  chatArea.querySelectorAll('[data-act-mission]').forEach((card) => {
    if (card.dataset?.actMission === mission.runId) card.remove();
  });
  const goals = Array.isArray(mission?.planner?.subGoals) ? mission.planner.subGoals : [];
  const countGoals = (statuses) => goals.filter((goal) => statuses.includes(goal?.status)).length;
  const completed = countGoals(['completed']);
  const blocked = countGoals(['skipped']);
  const remaining = countGoals(['pending', 'in_progress']);
  const uncertain =
    UNCERTAIN_PAGE_ACTION_CHECKPOINT_STATUSES.includes(mission.status) ||
    ['in_flight', 'delivered_unverified'].includes(mission.receipt?.disposition);
  const next = selectActRecoveryOutcome({
    status: 'paused',
    unverified: uncertain,
    completedSteps: completed,
    blockedSteps: blocked,
    remainingSteps: remaining,
    taskComplete: false,
  });
  const parts = [`Saved ${formatMissionAge(mission.savedAt)}`];
  if (goals.length > 0) {
    parts.push(`${completed} of ${goals.length} steps verified`);
    if (blocked > 0) parts.push(`${blocked} blocked`);
  }
  if (mission.outcome?.status && mission.outcome.status !== 'done') {
    const reason = REASON_LABELS[mission.outcome.reason];
    parts.push(`Last result: ${mission.outcome.status}${reason ? ` (${reason})` : ''}`);
  }
  const card = panelEl(
    'message system-message run-recovery-notice act-mission',
    { actMission: mission.runId },
    { role: 'status' },
    strongEl(uncertain ? 'Interrupted Act task' : 'Unfinished Act task'),
    pEl(
      String(mission.instruction || 'Saved Act task')
        .trim()
        .slice(0, 200)
    ),
    pEl(parts.join(' · ')),
    pEl(`Next: ${next.recoveryMessage}`)
  );
  const settleMission = async () => {
    try {
      if (typeof onSettled === 'function') await onSettled(mission);
      else card.remove();
    } catch (_) {
      card.remove();
    }
  };
  const resume = actionBtn(
    uncertain ? 'Resume safely' : 'Resume task',
    'bs-primary',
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
      await settleMission();
    },
    { dataset: { action: 'resume' } }
  );
  const discard = actionBtn(
    'Discard',
    'bs-outline-secondary',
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
      await settleMission();
      if (chatArea.ownerDocument?.activeElement === chatArea.ownerDocument?.body) {
        const target =
          chatArea.querySelector('[data-act-mission] [data-action="resume"]') ||
          chatArea.ownerDocument?.getElementById('user-input');
        target?.focus?.();
      }
    },
    { dataset: { action: 'discard' } }
  );
  card.appendChild(divEl('message-actions', resume, discard));
  chatArea.appendChild(card);
  return card;
}
export function renderMissionCards(chatArea, missions, onResume, onSettled) {
  if (!chatArea) return [];
  const active = chatArea.ownerDocument?.activeElement;
  const focusedAction = active?.dataset?.action || null;
  const focusedMission =
    active?.dataset?.actMission ||
    active?.closest?.('[data-act-mission]')?.dataset?.actMission ||
    null;
  chatArea.querySelectorAll('[data-act-mission]').forEach((card) => card.remove());
  const list = Array.isArray(missions) ? missions.filter(Boolean) : [];
  const cards = list
    .map((mission) => renderMissionCard(chatArea, mission, onResume, onSettled))
    .filter(Boolean);
  if (focusedMission && focusedAction) {
    const card = cards.find((entry) => entry.dataset.actMission === focusedMission);
    card?.querySelector(`[data-action="${focusedAction}"]`)?.focus?.();
  }
  return cards;
}
export async function refreshActMissionCards(chatArea, onResume) {
  const recovery = await loadActRecovery();
  renderMissionCards(chatArea, recovery?.checkpoints || [], onResume, () =>
    refreshActMissionCards(chatArea, onResume)
  );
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
  const saved = describeDestination(choice.savedTab);
  const proposed = choice.proposedTab;
  const card = panelEl(
    'message system-message run-recovery-notice act-mission',
    { destinationChoice: 'true' },
    { role: 'alertdialog', 'aria-label': 'Choose where to continue the Act task' },
    strongEl('Choose where to continue'),
    pEl(
      choice.reason === 'changed'
        ? `This task was saved on ${saved}, but that page now shows a different site.`
        : `This task was saved on ${saved}, but that page is no longer open.`
    ),
    proposed ? pEl(`Continue on: ${describeDestination(proposed)}`) : null
  );
  const confirm = actionBtn(
    'Continue on this page',
    'bs-primary',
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
  const cancel = actionBtn(
    'Cancel',
    'bs-outline-secondary',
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
export async function restoreRunJournal(chatArea, onResume, onWatch, onTerminal) {
  try {
    const recovery = await loadActRecovery();
    if (recovery?.journal) {
      if (recovery.journal?.terminal && typeof onTerminal === 'function') onTerminal(recovery);
      else
        renderRunRecoveryNotice(chatArea, recovery, (card) => card.remove(), onWatch, onTerminal);
    }
    renderMissionCards(chatArea, recovery?.checkpoints || [], onResume, () =>
      refreshActMissionCards(chatArea, onResume)
    );
  } catch (error) {
    console.warn('Chat: run journal recovery failed:', error.message);
  }
}
