/**
 * @fileoverview Pure, dependency-injected replay engine for Act procedures.
 * @module ActProcedureReplay
 *
 * Replays a deterministic ActProcedure (shared v1 contract) against live page
 * state supplied by the caller. There are no selectors, coordinates, page
 * JavaScript, or model calls: each step is matched by semantic role and
 * normalized accessible name, then executed through an injected action
 * function. Every bailout names the failed step and the unexecuted remainder
 * so the host can hand control back to RunOrchestrator without replaying a
 * possibly-landed mutation.
 */

const PROCEDURE_VERSION = 1;
const RISK_CLASSES = new Set(['low', 'medium', 'high']);

/**
 * Case- and whitespace-insensitive form used for semantic matching.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeName(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Values a procedure may substitute into a value slot. Empty strings are
 * allowed (a field may be cleared); non-finite numbers are not.
 * @param {unknown} value
 * @returns {boolean}
 */
function isProvidedValue(value) {
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Concise structural validation of the fields this engine relies on.
 * @param {unknown} procedure
 * @returns {object}
 */
function assertProcedure(procedure) {
  if (!procedure || procedure.version !== PROCEDURE_VERSION)
    throw new TypeError('ActProcedure must use version 1');
  if (typeof procedure.origin !== 'string' || !procedure.origin)
    throw new TypeError('ActProcedure requires an origin');
  if (!Array.isArray(procedure.steps)) throw new TypeError('ActProcedure requires steps');
  const indexes = new Set();
  for (const step of procedure.steps) {
    if (!step || !Number.isInteger(step.index) || step.index < 0 || indexes.has(step.index))
      throw new TypeError('ActProcedure steps need unique non-negative indexes');
    indexes.add(step.index);
    if (typeof step.tool !== 'string' || !step.tool)
      throw new TypeError('ActProcedure steps need a tool');
    if (typeof step.role !== 'string' || typeof step.label !== 'string')
      throw new TypeError('ActProcedure steps need a role and label');
    if (!RISK_CLASSES.has(step.riskClass))
      throw new TypeError('ActProcedure steps need a known riskClass');
    if (step.valueSlot != null && (typeof step.valueSlot.key !== 'string' || !step.valueSlot.key))
      throw new TypeError('ActProcedure valueSlots need a key');
  }
  return procedure;
}

/**
 * Normalize a URL or origin to its strict origin (scheme, host, port) so a path
 * change within the same origin is allowed but a host change is not.
 * @param {unknown} value
 * @returns {string}
 */
function originOf(value) {
  try {
    const parsed = new URL(String(value || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch (_) {
    return '';
  }
}

/**
 * Metadata for one value slot. The provided value itself is never included.
 * @param {object} slot
 * @param {object} values
 * @returns {{key: string, label: string, provided: boolean, sensitive: boolean}}
 */
function slotPreview(slot, values) {
  return {
    key: slot.key,
    label: typeof slot.label === 'string' && slot.label ? slot.label : slot.key,
    provided: isProvidedValue(values?.[slot.key]),
    sensitive: slot.sensitive === true,
  };
}

/**
 * Build the single upfront preview card for a procedure.
 * @param {object} procedure ActProcedure v1.
 * @param {object} [values] Values already supplied by the user.
 * @returns {{
 *   origin: string,
 *   stepCount: number,
 *   hasHighRisk: boolean,
 *   slots: Array<{key: string, label: string, provided: boolean, sensitive: boolean}>,
 *   steps: Array<{
 *     index: number,
 *     tool: string,
 *     role: string,
 *     label: string,
 *     riskClass: string,
 *     valueSlot: null | {key: string, label: string, provided: boolean, sensitive: boolean},
 *   }>,
 * }}
 */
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

/**
 * Match a procedure step to one semantic snapshot element. Exact role plus
 * normalized `label` wins; `ariaLabel`/`text` are considered only when no
 * element has an exact label. Sensitive elements never match, and more than
 * one match is ambiguous rather than a guess.
 * @param {Array<object>} elements Semantic snapshot elements.
 * @param {object} step ActProcedure step.
 * @returns {{ok: true, element: object} | {ok: false, reason: 'target_missing' | 'target_ambiguous', matchCount: number}}
 */
export function matchSemanticTarget(elements, step) {
  const role = normalizeName(step?.role);
  const label = normalizeName(step?.label);
  const candidates = (Array.isArray(elements) ? elements : []).filter(
    (element) =>
      element && element.sensitive !== true && Number.isInteger(element.index) && element.index >= 0
  );
  const byRole = candidates.filter((element) => !role || normalizeName(element.role) === role);
  let matches = [];
  if (label) {
    const exact = byRole.filter((element) => normalizeName(element.label) === label);
    matches = exact.length
      ? exact
      : byRole.filter(
          (element) =>
            normalizeName(element.ariaLabel) === label || normalizeName(element.text) === label
        );
  } else if (role) {
    matches = byRole;
  }
  if (matches.length === 1) return { ok: true, element: matches[0] };
  return {
    ok: false,
    reason: matches.length ? 'target_ambiguous' : 'target_missing',
    matchCount: matches.length,
  };
}

/**
 * Deterministically replay a procedure. Resolves to a done summary or a
 * bailout summary; it never throws for page-state conditions.
 * @param {object} options
 * @param {object} options.procedure ActProcedure v1.
 * @param {object} [options.values] Value-slot values.
 * @param {{
 *   getState: () => (object | Promise<object>),
 *   executeAction: (action: object) => (object | Promise<object>),
 *   policyCheck?: (step: object, element: object, value: unknown) => object,
 *   requestConfirmation?: (step: object, element: object, value: unknown) => Promise<boolean>,
 *   confirmInExecutor?: boolean,
 *   onStepProgress?: (event: object) => void,
 * }} options.deps Injected host functions. `confirmInExecutor` says the host's
 *   `executeAction` already enforces policy and high-risk confirmation, so the
 *   engine does not ask twice.
 * @param {{aborted?: boolean}} [options.signal] Abort signal checked before each step.
 * @returns {Promise<object>} Done or bailout summary.
 */
export async function replayActProcedure({ procedure, values = {}, deps, signal } = {}) {
  assertProcedure(procedure);
  if (!deps || typeof deps.getState !== 'function' || typeof deps.executeAction !== 'function')
    throw new TypeError('replayActProcedure requires getState and executeAction');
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

  for (let position = 0; position < procedure.steps.length; position += 1) {
    const step = procedure.steps[position];
    if (signal?.aborted) return bail('aborted', position);
    const state = await deps.getState();
    lastState = state;
    const expectedOrigin = originOf(procedure.origin);
    const hasOrigin = state?.origin != null && state.origin !== '';
    const hasUrl = state?.url != null && state.url !== '';
    const reportedOrigin = hasOrigin ? originOf(state.origin) : '';
    const urlOrigin = hasUrl ? originOf(state.url) : '';
    if (
      !expectedOrigin ||
      (!hasOrigin && !hasUrl) ||
      (hasOrigin && reportedOrigin !== expectedOrigin) ||
      (hasUrl && urlOrigin !== expectedOrigin)
    ) {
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
    // A high-risk step always confirms, even after the upfront preview approval.
    // A host that confirms inside executeAction declares that with
    // `confirmInExecutor`, so the user sees one card, not two.
    const confirmInExecutor = deps.confirmInExecutor === true;
    const decision = confirmInExecutor
      ? requested
      : step.riskClass === 'high'
        ? 'confirm'
        : requested;
    if (decision !== 'allow' && decision !== 'confirm') return bail('policy_blocked', position);
    if (decision === 'confirm') {
      if (typeof deps.requestConfirmation !== 'function')
        return bail('confirmation_unavailable', position);
      const approved = await deps.requestConfirmation(step, element, value);
      if (approved !== true) return bail('user_declined', position);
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
    if (disposition === 'delivered_unverified') return bail('delivered_unverified', position, true);
    // `not_delivered` is certain; any unknown disposition may have landed, so it
    // stays uncertain and is never replayed blindly.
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
