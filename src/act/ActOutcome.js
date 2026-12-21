/**
 * @fileoverview Derive bounded Act outcomes from runtime evidence, not model claims.
 * @module ActOutcome
 */
import { isActQuotaComplete } from './ActWorkingMemory.js';
import { hasReceiptConsistentProgress } from './ActPlanner.js';
import { ACT_OUTCOME_MAX_TEXT_CHARS } from './ActLimits.js';

export const ACT_OUTCOME_REASONS = Object.freeze([
  'sign_in_required',
  'captcha',
  'needs_confirmation',
  'declined',
  'ambiguous',
  'loop_detected',
  'budget_exhausted',
  'site_blocked',
]);
const FAILURE_REASONS = new Set(['ambiguous', 'loop_detected', 'budget_exhausted']);

export function normalizeActOutcome(value) {
  if (!value || !['done', 'blocked', 'failed'].includes(value.status)) return null;
  if (value.status === 'done' ? value.reason !== null : !ACT_OUTCOME_REASONS.includes(value.reason))
    return null;
  return { status: value.status, reason: value.reason };
}
export function deriveActOutcome(run, terminalType = run?.status) {
  const pa = run?.pageActions;
  if (!pa?.enabled) return null;
  if (pa.siteBlocked) return { status: 'blocked', reason: 'site_blocked' };
  let reason = ACT_OUTCOME_REASONS.includes(pa.lastBlockReason) ? pa.lastBlockReason : null;
  if (['declined', 'needs_confirmation'].includes(pa.lastDecisionOutcome))
    reason = pa.lastDecisionOutcome;
  if (pa.pendingConfirmation || pa.confirmationTimedOut) reason = 'needs_confirmation';
  else if (pa.lastDeniedAction) reason = 'declined';
  else if (pa.pendingManualIntervention) reason ||= 'needs_confirmation';
  else if (pa.pendingUserInput) reason ||= 'ambiguous';
  if (!reason && run.resilience?.wrapUp) reason = 'budget_exhausted';
  const unresolvedPlan =
    pa.planner?.active &&
    (!hasReceiptConsistentProgress(pa.planner) || !pa.finalVerificationCompleted);
  // The last receipt only tracks mutations, so a fresh verified inspection after
  // an unverified mutation means the run re-observed state through the mandated
  // verify loop instead of flying blind. Only an in-flight mutation stays
  // ambiguous on receipt grounds; quota, skipped, blocked and confirmation
  // grounds below are unchanged.
  const lastReceiptUnresolved =
    pa.lastActionReceipt?.disposition === 'in_flight' ||
    (pa.lastActionReceipt?.disposition === 'delivered_unverified' &&
      pa.reverifiedAfterUnverified !== true);
  const requiredFinalVerificationMissing =
    pa.pageMutationOccurred === true && pa.finalVerificationCompleted !== true;
  // A deterministic procedure advances only on verified receipts, so its own
  // completion is evidence even when no planner exists. A block, denial, or
  // non-complete terminal above still wins.
  if (!reason && pa.procedureCompleted === true && terminalType === 'complete')
    return { status: 'done', reason: null };
  if (
    !reason &&
    (unresolvedPlan ||
      !isActQuotaComplete(pa.planner) ||
      pa.planner?.subGoals?.some((goal) => goal.status === 'skipped') ||
      !pa.snapshot ||
      lastReceiptUnresolved ||
      requiredFinalVerificationMissing)
  )
    reason = 'ambiguous';
  if (!reason && terminalType !== 'complete') reason = 'ambiguous';
  return reason
    ? { status: FAILURE_REASONS.has(reason) ? 'failed' : 'blocked', reason }
    : { status: 'done', reason: null };
}

/**
 * Challenge-widget hosts. Frame origins carry only scheme and host, so a
 * generic provider host such as google.com is deliberately absent: it is
 * matched by the challenge wording instead, which avoids blaming every
 * embedded Google frame.
 */
const CAPTCHA_FRAME_HOST_PATTERN =
  /(?:^|\.)(?:hcaptcha\.com|arkoselabs\.com|funcaptcha\.com|friendlycaptcha\.com|geetest\.com|captcha-delivery\.com|px-captcha\.com|humansecurity\.com|kasada\.io|awswaf\.com|mtcaptcha\.com|captchafox\.com|prosopo\.io|challenges\.cloudflare\.com)$/i;

/**
 * Wording that a real widget or interstitial shows. A bare mention of the
 * word CAPTCHA is not evidence: an article or help page about CAPTCHAs must
 * not turn a manual step into a CAPTCHA report.
 */
const CAPTCHA_TEXT_PATTERN =
  /\bi['’]m not a robot\b|\bi am (?:a )?human\b|\bverify (?:that )?you are (?:a )?(?:human|robot)\b|\bchecking (?:your|the) browser\b|\bcomplete the (?:captcha|security check)\b|\bare you a robot\b/i;

/**
 * True when a frame origin belongs to a known challenge widget.
 * @param {unknown} origin
 * @returns {boolean}
 */
function isCaptchaFrameOrigin(origin) {
  try {
    return CAPTCHA_FRAME_HOST_PATTERN.test(new URL(String(origin)).hostname);
  } catch (_) {
    return false;
  }
}

function urlOrigin(value) {
  try {
    return new URL(String(value || '')).origin;
  } catch (_) {
    return '';
  }
}

/** Classify a pause from observed page signals, never from the model's explanation. */
export function getActManualBlockReason(snapshot) {
  const controls = snapshot?.elements || [];
  if (
    controls.some((element) => element.type === 'password') &&
    controls.some((element) => /\b(?:sign[ -]?in|log[ -]?in)\b/i.test(element.label || ''))
  )
    return 'sign_in_required';
  const text = `${snapshot?.title || ''}\n${snapshot?.content || ''}`.slice(
    0,
    ACT_OUTCOME_MAX_TEXT_CHARS
  );
  const topOrigin = urlOrigin(snapshot?.url);
  const embeddedChallenge = controls.some((element) => {
    const origin = String(element.frameOrigin || '');
    return Boolean(topOrigin && origin && origin !== topOrigin && isCaptchaFrameOrigin(origin));
  });
  if (embeddedChallenge || CAPTCHA_TEXT_PATTERN.test(text)) return 'captcha';
  return 'needs_confirmation';
}

/** A fresh observation or verified action can clear recoverable machine errors. */
export function recordActOutcomeResult(pa, result = {}) {
  if (!pa) return;
  const reasons = {
    PAGE_ACTION_SITE_BLOCKED: 'site_blocked',
    PAGE_ACTION_LOOP_DETECTED: 'loop_detected',
    PAGE_ACTION_TOGGLE_LOOP: 'loop_detected',
    PAGE_ACTION_NO_PROGRESS: 'loop_detected',
    PAGE_ACTION_REPEATED_QUERY: 'loop_detected',
    PAGE_ACTION_SEARCH_WITHOUT_OPEN: 'loop_detected',
    PAGE_SCROLL_NO_PROGRESS: 'loop_detected',
    PAGE_SCROLL_STALLED: 'loop_detected',
    PAGE_ACTION_OCCLUDED_REPEATED: 'loop_detected',
    PAGE_ACTION_LIMIT: 'budget_exhausted',
    PAGE_ACTION_SIGN_IN_REQUIRED: 'sign_in_required',
    PAGE_ACTION_CAPTCHA: 'captcha',
    PAGE_USER_INPUT_TIMEOUT: 'ambiguous',
  };
  if (reasons[result.error]) pa.lastBlockReason = reasons[result.error];
  else if (result.error) pa.lastBlockReason ||= 'ambiguous';
  else if (
    !result.error &&
    (result.snapshot ||
      (result.actionReceipt?.disposition === 'delivered_verified' &&
        result.actionReceipt?.evidence?.matched !== false))
  ) {
    pa.lastBlockReason = null;
    pa.confirmationTimedOut = false;
  }
}
