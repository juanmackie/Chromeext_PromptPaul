/**
 * @fileoverview Run start validation/state creation, checkpoint carry-forward, terminal teardown.
 * @module RunLifecycle
 */
import { resolveUserInstruction } from '../prompts.js';
import { normalizePageActionHttpUrl } from '../utils/pageDom.js';
import * as policy1 from '../utils/pageActionPolicy.js';
import * as sites from '../utils/pageActionSitePolicies.js';
import { normalizeToolChoice } from '../utils/toolChoiceBuilder.js';
import { supportsHermesClientTools } from './HermesTransport.js';
import * as checkpoints from '../utils/pageActionCheckpoint.js';
import { recordDevDiagnostic } from '../utils/devDiagnostics.js';
import { recordEvalTrace } from '../utils/evalTrace.js';
import * as act from '../act/index.js';
import { createRunBudgetState } from './RunMetrics.js';
import { P } from './RunConstants.js';
const RUN_DEFAULTS = {
  accumulatedText: '',
  activeToolCall: null,
  hasReasoning: false,
  completionReason: null,
  completionUsage: null,
  completionUsageTraced: false,
  completionProvider: null,
  tokenLimitReached: false,
  recoveryAttempted: false,
  recoverySucceeded: false,
  executeInProgress: false,
  status: 'ready',
};
const TIMING_DEFAULTS = {
  providerCalls: 0,
  toolCalls: 0,
  firstTokenMs: null,
  retries: 0,
  failures: 0,
};
const PAGE_DEFAULTS = {
  privateDestinationBlocked: false,
  sessionApproval: false,
  planner: null,
  lastActionReceipt: null,
  reverifiedAfterUnverified: false,
  freshActionSnapshotAfterUnverified: false,
  currentActivityAction: null,
  currentActionTitle: null,
  lastDeniedAction: null,
  lastDecisionOutcome: null,
  lastBlockReason: null,
  confirmationTimedOut: false,
  currentTabTitle: '',
  currentTabOrigin: '',
  repeatedActionCount: 0,
  identicalObservationStreak: 0,
  lastObservedFingerprint: '',
  noProgressMutationCount: 0,
  occludedTargetKey: '',
  occludedRepeatCount: 0,
  scrollStalled: false,
  scrollStallLocationKey: '',
  unopenedSearchCount: 0,
  evalDryRunMutationIntercepted: false,
  evalDryRunFinalInspectionComplete: false,
  loopWarnings: 0,
  finalVerificationCompleted: false,
  finalVerificationRequested: false,
  pageMutationOccurred: false,
  pendingConfirmation: null,
  pendingUserInput: null,
  pendingManualIntervention: null,
  procedureCompleted: false,
  procedureAttempted: false,
  procedureBailout: null,
};
const HERMES_DEFAULTS = {
  remoteRunId: null,
  sessionId: null,
  sessionKey: '',
  stopRequested: false,
  pendingApproval: null,
};
const GOAL_STATUSES = ['pending', 'in_progress', 'completed', 'skipped'];
const PROC_VALUE_KEY = /^[a-z][a-z0-9_]*$/;
const capText = (value, max) => String(value || '').slice(0, max);
function restoredBudget(value, cap) {
  return Math.min(cap, Math.max(0, Math.floor(Number(value) || 0)));
}
function normEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return null;
  return {
    subGoalIndex: Number.isInteger(evidence.subGoalIndex) ? evidence.subGoalIndex : null,
    disposition: capText(evidence.disposition, 32),
    actionName: capText(evidence.actionName, 64),
    evidenceKind: capText(evidence.evidenceKind, 64),
    receiptId: Number(evidence.receiptId) || null,
  };
}
function validateProcedureValues(pageActionsEnabled, config) {
  if (!pageActionsEnabled) throw new Error('A saved procedure needs Act enabled for its run.');
  if (!config.requestedSkill) throw new Error('A saved procedure needs its skill.');
  const values = config.actProcedureValues;
  if (values == null) return;
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw new Error('Procedure values must be an object.');
  const entries = Object.entries(values);
  if (entries.length > 16) throw new Error('A procedure accepts at most 16 values.');
  for (const [key, value] of entries) {
    if (key.length > 40 || !PROC_VALUE_KEY.test(key))
      throw new Error('A procedure value has an invalid key.');
    if (!(
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      (typeof value === 'string' && value.length <= 2_000)
    ))
      throw new Error('A procedure value is invalid.');
  }
}
export class RunLifecycleMethods {
  async _resolveErrandTargetUrl(config, sitePolicies = {}) {
    let sourceTabUrl = '';
    if (this.pageActionDocumentProvider)
      try {
        const tab = await this.pageActionDocumentProvider(config.sourceTabId);
        sourceTabUrl = normalizePageActionHttpUrl(tab?.url || '');
      } catch (_) {
        sourceTabUrl = '';
      }
    if (!sourceTabUrl) sourceTabUrl = normalizePageActionHttpUrl(config.sourceTabOrigin || '');
    const hasExplicitUrl =
      config.errandUrl !== undefined && config.errandUrl !== null && config.errandUrl !== '';
    let targetUrl;
    if (hasExplicitUrl) {
      targetUrl = policy1.normalizePageActionErrandUrl(config.errandUrl);
      if (!targetUrl) throw P.codedError(P.ERR_ERRAND_ADDRESS, 'PAGE_ERRAND_URL_INVALID');
      if (policy1.isPrivateDestinationBlocked(targetUrl, sourceTabUrl))
        throw P.codedError(P.ERR_ERRAND_PRIVATE, 'PAGE_ACTION_PRIVATE_DESTINATION');
    } else {
      if (!sourceTabUrl) throw P.codedError(P.ERR_ERRAND_SOURCE, 'PAGE_ERRAND_NO_SOURCE_TAB');
      targetUrl = policy1.normalizePageActionErrandUrl(sourceTabUrl);
      if (!targetUrl) throw P.codedError(P.ERR_ERRAND_PAGE, 'PAGE_ERRAND_URL_INVALID');
    }
    const targetOrigin = sites.getPageActionSiteOrigin(targetUrl);
    if (!targetOrigin) throw P.codedError(P.ERR_ERRAND_DEST, 'PAGE_ERRAND_URL_INVALID');
    if (sitePolicies[targetOrigin] === 'block')
      throw P.codedError(P.ERR_ACT_BLOCKED, 'PAGE_ACTION_SITE_BLOCKED');
    return targetUrl;
  }
  _initializeActPlanner(run) {
    if (
      !run?.pageActions?.enabled ||
      run?.config?.evalTaskMode === 'mind2web' ||
      run.pageActions.planner
    )
      return;
    const plannerInstruction = resolveUserInstruction(run.config, run.conversationHistory);
    if (plannerInstruction) run.pageActions.planner = act.createPlannerState(plannerInstruction);
  }
  async _restoreActCheckpoint(run, checkpoint) {
    if (!run?.pageActions?.enabled || !checkpoint || typeof checkpoint !== 'object') return;
    const planner = run.pageActions.planner;
    if (planner && checkpoint.planner?.active && Array.isArray(checkpoint.planner?.subGoals)) {
      const goals = checkpoint.planner.subGoals
        .slice(0, 12)
        .map((goal) => {
          let status = goal?.status;
          if (status === 'done') status = 'completed';
          else if (status === 'blocked') status = 'skipped';
          if (!GOAL_STATUSES.includes(status)) status = 'pending';
          return {
            description: capText(goal?.description, 200),
            status,
            blockReason: capText(goal?.blockReason, 200),
            attemptCount: Math.max(0, Math.floor(Number(goal?.attempts) || 0)),
            completionEvidence: normEvidence(goal?.completionEvidence),
          };
        })
        .filter((goal) => goal.description.length > 0);
      if (goals.length > 0) {
        let activeIndex = goals.findIndex((goal) => goal.status === 'in_progress');
        if (activeIndex < 0) activeIndex = goals.findIndex((goal) => goal.status === 'pending');
        goals.forEach((goal, index) => {
          if (goal.status === 'in_progress' && index !== activeIndex) goal.status = 'pending';
          if (index === activeIndex) goal.status = 'in_progress';
        });
        Object.assign(planner, {
          active: true,
          subGoals: goals,
          currentSubGoalIndex: activeIndex,
          replanCount: Math.min(
            5,
            Math.max(0, Math.floor(Number(checkpoint.planner.replanCount) || 0))
          ),
          evidenceVersion: 0,
          lastUpdateEvidenceVersion: 0,
          completedAt: null,
        });
      }
    }
    if (planner && checkpoint.planner?.quota && typeof checkpoint.planner.quota === 'object') {
      const target = Math.min(
        act.ACT_PLANNER_LIMITS.maxQuotaItems,
        Math.max(0, Math.floor(Number(checkpoint.planner.quota.target) || 0))
      );
      const done = checkpoints.normalizeCheckpointQuotaEntries(checkpoint.planner.quota.done);
      if (target > 0) {
        planner.quota = { target, done };
        planner.evidenceVersion = Math.max(0, ...done.map((entry) => entry.evidenceVersion));
        planner.lastUpdateEvidenceVersion = planner.evidenceVersion;
      }
    }
    const budgets = checkpoint.budgets || {};
    const pa = run.pageActions;
    pa.budgets = {
      observation: restoredBudget(budgets.observation, act.ACT_ACTION_BUDGETS.observation),
      navigation: restoredBudget(budgets.navigation, act.ACT_ACTION_BUDGETS.navigation),
      mutation: restoredBudget(budgets.mutation, act.ACT_ACTION_BUDGETS.mutation),
    };
    pa.actions = Object.values(pa.budgets).reduce((total, count) => total + count, 0);
    Object.assign(pa, {
      sessionApproval: false,
      siteBlocked: false,
      privateDestinationBlocked: false,
      snapshot: null,
      documentUrl: null,
      elementIndexDocumentUrl: null,
      lastActionHash: '',
      lastActionReceipt: null,
      reverifiedAfterUnverified: false,
      freshActionSnapshotAfterUnverified: false,
      finalVerificationCompleted: false,
      finalVerificationRequested: false,
      pageMutationOccurred: false,
      trustedSourceUrl: normalizePageActionHttpUrl(run.config?.sourceTabOrigin) || null,
      elementIndex: new Map(),
    });
    const uncertainDelivery =
      checkpoints.UNCERTAIN_PAGE_ACTION_CHECKPOINT_STATUSES.includes(checkpoint.status) ||
      ['in_flight', 'delivered_unverified'].includes(checkpoint.receipt?.disposition);
    pa.recoveryCheckpoint = uncertainDelivery
      ? {
          actionName: capText(checkpoint.actionName, 64),
          toolCallId: capText(checkpoint.toolCallId, 128),
          evidence: 'unknown_delivery_after_restart_or_task_change',
          savedAt: Number(checkpoint.savedAt) || null,
        }
      : null;
    await checkpoints.savePageActionCheckpoint({
      ...checkpoint,
      runId: run.id,
      instruction: this._getPageActionInstruction(run) || checkpoint.instruction,
      status: 'in_flight',
      outcome: null,
      savedAt: Date.now(),
    });
    if (checkpoint.runId && checkpoint.runId !== run.id)
      try {
        await checkpoints.clearPageActionCheckpoint(checkpoint.runId);
      } catch (error) {
        console.warn(
          `[Orchestrator] Could not clear predecessor Act mission ${checkpoint.runId}: ${error.message}`
        );
      }
  }
  async startRun(config, ownerToken = '') {
    const resumeCheckpoint = config?.actCheckpoint || null;
    config = { ...config };
    delete config.actCheckpoint;
    if (config.webSearch && this.webSearchStatusProvider && !(await this.webSearchStatusProvider()))
      throw new Error('Web search requires a Brave Search API key. Configure it in Options.');
    const runId = this._generateRunId();
    const normalizedToolChoice = normalizeToolChoice(config.tool_choice);
    const forcedUserTool =
      normalizedToolChoice !== 'none' &&
      normalizedToolChoice !== 'auto' &&
      normalizedToolChoice !== 'web_search'
        ? normalizedToolChoice
        : null;
    const errandRequested = config.errand === true;
    let hermesClientToolsEnabled = false;
    if (config.provider === 'hermes' && (config.pageActions || errandRequested)) {
      if (typeof this.hermesClientToolsProvider !== 'function')
        throw new Error('Hermes Act requires a gateway with the documented client-tool protocol.');
      const capability = await this.hermesClientToolsProvider(config);
      hermesClientToolsEnabled = capability === true || supportsHermesClientTools(capability);
      if (!hermesClientToolsEnabled)
        throw new Error(
          'Hermes gateway does not advertise the client-tool protocol required for Act.'
        );
    }
    if (errandRequested && !(Number.isInteger(config.sourceTabId) && config.sourceTabId > 0))
      throw P.codedError(P.ERR_ERRAND_STARTED, 'PAGE_ERRAND_NO_SOURCE_TAB');
    const pageActionsRequested = Boolean(config.pageActions || errandRequested);
    const pageActionsEnabled = Boolean(
      pageActionsRequested &&
      config.sourceTabId &&
      (errandRequested ||
        !this.pageActionAvailabilityProvider ||
        (await this.pageActionAvailabilityProvider(config.sourceTabId)))
    );
    if (pageActionsRequested && !pageActionsEnabled)
      throw P.codedError(
        config.sourceTabId
          ? 'Act is on, but this tab cannot host page actions. Open a regular web page and try again.'
          : 'Act needs an active web page. Open a web page and try again.',
        'PAGE_ACTION_UNAVAILABLE'
      );
    if (config.actProcedure === true) validateProcedureValues(pageActionsEnabled, config);
    const strictPageActions = pageActionsEnabled
      ? config.pageActionsStrictMode === true ||
        Boolean(await this.pageActionStrictModeProvider?.())
      : false;
    const sitePolicies = sites.normalizePageActionSitePolicies(
      pageActionsEnabled ? ((await this.pageActionSitePolicyProvider?.()) ?? {}) : {}
    );
    if (!sitePolicies.valid) throw new Error(sitePolicies.error);
    const errandTargetUrl =
      errandRequested && pageActionsEnabled
        ? await this._resolveErrandTargetUrl(config, sitePolicies.value)
        : '';
    const runState = {
      id: runId,
      ownerToken: typeof ownerToken === 'string' ? ownerToken : '',
      config,
      sourceTabId: config.sourceTabId || null,
      conversationHistory: config.messages || [],
      ...RUN_DEFAULTS,
      timing: {
        startedAt: Date.now(),
        providerMs: 0,
        toolMs: 0,
        ...TIMING_DEFAULTS,
      },
      webSearch: { enabled: Boolean(config.webSearch), attempts: 0, sources: [], outcome: 'idle' },
      pageActions: {
        enabled: pageActionsEnabled,
        strictMode: strictPageActions,
        errand: Boolean(errandRequested && pageActionsEnabled),
        sitePolicies: sitePolicies.value,
        siteBlocked: false,
        ...PAGE_DEFAULTS,
        memory: act.createActWorkingMemory(),
        actions: 0,
        budgets: { observation: 0, navigation: 0, mutation: 0 },
        budgetWarnings: new Set(),
        notes: [],
        lastActionHash: '',
        noProgressScrollKeys: new Map(),
        noProgressScrollStateKey: '',
        noProgressScrollCount: 0,
        scrollPositionVisits: new Map(),
        scrollStallRejectedCalls: 0,
        repeatedQueryCounts: new Map(),
        snapshot: null,
        elementIndex: new Map(),
        elementIndexDocumentUrl: null,
        unavailableTabs: new Set(),
        navigationPending: false,
        documentUrl: null,
        trustedSourceUrl:
          errandTargetUrl || normalizePageActionHttpUrl(config.sourceTabOrigin) || null,
        targetTabId: errandRequested ? null : config.sourceTabId || null,
        procedureSteps: [],
        procedureOverflow: false,
      },
      hermes: {
        ...HERMES_DEFAULTS,
        clientToolsEnabled: hermesClientToolsEnabled,
        clientToolResults: new Map(),
      },
      toolChoiceState: {
        original: normalizedToolChoice,
        forcedUserTool,
        forcedUserToolSatisfied: !forcedUserTool,
      },
      loadedSkills: new Set(),
      toolCallIterations: 0,
      eventSequence: 0,
      eventJournal: [],
      startedAt: Date.now(),
      journalUpdatedAt: Date.now(),
      objective: String(
        config.messages?.find?.((message) => message?.role === 'user')?.content || ''
      ).slice(0, 4_000),
      resilience: createRunBudgetState(this.runResilience),
      abortController: new AbortController(),
    };
    this._initializeActPlanner(runState);
    await this._restoreActCheckpoint(runState, resumeCheckpoint);
    if (runState.pageActions.errand) runState.pageActions.trustedSourceUrl = errandTargetUrl;
    this.activeRuns.set(runId, runState);
    if (runState.pageActions.enabled)
      this.pageTabRunRegistrar?.(runId, runState.sourceTabId, {
        errand: runState.pageActions.errand,
      });
    if (runState.pageActions.errand)
      try {
        if (typeof this.pageTabExecutor !== 'function')
          throw P.codedError(P.ERR_ERRAND_OPEN, 'PAGE_ERRAND_UNAVAILABLE');
        const opened = await this.pageTabExecutor(
          runId,
          'page_errand_start',
          { url: errandTargetUrl },
          { signal: runState.abortController.signal }
        );
        const errandTabId = Number(opened?.openedTabId || opened?.targetTabId || 0);
        if (
          !opened ||
          opened.ready === false ||
          !Number.isSafeInteger(errandTabId) ||
          errandTabId <= 0
        )
          throw P.codedError(P.ERR_ERRAND_NOT_READY, 'PAGE_ERRAND_TAB_NOT_READY');
        runState.pageActions.targetTabId = errandTabId;
      } catch (error) {
        if (this.activeRuns.has(runId)) this.activeRuns.delete(runId);
        try {
          await this.pageTabRunDisposer?.(runId);
        } catch (_) {
          /* ignore */
        }
        throw Object.assign(
          new Error(
            String(error?.message || 'The background errand tab could not be opened.').slice(0, 240)
          ),
          { code: error?.code || 'PAGE_ERRAND_FAILED' }
        );
      }
    const pa = runState.pageActions;
    recordDevDiagnostic('run_started', {
      runId,
      provider: config.provider,
      model: config.model,
      profileId: config.profileId,
      sourceTabId: runState.sourceTabId,
      pageActions: pa.enabled,
      strictPageActions: pa.strictMode,
      errand: pa.errand,
      webSearch: runState.webSearch.enabled,
      resumed: Boolean(resumeCheckpoint),
    });
    this._registerConfiguredTools(runState);
    this._persistRunJournal(runState, true);
    console.log(
      `[Orchestrator] Started run ${runId}${runState.sourceTabId ? ' from tab ' + runState.sourceTabId : ''}`
    );
    return runId;
  }
  _terminateRun(runId, event, { abortSignal = false, run: providedRun = null } = {}) {
    const run = providedRun || this.activeRuns.get(runId);
    if (!run) return;
    const terminating = (this._terminatingRuns ||= new WeakSet());
    if (terminating.has(run)) {
      if (abortSignal) run.abortController.abort();
      return;
    }
    terminating.add(run);
    this._traceCompletionUsage(run);
    const pa = run.pageActions;
    const pl = pa?.planner;
    const res = run.resilience;
    let keepMission = false;
    if (pa?.enabled) {
      pa.actOutcome = act.deriveActOutcome(run, event.type);
      event.actOutcome = pa.actOutcome;
      if (event.actOutcome?.status === 'done' && pa.procedureOverflow !== true) {
        const origin = pa.documentUrl || pa.trustedSourceUrl || run.config?.sourceTabOrigin;
        if (pa.procedureSteps?.length) {
          const compiled = act.compileActProcedure({
            actOutcome: event.actOutcome,
            origin,
            receipts: pa.procedureSteps,
          });
          if (compiled.ok) event.actProcedure = compiled.procedure;
        }
        if (pa.procedureBailout) {
          const startIndex = Math.max(
            0,
            Math.floor(Number(pa.procedureBailout.receiptStartIndex) || 0)
          );
          const spliced = act.spliceRepairedProcedure({
            procedure: pa.procedureBailout.procedure,
            failedStepIndex: pa.procedureBailout.failedStepIndex,
            completedCount: pa.procedureBailout.completedSteps,
            repairedReceipts: (pa.procedureSteps || []).slice(startIndex),
            actOutcome: event.actOutcome,
            origin,
            requireReceiptOrigin: true,
          });
          if (spliced.ok) {
            event.actProcedureRepair = {
              skillName: pa.procedureBailout.skillName,
              origin: spliced.procedure.origin,
              baseCreatedAt: pa.procedureBailout.procedure.createdAt,
              failedStepIndex: pa.procedureBailout.failedStepIndex,
              replacedFromIndex: spliced.replacedFromIndex,
              reason: pa.procedureBailout.reason,
              removedCount: spliced.removedSteps.length,
              addedCount: spliced.addedSteps.length,
              removedLabels: spliced.removedSteps.map((s) => s.label),
              addedLabels: spliced.addedSteps.map((s) => s.label),
              procedure: spliced.procedure,
            };
          }
        }
      }
      keepMission = Boolean(
        typeof this._shouldKeepActMission === 'function' &&
        typeof this._saveActMissionSnapshot === 'function' &&
        this._shouldKeepActMission(run)
      );
      if (this.actRunOutcomeTracker)
        try {
          const b = pa.budgets || {};
          this.actRunOutcomeTracker({
            outcome: pa.actOutcome?.status || null,
            reason: pa.actOutcome ? pa.actOutcome.reason : null,
            steps: pa.actions || 0,
            durationMs: Date.now() - (Number(run.startedAt) || Date.now()),
            observation: b.observation || 0,
            navigation: b.navigation || 0,
            mutation: b.mutation || 0,
            loopWarnings: pa.loopWarnings || 0,
            replanCount: pl?.replanCount || 0,
            startedAt: run.startedAt,
            model: run.config?.modelName || '',
          });
        } catch (_) {
          /* ignore */
        }
    }
    run.status = event.type === 'aborted' ? 'stopped' : event.type;
    event.timing = this._getRunTiming(run);
    for (const key of ['pendingConfirmation', 'pendingUserInput', 'pendingManualIntervention']) {
      const pending = pa?.[key];
      if (pending) {
        pending.reject();
        pa[key] = null;
      }
    }
    this._flushStreamEvents(runId);
    if (abortSignal) run.abortController.abort();
    const diagnostics = run.config?.evalTaskId
      ? {
          siteBlocked: Boolean(pa?.siteBlocked),
          plannerActive: Boolean(pl?.active),
          plannerStepCount: pl?.subGoals?.length || 0,
          quotaComplete: act.isActQuotaComplete(pl),
          plannerStatuses: (pl?.subGoals || []).map((g) => String(g.status || '').slice(0, 16)),
          finalVerificationCompleted: Boolean(pa?.finalVerificationCompleted),
          hasSnapshot: Boolean(pa?.snapshot),
          lastActionReceipt: pa?.lastActionReceipt?.disposition || null,
          reverifiedAfterUnverified: Boolean(pa?.reverifiedAfterUnverified),
          lastBlockReason: pa?.lastBlockReason || null,
          lastDecisionOutcome: pa?.lastDecisionOutcome || null,
          pendingConfirmation: Boolean(pa?.pendingConfirmation),
          pendingUserInput: Boolean(pa?.pendingUserInput),
          pendingManualIntervention: Boolean(pa?.pendingManualIntervention),
          wrapUp: Boolean(res?.wrapUp),
        }
      : null;
    recordEvalTrace(runId, {
      kind: 'terminal',
      prompt: run.objective,
      terminalType: event.type,
      actOutcome: event.actOutcome,
      actDiagnostics: diagnostics,
      llmResponse: event.content,
      error: event.error,
      errorCode: event.errorCode || null,
    });
    recordDevDiagnostic('run_terminated', {
      runId,
      status: event.type,
      error: event.error,
      provider: run.config?.provider,
      durationMs: Math.max(0, Date.now() - Number(run.startedAt || Date.now())),
      pageActions: pa?.enabled
        ? { actions: pa.actions, budgets: pa.budgets, loopWarnings: pa.loopWarnings }
        : null,
      resilience: res
        ? {
            apiCallCount: res.apiCallCount,
            contextCompactions: res.contextCompactions,
            providerRetries: res.providerRetries,
          }
        : null,
    });
    run.executeInProgress = false;
    const cleanupTabId = pa?.targetTabId || (pa?.errand ? null : run.sourceTabId) || null;
    if (pa?.enabled && cleanupTabId && typeof this.pageTabRunDisposer !== 'function')
      this.pageActionExecutor(cleanupTabId, 'clearPageActionSession', {}, { runId }).catch(
        () => {}
      );
    const finishTermination = () => {
      try {
        if (pa?.enabled) this._emitPageTaskProgress(run);
        this._emitEvent(runId, event);
        this._cleanupToolExecutions(runId);
        this.pageTabRunDisposer?.(runId);
        const profileId = String(run.config?.profileId || '');
        if (run.config?.provider === 'hermes' && this.hermesProfileRuns.get(profileId) === runId)
          this.hermesProfileRuns.delete(profileId);
      } finally {
        if (this.activeRuns.has(runId)) this.activeRuns.delete(runId);
      }
    };
    if (!keepMission) {
      void Promise.resolve(checkpoints.clearPageActionCheckpoint(runId)).catch((error) =>
        console.warn(`[Orchestrator] Could not update Act mission record: ${error.message}`)
      );
      finishTermination();
      return;
    }
    let saveTimer = null;
    const saveMission = Promise.resolve().then(() => this._saveActMissionSnapshot(run));
    const saveDeadline = new Promise((resolve) => {
      saveTimer = setTimeout(
        () => resolve(false),
        Math.max(1, Number(this.missionSaveTimeoutMs) || 5000)
      );
    });
    Promise.race([saveMission.then(() => true), saveDeadline])
      .then((saved) => {
        if (saved) pa.missionAvailable = true;
        else
          console.warn(
            '[Orchestrator] Act mission save timed out; terminating without advertising it.'
          );
      })
      .catch((error) =>
        console.warn(`[Orchestrator] Could not update Act mission record: ${error.message}`)
      )
      .finally(() => {
        clearTimeout(saveTimer);
        finishTermination();
      });
  }
  _cleanupToolExecutions(runId) {
    const prefix = `${runId}:`;
    const keysToDelete = Array.from(this.toolExecutions).filter((key) => key.startsWith(prefix));
    keysToDelete.forEach((key) => this.toolExecutions.delete(key));
    if (keysToDelete.length > 0)
      console.log(
        `[Orchestrator] Cleaned up ${keysToDelete.length} tool executions for run ${runId}`
      );
  }
}
