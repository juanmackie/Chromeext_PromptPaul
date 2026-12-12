/**
 * @fileoverview Run journal and durable Act mission recovery helpers.
 * @module ChatRunRecovery
 */

import {
  clearPageActionCheckpoint,
  listPageActionCheckpoints,
  safeTabOrigin,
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
  // One precise next action for this item, from the same outcome selector the
  // mission cards use, so active/waiting/paused work reads together.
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
  const nextLine = document.createElement('p');
  nextLine.textContent = `Next: ${next.recoveryMessage}`;
  card.appendChild(nextLine);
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

/**
 * Load the active-run journal (when any) plus every eligible durable Act
 * mission, newest first. The checkpoint belonging to the still-active run
 * is excluded here because that run is represented by the journal notice;
 * every other saved mission remains eligible. `checkpoint` is kept as the
 * newest record for existing callers; `checkpoints` carries all of them.
 * @returns {Promise<object|null>}
 */
export async function loadActRecovery() {
  const recovery = await loadActiveRunJournal();
  const checkpoints = await listPageActionCheckpoints();
  const activeRunId = recovery?.active ? recovery?.pointer?.runId : null;
  const eligible = checkpoints
    .filter((entry) => entry.runId !== activeRunId)
    // Status validity is guaranteed by normalizeRecord at the storage
    // boundary; no second status filter here.
    .sort((left, right) => Number(right.savedAt || 0) - Number(left.savedAt || 0));
  if (!recovery && eligible.length === 0) return null;
  return { ...(recovery || {}), checkpoint: eligible[0] || null, checkpoints: eligible };
}

/**
 * Extract the exact mission identity a recovery control was bound to. The
 * selection is the clicked run id, or an outcome/checkpoint object carrying
 * it (`runId`, `checkpointRunId`, or `missionRunId`).
 * @param {string|object|null} [selection]
 * @returns {string} The trimmed run id, or '' when identity is not established.
 */
export function resolveActMissionRunId(selection) {
  if (typeof selection === 'string') return selection.trim();
  if (!selection || typeof selection !== 'object') return '';
  const runId = selection.runId || selection.checkpointRunId || selection.missionRunId || '';
  return String(runId).trim();
}

/**
 * Load the one checkpoint the user selected, by exact run id. Never falls
 * back to the newest checkpoint: when identity cannot be established, or
 * the selected mission is gone, this throws an explicit error so the caller
 * can pause instead of acting on a different task or page.
 * @param {string|object|null} [selection] - Run id or identity-bearing object.
 * @returns {Promise<object>} The exact checkpoint record.
 * @throws {Error} When no identity is established or the mission is unavailable.
 */
export async function loadSelectedActCheckpoint(selection) {
  const runId = resolveActMissionRunId(selection);
  if (!runId) {
    throw new Error(
      "Paul can't tell which Act task this belongs to, so it won't resume a different task. Open the saved task from the inbox, or start a fresh Act task."
    );
  }
  const checkpoints = await listPageActionCheckpoints();
  const checkpoint = checkpoints.find((entry) => entry.runId === runId) || null;
  if (!checkpoint) {
    throw new Error(
      `Act task ${runId.slice(0, 128)} is no longer available. Paul won't substitute a different task — open the saved tasks or start a fresh Act task.`
    );
  }
  return checkpoint;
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
 * nothing starts on its own, and Resume inspects the page first. Rendering a
 * card replaces only a stale card for the same mission, never other missions.
 * @param {HTMLElement|null} chatArea
 * @param {object|null} mission
 * @param {Function} [onResume] - Called with this exact mission on Resume.
 * @param {Function} [onSettled] - Called after a successful Resume/Discard to
 *   refresh the inbox; without it only this card is removed.
 * @returns {HTMLElement|null}
 */
function renderMissionCard(chatArea, mission, onResume, onSettled) {
  if (!chatArea || !mission) return null;
  chatArea.querySelectorAll('[data-act-mission]').forEach((card) => {
    if (card.dataset?.actMission === mission.runId) card.remove();
  });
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
  resume.dataset.action = 'resume';
  resume.className = 'btn btn-primary btn-sm';
  resume.textContent = uncertain ? 'Resume safely' : 'Resume task';
  const discard = document.createElement('button');
  discard.type = 'button';
  discard.dataset.action = 'discard';
  discard.className = 'btn btn-outline-secondary btn-sm';
  discard.textContent = 'Discard';
  resume.addEventListener('click', async () => {
    resume.disabled = true;
    discard.disabled = true;
    try {
      await onResume?.(mission);
    } catch (_) {
      resume.disabled = false;
      discard.disabled = false;
      return;
    }
    try {
      if (typeof onSettled === 'function') await onSettled(mission);
      else card.remove();
    } catch (_) {
      card.remove();
    }
  });
  discard.addEventListener('click', async () => {
    discard.disabled = true;
    try {
      await discardActMission(mission.runId);
    } catch (error) {
      discard.disabled = false;
      if (!card.querySelector('[data-mission-error]')) {
        const note = document.createElement('p');
        note.dataset.missionError = 'true';
        note.textContent = error?.message || 'This Act task could not be discarded.';
        card.appendChild(note);
      }
      return;
    }
    try {
      if (typeof onSettled === 'function') await onSettled(mission);
      else card.remove();
    } catch (_) {
      card.remove();
    }
    // Disabling the focused button drops focus to the body before the inbox
    // refresh can capture it, so restore a sensible target explicitly.
    if (chatArea.ownerDocument?.activeElement === chatArea.ownerDocument?.body) {
      const next =
        chatArea.querySelector('[data-act-mission] [data-action="resume"]') ||
        chatArea.ownerDocument?.getElementById('user-input');
      next?.focus?.();
    }
  });
  actions.append(resume, discard);
  card.appendChild(actions);
  chatArea.appendChild(card);
  return card;
}

/**
 * Render one mission card per eligible checkpoint, newest first, replacing
 * any mission cards already in the panel. The active run keeps its own
 * journal notice and is not duplicated here.
 * @param {HTMLElement|null} chatArea
 * @param {object[]} [missions]
 * @param {Function} [onResume]
 * @param {Function} [onSettled] - Refresh callback after Resume/Discard.
 * @returns {HTMLElement[]}
 */
export function renderMissionCards(chatArea, missions, onResume, onSettled) {
  if (!chatArea) return [];
  // Rebuilding every card would drop keyboard focus (e.g. discarding one
  // mission). Remember the focused mission/action and restore it after.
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

/**
 * Re-load durable missions from storage and re-render the inbox, so cards
 * for missions resumed or discarded elsewhere never linger, and remaining
 * missions stay visible without reloading the panel.
 * @param {HTMLElement|null} chatArea
 * @param {Function} [onResume]
 * @returns {Promise<void>}
 */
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

/**
 * Ask the user where to continue a mission whose saved page is gone or now
 * shows a different site. Nothing resumes until they choose.
 * @param {HTMLElement|null} chatArea
 * @param {object} choice - { reason, savedTab, proposedTab, missionRunId }
 * @param {Function} [onConfirm] - Called with the chosen tab id.
 * @param {Function} [onCancel]
 * @returns {HTMLElement|null}
 */
export function renderDestinationChoice(chatArea, choice, onConfirm, onCancel) {
  if (!chatArea || !choice) return null;
  chatArea.querySelectorAll('[data-destination-choice]').forEach((card) => card.remove());
  const card = document.createElement('div');
  card.className = 'message system-message run-recovery-notice act-mission';
  card.dataset.destinationChoice = 'true';
  card.setAttribute('role', 'alertdialog');
  card.setAttribute('aria-label', 'Choose where to continue the Act task');

  const title = document.createElement('strong');
  title.textContent = 'Choose where to continue';
  card.appendChild(title);

  const detail = document.createElement('p');
  const saved = describeDestination(choice.savedTab);
  detail.textContent =
    choice.reason === 'changed'
      ? `This task was saved on ${saved}, but that page now shows a different site.`
      : `This task was saved on ${saved}, but that page is no longer open.`;
  card.appendChild(detail);

  const proposed = choice.proposedTab;
  if (proposed) {
    const proposedLine = document.createElement('p');
    proposedLine.textContent = `Continue on: ${describeDestination(proposed)}`;
    card.appendChild(proposedLine);
  }

  const actions = document.createElement('div');
  actions.className = 'message-actions';
  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.dataset.action = 'continue';
  confirm.className = 'btn btn-primary btn-sm';
  confirm.textContent = 'Continue on this page';
  confirm.disabled = !proposed;
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.dataset.action = 'cancel';
  cancel.className = 'btn btn-outline-secondary btn-sm';
  cancel.textContent = 'Cancel';
  confirm.addEventListener('click', async () => {
    confirm.disabled = true;
    cancel.disabled = true;
    try {
      await onConfirm?.(proposed.id);
      card.remove();
    } catch (_) {
      confirm.disabled = false;
      cancel.disabled = false;
    }
  });
  cancel.addEventListener('click', () => {
    card.remove();
    onCancel?.();
  });
  actions.append(confirm, cancel);
  card.appendChild(actions);
  chatArea.appendChild(card);
  return card;
}

/**
 * Discard one saved mission, unless its run is still live in the background.
 * A live run saves the mission again after the clear, so discarding it would
 * silently resurrect it.
 * @param {string} runId
 * @returns {Promise<void>}
 */
export async function discardActMission(runId) {
  const id = String(runId || '').trim();
  if (!id) throw new Error('A saved task id is required to discard it.');
  const liveness = await inspectRunLiveness(id);
  if (liveness.state === 'active') {
    throw new Error('This Act task is still running. Stop it first, then discard it.');
  }
  await clearPageActionCheckpoint(id);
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
    renderMissionCards(chatArea, recovery?.checkpoints || [], onResume, () =>
      refreshActMissionCards(chatArea, onResume)
    );
  } catch (error) {
    console.warn('Chat: run journal recovery failed:', error.message);
  }
}
