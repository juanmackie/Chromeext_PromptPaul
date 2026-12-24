/**
 * @fileoverview Run-local Act mission checkpoints and pause/resume bookkeeping.
 * @module ActCheckpoint
 */
// prettier-ignore
import { clearPageActionCheckpoint, getPageActionCheckpoint, resolveResumeInstruction, safeTabOrigin, savePageActionCheckpoint } from '../utils/pageActionCheckpoint.js';
import { isLiveRunStatus } from '../utils/runState.js';
import { resolveUserInstruction } from '../prompts.js';
import { ACT_PROCEDURE_LIMITS, PROCEDURE_VALUE_ARGUMENTS } from './ActProcedure.js';
// prettier-ignore
export class ActCheckpointMethods {
  _getPageActionInstruction(run) {
    const plannerInstruction = run?.pageActions?.planner?.originalInstruction;
    if (plannerInstruction) return resolveResumeInstruction(plannerInstruction).slice(0, 2_000);
    return resolveResumeInstruction(resolveUserInstruction(run?.config, run?.conversationHistory)).slice(0, 2_000);
  }
  _buildActMissionRecord(run, overrides = {}) {
    const pa = run.pageActions;
    const planner = pa.planner;
    const targetTabId = Number(pa.targetTabId || (pa.errand ? 0 : run.sourceTabId) || 0) || null;
    const sourceTabId = pa.errand === true ? targetTabId : Number(run.sourceTabId) || null;
    const plannerRecord = planner
      ? {
          active: planner.active,
          currentSubGoalIndex: planner.currentSubGoalIndex,
          replanCount: planner.replanCount,
          subGoals: planner.subGoals,
          notesCount: pa.notes?.length || 0,
          quota: planner.quota
            ? {
                target: planner.quota.target,
                done: (planner.quota.done || []).map(({ key, status, evidenceVersion }) => ({
                  key,
                  status,
                  evidenceVersion,
                })),
              }
            : null,
        }
      : null;
    return {
      runId: run.id,
      sourceTabId,
      targetTabId,
      sourceTabOrigin: safeTabOrigin(pa.documentUrl || pa.snapshot?.url || (pa.errand === true ? pa.trustedSourceUrl : '') || run.config?.sourceTabOrigin),
      profileId: run.config?.profileId,
      provider: run.config?.provider,
      instruction: this._getPageActionInstruction(run),
      status: 'in_flight',
      savedAt: Date.now(),
      budgets: pa.budgets,
      planner: plannerRecord,
      receipt: pa.lastActionReceipt,
      ...overrides,
    };
  }
  async _savePageActionCheckpoint(run, actionName, toolCall, actionHash) {
    if (!run?.pageActions?.enabled || !this._isPageActionMutation(actionName)) return;
    if (!this._errandHasLiveTarget(run)) return;
    run.pageActions.inFlightAction = {
      actionName: String(actionName).slice(0, 64),
      toolCallId: String(toolCall?.id || '').slice(0, 128),
    };
    await savePageActionCheckpoint(
      this._buildActMissionRecord(run, {
        actionName,
        toolCallId: toolCall?.id,
        actionHash,
        snapshotId: run.pageActions.snapshot?.snapshotId,
      })
    );
  }
  async _settlePageActionCheckpoint(run, actionName, toolCall, actionHash, receipt) {
    if (!run?.id) return;
    try {
      if (!this._errandHasLiveTarget(run)) {
        await clearPageActionCheckpoint(run.id);
        return;
      }
      if (actionName === 'page_get_state') {
        const existing = await getPageActionCheckpoint(run.id);
        if (existing || this._shouldKeepActMission(run)) {
          await this._saveActMissionSnapshot(run, existing);
        } else await clearPageActionCheckpoint(run.id);
        return;
      }
      if (!this._isPageActionMutation(actionName)) return;
      if (receipt?.disposition === 'delivered_unverified') {
        await savePageActionCheckpoint(
          this._buildActMissionRecord(run, {
            actionName,
            toolCallId: toolCall?.id,
            actionHash,
            snapshotId: run.pageActions.snapshot?.snapshotId,
            status: 'uncertain_delivery',
            receipt,
          })
        );
        return;
      }
      if (this._shouldKeepActMission(run)) await this._saveActMissionSnapshot(run);
      else await clearPageActionCheckpoint(run.id);
    } finally {
      this._clearPageActionInFlight(run, actionName, toolCall);
    }
  }
  _clearPageActionInFlight(run, actionName, toolCall) {
    const inFlight = run?.pageActions?.inFlightAction;
    if (inFlight && inFlight.actionName === actionName && inFlight.toolCallId === String(toolCall?.id || '')) {
      run.pageActions.inFlightAction = null;
    }
  }
  async _settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt) {
    run.pageActions.lastActionReceipt = actionReceipt;
    await this._settlePageActionCheckpoint(run, actionName, toolCall, actionHash, actionReceipt);
  }
  _recordProcedureStep(run, { tool, target, riskClass, receipt, navigationObserved } = {}) {
    const steps = (run.pageActions.procedureSteps ||= []);
    if (steps.length >= ACT_PROCEDURE_LIMITS.maxSteps) {
      run.pageActions.procedureOverflow = true;
      return;
    }
    const label = String(target?.label || target?.name || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, ACT_PROCEDURE_LIMITS.maxLabelChars);
    if (!label) return;
    let expect;
    if (navigationObserved) expect = { type: 'url_change' };
    else if (receipt?.evidence?.matched === true && PROCEDURE_VALUE_ARGUMENTS[tool]) expect = { type: 'value_set' };
    else if (receipt?.evidence?.changed === true) expect = { type: 'state_change' };
    steps.push({
      tool,
      disposition: 'delivered_verified',
      role: String(target?.role || ''),
      label,
      sensitive: target?.sensitive === true,
      inputType: String(target?.type || ''),
      riskClass: ['low', 'medium', 'high'].includes(riskClass) ? riskClass : 'low',
      ...(expect ? { expect } : {}),
    });
  }
  _errandHasLiveTarget(run) {
    return !(run?.pageActions?.errand === true && !(Number(run.pageActions.targetTabId) > 0));
  }
  _shouldKeepActMission(run) {
    const pa = run?.pageActions;
    if (!pa?.enabled || !run?.sourceTabId || !this._errandHasLiveTarget(run)) return false;
    if (pa.pausedForCorrection === true) return true;
    if (pa.procedureCompleted === true) return false;
    const uncertain = pa.reverifiedAfterUnverified !== true && ['in_flight', 'delivered_unverified'].includes(pa.lastActionReceipt?.disposition);
    if (uncertain) return true;
    if (!pa.planner?.active) return Boolean(pa.actOutcome && pa.actOutcome.status !== 'done');
    return !pa.planner.completedAt || pa.actOutcome?.status !== 'done';
  }
  _saveActMissionSnapshot(run, checkpointHint = null) {
    if (!this._errandHasLiveTarget(run)) {
      return clearPageActionCheckpoint(run.id).then(() => ({ cleared: true }));
    }
    const pa = run.pageActions;
    const recovery = pa.recoveryCheckpoint;
    const settled = pa.reverifiedAfterUnverified === true;
    return savePageActionCheckpoint(
      this._buildActMissionRecord(run, {
        status: 'paused',
        outcome: pa.actOutcome,
        ...(!settled && (recovery || checkpointHint)
          ? {
              actionName: recovery?.actionName || checkpointHint?.actionName,
              toolCallId: recovery?.toolCallId || checkpointHint?.toolCallId,
            }
          : {}),
        receipt: settled ? null : pa.lastActionReceipt || (recovery ? { disposition: 'delivered_unverified', evidence: { kind: recovery.evidence } } : null),
      })
    );
  }
  async pauseActRunForChange(runId) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled || !isLiveRunStatus(run.status) || run.status === 'stopping') {
      return { success: false, expired: true, error: 'This Act task is no longer running.' };
    }
    const pa = run.pageActions;
    const instruction = this._getPageActionInstruction(run);
    const inFlight = pa.inFlightAction || null;
    const liveReceipt = String(pa.lastActionReceipt?.disposition || '');
    const uncertain = Boolean(inFlight) || (pa.reverifiedAfterUnverified !== true && ['in_flight', 'delivered_unverified'].includes(liveReceipt)) || Boolean(pa.recoveryCheckpoint);
    if (uncertain) {
      const actionName =
        String(inFlight?.actionName || pa.recoveryCheckpoint?.actionName || pa.currentActivityAction || 'page action')
          .trim()
          .slice(0, 64) || 'page action';
      const toolCallId = String(inFlight?.toolCallId || pa.recoveryCheckpoint?.toolCallId || '')
        .trim()
        .slice(0, 128);
      pa.recoveryCheckpoint = {
        actionName,
        toolCallId,
        evidence: 'paused_during_action',
        savedAt: Date.now(),
      };
      pa.lastActionReceipt = {
        disposition: 'in_flight',
        evidence: { kind: 'paused_during_action' },
      };
      pa.reverifiedAfterUnverified = false;
    }
    pa.pausedForCorrection = true;
    await this.abort(runId);
    return { success: true, checkpointRunId: runId, instruction };
  }
}
