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
// prettier-ignore
export function normalizeActOutcome(value) {
  if (!value || !['done', 'blocked', 'failed'].includes(value.status)) return null;
  if (value.status === 'done' ? value.reason !== null : !ACT_OUTCOME_REASONS.includes(value.reason)) return null;
  return { status: value.status, reason: value.reason };
}
// prettier-ignore
export function deriveActOutcome(run, terminalType = run?.status) {
  const pa = run?.pageActions;
  if (!pa?.enabled) return null;
  if (pa.siteBlocked) return { status: 'blocked', reason: 'site_blocked' };
  let reason = ACT_OUTCOME_REASONS.includes(pa.lastBlockReason) ? pa.lastBlockReason : null;
  if (['declined', 'needs_confirmation'].includes(pa.lastDecisionOutcome)) reason = pa.lastDecisionOutcome;
  if (pa.pendingConfirmation || pa.confirmationTimedOut) reason = 'needs_confirmation';
  else if (pa.lastDeniedAction) reason = 'declined';
  else if (pa.pendingManualIntervention) reason ||= 'needs_confirmation';
  else if (pa.pendingUserInput) reason ||= 'ambiguous';
  if (!reason && run.resilience?.wrapUp) reason = 'budget_exhausted';
  const unresolvedPlan = pa.planner?.active && (!hasReceiptConsistentProgress(pa.planner) || !pa.finalVerificationCompleted);
  const lastReceiptUnresolved =
    pa.lastActionReceipt?.disposition === 'in_flight' || (pa.lastActionReceipt?.disposition === 'delivered_unverified' && pa.reverifiedAfterUnverified !== true);
  const requiredFinalVerificationMissing = pa.pageMutationOccurred === true && pa.finalVerificationCompleted !== true;
  if (!reason && pa.procedureCompleted === true && terminalType === 'complete') return { status: 'done', reason: null };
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
  return reason ? { status: FAILURE_REASONS.has(reason) ? 'failed' : 'blocked', reason } : { status: 'done', reason: null };
}
const CAPTCHA_FRAME_HOST_PATTERN =
  /(?:^|\.)(?:hcaptcha\.com|arkoselabs\.com|funcaptcha\.com|friendlycaptcha\.com|geetest\.com|captcha-delivery\.com|px-captcha\.com|humansecurity\.com|kasada\.io|awswaf\.com|mtcaptcha\.com|captchafox\.com|prosopo\.io|challenges\.cloudflare\.com)$/i;
const CAPTCHA_TEXT_PATTERN =
  /\bi['’]m not a robot\b|\bi am (?:a )?human\b|\bverify (?:that )?you are (?:a )?(?:human|robot)\b|\bchecking (?:your|the) browser\b|\bcomplete the (?:captcha|security check)\b|\bare you a robot\b/i;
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
// prettier-ignore
export function getActManualBlockReason(snapshot) {
  const controls = snapshot?.elements || [];
  if (controls.some((element) => element.type === 'password') && controls.some((element) => /\b(?:sign[ -]?in|log[ -]?in)\b/i.test(element.label || ''))) return 'sign_in_required';
  const text = `${snapshot?.title || ''}\n${snapshot?.content || ''}`.slice(0, ACT_OUTCOME_MAX_TEXT_CHARS);
  const topOrigin = urlOrigin(snapshot?.url);
  const embeddedChallenge = controls.some((element) => {
    const origin = String(element.frameOrigin || '');
    return Boolean(topOrigin && origin && origin !== topOrigin && isCaptchaFrameOrigin(origin));
  });
  return embeddedChallenge || CAPTCHA_TEXT_PATTERN.test(text) ? 'captcha' : 'needs_confirmation';
}
const RESULT_REASONS = {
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
// prettier-ignore
export function recordActOutcomeResult(pa, result = {}) {
  if (!pa) return;
  if (RESULT_REASONS[result.error]) pa.lastBlockReason = RESULT_REASONS[result.error];
  else if (result.error) pa.lastBlockReason ||= 'ambiguous';
  else if (result.snapshot || (result.actionReceipt?.disposition === 'delivered_verified' && result.actionReceipt?.evidence?.matched !== false)) {
    pa.lastBlockReason = null;
    pa.confirmationTimedOut = false;
  }
}
