/** @fileoverview Shared classification of tool-execution results: the transport envelope, the domain outcome inside it, and whether a turn counts as failed.
 * @module toolResultOutcome */
export function getToolExecutionEnvelope(executionResult) {
  const outer = executionResult && typeof executionResult === 'object' ? executionResult : {};
  const payload = Object.prototype.hasOwnProperty.call(outer, 'result') ? outer.result : outer;
  const payloadObject = payload && typeof payload === 'object' ? payload : {};
  const error = String(payloadObject.error || (outer.success === false ? outer.error || '' : ''));
  const message = String(payloadObject.message || outer.message || error);
  return { outer, payload, payloadObject, error, message };
}
export function classifyToolExecutionResult(executionResult) {
  const { outer, payload, payloadObject, error, message } =
    getToolExecutionEnvelope(executionResult);
  const handledTabFailure = payloadObject.handled === true && payloadObject.scope === 'tab';
  const actOutcomeNotFailure =
    payloadObject.error === 'PAGE_ACTION_DENIED' ||
    payloadObject.actionReceipt?.disposition === 'not_delivered';
  const executionFailed = Boolean(error || outer.success === false) && !handledTabFailure;
  const flags = { payload, executionFailed, handledTabFailure, actOutcomeNotFailure };
  if (error === 'WEB_SEARCH_NO_RESULTS') {
    return { status: 'no_results', error, message, ...flags };
  }
  if (error || outer.success === false) {
    return { status: 'error', error: error || 'TOOL_ERROR', message, ...flags };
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
      ...flags,
      executionFailed: false,
    };
  }
  return { status: 'success', error: '', message: '', ...flags, executionFailed: false };
}
