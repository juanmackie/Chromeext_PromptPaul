/**
 * @fileoverview Act user-input and manual-intervention pauses and resolutions.
 * @module ActPromptExecution
 */
// prettier-ignore
import { normalizePageManualInterventionArgs, normalizePageUserInputArgs } from '../utils/pageActionPolicy.js';
import { getActManualBlockReason } from './ActOutcome.js';
import { actBlocked, actOk } from './ActActionSupport.js';
// prettier-ignore
const makeRequestId = (prefix) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
function clearObservationState(run) {
  Object.assign(run.pageActions, {
    snapshot: null,
    lastActionHash: '',
    lastActionReceipt: null,
    reverifiedAfterUnverified: false,
    freshActionSnapshotAfterUnverified: false,
  });
}
function pendingRequest(run, { key, requestId, timeoutMs, timeoutResult, emit, resolve }) {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      if (run.pageActions[key]?.id !== requestId) return;
      run.abortController.signal.removeEventListener('abort', onAbort);
      run.pageActions[key] = null;
      resolvePromise(timeoutResult());
    }, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      if (run.pageActions[key]?.id !== requestId) return;
      run.pageActions[key] = null;
      reject(new DOMException('The run was aborted.', 'AbortError'));
    };
    run.abortController.signal.addEventListener('abort', onAbort, { once: true });
    run.pageActions[key] = {
      id: requestId,
      resolve: async (value) => {
        clearTimeout(timer);
        run.abortController.signal.removeEventListener('abort', onAbort);
        run.pageActions[key] = null;
        resolvePromise(await resolve(value));
      },
      reject: onAbort,
    };
    emit?.();
  });
}
// prettier-ignore
export class ActPromptMethods {
  async _executePageManualIntervention(runId, toolCall) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled) {
      return actBlocked('PAGE_ACTIONS_DISABLED', 'Page actions are not enabled for this run.');
    }
    const pa = run.pageActions;
    if (!pa.snapshot) {
      return actBlocked('PAGE_STATE_REQUIRED', 'Inspect the current page before requesting a manual step.');
    }
    if (pa.pendingManualIntervention || pa.pendingUserInput) {
      return actBlocked('PAGE_MANUAL_INTERVENTION_PENDING', 'Another user interaction is already active.');
    }
    const normalized = normalizePageManualInterventionArgs(this._parseToolArguments(toolCall.function.arguments));
    if (!normalized.valid) {
      return actBlocked('PAGE_MANUAL_INTERVENTION_INVALID', normalized.error);
    }
    const requestId = makeRequestId('manual');
    const observed = pa.snapshot;
    pa.lastBlockReason = getActManualBlockReason(observed);
    let activeOrigin = '';
    try {
      activeOrigin = new URL(observed.url || '').origin.slice(0, 160);
    } catch (_) { /* invalid URL stays empty */ }
    const activeTab = {
      tabId: Number(this._currentPageActionTabId(run) || 0),
      title: String(observed.title || '')
        .trim()
        .slice(0, 120),
      origin: activeOrigin,
    };
    clearObservationState(run);
    this._emitEvent(run.id, {
      type: 'page_manual_intervention_request',
      requestId,
      question: normalized.value.question,
      activeTab,
      state: 'paused',
    });
    return pendingRequest(run, {
      key: 'pendingManualIntervention',
      requestId,
      timeoutMs: 300_000,
      timeoutResult: () => actBlocked('PAGE_MANUAL_INTERVENTION_TIMEOUT', 'The manual-intervention request expired. Inspect the page before continuing.'),
      resolve: async () => {
        try {
          await this.pageActionExecutor(this._currentPageActionTabId(run), 'clearPageActionSession', {}, { runId, signal: run.abortController.signal });
        } catch (_) { /* bridge closed */ }
        clearObservationState(run);
        this._emitEvent(run.id, {
          type: 'page_manual_intervention_resumed',
          requestId,
          state: 'resumed',
          message: 'Manual step finished. Inspect the current page before acting again.',
        });
        return actOk({
          resumed: true,
          message: 'Manual step finished. Call page_get_state before the next action.',
        });
      },
    });
  }
  async _executePageUserInput(runId, toolCall) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled) {
      return actBlocked('PAGE_ACTIONS_DISABLED', 'Page actions are not enabled for this run.');
    }
    const pa = run.pageActions;
    if (pa.pendingManualIntervention) {
      return actBlocked('PAGE_MANUAL_INTERVENTION_PENDING', 'Resume the manual step before requesting another answer.');
    }
    if (pa.pendingUserInput) {
      return actBlocked('PAGE_USER_INPUT_PENDING', 'Another user-input request is active.');
    }
    const normalized = normalizePageUserInputArgs(this._parseToolArguments(toolCall.function.arguments));
    if (!normalized.valid) return actBlocked('PAGE_USER_INPUT_INVALID', normalized.error);
    const requestId = makeRequestId('input');
    return pendingRequest(run, {
      key: 'pendingUserInput',
      requestId,
      timeoutMs: 120_000,
      timeoutResult: () => actBlocked('PAGE_USER_INPUT_TIMEOUT', 'The user did not answer in time.'),
      emit: () =>
        this._emitEvent(run.id, {
          type: 'page_user_input_request',
          requestId,
          question: normalized.value.question,
          options: normalized.value.options,
        }),
      resolve: (value) => actOk({ answer: String(value || '').slice(0, 2_000) }),
    });
  }
  resolvePageUserInput(runId, requestId, answer) {
    const pending = this.activeRuns.get(runId)?.pageActions?.pendingUserInput;
    if (!pending || pending.id !== requestId) return false;
    pending.resolve(answer);
    return true;
  }
  resolvePageManualIntervention(runId, requestId, resume) {
    const pending = this.activeRuns.get(runId)?.pageActions?.pendingManualIntervention;
    if (!pending || pending.id !== requestId || resume !== true) return false;
    void pending.resolve();
    return true;
  }
}
