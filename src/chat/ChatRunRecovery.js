/**
 * @fileoverview Run journal and durable Act mission recovery helpers.
 * @module ChatRunRecovery
 */

import {
  clearPageActionCheckpoint,
  listPageActionCheckpoints,
  UNCERTAIN_PAGE_ACTION_CHECKPOINT_STATUSES,
} from '../utils/pageActionCheckpoint.js';
import { isLiveRunStatus } from '../utils/runState.js';

const ACTIVE_RUN_KEY = 'promptPaulActiveRunV1';

/**
 * Decide, from ACTUAL runtime state, whether generic Retry must NOT replay an
 * Act request. Blind replay is only dangerous when the last mutation may have
 * been delivered but not verified (delivered_unverified / in-flight), or an
 * interrupted checkpoint exists (uncertain_delivery / in_flight) whose state on
 * the page is unknown. In those cases retrying could duplicate the change, so
 * the caller must route through the fresh-inspection recovery path instead.
 * @param {object} [state] - { unverified, hasCheckpoint, status, disposition }
 * @returns {boolean}
 */
export function shouldGateActRetry(state = {}) {
  const s = state || {};
  const disposition = s.disposition || s.lastReceipt?.disposition;
  return Boolean(
    s.unverified === true ||
    s.hasCheckpoint === true ||
    disposition === 'delivered_unverified' ||
    disposition === 'in_flight' ||
    s.status === 'in_flight' ||
    s.status === 'uncertain_delivery'
  );
}

/**
 * Deterministically summarize an Act run's outcome and the single best next
 * recovery action, selected from ACTUAL runtime state (receipt dispositions,
 * checkpoint presence, blocked planner steps, pending interactions). Used by the
 * readable progress card and by the Retry gate. Never invents a parallel
 * recovery UI: the returned action maps onto existing Stop / Watch run /
 * Resume / clarification controls.
 * @param {object} [state]
 * @param {boolean} [state.unverified] - last delivery could not be confirmed.
 * @param {boolean} [state.notDelivered] - last action was not delivered.
 * @param {boolean} [state.verified] - last delivery was verified.
 * @param {boolean} [state.hasCheckpoint] - an in-flight/uncertain checkpoint exists.
 * @param {boolean} [state.taskComplete] - all planner steps resolved.
 * @param {boolean} [state.active] - the run is still live.
 * @param {string|null} [state.waiting] - 'approval'|'answer'|'manual'|null.
 * @param {string} [state.status] - run status (complete/error/stopped/running...).
 * @param {number} [state.completedSteps] - verified planner steps.
 * @param {number} [state.blockedSteps] - blocked planner steps.
 * @param {number} [state.remainingSteps] - unfinished planner steps.
 * @returns {{hasVerifiedWork: boolean, verifiedCount: number, unresolved: string[], recoveryAction: string, recoveryMessage: string, gated: boolean}}
 */
export function selectActRecoveryOutcome(state = {}) {
  const s = state || {};
  const waiting = s.waiting || null;
  // Liveness comes from the background lifecycle vocabulary (ready /
  // executing_tool included); the UI list alone misclassifies a live run
  // between turns as terminal and offers a retry mid-execution.
  const live = isLiveRunStatus(s.status);
  const terminal = !live;

  const verifiedCount = (Number(s.completedSteps) || 0) + (s.verified === true ? 1 : 0);
  const hasVerifiedWork = verifiedCount > 0;
  const blockedSteps = Number(s.blockedSteps) || 0;
  const remainingSteps = Number(s.remainingSteps) || 0;

  const unresolved = [];
  if (s.unverified === true) unresolved.push('unverified-mutation');
  if (s.notDelivered === true) unresolved.push('not-delivered');
  if (blockedSteps > 0) unresolved.push('blocked-steps');
  if ((remainingSteps > 0 || s.taskComplete !== true) && s.unverified !== true) {
    unresolved.push('unfinished-steps');
  }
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
  } else if (s.unverified === true || s.hasCheckpoint === true) {
    recoveryAction = 'fresh-inspection';
    recoveryMessage =
      'The last page action may or may not have applied. Re-running it could duplicate the change — inspect the page fresh before continuing.';
  } else if (blockedSteps > 0) {
    recoveryAction = 'fresh-inspection';
    recoveryMessage = 'A planner step was blocked. Re-inspect the page before retrying it.';
  } else if (remainingSteps > 0 && !s.taskComplete && terminal) {
    recoveryAction = 'retry-or-continue';
    recoveryMessage = 'The task stopped before finishing. Continue from where it left off.';
  } else if (!hasVerifiedWork && terminal && !s.taskComplete) {
    recoveryAction = 'retry';
    recoveryMessage = 'Nothing was changed on the page, so retrying the request is safe.';
  }

  return {
    hasVerifiedWork,
    verifiedCount,
    unresolved,
    recoveryAction,
    recoveryMessage,
    gated: recoveryAction === 'fresh-inspection',
  };
}

/**
 * Persist only the opaque run identity needed to reconnect the panel.
 * @param {string|null} runId
 * @param {number|null} sourceTabId
 * @returns {Promise<void>}
 */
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

/**
 * Clear the panel's reconnect pointer without touching the journal itself.
 * @returns {Promise<void>}
 */
export function clearActiveRun() {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return Promise.resolve();
  return chrome.storage.session.remove([ACTIVE_RUN_KEY]);
}

/**
 * Read the active-run pointer and fetch its bounded journal from the worker.
 * @returns {Promise<object|null>}
 */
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

/**
 * Decide whether a panel-owned run is still live in the background worker.
 * Only "inactive" proves the run can no longer emit events; "unknown" never
 * clears local state. The background answers for the exact run id, so a
 * reconnect pointer written by another panel cannot mask a stranded run.
 * @param {string} runId
 * @returns {Promise<{state: 'active'|'inactive'|'unknown', journal: object|null}>}
 */
export async function inspectRunLiveness(runId) {
  const normalizedRunId = String(runId || '').trim();
  if (!normalizedRunId || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return { state: 'unknown', journal: null };
  }
  let response;
  try {
    response = await chrome.runtime.sendMessage({
      action: 'getRunJournal',
      runId: normalizedRunId,
    });
  } catch (_) {
    return { state: 'unknown', journal: null };
  }
  if (!response?.success) {
    return { state: 'unknown', journal: null };
  }
  return {
    state: response.active === true ? 'active' : 'inactive',
    journal: response.journal || null,
  };
}

/**
 * Render a reconnect notice using text nodes only.
 * @param {HTMLElement|null} chatArea
 * @param {object|null} recovery
 * @param {Function} [onDismiss]
 * @param {Function} [onWatch]
 * @param {Function} [onTerminal]
 * @returns {HTMLElement|null}
 */
export function renderRunRecoveryNotice(chatArea, recovery, onDismiss, onWatch, onTerminal) {
  const journal = recovery?.journal;
  if (!chatArea || !journal) return null;
  const existing = chatArea.querySelector('[data-run-recovery]');
  if (existing) return existing;

  const card = document.createElement('div');
  card.className = 'message system-message run-recovery-notice';
  card.dataset.runRecovery = 'true';
  card.setAttribute('role', 'status');

  const title = document.createElement('strong');
  title.textContent = journal.terminal ? 'Previous run recovered' : 'Run reconnect available';
  card.appendChild(title);

  const detail = document.createElement('p');
  const objective = String(journal?.objective || '').trim();
  const status = String(journal?.status || 'paused');
  detail.textContent = objective
    ? `${status}: ${objective.slice(0, 220)}`
    : `${status}: activity restored from the background worker.`;
  card.appendChild(detail);

  const isActiveRun = recovery.active === true && !journal?.terminal;
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'btn btn-outline-secondary btn-sm';
  dismiss.textContent = isActiveRun ? 'Watch run' : 'Dismiss';
  dismiss.addEventListener('click', async () => {
    if (isActiveRun && typeof onWatch === 'function') {
      dismiss.disabled = true;
      try {
        await onWatch(recovery, card);
        card.remove();
      } catch (_) {
        dismiss.disabled = false;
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

export async function loadActRecovery() {
  const recovery = await loadActiveRunJournal();
  const checkpoints = await listPageActionCheckpoints();
  const activeRunId = recovery?.active ? recovery?.pointer?.runId : null;
  const checkpoint = recovery?.active
    ? null
    : checkpoints
        .filter((entry) => entry.runId !== activeRunId)
        // Status validity is guaranteed by normalizeRecord at the storage
        // boundary; no second status filter here.
        .sort((left, right) => Number(right.savedAt || 0) - Number(left.savedAt || 0))[0] || null;
  if (!recovery && !checkpoint) return null;
  return { ...(recovery || {}), checkpoint };
}

function formatMissionAge(savedAt) {
  const elapsed = Math.max(0, Date.now() - (Number(savedAt) || Date.now()));
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

const MISSION_REASON_LABELS = {
  sign_in_required: 'sign-in required',
  captcha: 'CAPTCHA needs manual work',
  needs_confirmation: 'confirmation needed',
  declined: 'you declined an action',
  ambiguous: 'completion not verified',
  loop_detected: 'repeated-action guard',
  budget_exhausted: 'run budget exhausted',
  site_blocked: 'site policy blocked work',
};

/**
 * Render one durable mission card: a bounded, metadata-only record of an Act
 * task that did not finish. It offers one explicit Resume and a Discard;
 * nothing starts on its own, and Resume inspects the page first.
 * @param {HTMLElement|null} chatArea
 * @param {object|null} mission
 * @param {Function} [onResume]
 * @returns {HTMLElement|null}
 */
function renderMissionCard(chatArea, mission, onResume) {
  if (!chatArea || !mission) return null;
  chatArea.querySelectorAll('[data-act-mission]').forEach((card) => card.remove());
  const goals = Array.isArray(mission?.planner?.subGoals) ? mission.planner.subGoals : [];
  const completed = goals.filter((goal) => goal?.status === 'completed').length;
  const blocked = goals.filter((goal) => goal?.status === 'skipped').length;
  const remaining = goals.filter((goal) =>
    ['pending', 'in_progress'].includes(goal?.status)
  ).length;
  const uncertain =
    UNCERTAIN_PAGE_ACTION_CHECKPOINT_STATUSES.includes(mission.status) ||
    ['in_flight', 'delivered_unverified'].includes(mission.receipt?.disposition);
  const next = selectActRecoveryOutcome({
    status: 'paused',
    hasCheckpoint: uncertain,
    unverified: uncertain,
    completedSteps: completed,
    blockedSteps: blocked,
    remainingSteps: remaining,
    taskComplete: false,
  });

  const card = document.createElement('div');
  card.className = 'message system-message run-recovery-notice act-mission';
  card.dataset.actMission = mission.runId;
  card.setAttribute('role', 'status');

  const title = document.createElement('strong');
  title.textContent = uncertain ? 'Interrupted Act task' : 'Unfinished Act task';
  card.appendChild(title);

  const instruction = document.createElement('p');
  instruction.textContent = String(mission.instruction || 'Saved Act task')
    .trim()
    .slice(0, 200);
  card.appendChild(instruction);

  const meta = document.createElement('p');
  const parts = [`Saved ${formatMissionAge(mission.savedAt)}`];
  if (goals.length > 0) {
    parts.push(`${completed} of ${goals.length} steps verified`);
    if (blocked > 0) parts.push(`${blocked} blocked`);
  }
  if (mission.outcome?.status && mission.outcome.status !== 'done') {
    const reason = MISSION_REASON_LABELS[mission.outcome.reason];
    parts.push(`Last result: ${mission.outcome.status}${reason ? ` (${reason})` : ''}`);
  }
  meta.textContent = parts.join(' · ');
  card.appendChild(meta);

  const nextLine = document.createElement('p');
  nextLine.textContent = `Next: ${next.recoveryMessage}`;
  card.appendChild(nextLine);

  const actions = document.createElement('div');
  actions.className = 'message-actions';
  const resume = document.createElement('button');
  resume.type = 'button';
  resume.className = 'btn btn-primary btn-sm';
  resume.textContent = uncertain ? 'Resume safely' : 'Resume task';
  const discard = document.createElement('button');
  discard.type = 'button';
  discard.className = 'btn btn-outline-secondary btn-sm';
  discard.textContent = 'Discard';
  resume.addEventListener('click', async () => {
    resume.disabled = true;
    discard.disabled = true;
    try {
      await onResume?.(mission);
      card.remove();
    } catch (_) {
      resume.disabled = false;
      discard.disabled = false;
    }
  });
  discard.addEventListener('click', async () => {
    discard.disabled = true;
    try {
      await clearPageActionCheckpoint(mission.runId);
      card.remove();
    } catch (_) {
      discard.disabled = false;
    }
  });
  actions.append(resume, discard);
  card.appendChild(actions);
  chatArea.appendChild(card);
  return card;
}

export async function restoreRunJournal(chatArea, onResume, onWatch, onTerminal) {
  try {
    const recovery = await loadActRecovery();
    if (recovery?.journal) {
      if (recovery.journal?.terminal && typeof onTerminal === 'function') {
        onTerminal(recovery);
      } else {
        renderRunRecoveryNotice(chatArea, recovery, (card) => card.remove(), onWatch, onTerminal);
      }
    }
    renderMissionCard(chatArea, recovery?.checkpoint, onResume);
  } catch (error) {
    console.warn('Chat: run journal recovery failed:', error.message);
  }
}
