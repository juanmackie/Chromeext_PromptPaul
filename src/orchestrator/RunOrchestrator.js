/**
 * @fileoverview RunOrchestrator host: run registry, lifecycle composition, and capability wiring.
 * Responsibilities live in installed mixins: RunLifecycle (start/teardown), RunMetrics
 * (events/journal, budget/timing/recovery), ToolRuntime (tools, tools list, conversation
 * helpers, prompts), TurnExecution (provider turns/finalize and procedure replay), and provider
 * Execution/Codex/Hermes adapters. ActExecution installs the Act capability's methods onto the
 * same host.
 * @module RunOrchestrator
 */
import { normalizePageActionSitePolicies } from '../utils/pageActionSitePolicies.js';
import { installActExecutionMethods } from '../act/index.js';
import { createCapabilityRegistry } from './RunCapabilities.js';
import { createRunBudgetConfig } from './RunMetrics.js';
import { RunJournal, RUN_JOURNAL_STORAGE_KEY } from './RunJournal.js';
import { installMethods } from './ProviderSupport.js';
import { ApiProviderExecutionMethods } from './ApiProviderExecution.js';
import { HermesExecutionMethods } from './HermesExecution.js';
import { CodexExecutionMethods } from './CodexTransport.js';
import { RunLifecycleMethods } from './RunLifecycle.js';
import { RunMetricsMethods } from './RunMetrics.js';
import { ToolRuntimeMethods } from './ToolRuntime.js';
import { PromptAssemblyMethods } from './PromptAssembly.js';
import { TurnExecutionMethods } from './TurnExecution.js';
const fnOrNull = (v) => (typeof v === 'function' ? v : null);
function unavailable(message, code) {
  return async () => {
    throw Object.assign(new Error(message), { code });
  };
}
class RunOrchestrator {
  constructor(skillManager, options = {}) {
    Object.assign(this, {
      skillManager,
      userToolExecutor: options.userToolExecutor,
      webSearchStatusProvider: options.webSearchStatusProvider,
      webSearchPageReader: options.webSearchPageReader,
      pageScreenshotCapture: options.pageScreenshotCapture || null,
      memoryStore: options.memoryStore || null,
      recentWorkLoader: fnOrNull(options.recentWorkLoader),
      recentWorkEnabledProvider: fnOrNull(options.recentWorkEnabledProvider),
      pageActionStrictModeProvider: options.pageActionStrictModeProvider,
      pageActionSitePolicyProvider: options.pageActionSitePolicyProvider,
      pageActionAvailabilityProvider: options.pageActionAvailabilityProvider,
      pageActionDocumentProvider: options.pageActionDocumentProvider,
      pageTabExecutor: options.pageTabExecutor,
      pageTabRunRegistrar: options.pageTabRunRegistrar,
      pageTabRunDisposer: options.pageTabRunDisposer,
      pageActionTabFailureHandler: options.pageActionTabFailureHandler,
      pageActionActivityHandler: options.pageActionActivityHandler,
      actRunOutcomeTracker: fnOrNull(options.actRunOutcomeTracker),
      capabilities: createCapabilityRegistry(options.capabilities),
      pageActionExecutor:
        options.pageActionExecutor ||
        unavailable(
          'Page actions are not available in the background worker.',
          'PAGE_ACTION_UNAVAILABLE'
        ),
      braveSearchExecutor:
        options.braveSearchExecutor ||
        unavailable(
          'Web search is not configured in the background worker.',
          'WEB_SEARCH_UNAVAILABLE'
        ),
      codexAuthProvider: options.codexAuthProvider,
      hermesTransport: options.hermesTransport || null,
      hermesClientToolsProvider: options.hermesClientToolsProvider,
      runResilience: createRunBudgetConfig(options),
      activeRuns: new Map(),
      hermesProfileRuns: new Map(),
      toolExecutions: new Set(),
      toolImplementations: new Map(),
      runJournal: new RunJournal(),
      streamEventBuffers: new Map(),
    });
    this._registerBuiltInTools();
  }
  applySitePolicyChange(rawPolicies) {
    const normalized = normalizePageActionSitePolicies(rawPolicies || {});
    if (!normalized.valid) return false;
    for (const run of this.activeRuns.values()) {
      if (!run.pageActions?.enabled) continue;
      const prev = run.pageActions.sitePolicies || {};
      const tightened = { ...prev };
      for (const [origin, rule] of Object.entries(normalized.value))
        if (rule === 'block') tightened[origin] = 'block';
      for (const [origin, rule] of Object.entries(prev))
        if (rule === 'allow_low_risk' && normalized.value[origin] !== 'allow_low_risk') {
          delete tightened[origin];
          if (normalized.value[origin] === 'block') tightened[origin] = 'block';
        }
      run.pageActions.sitePolicies = tightened;
    }
    return true;
  }
  async abort(runId) {
    const run = this.activeRuns.get(runId);
    const hermes = run?.hermes;
    if (run?.config?.provider === 'hermes' && hermes?.remoteRunId && this.hermesTransport) {
      const profile = this._getHermesProfile(run.config);
      if (run.status === 'stopping' && hermes.stopRequested) return true;
      const previous = run.status;
      run.status = 'stopping';
      try {
        await this.hermesTransport.stopRun(profile, hermes.remoteRunId, {
          sessionKey: hermes.sessionKey,
        });
      } catch (error) {
        run.status = previous;
        throw error;
      }
      hermes.stopRequested = true;
      return true;
    }
    this._terminateRun(runId, { type: 'aborted' }, { abortSignal: true });
    this._cleanupToolExecutions(runId);
    return true;
  }
  cleanup() {
    for (const [runId] of this.activeRuns) this.abort(runId);
    for (const buffer of this.streamEventBuffers.values()) clearTimeout(buffer.timer);
    this.streamEventBuffers.clear();
    this.toolExecutions.clear();
    console.log('[Orchestrator] Full cleanup completed - all runs terminated and caches cleared');
  }
  getRun(runId) {
    return this.activeRuns.get(runId);
  }
  getToolImplementations() {
    return Array.from(this.toolImplementations.keys());
  }
  registerTool(name, implementation) {
    this.toolImplementations.set(name, implementation);
  }
  static getRunJournalStorageKey() {
    return RUN_JOURNAL_STORAGE_KEY;
  }
}
installActExecutionMethods(RunOrchestrator);
installMethods(RunOrchestrator, RunLifecycleMethods);
installMethods(RunOrchestrator, RunMetricsMethods);
installMethods(RunOrchestrator, ToolRuntimeMethods);
installMethods(RunOrchestrator, PromptAssemblyMethods);
installMethods(RunOrchestrator, TurnExecutionMethods);
installMethods(RunOrchestrator, ApiProviderExecutionMethods);
installMethods(RunOrchestrator, HermesExecutionMethods);
installMethods(RunOrchestrator, CodexExecutionMethods);
export default RunOrchestrator;
