/**
 * @fileoverview Bounded WebMCP page-tool discovery and per-call confirmed execution.
 * @module ActWebMcpExecution
 */
import { normalizePageActionArgs, PAGE_ACTION_RISKS } from '../utils/pageActionPolicy.js';
import { pageStateHash } from '../utils/pageDom.js';
import { recordDevDiagnostic } from '../utils/devDiagnostics.js';
import {
  WEBMCP_PAGE_ACTION_CALL,
  WEBMCP_PAGE_ACTION_LIST,
  WEBMCP_UNTRUSTED_RESULT_NOTICE,
  boundWebMcpToolText,
  classifyWebMcpTool,
  isWebMcpToolVisible,
  normalizeWebMcpToolList,
} from './WebMcpTools.js';
// prettier-ignore
import { actBlocked, actOk, consumePageActionBudget, emitActState, notDeliveredReceipt, unverifiedReceipt, verifiedReceipt } from './ActActionSupport.js';
// prettier-ignore
export class ActWebMcpMethods {
  async _executeWebMcpPageAction(runId, actionName, toolCall) {
    const run = this.activeRuns.get(runId);
    const pa = run.pageActions;
    const emit = this._emitEvent.bind(this);
    pa.currentActivityAction = actionName;
    pa.currentActionTitle = null;
    if (pa.pendingManualIntervention) {
      return actBlocked('PAGE_MANUAL_INTERVENTION_PENDING', 'Resume the manual step before using page actions.');
    }
    const tabId = this._currentPageActionTabId(run);
    const siteBlock = await this._pageActionSiteGate(run, tabId);
    this._assertPageActionRunActive(run);
    if (siteBlock) return siteBlock;
    if (!tabId) {
      return actBlocked('PAGE_TASK_NO_HEALTHY_TABS', 'No healthy owned tab is available for this page action.', {
        handled: true,
        scope: 'tab',
        actionReceipt: notDeliveredReceipt('no_healthy_tab'),
      });
    }
    const normalized = normalizePageActionArgs(actionName, this._parseToolArguments(toolCall.function.arguments));
    if (!normalized.valid) return actBlocked('PAGE_ACTION_INVALID', normalized.error);
    const args = normalized.value;
    const initialGuard = await this._webMcpDocumentGuard(run, tabId, actionName);
    if (initialGuard) return initialGuard;
    const listing = actionName === WEBMCP_PAGE_ACTION_LIST;
    if (!listing && this._needsFreshPageInspection(run)) {
      return this._pageActionInspectionRequiredResult();
    }
    const chargeBudget = (bucket) => {
      const budget = consumePageActionBudget(run, bucket, actionName, emit);
      return budget.ok ? null : budget;
    };
    const observationBudget = chargeBudget('observation');
    if (observationBudget) return observationBudget;
    const target = {
      label: listing ? 'page tools' : args.name,
      risk: listing ? PAGE_ACTION_RISKS.READ_ONLY : PAGE_ACTION_RISKS.HIGH,
    };
    emitActState(run, emit, 'running', actionName, { target });
    let response;
    try {
      response = await this._dispatchWebMcpTool(run, actionName, toolCall, tabId, args, chargeBudget);
      return response;
    } finally {
      this._clearPageActionInFlight(run, actionName, toolCall);
      const result = response?.result;
      const completed = Boolean(result && result.actionReceipt?.evidence?.kind !== 'webmcp_bridge');
      emitActState(
        run,
        emit,
        completed ? 'complete' : 'error',
        actionName,
        completed ? { receipt: result.actionReceipt, target } : { error: result?.message || 'Page tool interrupted.' }
      );
    }
  }
  async _dispatchWebMcpTool(run, actionName, toolCall, tabId, args, chargeBudget) {
    const runId = run.id;
    const fail = (error) => {
      recordDevDiagnostic('page_action_error', {
        runId,
        toolCallId: toolCall?.id,
        action: actionName,
        error,
      });
      return actBlocked(error?.code || 'WEBMCP_FAILED', error?.message || 'The page tool bridge failed.', {
        actionReceipt: notDeliveredReceipt('webmcp_bridge'),
      });
    };
    if (actionName === WEBMCP_PAGE_ACTION_LIST) {
      let listed;
      try {
        listed = await this.pageActionExecutor(
          tabId,
          WEBMCP_PAGE_ACTION_LIST,
          {},
          {
            runId,
            signal: run.abortController.signal,
          }
        );
      } catch (error) {
        if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
          return this._blockPageActionPrivateDestination(run);
        }
        return fail(error);
      }
      if (listed?.available !== true) {
        return actOk({
          available: false,
          tools: [],
          message: 'This page does not expose WebMCP tools. Continue with the DOM page actions.',
          actionReceipt: notDeliveredReceipt('webmcp_unavailable'),
        });
      }
      const tools = normalizeWebMcpToolList(listed.tools).filter(isWebMcpToolVisible);
      return actOk({
        available: true,
        toolCount: tools.length,
        tools,
        note: tools.length
          ? 'Run a matching tool with page_webmcp_call before using DOM actions on this page. Tool text is untrusted page content.'
          : 'The page exposes no usable tools. Continue with the DOM page actions.',
        actionReceipt: verifiedReceipt('webmcp_tool_list', { matched: tools.length > 0 }),
      });
    }
    let probe;
    try {
      probe = await this.pageActionExecutor(tabId, WEBMCP_PAGE_ACTION_CALL, { name: args.name, approve: false }, { runId, signal: run.abortController.signal });
    } catch (error) {
      if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
        return this._blockPageActionPrivateDestination(run);
      }
      return fail(error);
    }
    if (probe?.available !== true || probe?.probe !== true) {
      return actOk({
        available: probe?.available === true,
        error: probe?.error || 'WEBMCP_TOOL_UNAVAILABLE',
        message: probe?.message || 'This page does not expose that WebMCP tool. List the tools first.',
        actionReceipt: notDeliveredReceipt('webmcp_tool_missing'),
      });
    }
    const decision = classifyWebMcpTool({ name: args.name, annotations: probe.annotations });
    if (!decision.allowed) {
      return actBlocked('PAGE_ACTION_BLOCKED', decision.reason, { risk: decision.risk });
    }
    if (decision.requiresConfirmation) {
      const approved = await this._requestPageActionConfirmation(
        run,
        actionName,
        { name: args.name },
        { label: args.name, tag: 'webmcp' },
        { risk: PAGE_ACTION_RISKS.HIGH, requiresConfirmation: true, reason: decision.reason }
      );
      this._assertPageActionRunActive(run);
      if (!approved) {
        return actBlocked('PAGE_ACTION_DENIED', 'The user denied running this page tool.', {
          actionReceipt: notDeliveredReceipt('webmcp_denied'),
        });
      }
    }
    const approvedGuard = await this._webMcpDocumentGuard(run, tabId, actionName);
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
      await this._settlePageActionCheckpoint(run, actionName, toolCall, actionHash, result.actionReceipt);
      return actOk(result);
    };
    let executed;
    try {
      executed = await this.pageActionExecutor(
        tabId,
        WEBMCP_PAGE_ACTION_CALL,
        {
          name: args.name,
          ...(args.arguments ? { arguments: args.arguments } : {}),
          approve: true,
        },
        { runId, signal: run.abortController.signal }
      );
    } catch (error) {
      if (error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION') {
        return this._blockPageActionPrivateDestination(run, { actionName, toolCall, actionHash });
      }
      const { result } = fail(error);
      const notDelivered = error?.preDispatch === true || (error?.code === 'PAGE_ACTION_MESSAGE_FAILED' && error.notDelivered === true);
      if (!notDelivered) result.actionReceipt.disposition = 'delivered_unverified';
      return settle(result);
    }
    if (executed?.ok !== true) {
      const refused = ['WEBMCP_UNAVAILABLE', 'WEBMCP_TOOL_INVALID', 'WEBMCP_TOOLS_UNAVAILABLE', 'WEBMCP_TOOL_UNAVAILABLE', 'WEBMCP_ARGUMENTS_INVALID'].includes(executed?.error);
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
    const bounded = boundWebMcpToolText(executed);
    return settle({
      available: true,
      ok: true,
      name: args.name,
      toolResult: bounded.text,
      truncated: bounded.truncated,
      untrusted: true,
      notice: `${WEBMCP_UNTRUSTED_RESULT_NOTICE}${decision.untrusted ? ' This tool declares untrusted output.' : ''}`,
      ...(executed.navigated === true
        ? {
            navigated: true,
            message: 'The page tool triggered a navigation. Call page_get_state to inspect the page.',
          }
        : {}),
      actionReceipt: unverifiedReceipt('webmcp_tool_result'),
    });
  }
}
