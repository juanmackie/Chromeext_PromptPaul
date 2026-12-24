/** @fileoverview Hermes session execution and client-tool lifecycle. @module HermesExecution */
import { buildHermesTurn } from '../utils/hermesContext.js';
import * as hermes1 from './HermesTransport.js';
import * as policy from '../utils/pageActionPolicy.js';
import { startProviderTiming } from './ProviderSupport.js';
const abortError = () => new DOMException('The operation was aborted.', 'AbortError');
function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
export class HermesExecutionMethods {
  _getHermesProfile(config) {
    return {
      ...{ id: String(config?.profileId || '').trim() },
      ...{ hermesEndpoint: String(config?.hermesEndpoint || config?.llmEndpoint || '').trim() },
      ...{
        hermesProfile: String(config?.hermesProfile || '').trim(),
        hermesRemoteConfirmed: config?.hermesRemoteConfirmed === true,
      },
    };
  }
  _getHermesTurn(run) {
    return buildHermesTurn(run.conversationHistory, {
      modelId: run.config.modelName,
      instructions: this._buildHermesInstructions(run),
    });
  }
  _getHermesCurrentTurnInput(messages) {
    return buildHermesTurn(messages).input;
  }
  _buildHermesInstructions(run) {
    return this._buildSystemPrompt(run, []).trim();
  }
  async _waitForHermesRun(profile, remoteRunId, sessionKey, signal, initialError) {
    const deadline = Date.now() + 5 * 60 * 1000;
    let lastError = initialError;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw abortError();
      try {
        const status = await this.hermesTransport.getRunStatus(profile, remoteRunId, {
          sessionKey,
          signal,
        });
        if (hermes1.mapHermesRemoteRunStatus(String(status?.status || '').toLowerCase()))
          return status;
      } catch (error) {
        if ([400, 401, 403, 404].includes(error?.status)) throw error;
        lastError = error;
      }
      await sleepWithSignal(1000, signal);
    }
    throw lastError || new Error('Hermes run status did not reach a terminal state.');
  }
  _applyHermesRecoveredOutput(run, output) {
    const recovered = hermes1.extractHermesOutputText(output);
    if (!recovered) return;
    const current = run.accumulatedText || '';
    if (!current) {
      run.accumulatedText = recovered;
      this._emitEvent(run.id, { type: 'content', data: recovered });
    } else if (recovered.startsWith(current)) {
      const remainder = recovered.slice(current.length);
      if (remainder) this._emitReadableAnswer(run, remainder);
    } else run.accumulatedText = recovered;
  }
  _isHermesClientToolName(name) {
    return (
      [
        policy.isPageActionName,
        policy.isPageTabActionName,
        policy.isPageUserInputActionName,
        policy.isPageManualInterventionActionName,
      ].some((check) => check(name)) ||
      name === 'page_record_note' ||
      name === 'page_update_plan'
    );
  }
  async _executeHermes(run) {
    const t = this.hermesTransport;
    if (!t) throw new Error('Hermes support is not available in this build.');
    if (run.pageActions?.enabled && !run.hermes?.clientToolsEnabled)
      throw new Error(
        'Hermes gateway does not advertise the client-tool protocol required for Act.'
      );
    const profile = this._getHermesProfile(run.config);
    if (!profile.id || !profile.hermesEndpoint)
      throw new Error('Configure a Hermes gateway endpoint in Options before sending a prompt.');
    const timing = startProviderTiming(run);
    const activeProfileRun = this.hermesProfileRuns.get(profile.id);
    if (activeProfileRun && activeProfileRun !== run.id)
      throw new Error('A Hermes response is already running for this profile.');
    this.hermesProfileRuns.set(profile.id, run.id);
    const hermes = run.hermes;
    const sessionKey = await t.getSessionKey(profile.id);
    hermes.sessionKey = sessionKey;
    const conversationId = String(run.config.conversationId || '').trim();
    const hasSessionRecords = typeof t.getStoredSessionRecord === 'function';
    const stored = hasSessionRecords
      ? await t.getStoredSessionRecord(profile.id)
      : { sessionId: await t.getStoredSession(profile.id), conversationId: '' };
    let sessionId = stored.sessionId;
    if (
      sessionId &&
      conversationId &&
      hasSessionRecords &&
      stored.conversationId !== conversationId
    ) {
      if (typeof t.endSession === 'function') await t.endSession(profile, sessionId);
      await t.clearStoredSession(profile.id);
      sessionId = '';
    }
    if (!sessionId) {
      sessionId = await t.ensureSession(profile);
      await t.storeSession(profile.id, sessionId, conversationId);
    }
    hermes.sessionId = sessionId;
    const turn = this._getHermesTurn(run);
    const instructions = this._buildHermesInstructions(run);
    const clientTools = this._buildActPageTools(run);
    const payload = (sid) => ({
      ...{ input: turn.input, conversationHistory: turn.conversationHistory },
      sessionId: sid,
      instructions,
      model: String(run.config.modelName || '').trim(),
      clientTools,
      sessionKey,
      signal: run.abortController.signal,
    });
    let started;
    try {
      started = await t.startRun(profile, payload(sessionId));
    } catch (error) {
      if (error?.status !== 404 || error?.code !== 'session_not_found' || !sessionId) throw error;
      await t.clearStoredSession(profile.id);
      sessionId = await t.ensureSession(profile);
      await t.storeSession(profile.id, sessionId, conversationId);
      hermes.sessionId = sessionId;
      started = await t.startRun(profile, payload(sessionId));
    }
    hermes.remoteRunId = started.runId;
    if (started.sessionId && started.sessionId !== sessionId) {
      hermes.sessionId = started.sessionId;
      await t.storeSession(profile.id, started.sessionId, conversationId);
    }
    let terminal = null;
    let streamError = null;
    const onEvent = async (event) => {
      if (!this.activeRuns.has(run.id)) return;
      const n = hermes1.normalizeHermesEvent(event);
      if (!n) return;
      if (n.type === 'content') this._emitReadableAnswer(run, n.data);
      else if (n.type === 'reasoning') {
        run.hasReasoning = true;
        this._emitEvent(run.id, n);
      } else if (n.type === 'hermes_terminal') {
        terminal = n;
        if (n.output !== undefined) this._applyHermesRecoveredOutput(run, n.output);
        this._recordCompletionUsage(run, n.usage);
      } else if (n.type === 'hermes_client_tool_call')
        await this._handleHermesClientToolCall(run, profile, started.runId, sessionKey, n);
      else if (n.type === 'hermes_approval_required') {
        hermes.pendingApproval = n;
        this._emitEvent(run.id, n);
      } else if (n.type === 'hermes_approval_updated') {
        if (hermes.pendingApproval?.approvalId === n.approvalId) hermes.pendingApproval = null;
        this._emitEvent(run.id, n);
      } else this._emitEvent(run.id, n);
    };
    try {
      await t.streamRun(profile, started.runId, {
        sessionKey,
        signal: run.abortController.signal,
        onEvent,
      });
      timing.trace('stream_completed');
    } catch (error) {
      timing.trace('stream_failed', {
        error: error?.code || error?.message || 'provider stream failed',
      });
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      if (error?.code === 'REPETITIVE_OUTPUT') throw error;
      streamError = error;
    }
    if (!this.activeRuns.has(run.id)) return;
    const needsOutputRecovery =
      terminal?.status === 'complete' && !run.accumulatedText.trim() && !terminal.output;
    if (!terminal || (streamError && !terminal.output) || needsOutputRecovery) {
      const status = await this._waitForHermesRun(
        profile,
        started.runId,
        sessionKey,
        run.abortController.signal,
        streamError
      );
      const localStatus = hermes1.mapHermesRemoteRunStatus(
        String(status?.status || '').toLowerCase()
      );
      if (localStatus === 'complete') {
        this._applyHermesRecoveredOutput(run, status.output);
        terminal = { status: 'complete' };
      } else if (localStatus === 'stopped') terminal = { status: 'stopped' };
      else if (localStatus === 'error')
        terminal = { status: 'error', error: status.error || 'Hermes run failed.' };
    }
    if (!this.activeRuns.has(run.id)) return;
    if (terminal?.status === 'stopped') {
      this._terminateRun(run.id, { type: 'aborted' }, { run });
      return;
    }
    if (terminal?.status === 'error') throw new Error(terminal.error || 'Hermes run failed.');
    await this._finalizeTextResponse(run);
  }
  async _handleHermesClientToolCall(run, profile, remoteRunId, sessionKey, normalized) {
    const toolCall = normalized.toolCall;
    const id = String(toolCall?.id || '').trim();
    const name = String(toolCall?.function?.name || '').trim();
    if (!id || !name) throw new Error('Hermes returned an invalid client-tool request.');
    const eventTool = { id, type: 'client_tool', function: { name } };
    this._emitEvent(run.id, {
      ...{ type: 'tool_start', capability: 'hermes_client' },
      toolCall: eventTool,
    });
    run.hermes.clientToolResults ||= new Map();
    let result = run.hermes.clientToolResults.get(id);
    if (!result) {
      try {
        result = this._isHermesClientToolName(name)
          ? await this.executeTool(run.id, toolCall)
          : okResult('UNKNOWN_CAPABILITY', 'This client tool is not available to Hermes.', true);
      } catch (toolError) {
        if (toolError instanceof DOMException && toolError.name === 'AbortError') throw toolError;
        result = okResult(
          'CLIENT_TOOL_FAILED',
          String(toolError?.message || 'The client tool failed.').slice(0, 240),
          false
        );
      }
      run.hermes.clientToolResults.set(id, result);
    }
    try {
      await this.hermesTransport.submitToolResult(profile, remoteRunId, id, result, { sessionKey });
    } catch (submitError) {
      if (submitError instanceof DOMException && submitError.name === 'AbortError')
        throw submitError;
      throw new Error(
        `Hermes did not accept the client-tool result: ${
          submitError?.message || 'submission failed.'
        }`,
        { cause: submitError }
      );
    }
    this._emitEvent(run.id, {
      ...{ type: 'tool_complete', capability: 'hermes_client' },
      toolCall: eventTool,
      result: {
        ...{ success: result?.success === true },
        summary: String(
          result?.result?.message || result?.result?.error || 'Client tool completed.'
        ).slice(0, 240),
      },
    });
  }
  async resolveHermesApproval(runId, approvalId, choice) {
    const run = this.activeRuns.get(runId);
    const pending = run?.hermes?.pendingApproval;
    if (
      run?.config?.provider !== 'hermes' ||
      !run?.hermes?.remoteRunId ||
      !pending?.approvalId ||
      pending.approvalId !== String(approvalId || '').trim()
    )
      return false;
    await this.hermesTransport.respondToApproval(
      this._getHermesProfile(run.config),
      run.hermes.remoteRunId,
      choice,
      { sessionKey: run.hermes.sessionKey }
    );
    run.hermes.pendingApproval = null;
    this._emitEvent(runId, {
      ...{ type: 'hermes_approval_updated', approvalId: pending.approvalId },
      choice,
    });
    return true;
  }
}
function okResult(error, message, success) {
  return { success, result: { error, message } };
}
