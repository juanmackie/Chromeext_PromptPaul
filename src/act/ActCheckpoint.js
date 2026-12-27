/**
 * @fileoverview Run-local Act mission checkpoints and pause/resume bookkeeping.
 * @module ActCheckpoint
 */
import {
  clearPageActionCheckpoint as clearCheckpoint,
  getPageActionCheckpoint as getCheckpoint,
  resolveResumeInstruction as resolveResume,
  safeTabOrigin as tabOrigin,
  savePageActionCheckpoint as saveCheckpoint,
} from '../utils/pageActionCheckpoint.js';
import { isLiveRunStatus } from '../utils/runState.js';
import { deriveActOutcome } from './ActOutcome.js';
import { resolveUserInstruction } from '../prompts.js';
import {
  ACT_PROCEDURE_LIMITS as LIMITS,
  PROCEDURE_VALUE_ARGUMENTS as VALUE_ARGS,
} from './ActProcedure.js';
const RISK_CLASSES = ['low', 'medium', 'high'];
const quotaRecord = (quota) =>
  quota
    ? {
        target: quota.target,
        done: (quota.done || []).map(({ key, status, evidenceVersion }) => ({
          key,
          status,
          evidenceVersion,
        })),
      }
    : null;
export class ActCheckpointMethods {
  _getPageActionInstruction(run) {
    const instruction =
      run?.pageActions?.planner?.originalInstruction ||
      resolveUserInstruction(run?.config, run?.conversationHistory);
    return resolveResume(instruction).slice(0, 2_000);
  }
  _buildActMissionRecord(run, overrides = {}) {
    const pa = run.pageActions;
    const planner = pa.planner;
    const targetTabId = Number(pa.targetTabId || (pa.errand ? 0 : run.sourceTabId) || 0) || null;
    const plannerRecord = planner
      ? {
          active: planner.active,
          currentSubGoalIndex: planner.currentSubGoalIndex,
          replanCount: planner.replanCount,
          subGoals: planner.subGoals,
          notesCount: pa.notes?.length || 0,
          quota: quotaRecord(planner.quota),
        }
      : null;
    const sourceUrl =
      pa.documentUrl ||
      pa.snapshot?.url ||
      (pa.errand === true ? pa.trustedSourceUrl : '') ||
      run.config?.sourceTabOrigin;
    return {
      runId: run.id,
      sourceTabId: pa.errand === true ? targetTabId : Number(run.sourceTabId) || null,
      targetTabId,
      sourceTabOrigin: tabOrigin(sourceUrl),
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
  _persistMission(run, actionName, toolCall, actionHash, extra = {}) {
    return saveCheckpoint(
      this._buildActMissionRecord(run, {
        actionName,
        toolCallId: toolCall?.id,
        actionHash,
        snapshotId: run.pageActions.snapshot?.snapshotId,
        ...extra,
      })
    );
  }
  async _savePageActionCheckpoint(run, actionName, toolCall, actionHash) {
    if (
      !run?.pageActions?.enabled ||
      !this._isPageActionMutation(actionName) ||
      !this._errandHasLiveTarget(run)
    )
      return;
    run.pageActions.inFlightAction = {
      actionName: String(actionName).slice(0, 64),
      toolCallId: String(toolCall?.id || '').slice(0, 128),
    };
    await this._persistMission(run, actionName, toolCall, actionHash);
  }
  async _settlePageActionCheckpoint(run, actionName, toolCall, actionHash, receipt) {
    if (!run?.id) return;
    const persist = (extra) => this._persistMission(run, actionName, toolCall, actionHash, extra);
    try {
      if (!this._errandHasLiveTarget(run)) await clearCheckpoint(run.id);
      else if (actionName === 'page_get_state') {
        const existing = await getCheckpoint(run.id);
        if (existing || this._shouldKeepActMission(run))
          await this._saveActMissionSnapshot(run, existing);
        else await clearCheckpoint(run.id);
      } else if (this._isPageActionMutation(actionName)) {
        if (receipt?.disposition === 'delivered_unverified')
          await persist({ status: 'uncertain_delivery', receipt });
        else if (this._shouldKeepActMission(run)) await this._saveActMissionSnapshot(run);
        else await clearCheckpoint(run.id);
      }
    } finally {
      this._clearPageActionInFlight(run, actionName, toolCall);
    }
  }
  _clearPageActionInFlight(run, actionName, toolCall) {
    const inFlight = run?.pageActions?.inFlightAction;
    if (inFlight?.actionName === actionName && inFlight.toolCallId === String(toolCall?.id || ''))
      run.pageActions.inFlightAction = null;
  }
  async _settleTabFailure(run, actionName, toolCall, actionHash, actionReceipt) {
    run.pageActions.lastActionReceipt = actionReceipt;
    await this._settlePageActionCheckpoint(run, actionName, toolCall, actionHash, actionReceipt);
  }
  _recordProcedureStep(run, { tool, target, riskClass, receipt, navigationObserved, origin } = {}) {
    const steps = (run.pageActions.procedureSteps ||= []);
    if (steps.length >= LIMITS.maxSteps) {
      run.pageActions.procedureOverflow = true;
      return;
    }
    const label = String(target?.label || target?.name || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, LIMITS.maxLabelChars);
    if (!label) return;
    const expect = navigationObserved
      ? { type: 'url_change' }
      : receipt?.evidence?.matched === true && VALUE_ARGS[tool]
        ? { type: 'value_set' }
        : receipt?.evidence?.changed === true
          ? { type: 'state_change' }
          : null;
    const stepOrigin = tabOrigin(
      origin || target?.frameOrigin || run.pageActions.documentUrl || run.pageActions.snapshot?.url
    );
    steps.push({
      tool,
      disposition: 'delivered_verified',
      role: String(target?.role || ''),
      label,
      sensitive: target?.sensitive === true,
      inputType: String(target?.type || ''),
      riskClass: RISK_CLASSES.includes(riskClass) ? riskClass : 'low',
      ...(stepOrigin ? { origin: stepOrigin } : {}),
      ...(expect ? { expect } : {}),
    });
  }
  _errandHasLiveTarget(run) {
    return !(run?.pageActions?.errand === true && !(Number(run.pageActions.targetTabId) > 0));
  }
  _shouldKeepActMission(run) {
    const pa = run?.pageActions;
    if (!pa?.enabled || !run?.sourceTabId || !this._errandHasLiveTarget(run)) return false;
    if (pa.parkedForUser === true) return true;
    if (pa.pausedForCorrection === true) return true;
    if (pa.procedureCompleted === true) return false;
    if (
      pa.reverifiedAfterUnverified !== true &&
      ['in_flight', 'delivered_unverified'].includes(pa.lastActionReceipt?.disposition)
    )
      return true;
    if (!pa.planner?.active) return Boolean(pa.actOutcome && pa.actOutcome.status !== 'done');
    return !pa.planner.completedAt || pa.actOutcome?.status !== 'done';
  }
  _saveActMissionSnapshot(run, checkpointHint = null) {
    if (!this._errandHasLiveTarget(run)) {
      return clearCheckpoint(run.id).then(() => ({ cleared: true }));
    }
    const pa = run.pageActions;
    const recovery = pa.recoveryCheckpoint;
    const settled = pa.reverifiedAfterUnverified === true;
    const pending = !settled && (recovery || checkpointHint);
    const receipt = settled
      ? null
      : pa.lastActionReceipt ||
        (recovery
          ? { disposition: 'delivered_unverified', evidence: { kind: recovery.evidence } }
          : null);
    const outcome =
      pa.parkedForUser === true && (!pa.actOutcome || pa.actOutcome.status === 'done')
        ? deriveActOutcome(run, run.status)
        : pa.actOutcome;
    return saveCheckpoint(
      this._buildActMissionRecord(run, {
        status: 'paused',
        outcome,
        ...(pending
          ? {
              actionName: recovery?.actionName || checkpointHint?.actionName,
              toolCallId: recovery?.toolCallId || checkpointHint?.toolCallId,
            }
          : {}),
        receipt,
      })
    );
  }
  async pauseActRunForChange(runId) {
    const run = this.activeRuns.get(runId);
    if (!run?.pageActions?.enabled || !isLiveRunStatus(run.status) || run.status === 'stopping')
      return { success: false, expired: true, error: 'This Act task is no longer running.' };
    const pa = run.pageActions;
    const instruction = this._getPageActionInstruction(run);
    const inFlight = pa.inFlightAction || null;
    const liveReceipt = String(pa.lastActionReceipt?.disposition || '');
    const uncertain =
      Boolean(inFlight) ||
      Boolean(pa.recoveryCheckpoint) ||
      (pa.reverifiedAfterUnverified !== true &&
        ['in_flight', 'delivered_unverified'].includes(liveReceipt));
    if (uncertain) {
      const actionName =
        String(
          inFlight?.actionName ||
            pa.recoveryCheckpoint?.actionName ||
            pa.currentActivityAction ||
            'page action'
        )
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
