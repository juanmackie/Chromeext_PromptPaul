/**
 * @fileoverview Pure, dependency-injected replay engine for Act procedures.
 * @module ActProcedureReplay
 */
import { detectUnexpectedPageAlert } from './ActPageSignals.js';
const PROCEDURE_VERSION = 1;
const RISK_CLASSES = new Set(['low', 'medium', 'high']);
const normalizeName = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
const isProvidedValue = (value) =>
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value));
const invalid = (message) => {
  throw new TypeError(message);
};
function assertProcedure(procedure) {
  if (!procedure || procedure.version !== PROCEDURE_VERSION)
    invalid('ActProcedure must use version 1');
  if (typeof procedure.origin !== 'string' || !procedure.origin)
    invalid('ActProcedure needs an origin');
  if (!Array.isArray(procedure.steps)) invalid('ActProcedure needs steps');
  const indexes = new Set();
  for (const step of procedure.steps) {
    if (!step || !Number.isInteger(step.index) || step.index < 0 || indexes.has(step.index))
      invalid('ActProcedure step indexes must be unique non-negative integers');
    indexes.add(step.index);
    if (typeof step.tool !== 'string' || !step.tool) invalid('ActProcedure steps need a tool');
    if (typeof step.role !== 'string' || typeof step.label !== 'string')
      invalid('ActProcedure steps need a role and label');
    if (!RISK_CLASSES.has(step.riskClass)) invalid('ActProcedure steps need a known riskClass');
    if (step.valueSlot != null && (typeof step.valueSlot.key !== 'string' || !step.valueSlot.key))
      invalid('ActProcedure valueSlots need a key');
  }
  return procedure;
}
function originOf(value) {
  try {
    const parsed = new URL(String(value || ''));
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : '';
  } catch (_) {
    return '';
  }
}
const matchesOrigin = (state, expected) => {
  if (!expected) return false;
  const origins = [state?.origin, state?.url].filter((value) => value != null && value !== '');
  return origins.length > 0 && origins.every((value) => originOf(value) === expected);
};
const slotPreview = (slot, values) => ({
  key: slot.key,
  label: typeof slot.label === 'string' && slot.label ? slot.label : slot.key,
  provided: isProvidedValue(values?.[slot.key]),
  sensitive: slot.sensitive === true,
});
export function buildReplayPreview(procedure, values = {}) {
  assertProcedure(procedure);
  const slots = new Map();
  const steps = procedure.steps.map((step) => {
    const valueSlot = step.valueSlot ? slotPreview(step.valueSlot, values) : null;
    if (valueSlot && !slots.has(valueSlot.key)) slots.set(valueSlot.key, valueSlot);
    return {
      index: step.index,
      tool: step.tool,
      role: step.role,
      label: step.label,
      riskClass: step.riskClass,
      valueSlot,
    };
  });
  return {
    origin: procedure.origin,
    stepCount: steps.length,
    hasHighRisk: procedure.steps.some((step) => step.riskClass === 'high'),
    slots: [...slots.values()],
    steps,
  };
}
export function matchSemanticTarget(elements, step) {
  const role = normalizeName(step?.role);
  const label = normalizeName(step?.label);
  const candidates = (Array.isArray(elements) ? elements : []).filter(
    (e) => e && e.sensitive !== true && Number.isInteger(e.index) && e.index >= 0
  );
  const byRole = candidates.filter((e) => !role || normalizeName(e.role) === role);
  let matches = [];
  if (label) {
    const exact = byRole.filter((e) => normalizeName(e.label) === label);
    matches = exact.length
      ? exact
      : byRole.filter(
          (e) => normalizeName(e.ariaLabel) === label || normalizeName(e.text) === label
        );
  } else if (role) matches = byRole;
  if (matches.length === 1) return { ok: true, element: matches[0] };
  return {
    ok: false,
    reason: matches.length ? 'target_ambiguous' : 'target_missing',
    matchCount: matches.length,
  };
}
export async function replayActProcedure({ procedure, values = {}, deps, signal } = {}) {
  assertProcedure(procedure);
  if (!deps || typeof deps.getState !== 'function' || typeof deps.executeAction !== 'function')
    invalid('replayActProcedure requires getState and executeAction');
  const startedAt = Date.now();
  const totalSteps = procedure.steps.length;
  const results = [];
  let completedSteps = 0;
  let lastState = null;
  let pendingState = null;
  const observePostState = async () => {
    try {
      const state = await deps.getState();
      return state && typeof state === 'object' ? state : null;
    } catch (_) {
      return null;
    }
  };
  const bail = (reason, position, uncertain = false) => ({
    status: 'bailout',
    reason,
    failedStepIndex: procedure.steps[position].index,
    completedSteps,
    totalSteps,
    durationMs: Date.now() - startedAt,
    llmCalls: 0,
    uncertain,
    remainingSteps: procedure.steps.slice(position),
    lastState,
    results,
  });
  const alertBail = (position, alertText, postState) => ({
    status: 'bailout',
    reason: 'unexpected_alert',
    failedStepIndex: procedure.steps[position].index,
    completedSteps,
    totalSteps,
    durationMs: Date.now() - startedAt,
    llmCalls: 0,
    uncertain: false,
    alertText,
    remainingSteps: procedure.steps.slice(position + 1),
    lastState: postState,
    results,
  });
  const expectedOrigin = originOf(procedure.origin);
  for (let position = 0; position < procedure.steps.length; position += 1) {
    const step = procedure.steps[position];
    if (signal?.aborted) return bail('aborted', position);
    const state = pendingState || (await deps.getState());
    lastState = state;
    if (!matchesOrigin(state, expectedOrigin)) return bail('origin_mismatch', position);
    const target = matchSemanticTarget(state?.elements, step);
    if (!target.ok) return bail(target.reason, position);
    const element = target.element;
    let value;
    if (step.valueSlot) {
      value = values?.[step.valueSlot.key];
      if (!isProvidedValue(value)) return bail('missing_value', position);
    }
    const requested = (await deps.policyCheck?.(step, element, value))?.decision ?? 'allow';
    const decision =
      deps.confirmInExecutor === true || step.riskClass !== 'high' ? requested : 'confirm';
    if (decision !== 'allow' && decision !== 'confirm') return bail('policy_blocked', position);
    if (decision === 'confirm') {
      if (typeof deps.requestConfirmation !== 'function')
        return bail('confirmation_unavailable', position);
      if ((await deps.requestConfirmation(step, element, value)) !== true)
        return bail('user_declined', position);
    }
    if (signal?.aborted) return bail('aborted', position);
    const outcome = await deps.executeAction({
      tool: step.tool,
      index: element.index,
      snapshotId: state.snapshotId,
      value,
      step,
    });
    const postconditionFailed = outcome?.receipt?.evidence?.matched === false;
    const disposition = postconditionFailed ? 'delivered_unverified' : outcome?.disposition;
    results.push({
      index: step.index,
      tool: step.tool,
      disposition: disposition ?? 'not_delivered',
      receipt: outcome?.receipt ?? null,
      url: typeof outcome?.url === 'string' ? outcome.url : null,
      error: typeof outcome?.error === 'string' ? outcome.error : null,
    });
    if (disposition === 'delivered_verified') completedSteps += 1;
    deps.onStepProgress?.({
      index: step.index,
      tool: step.tool,
      disposition: disposition ?? 'not_delivered',
      completedSteps,
      totalSteps,
    });
    if (disposition !== 'delivered_verified') {
      if (disposition === 'not_delivered') return bail('not_delivered', position);
      return bail('delivered_unverified', position, true);
    }
    const postState = signal?.aborted ? null : await observePostState();
    pendingState = postState;
    if (postState && matchesOrigin(postState, expectedOrigin)) {
      const alert = detectUnexpectedPageAlert(state, postState);
      if (alert.detected) return alertBail(position, alert.text, postState);
    }
    continue;
  }
  return {
    status: 'done',
    completedSteps,
    totalSteps,
    durationMs: Date.now() - startedAt,
    llmCalls: 0,
    results,
  };
}
