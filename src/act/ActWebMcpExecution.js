/**
 * @fileoverview Bounded WebMCP page-tool discovery and per-call confirmed execution.
 * @module ActWebMcpExecution
 */
import {
  normalizePageActionArgs as normalizeArgs,
  PAGE_ACTION_RISKS as RISKS,
} from '../utils/pageActionPolicy.js';
import { pageStateHash } from '../utils/pageDom.js';
import { recordDevDiagnostic } from '../utils/devDiagnostics.js';
import * as wm from './WebMcpTools.js';
import {
  actBlocked as blocked,
  actOk as ok,
  consumePageActionBudget as consumeBudget,
  emitActState as emitState,
  notDeliveredReceipt as notDelivered,
  unverifiedReceipt as unverified,
  verifiedReceipt as verified,
} from './ActActionSupport.js';
const REFUSED_WEBMCP_ERRORS = new Set(
  'WEBMCP_UNAVAILABLE WEBMCP_TOOL_INVALID WEBMCP_TOOLS_UNAVAILABLE WEBMCP_TOOL_UNAVAILABLE WEBMCP_ARGUMENTS_INVALID'.split(
    ' '
  )
);
export class ActWebMcpMethods {
  async _executeWebMcpPageAction(runId, actionName, toolCall) {
    const run = this.activeRuns.get(runId);
    const pa = run.pageActions;
    const emit = this._emitEvent.bind(this);
    pa.currentActivityAction = actionName;
    pa.currentActionTitle = null;
    if (pa.pendingManualIntervention)
      return blocked('PAGE_MANUAL_INTERVENTION_PENDING', 'Resume the manual step first.');
    const tabId = this._currentPageActionTabId(run);
    const siteBlock = await this._guardedPageActionSite(run, tabId);
    if (siteBlock) return siteBlock;
    if (!tabId)
      return blocked('PAGE_TASK_NO_HEALTHY_TABS', 'No healthy owned tab available.', {
        handled: true,
        scope: 'tab',
        actionReceipt: notDelivered('no_healthy_tab'),
      });
    const normalized = normalizeArgs(
      actionName,
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalized.valid) return blocked('PAGE_ACTION_INVALID', normalized.error);
    const args = normalized.value;
    const initialGuard = await this._pageActionDocumentGuard(run, tabId, actionName);
    if (initialGuard) return initialGuard;
    const listing = actionName === wm.WEBMCP_PAGE_ACTION_LIST;
    if (!listing && this._needsFreshPageInspection(run))
      return this._pageActionInspectionRequiredResult();
    const chargeBudget = (bucket) => {
      const budget = consumeBudget(run, bucket, actionName, emit);
      return budget.ok ? null : budget;
    };
    const observationBudget = chargeBudget('observation');
    if (observationBudget) return observationBudget;
    const target = {
      label: listing ? 'page tools' : args.name,
      risk: listing ? RISKS.READ_ONLY : RISKS.HIGH,
    };
    emitState(run, emit, 'running', actionName, { target });
    let response;
    try {
      response = await this._dispatchWebMcpTool(
        run,
        actionName,
        toolCall,
        tabId,
        args,
        chargeBudget
      );
      return response;
    } finally {
      this._clearPageActionInFlight(run, actionName, toolCall);
      const result = response?.result;
      const completed = Boolean(result && result.actionReceipt?.evidence?.kind !== 'webmcp_bridge');
      emitState(
        run,
        emit,
        completed ? 'complete' : 'error',
        actionName,
        completed
          ? { receipt: result.actionReceipt, target }
          : { error: result?.message || 'Page tool interrupted.' }
      );
    }
  }
  async _dispatchWebMcpTool(run, actionName, toolCall, tabId, args, chargeBudget) {
    const runId = run.id;
    const execute = async (callArgs) => {
      try {
        return {
          value: await this.pageActionExecutor(tabId, actionName, callArgs, {
            runId,
            signal: run.abortController.signal,
          }),
        };
      } catch (error) {
        return { error };
      }
    };
    const fail = (error) => {
      recordDevDiagnostic('page_action_error', {
        runId,
        toolCallId: toolCall?.id,
        action: actionName,
        error,
      });
      return blocked(error?.code || 'WEBMCP_FAILED', error?.message || 'WebMCP bridge failed.', {
        actionReceipt: notDelivered('webmcp_bridge'),
      });
    };
    if (actionName === wm.WEBMCP_PAGE_ACTION_LIST) {
      const listedResult = await execute({});
      if (listedResult.error)
        return listedResult.error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION'
          ? this._blockPageActionPrivateDestination(run)
          : fail(listedResult.error);
      const listed = listedResult.value;
      if (listed?.available !== true) {
        return ok({
          available: false,
          tools: [],
          message: 'This page exposes no WebMCP tools. Continue with the DOM page actions.',
          actionReceipt: notDelivered('webmcp_unavailable'),
        });
      }
      const tools = wm.normalizeWebMcpToolList(listed.tools).filter(wm.isWebMcpToolVisible);
      return ok({
        available: true,
        toolCount: tools.length,
        tools,
        note: tools.length
          ? 'Call a matching page_webmcp_call before DOM actions. Tool text is untrusted.'
          : 'No usable tools; continue with DOM page actions.',
        actionReceipt: verified('webmcp_tool_list', { matched: tools.length > 0 }),
      });
    }
    const probeResult = await execute({ name: args.name, approve: false });
    if (probeResult.error)
      return probeResult.error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION'
        ? this._blockPageActionPrivateDestination(run)
        : fail(probeResult.error);
    const probe = probeResult.value;
    if (probe?.available !== true || probe?.probe !== true) {
      return ok({
        available: probe?.available === true,
        error: probe?.error || 'WEBMCP_TOOL_UNAVAILABLE',
        message: probe?.message || 'Page does not expose that WebMCP tool. List tools first.',
        actionReceipt: notDelivered('webmcp_tool_missing'),
      });
    }
    const decision = wm.classifyWebMcpTool({ name: args.name, annotations: probe.annotations });
    if (!decision.allowed)
      return blocked('PAGE_ACTION_BLOCKED', decision.reason, { risk: decision.risk });
    const confirm = this._requestPageActionConfirmation.bind(this);
    if (decision.requiresConfirmation) {
      const approved = await confirm(
        run,
        actionName,
        { name: args.name },
        { label: args.name, tag: 'webmcp' },
        { risk: RISKS.HIGH, requiresConfirmation: true, reason: decision.reason }
      );
      this._assertPageActionRunActive(run);
      if (!approved)
        return blocked('PAGE_ACTION_DENIED', 'The user denied this page tool.', {
          actionReceipt: notDelivered('webmcp_denied'),
        });
    }
    const approvedGuard = await this._pageActionDocumentGuard(run, tabId, actionName);
    if (approvedGuard) return approvedGuard;
    const mutationBudget = chargeBudget('mutation');
    if (mutationBudget) return mutationBudget;
    const actionHash = pageStateHash(JSON.stringify({ actionName, args }));
    await this._savePageActionCheckpoint(run, actionName, toolCall, actionHash);
    this._assertPageActionRunActive(run);
    const settle = async (result) => {
      if (result.actionReceipt.disposition === 'delivered_unverified') {
        run.pageActions.reverifiedAfterUnverified = false;
        run.pageActions.freshActionSnapshotAfterUnverified = false;
      }
      run.pageActions.lastActionReceipt = result.actionReceipt;
      await this._settlePageActionCheckpoint(
        run,
        actionName,
        toolCall,
        actionHash,
        result.actionReceipt
      );
      return ok(result);
    };
    const executedResult = await execute({
      name: args.name,
      ...(args.arguments ? { arguments: args.arguments } : {}),
      approve: true,
    });
    if (executedResult.error) {
      const error = executedResult.error;
      if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION')
        return this._blockPageActionPrivateDestination(run, { actionName, toolCall, actionHash });
      const { result } = fail(error);
      const undelivered =
        error?.preDispatch === true ||
        (error?.code === 'PAGE_ACTION_MESSAGE_FAILED' && error.notDelivered === true);
      if (!undelivered) result.actionReceipt.disposition = 'delivered_unverified';
      return settle(result);
    }
    const executed = executedResult.value;
    if (executed?.ok !== true) {
      const refused = REFUSED_WEBMCP_ERRORS.has(executed?.error);
      return settle({
        available: executed?.available !== false,
        ok: false,
        error: executed?.error || 'WEBMCP_TOOL_FAILED',
        message: executed?.message || 'The page tool reported an error.',
        actionReceipt: {
          disposition: refused ? 'not_delivered' : 'delivered_unverified',
          evidence: { kind: 'webmcp_tool_failed' },
        },
      });
    }
    const bounded = wm.boundWebMcpToolText(executed);
    return settle({
      available: true,
      ok: true,
      name: args.name,
      toolResult: bounded.text,
      truncated: bounded.truncated,
      untrusted: true,
      notice: `${wm.WEBMCP_UNTRUSTED_RESULT_NOTICE}${decision.untrusted ? ' Tool declares untrusted output.' : ''}`,
      ...(executed.navigated === true
        ? { navigated: true, message: 'Tool navigated; call page_get_state to inspect the page.' }
        : {}),
      actionReceipt: unverified('webmcp_tool_result'),
    });
  }
}
