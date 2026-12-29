/** @fileoverview HTTP Responses transport used by ChatGPT-authenticated Codex profiles. @module CodexTransport */
import { CODEX_API_ENDPOINT } from '../utils/codexAuth.js';
import * as rr from '../utils/runResilience.js';
import { readBoundedResponseText } from '../utils/streamSafety.js';
import * as provider1 from './ProviderSupport.js';
function toResponsesContent(content, role) {
  const textType = role === 'user' ? 'input_text' : 'output_text';
  if (typeof content === 'string') return [{ type: textType, text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    if (typeof part === 'string') return [{ type: textType, text: part }];
    if (part?.type === 'text') return [{ type: textType, text: part.text || '' }];
    if (part?.type === 'image_url' && part.image_url?.url)
      return [{ type: 'input_image', image_url: part.image_url.url }];
    return [];
  });
}
export function buildCodexInput(messages = []) {
  const input = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object' || message.role === 'system') continue;
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.tool_call_id,
        output: String(message.content || ''),
      });
      continue;
    }
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const toolCall of message.tool_calls)
        input.push({
          type: 'function_call',
          call_id: toolCall.id,
          name: toolCall.function?.name,
          arguments: String(toolCall.function?.arguments || '{}'),
        });
      const text = toResponsesContent(message.content, 'assistant');
      if (text.length > 0) input.push({ role: 'assistant', content: text });
      continue;
    }
    const content = toResponsesContent(message.content, message.role);
    if (content.length > 0) input.push({ role: message.role, content });
  }
  return input;
}
export function buildCodexTools(tools = []) {
  return tools.map((tool) => ({
    type: 'function',
    name: tool.function?.name,
    description: tool.function?.description || '',
    parameters: tool.function?.parameters || { type: 'object', properties: {} },
  }));
}
export function buildCodexRequest(options) {
  const { modelName, systemPrompt, messages, tools, toolChoice, reasoningLevel } = options;
  const body = {
    model: modelName,
    instructions: systemPrompt,
    store: false,
    stream: true,
    input: buildCodexInput(messages),
  };
  if (reasoningLevel) body.reasoning = { effort: reasoningLevel };
  if (tools?.length && toolChoice !== 'none') {
    body.tools = buildCodexTools(tools);
    body.tool_choice =
      toolChoice === 'auto' || !toolChoice ? 'auto' : { type: 'function', name: toolChoice };
  }
  return body;
}
function createCodexHeaders({ accessToken, accountId, sessionId }) {
  let clientVersion = '6.4.0';
  try {
    clientVersion = chrome.runtime.getManifest()?.version || clientVersion;
  } catch (_) {
    /* ignore */
  }
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'OpenAI-Beta': 'codex-1',
    originator: 'prompt_paul',
    version: clientVersion,
    'User-Agent': `PromptPaul/${clientVersion}`,
    'session-id': sessionId,
  };
  if (accountId) headers['ChatGPT-Account-ID'] = accountId;
  return headers;
}
export async function* streamCodexResponse({
  accessToken,
  accountId,
  sessionId,
  body,
  endpoint = CODEX_API_ENDPOINT,
  signal,
  timeoutMs,
  fetchImpl = fetch,
}) {
  const requestTimeout = rr.createTimeoutSignal(signal, timeoutMs);
  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: createCodexHeaders({ accessToken, accountId, sessionId }),
      body: JSON.stringify(body),
      signal: requestTimeout.signal,
    });
    if (!response.ok) {
      const error = new Error(
        `Codex API error ${response.status}: ${rr.redactProviderErrorMessage(await readBoundedResponseText(response))}`
      );
      Object.assign(error, { status: response.status, provider: true });
      throw error;
    }
    for await (const data of provider1.streamSseData(response, {
      missingStreamMessage: 'Codex returned a response without a stream.',
    })) {
      if (!data || data === '[DONE]') continue;
      try {
        yield JSON.parse(data);
      } catch (error) {
        console.warn('[Orchestrator] Failed to parse Codex event:', error.message);
      }
    }
  } catch (error) {
    if (requestTimeout.timedOut && !signal?.aborted) throw provider1.providerTimeoutError(true);
    if (error?.name !== 'AbortError') error.provider = true;
    throw error;
  } finally {
    requestTimeout.cleanup();
  }
}
const DRY_RUN_RECOVERY_PROMPT =
  'Your previous output was a tool-call markup, but no tools are available now. Do not emit ' +
  'tool calls or markup. Give the user a concise natural-language final answer. The requested ' +
  'page change was not performed because the evaluation dry-run intercepted it; state that ' +
  'clearly and summarize only facts from the inspected page.';
export class CodexExecutionMethods {
  async _executeCodex(run, tools, { allowRecovery = true, recovery = false } = {}) {
    if (!this.codexAuthProvider)
      throw new Error('Codex subscription sign-in is not available in this build.');
    const auth = await this.codexAuthProvider(run.config.profileId);
    if (!auth?.accessToken)
      throw new Error('Connect this Codex profile to ChatGPT in Options before sending a prompt.');
    const timing = provider1.startProviderTiming(run, 'codex');
    const cfg = run.config;
    const systemPrompt = this._buildSystemPrompt(run, this.skillManager.getEligibleSnapshot());
    this._compactProviderHistory(run);
    const body = buildCodexRequest({
      modelName: cfg.modelName,
      systemPrompt,
      messages: run.conversationHistory,
      tools,
      toolChoice: this._getEffectiveToolChoice(run),
      reasoningLevel: cfg.reasoningLevel,
    });
    try {
      let firstEventRecorded = false;
      for await (const event of streamCodexResponse({
        accessToken: auth.accessToken,
        accountId: auth.accountId,
        sessionId: run.id,
        body,
        signal: run.abortController.signal,
        timeoutMs: rr.getProviderTimeoutMs(cfg.modelName, this.runResilience.requestTimeoutMs),
      })) {
        if (!firstEventRecorded) {
          firstEventRecorded = true;
          timing.trace('first_stream_event');
        }
        this._processCodexEvent(run, event);
      }
      timing.trace('stream_completed');
    } catch (error) {
      timing.trace('stream_failed', {
        error: error?.code || error?.message || 'provider stream failed',
      });
      throw this._markProviderError(error);
    }
    await provider1.finalizeProviderTurn(this, run, {
      allowRecovery,
      recovery,
      tools,
      rerun: (nextTools, options) => this._executeCodex(run, nextTools, options),
      extraRecovery: {
        matches: (target) => this._shouldRecoverEvalDryRunToolMarkup(target),
        recover: () => this._executeCodex(run, [], { allowRecovery: false, recovery: true }),
        prompt: DRY_RUN_RECOVERY_PROMPT,
      },
    });
  }
  _processCodexEvent(run, event) {
    const type = event?.type;
    if (!type) return;
    const handlers = {
      'response.output_text.delta': () => {
        const delta = String(event.delta || '');
        if (delta) this._emitReadableAnswer(run, delta);
      },
      'response.reasoning_summary_text.delta': () => this._emitCodexReasoning(run, event),
      'response.reasoning_text.delta': () => this._emitCodexReasoning(run, event),
      'response.output_item.added': () => {
        if (event.item?.type === 'function_call') this._recordCodexToolCall(run, event.item);
      },
      'response.output_item.done': () => {
        if (event.item?.type === 'function_call') this._recordCodexToolCall(run, event.item);
      },
      'response.function_call_arguments.delta': () => {
        const toolCall = this._findCodexToolCall(run, event.item_id);
        if (toolCall) toolCall.function.arguments += String(event.delta || '');
      },
      'response.function_call_arguments.done': () => {
        const toolCall = this._findCodexToolCall(run, event.item_id);
        if (toolCall) toolCall.function.arguments = String(event.arguments || '{}');
      },
      'response.completed': () => {
        const response = event.response || {};
        this._recordCompletionUsage(run, response.usage);
        this._recordCompletionReason(run, response.status);
        for (const item of response.output || [])
          if (item?.type === 'function_call') this._recordCodexToolCall(run, item);
      },
      error: () => this._throwCodexFailure(event),
      'response.failed': () => this._throwCodexFailure(event),
    };
    handlers[type]?.();
  }
  _emitCodexReasoning(run, event) {
    const delta = String(event.delta || '');
    if (!delta) return;
    run.hasReasoning = true;
    this._emitEvent(run.id, { type: 'reasoning', data: delta });
  }
  _throwCodexFailure(event) {
    throw new Error(event.error?.message || event.message || 'Codex response failed.');
  }
  _recordCodexToolCall(run, item) {
    if (!run.activeToolCalls) run.activeToolCalls = new Map();
    const id = String(item.call_id || item.id || `codex-tool-${run.activeToolCalls.size}`);
    const existing = run.activeToolCalls.get(id);
    if (existing) {
      if (item.name) existing.function.name = item.name;
      if (item.arguments != null) existing.function.arguments = String(item.arguments);
      return;
    }
    run.activeToolCalls.set(id, {
      id,
      type: 'function',
      function: { name: String(item.name || ''), arguments: String(item.arguments || '') },
    });
  }
  _findCodexToolCall(run, itemId) {
    if (!itemId || !run.activeToolCalls) return null;
    return run.activeToolCalls.get(String(itemId)) || null;
  }
}
