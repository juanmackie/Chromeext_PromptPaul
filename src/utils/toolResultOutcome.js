/**
 * @fileoverview Shared classification of tool-execution results: the transport
 * envelope, the domain outcome inside it, and whether a turn counts as failed.
 * @module toolResultOutcome
 */

/**
 * Unwrap the standard `{ success, result }` tool-execution envelope.
 * @param {*} executionResult
 * @returns {{outer: object, payload: *, payloadObject: object, error: string, message: string}}
 */
export function getToolExecutionEnvelope(executionResult) {
  const outer = executionResult && typeof executionResult === 'object' ? executionResult : {};
  const payload = Object.prototype.hasOwnProperty.call(outer, 'result') ? outer.result : outer;
  const payloadObject = payload && typeof payload === 'object' ? payload : {};
  const error = String(payloadObject.error || (outer.success === false ? outer.error || '' : ''));
  const message = String(payloadObject.message || outer.message || error);
  return { outer, payload, payloadObject, error, message };
}

/**
 * Classify an orchestrator tool result, including errors nested inside the
 * standard `{ success, result }` execution envelope.
 *
 * `status` describes the tool outcome for display. `executionFailed` is the
 * retry/accounting view: a handled tab-scoped error is a domain outcome, not a
 * failed execution. `actOutcomeNotFailure` marks Act policy outcomes (a denial
 * or a not-delivered receipt) that must not count against the retry cap.
 *
 * @param {*} executionResult
 * @returns {{status: 'success'|'error'|'no_results', error: string, message: string,
 *   payload: *, executionFailed: boolean, handledTabFailure: boolean,
 *   actOutcomeNotFailure: boolean}}
 */
export function classifyToolExecutionResult(executionResult) {
  const { outer, payload, payloadObject, error, message } =
    getToolExecutionEnvelope(executionResult);
  const handledTabFailure = payloadObject.handled === true && payloadObject.scope === 'tab';
  const actOutcomeNotFailure =
    payloadObject.error === 'PAGE_ACTION_DENIED' ||
    payloadObject.actionReceipt?.disposition === 'not_delivered';
  const executionFailed = Boolean(error || outer.success === false) && !handledTabFailure;

  if (error === 'WEB_SEARCH_NO_RESULTS') {
    return {
      status: 'no_results',
      error,
      message,
      payload,
      executionFailed,
      handledTabFailure,
      actOutcomeNotFailure,
    };
  }
  if (error || outer.success === false) {
    return {
      status: 'error',
      error: error || 'TOOL_ERROR',
      message,
      payload,
      executionFailed,
      handledTabFailure,
      actOutcomeNotFailure,
    };
  }
  if (
    Object.prototype.hasOwnProperty.call(payloadObject, 'query') &&
    Array.isArray(payloadObject.sources) &&
    payloadObject.sources.length === 0
  ) {
    return {
      status: 'no_results',
      error: 'WEB_SEARCH_NO_RESULTS',
      message: 'Web search returned no usable sources.',
      payload,
      executionFailed: false,
      handledTabFailure,
      actOutcomeNotFailure,
    };
  }
  return {
    status: 'success',
    error: '',
    message: '',
    payload,
    executionFailed: false,
    handledTabFailure,
    actOutcomeNotFailure,
  };
}
