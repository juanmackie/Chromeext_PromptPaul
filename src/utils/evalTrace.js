/** @fileoverview Production-safe no-op interface for evaluation tracing.
 * @module evalTrace */
export function beginEvalTrace() {}
export function recordEvalTrace() {}
export function finishEvalTrace() {}
export const getEvalTrace = () => null;
export function clearEvalTrace() {}
