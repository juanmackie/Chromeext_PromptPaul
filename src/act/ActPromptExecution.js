/**
 * @fileoverview Act user-input and manual-intervention pauses and resolutions.
 * @module ActPromptExecution
 */
import * as policy from '../utils/pageActionPolicy.js';
import { ACT_OUTCOME_REASONS, getActManualBlockReason } from './ActOutcome.js';
import { randomId } from '../utils/ids.js';
import { actBlocked as blocked, actOk as ok } from './ActActionSupport.js';
const makeRequestId = (prefix) => `${prefix}-${randomId()}`;
function pendingRequest(run, { key, requestId, timeoutMs, timeoutResult, emit, resolve }) {
  return new Promise((resolvePromise, reject) => {
    const pa = run.pageActions;
    const signal = run.abortController.signal;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      pa[key] = null;
    };
    const timer = setTimeout(() => {
      if (pa[key]?.id !== requestId) return;
      cleanup();
      pa.parkedForUser = true;
      if (key === 'pendingUserInput') pa.lastBlockReason = 'ambiguous';
      else if (!ACT_OUTCOME_REASONS.includes(pa.lastBlockReason))
        pa.lastBlockReason = 'needs_confirmation';
      resolvePromise(timeoutResult());
    }, timeoutMs);
    const onAbort = () => {
      if (pa[key]?.id !== requestId) return;
      cleanup();
      reject(new DOMException('The run was aborted.', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pa[key] = {
      id: requestId,
      resolve: async (value) => {
        cleanup();
        pa.parkedForUser = false;
        resolvePromise(await resolve(value));
      },
      reject: onAbort,
    };
    emit?.();
  });
}
export class ActPromptMethods {
  async _executePageManualIntervention(runId, toolCall) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled)
      return blocked('PAGE_ACTIONS_DISABLED', 'Page actions are not enabled for this run.');
    const pa = run.pageActions;
    if (!pa.snapshot)
      return blocked('PAGE_STATE_REQUIRED', 'Inspect the page before a manual step.');
    if (pa.pendingManualIntervention || pa.pendingUserInput)
      return blocked('PAGE_MANUAL_INTERVENTION_PENDING', 'User interaction already active.');
    const normalized = policy.normalizePageManualInterventionArgs(
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalized.valid) return blocked('PAGE_MANUAL_INTERVENTION_INVALID', normalized.error);
    const requestId = makeRequestId('manual');
    const observed = pa.snapshot;
    pa.lastBlockReason = getActManualBlockReason(observed);
    let activeOrigin = '';
    try {
      activeOrigin = new URL(observed.url || '').origin.slice(0, 160);
    } catch (_) {
      /* invalid URL stays empty */
    }
    const tabId = this._currentPageActionTabId(run);
    const activeTab = {
      tabId: Number(tabId || 0),
      title: String(observed.title || '')
        .trim()
        .slice(0, 120),
      origin: activeOrigin,
    };
    this._resetPageActionObservation(run.pageActions);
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
      timeoutResult: () => {
        this._emitEvent(run.id, {
          type: 'page_manual_intervention_resumed',
          requestId,
          state: 'timed_out',
          timedOut: true,
        });
        return blocked(
          'PAGE_MANUAL_INTERVENTION_TIMEOUT',
          'Manual request expired; inspect the page.'
        );
      },
      resolve: async () => {
        try {
          await this.pageActionExecutor(
            tabId,
            'clearPageActionSession',
            {},
            { runId, signal: run.abortController.signal }
          );
        } catch (_) {
          /* bridge closed */
        }
        this._resetPageActionObservation(run.pageActions);
        this._emitEvent(run.id, {
          type: 'page_manual_intervention_resumed',
          requestId,
          state: 'resumed',
          message: 'Manual step finished. Inspect the current page before acting again.',
        });
        return ok({ resumed: true, message: 'Manual step finished; inspect before acting.' });
      },
    });
  }
  async _executePageUserInput(runId, toolCall) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled)
      return blocked('PAGE_ACTIONS_DISABLED', 'Page actions are not enabled for this run.');
    const pa = run.pageActions;
    if (pa.pendingManualIntervention)
      return blocked('PAGE_MANUAL_INTERVENTION_PENDING', 'Resume the manual step first.');
    if (pa.pendingUserInput)
      return blocked('PAGE_USER_INPUT_PENDING', 'Another user-input request is active.');
    const normalized = policy.normalizePageUserInputArgs(
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalized.valid) return blocked('PAGE_USER_INPUT_INVALID', normalized.error);
    const requestId = makeRequestId('input');
    return pendingRequest(run, {
      key: 'pendingUserInput',
      requestId,
      timeoutMs: 120_000,
      timeoutResult: () => {
        this._emitEvent(run.id, {
          type: 'page_user_input_resolved',
          requestId,
          state: 'timed_out',
          timedOut: true,
        });
        return blocked('PAGE_USER_INPUT_TIMEOUT', 'No answer in time.');
      },
      emit: () =>
        this._emitEvent(run.id, {
          type: 'page_user_input_request',
          requestId,
          question: normalized.value.question,
          options: normalized.value.options,
        }),
      resolve: (value) => {
        this._emitEvent(run.id, {
          type: 'page_user_input_resolved',
          requestId,
          state: 'resolved',
        });
        return ok({ answer: String(value || '').slice(0, 2_000) });
      },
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
