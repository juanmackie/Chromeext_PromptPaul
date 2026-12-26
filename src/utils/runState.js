/** @fileoverview Standardized run/feedback state primitives shared by chat and options.
 * @module runState */
export const RUN_STATES = Object.freeze({
  IDLE: 'idle',
  RUNNING: 'running',
  STREAMING: 'streaming',
  STOPPING: 'stopping',
  COMPLETE: 'complete',
  ERROR: 'error',
  STOPPED: 'stopped',
});
const RUN_STATE_LIST = Object.freeze(Object.values(RUN_STATES));
const ACTIVE_RUN_STATES = Object.freeze([
  RUN_STATES.RUNNING,
  RUN_STATES.STREAMING,
  RUN_STATES.STOPPING,
]);
const LIVE_RUN_STATUSES = Object.freeze([
  'ready',
  'running',
  'streaming',
  'executing_tool',
  'stopping',
]);
export const isLiveRunStatus = (status) =>
  LIVE_RUN_STATUSES.includes(String(status || '').toLowerCase());
export const isRunState = (value) => RUN_STATE_LIST.includes(value);
export const isActiveRunState = (state) => ACTIVE_RUN_STATES.includes(state);
export function setRunState(element, state, options = {}) {
  if (!element || typeof element.setAttribute !== 'function') return RUN_STATES.IDLE;
  const resolved = isRunState(state) ? state : RUN_STATES.IDLE;
  element.setAttribute('data-run-state', resolved);
  if (options.ariaBusy !== false) {
    element.setAttribute('aria-busy', String(isActiveRunState(resolved)));
  }
  if (options.transientComplete && resolved === RUN_STATES.COMPLETE) {
    element.classList.add('is-complete');
    const revert = () => element.classList.remove('is-complete');
    if (typeof setTimeout === 'function') setTimeout(revert, 1500);
    else revert();
  }
  return resolved;
}
