/** @fileoverview Bounded, read-only Act progress projections for live events. @module PageTaskProgress */
import { ACT_PROGRESS_CAPS, PAGE_ACTION_RECEIPT_DISPOSITIONS } from '../act/index.js';
const STEP_CAP = ACT_PROGRESS_CAPS.maxStepLabelChars;
const TARGET_CAP = ACT_PROGRESS_CAPS.maxTargetLabelChars;
const MAX_STEPS = ACT_PROGRESS_CAPS.maxSteps;
const cap = (value, max) => String(value || '').slice(0, max);
export function buildPageTaskProgressEvent(run) {
  const pa = run?.pageActions;
  const planner = pa?.planner;
  const plannerActive = Boolean(planner?.active && Array.isArray(planner.subGoals));
  const steps = [];
  let currentStep = null;
  if (plannerActive) {
    const ci = Number.isInteger(planner.currentSubGoalIndex) ? planner.currentSubGoalIndex : -1;
    planner.subGoals.slice(0, MAX_STEPS).forEach((goal, index) => {
      let status = 'pending';
      if (goal?.status === 'completed') status = 'completed';
      else if (goal?.status === 'skipped') status = 'blocked';
      else if (index === ci || goal?.status === 'in_progress') status = 'current';
      steps.push({ ...{ index }, label: cap(goal?.description, STEP_CAP), status });
    });
    const cur = planner.subGoals[planner.currentSubGoalIndex];
    currentStep = cur ? cap(cur.description, STEP_CAP) : null;
  } else if (pa?.currentActivityAction) currentStep = String(pa.currentActivityAction).slice(0, 64);
  let waiting = null;
  let waitingRequestId = null;
  if (pa?.pendingConfirmation) {
    waiting = 'approval';
    waitingRequestId = pa.pendingConfirmation.id || null;
  } else if (pa?.pendingUserInput) {
    waiting = 'answer';
    waitingRequestId = pa.pendingUserInput.id || null;
  } else if (pa?.pendingManualIntervention) {
    waiting = 'manual';
    waitingRequestId = pa.pendingManualIntervention.id || null;
  }
  let target = null;
  const title = String(pa?.currentTabTitle || '').trim();
  const origin = String(pa?.currentTabOrigin || '').trim();
  if (title) target = { label: title.slice(0, TARGET_CAP) };
  else if (origin) target = { ...{ label: origin.slice(0, TARGET_CAP) }, origin: true };
  let receipt = null;
  const lastReceipt = pa?.lastActionReceipt;
  if (
    pa?.currentActivityAction &&
    lastReceipt &&
    PAGE_ACTION_RECEIPT_DISPOSITIONS.has(lastReceipt.disposition)
  )
    receipt = {
      ...{ disposition: lastReceipt.disposition },
      actionName: String(pa.currentActivityAction).slice(0, 64),
    };
  const taskComplete = pa?.actOutcome
    ? pa.actOutcome.status === 'done'
    : plannerActive && planner.completedAt
      ? true
      : false;
  const disposition = pa?.lastActionReceipt?.disposition
    ? String(pa.lastActionReceipt.disposition).slice(0, 32)
    : receipt?.disposition || null;
  let completedSteps = 0;
  let blockedSteps = 0;
  let remainingSteps = 0;
  for (const step of steps)
    if (step.status === 'completed') completedSteps += 1;
    else if (step.status === 'blocked' || step.status === 'skipped') blockedSteps += 1;
    else remainingSteps += 1;
  const outcome = {
    ...{ status: String(run.status || 'running').slice(0, 24), waiting: waiting || null },
    ...{ taskComplete, hasMission: Boolean(pa?.missionAvailable) },
    ...{
      unverified: disposition === 'delivered_unverified' || disposition === 'in_flight',
      notDelivered: disposition === 'not_delivered',
    },
    ...{ verified: disposition === 'delivered_verified', declined: Boolean(pa?.lastDeniedAction) },
    ...{
      completedSteps: Math.min(completedSteps, MAX_STEPS),
      blockedSteps: Math.min(blockedSteps, MAX_STEPS),
      remainingSteps: Math.min(remainingSteps, MAX_STEPS),
    },
  };
  return {
    ...{ type: 'page_task_progress', status: run.status || 'running', hasPlanner: plannerActive },
    ...(pa?.errand === true ? { errand: true } : {}),
    steps,
    currentStep,
    currentAction: pa?.currentActivityAction ? String(pa.currentActivityAction).slice(0, 64) : null,
    title: pa?.currentActionTitle ? String(pa.currentActionTitle).slice(0, 80) : null,
    ...{ target, waiting, waitingRequestId, receipt, taskComplete, outcome },
    ...(pa?.actOutcome ? { actOutcome: pa.actOutcome } : {}),
  };
}
export function capturePageTaskTarget(run, snapshot) {
  run.pageActions.currentTabTitle = String(snapshot?.title || '')
    .trim()
    .slice(0, TARGET_CAP);
  let origin;
  try {
    origin = new URL(String(snapshot?.url || '')).origin.slice(0, TARGET_CAP);
  } catch (_) {
    origin = '';
  }
  run.pageActions.currentTabOrigin = origin;
}
