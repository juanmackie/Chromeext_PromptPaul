/**
 * @fileoverview Pure, dependency-injected replay engine for Act procedures.
 * @module ActProcedureReplay
 */
const PROCEDURE_VERSION = 1;
const RISK_CLASSES = new Set(['low', 'medium', 'high']);
const normalizeName = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
// prettier-ignore
const isProvidedValue = (value) => typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
// prettier-ignore
function assertProcedure(procedure) {
  if (!procedure || procedure.version !== PROCEDURE_VERSION) throw new TypeError('ActProcedure must use version 1');
  if (typeof procedure.origin !== 'string' || !procedure.origin) throw new TypeError('ActProcedure requires an origin');
  if (!Array.isArray(procedure.steps)) throw new TypeError('ActProcedure requires steps');
  const indexes = new Set();
  for (const step of procedure.steps) {
    if (!step || !Number.isInteger(step.index) || step.index < 0 || indexes.has(step.index)) throw new TypeError('ActProcedure steps need unique non-negative indexes');
    indexes.add(step.index);
    if (typeof step.tool !== 'string' || !step.tool) throw new TypeError('ActProcedure steps need a tool');
    if (typeof step.role !== 'string' || typeof step.label !== 'string') throw new TypeError('ActProcedure steps need a role and label');
    if (!RISK_CLASSES.has(step.riskClass)) throw new TypeError('ActProcedure steps need a known riskClass');
    if (step.valueSlot != null && (typeof step.valueSlot.key !== 'string' || !step.valueSlot.key)) throw new TypeError('ActProcedure valueSlots need a key');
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
// prettier-ignore
export function matchSemanticTarget(elements, step) {
  const role = normalizeName(step?.role);
  const label = normalizeName(step?.label);
  const candidates = (Array.isArray(elements) ? elements : []).filter((element) => element && element.sensitive !== true && Number.isInteger(element.index) && element.index >= 0);
  const byRole = candidates.filter((element) => !role || normalizeName(element.role) === role);
  let matches = [];
  if (label) {
    const exact = byRole.filter((element) => normalizeName(element.label) === label);
    matches = exact.length ? exact : byRole.filter((element) => normalizeName(element.ariaLabel) === label || normalizeName(element.text) === label);
  } else if (role) matches = byRole;
  if (matches.length === 1) return { ok: true, element: matches[0] };
  return {
    ok: false,
    reason: matches.length ? 'target_ambiguous' : 'target_missing',
    matchCount: matches.length,
  };
}
// prettier-ignore
export async function replayActProcedure({ procedure, values = {}, deps, signal } = {}) {
  assertProcedure(procedure);
  if (!deps || typeof deps.getState !== 'function' || typeof deps.executeAction !== 'function') throw new TypeError('replayActProcedure requires getState and executeAction');
  const startedAt = Date.now();
  const totalSteps = procedure.steps.length;
  const results = [];
  let completedSteps = 0;
  let lastState = null;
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
  const expectedOrigin = originOf(procedure.origin);
  for (let position = 0; position < procedure.steps.length; position += 1) {
    const step = procedure.steps[position];
    if (signal?.aborted) return bail('aborted', position);
    const state = await deps.getState();
    lastState = state;
    const hasOrigin = state?.origin != null && state.origin !== '';
    const hasUrl = state?.url != null && state.url !== '';
    if (!expectedOrigin || (!hasOrigin && !hasUrl) || (hasOrigin && originOf(state.origin) !== expectedOrigin) || (hasUrl && originOf(state.url) !== expectedOrigin)) {
      return bail('origin_mismatch', position);
    }
    const target = matchSemanticTarget(state?.elements, step);
    if (!target.ok) return bail(target.reason, position);
    const element = target.element;
    let value;
    if (step.valueSlot) {
      value = values?.[step.valueSlot.key];
      if (!isProvidedValue(value)) return bail('missing_value', position);
    }
    const requested = (await deps.policyCheck?.(step, element, value))?.decision ?? 'allow';
    const decision = deps.confirmInExecutor === true ? requested : step.riskClass === 'high' ? 'confirm' : requested;
    if (decision !== 'allow' && decision !== 'confirm') return bail('policy_blocked', position);
    if (decision === 'confirm') {
      if (typeof deps.requestConfirmation !== 'function') return bail('confirmation_unavailable', position);
      if ((await deps.requestConfirmation(step, element, value)) !== true) return bail('user_declined', position);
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
    if (disposition === 'delivered_verified') continue;
    if (disposition === 'not_delivered') return bail('not_delivered', position);
    return bail('delivered_unverified', position, true);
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
