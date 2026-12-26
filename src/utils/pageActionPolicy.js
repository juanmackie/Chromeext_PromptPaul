/** @fileoverview Page-action risk classification, consent policy, and occlusion failure helpers. Argument normalization lives in pageActionArgs.js and is re-exported here so existing imports keep working.
 * @module pageActionPolicy */
import { isPageActionSensitiveOrigin } from './pageActionSitePolicies.js';
import { isPrivateHostname } from './mediaFetch.js';
import { capPageText, isSensitivePageElement } from './pageDom.js';
import { isPageActionReadOnly } from './pageActionArgs.js';
export * from './pageActionArgs.js';
export const PAGE_ACTION_RISKS = Object.freeze({
  READ_ONLY: 'read-only',
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  PROHIBITED: 'prohibited',
});
export const PAGE_ACTION_OCCLUSION_CODE = 'PAGE_ACTION_TARGET_OCCLUDED';
export const PAGE_ACTION_OCCLUDER_MAX_CHARS = 120;
export const PAGE_ACTION_PRE_DISPATCH_CODES = Object.freeze([
  PAGE_ACTION_OCCLUSION_CODE,
  'PAGE_STATE_STALE',
]);
const RISK_READ_ONLY = PAGE_ACTION_RISKS.READ_ONLY;
const RISK_LOW = PAGE_ACTION_RISKS.LOW;
const RISK_MEDIUM = PAGE_ACTION_RISKS.MEDIUM;
const RISK_HIGH = PAGE_ACTION_RISKS.HIGH;
const RISK_PROHIBITED = PAGE_ACTION_RISKS.PROHIBITED;
const RISK_PATTERN =
  /\b(?:delete|remove account|purchase|buy|checkout|pay|payment|transfer|sign out|log out|password|passcode|one[-_ ]?time|otp|2fa|credential|api[-_ ]?key|secret)\b/i;
const NAVIGATION_PATTERN =
  /\b(?:log ?in|sign ?in|register|create account|continue|next|back|open|navigate)\b/i;
const SEARCH_FORM_PATTERN = /\b(?:search|query|find)\b|\bq\b/i;
const REVERSIBLE_STATE_ROLES = new Set(
  'tab menuitem menuitemcheckbox menuitemradio option switch checkbox radio combobox'.split(' ')
);
const REASON_READ_ONLY = 'This action only reads or scrolls the current page.';
const REASON_DISABLED =
  'This control is disabled on the page and cannot be activated. Re-inspect with ' +
  "page_get_state and choose a different, enabled control (for a list row, use the row's own " +
  'link or button instead).';
const REASON_SENSITIVE =
  'Credential, password, one-time-code, or security-sensitive controls are blocked.';
const REASON_SEARCH_FORM = 'This submits a search query through a same-origin GET form.';
const REASON_FOCUS_KEY = 'This key only moves focus, selection, or an open widget on the page.';
const REASON_HIGH =
  'This control may delete, purchase, transfer, or change credentials or security state.';
const REASON_FORM_SUBMIT = 'This control submits a form and may send data or change state.';
const REASON_REVERSIBLE =
  'This changes in-page selection or visibility only (menu, tab, switch, or option) and sends nothing.';
const REASON_DOWNLOAD = 'This link downloads a file and may save data to disk.';
const REASON_UNSAFE_LINK = 'This link has no safe HTTP(S) destination.';
const REASON_LINK = 'This link navigates the current page and may open an external site.';
const REASON_NAVIGATION = 'This control may navigate or change the current workflow.';
const REASON_DEFAULT = 'This action changes a page control or field.';
const AUTONOMOUS_REASON =
  'Autonomous page-actions mode approved this allowed low or medium risk action.';
const SITE_BLOCKED_RESULT = Object.freeze({
  allowed: false,
  prohibited: true,
  risk: RISK_PROHIBITED,
  requiresConfirmation: false,
  requiresExplicitConfirmation: false,
  code: 'PAGE_ACTION_SITE_BLOCKED',
  reason: 'Act is blocked on this site. Review its policy in Options.',
});
const outcome = (risk, requiresConfirmation, prohibited, reason, extra = {}) => ({
  risk,
  requiresConfirmation,
  prohibited,
  ...extra,
  reason,
});
const descriptorText = (values) => values.map((value) => String(value || '')).join(' ');
function targetCanSubmit(target = {}) {
  const type = String(target.type || '').toLowerCase();
  if (type === 'submit') return true;
  return (
    type === '' && String(target.tag || '').toLowerCase() === 'button' && target.inForm === true
  );
}
function isSameOriginSearchForm(target) {
  const formMethod = String(
    target.submitControl?.formMethod || target.formMethod || ''
  ).toLowerCase();
  const targetOrigin = String(target.frameOrigin || '');
  const formActionOrigin = String(
    target.submitControl?.formActionOrigin || target.formActionOrigin || ''
  );
  const descriptor = descriptorText([
    target.name,
    target.label,
    target.placeholder,
    target.role,
    target.type,
    target.submitControl?.name,
    target.submitControl?.label,
    target.submitControl?.role,
    target.submitControl?.type,
  ]).replace(/\bsubmit\b/giu, '');
  return (
    formMethod === 'get' &&
    Boolean(targetOrigin) &&
    formActionOrigin === targetOrigin &&
    SEARCH_FORM_PATTERN.test(descriptor) &&
    !RISK_PATTERN.test(descriptor)
  );
}
export function classifyPageAction(target = {}, actionName = '', args = {}) {
  if (actionName === 'page_mark' && args?.clear !== true) {
    const sensitive = Boolean(target.sensitive) || isSensitivePageElement(target);
    if (sensitive) return outcome(RISK_PROHIBITED, true, true, REASON_SENSITIVE);
  }
  if (isPageActionReadOnly(actionName)) {
    return outcome(RISK_READ_ONLY, false, false, REASON_READ_ONLY);
  }
  if (target.disabled === true) {
    return outcome(RISK_PROHIBITED, true, true, REASON_DISABLED, {
      code: 'PAGE_ACTION_TARGET_DISABLED',
    });
  }
  const sensitive = Boolean(target.sensitive) || isSensitivePageElement(target);
  const descriptor = descriptorText([
    target.tag,
    target.role,
    target.name,
    target.label,
    target.placeholder,
    target.text,
    target.type,
  ]).trim();
  if (sensitive) return outcome(RISK_PROHIBITED, true, true, REASON_SENSITIVE);
  const isEnter = actionName === 'page_keypress' && args.key === 'Enter';
  const isSubmit = actionName === 'page_input' && args.submit === true;
  if ((isEnter || isSubmit) && isSameOriginSearchForm(target)) {
    return outcome(RISK_LOW, false, false, REASON_SEARCH_FORM);
  }
  if (isEnter || isSubmit) {
    if (target.submitControl) {
      const control = classifyPageAction(target.submitControl, 'page_click');
      if (control.risk === RISK_HIGH || control.prohibited) return control;
      if (RISK_PATTERN.test(descriptor)) return outcome(RISK_HIGH, true, false, REASON_HIGH);
      return control;
    }
    if (target.inForm) {
      return RISK_PATTERN.test(descriptor)
        ? outcome(RISK_HIGH, true, false, REASON_HIGH)
        : outcome(RISK_MEDIUM, true, false, REASON_FORM_SUBMIT);
    }
    if (actionName === 'page_keypress') return classifyPageAction(target, 'page_click');
  }
  if (
    actionName === 'page_keypress' &&
    ['Escape', 'Tab', 'Shift+Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(
      args.key
    )
  ) {
    return outcome(RISK_LOW, false, false, REASON_FOCUS_KEY);
  }
  if (RISK_PATTERN.test(descriptor)) return outcome(RISK_HIGH, true, false, REASON_HIGH);
  if (targetCanSubmit(target) && !isSameOriginSearchForm(target)) {
    return outcome(RISK_MEDIUM, true, false, REASON_FORM_SUBMIT);
  }
  const tag = String(target.tag || '').toLowerCase();
  const role = String(target.role || '').toLowerCase();
  if (
    actionName === 'page_click' &&
    !targetCanSubmit(target) &&
    (REVERSIBLE_STATE_ROLES.has(String(target.role || '').toLowerCase()) ||
      ['expanded', 'pressed', 'selected', 'checked', 'haspopup'].some(
        (key) => target[key] !== undefined
      )) &&
    tag !== 'a' &&
    role !== 'link' &&
    !target.href
  ) {
    return outcome(RISK_LOW, false, false, REASON_REVERSIBLE);
  }
  const isLink = tag === 'a' || target.role === 'link';
  let safeLink = false;
  if (isLink) {
    try {
      safeLink = ['http:', 'https:'].includes(new URL(String(target.href || '')).protocol);
    } catch (_) {
      safeLink = false;
    }
  }
  if (isLink && !safeLink) return outcome(RISK_PROHIBITED, true, true, REASON_UNSAFE_LINK);
  if (isLink && target.download === true) {
    return outcome(RISK_MEDIUM, true, false, REASON_DOWNLOAD);
  }
  if (isLink) return outcome(RISK_MEDIUM, true, false, REASON_LINK, { navigation: true });
  if (NAVIGATION_PATTERN.test(descriptor)) {
    return outcome(RISK_MEDIUM, true, false, REASON_NAVIGATION, { navigation: true });
  }
  return outcome(RISK_LOW, true, false, REASON_DEFAULT);
}
export function evaluatePageActionPolicy(input = {}) {
  const actionName = String(input.actionName || '');
  const storedSitePolicy = input.sitePolicies?.[input.origin];
  const sensitiveOrigin =
    isPageActionSensitiveOrigin(input.origin) ||
    isPageActionSensitiveOrigin(input.documentOrigin || '');
  const sitePolicy =
    storedSitePolicy === 'allow_low_risk' && sensitiveOrigin ? undefined : storedSitePolicy;
  if (sitePolicy === 'block') return { ...SITE_BLOCKED_RESULT };
  const classification = classifyPageAction(input.target, actionName, input.args);
  if (classification.prohibited) return { allowed: false, ...classification };
  const strictMode = input.strictMode === true;
  const highRisk = classification.risk === RISK_HIGH;
  const originForcesConfirmation = sensitiveOrigin && classification.risk !== RISK_READ_ONLY;
  const requiresExplicitConfirmation =
    highRisk || originForcesConfirmation || (strictMode && classification.navigation === true);
  const trustedBySite =
    sitePolicy === 'allow_low_risk' &&
    !sensitiveOrigin &&
    !classification.navigation &&
    [RISK_LOW, RISK_MEDIUM].includes(classification.risk);
  const requiresConfirmation = strictMode
    ? Boolean((classification.requiresConfirmation || originForcesConfirmation) && !trustedBySite)
    : highRisk || originForcesConfirmation;
  const result = {
    allowed: true,
    ...classification,
    requiresConfirmation,
    requiresExplicitConfirmation,
  };
  result.reason = requiresConfirmation || strictMode ? classification.reason : AUTONOMOUS_REASON;
  return result;
}
export function isPrivateDestinationBlocked(destinationUrl, sourceUrl) {
  let destination;
  try {
    destination = new URL(String(destinationUrl));
  } catch (_) {
    return false;
  }
  if (!['http:', 'https:'].includes(destination.protocol)) return false;
  if (!isPrivateHostname(destination.hostname)) return false;
  let source;
  try {
    source = new URL(String(sourceUrl));
  } catch (_) {
    source = null;
  }
  if (!source || !['http:', 'https:'].includes(source.protocol)) return true;
  return !isPrivateHostname(source.hostname);
}
export function normalizePageActionOccluder(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const occluder = {};
  const index = Number(raw.index);
  if (Number.isInteger(index) && index >= 0) occluder.index = index;
  const tag = capPageText(raw.tag, 32).toLowerCase();
  if (tag) occluder.tag = tag;
  const role = capPageText(raw.role, 40);
  if (role) occluder.role = role;
  const label = capPageText(raw.label, PAGE_ACTION_OCCLUDER_MAX_CHARS);
  if (label) occluder.label = label;
  return Object.keys(occluder).length > 0 ? occluder : null;
}
function describePageActionOccluder(occluder) {
  if (!occluder) return 'another element';
  const parts = [];
  if (occluder.role) parts.push(occluder.role);
  else if (occluder.tag) parts.push(`<${occluder.tag}>`);
  if (occluder.label) parts.push(`"${occluder.label}"`);
  const descriptor = parts.join(' ') || occluder.tag || 'another element';
  return occluder.index == null ? descriptor : `${descriptor} [${occluder.index}]`;
}
export function buildPageActionOcclusionFailure(input = {}) {
  const occluder = normalizePageActionOccluder(input.occluder);
  const target = capPageText(input.targetLabel, PAGE_ACTION_OCCLUDER_MAX_CHARS);
  const targetText = target ? ` for "${target}"` : '';
  return {
    code: PAGE_ACTION_OCCLUSION_CODE,
    message:
      `The target${targetText} is covered by ${describePageActionOccluder(occluder)}, so the ` +
      'click was not delivered. Nothing was dispatched to the page.',
    suggestion:
      'Dismiss or act on the covering element first (inspect it with page_get_state), then ' +
      're-issue the click. Retrying the same target without clearing the cover will fail again.',
    occluder,
  };
}
export function isPageActionPreDispatchFailure(error) {
  if (!error || error.preDispatch !== true) return false;
  return PAGE_ACTION_PRE_DISPATCH_CODES.includes(String(error.code || ''));
}
