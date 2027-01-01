/**
 * @fileoverview OpenAI-compatible and Anthropic API provider execution: request bodies, streams,
 * and delta processing.
 * @module ApiProviderExecution
 */
import { recordEvalTrace } from '../utils/evalTrace.js';
import { createThinkParser } from '../utils/inlineReasoning.js';
import { modelSupportsReasoning } from '../utils/profileRouting.js';
import * as rr from '../utils/runResilience.js';
import { readBoundedResponseText } from '../utils/streamSafety.js';
import * as provider1 from './ProviderSupport.js';
const OPENROUTER_APP_URL = 'https://promptpaul.juanmackie.com';
const OPENROUTER_APP_TITLE = 'Prompt Paul';
function isOpenRouterEndpoint(endpoint) {
  try {
    return new URL(endpoint).hostname === 'openrouter.ai';
  } catch (_) {
    return false;
  }
}
const THINKING_BUDGET_TOKENS = 2048;
const FINAL_OUTPUT_TOKENS = 6144;
const DATA_URL_SHAPE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i;
// Keyed by content-part object so cached image blocks are bounded by live history. The source URL
// is re-checked on every hit because a history part can be mutated in place between turns.
const imageBlockCache = new WeakMap();
// Cached blocks stay private so callers can never mutate them across builds.
function cloneImageBlock(block) {
  if (!block) return null;
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: block.source.media_type,
      data: block.source.data,
    },
  };
}
function toAnthropicBlock(part) {
  if (!part || typeof part !== 'object') return null;
  if (part.type === 'text' && typeof part.text === 'string')
    return { type: 'text', text: part.text };
  if (part.type === 'image_url') {
    const url = String(part.image_url?.url || '');
    const cached = imageBlockCache.get(part);
    if (cached && cached.type === 'image_url' && cached.url === url)
      return cloneImageBlock(cached.block);
    const match = url.match(DATA_URL_SHAPE);
    const block = match
      ? { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } }
      : null;
    imageBlockCache.set(part, { type: 'image_url', url, block });
    return cloneImageBlock(block);
  }
  return null;
}
export class ApiProviderExecutionMethods {
  async _executeOpenAI(run, tools, { allowRecovery = true, recovery = false } = {}) {
    const { llmEndpoint, apiKey, modelName } = run.config;
    const timing = provider1.startProviderTiming(run, 'openai-compatible');
    const eligibleSkills = this.skillManager.getEligibleSnapshot();
    const systemPrompt = this._buildSystemPrompt(run, eligibleSkills);
    this._compactProviderHistory(run);
    const messages = this._stripInternalContextMarkers(
      run.conversationHistory.filter((m) => m.role !== 'system')
    );
    messages.unshift({ role: 'system', content: systemPrompt });
    const body = { model: modelName, messages, stream: true };
    if (run.config?.evalTaskMode === 'mind2web' && Number.isFinite(run.config?.evalTemperature))
      body.temperature = run.config.evalTemperature;
    this._applyOpenAIOutputBudget(body, modelName);
    const effectiveToolChoice = this._getEffectiveToolChoice(run);
    if (effectiveToolChoice !== 'none' && tools.length > 0) {
      body.tools = tools;
      if (effectiveToolChoice === 'required') {
        Object.assign(body, { tool_choice: 'required', parallel_tool_calls: false });
      } else
        body.tool_choice =
          effectiveToolChoice === 'auto'
            ? 'auto'
            : { type: 'function', function: { name: effectiveToolChoice } };
    }
    const requestTimeout = rr.createTimeoutSignal(
      run.abortController.signal,
      rr.getProviderTimeoutMs(modelName, this.runResilience.requestTimeoutMs)
    );
    let payload = JSON.stringify(body);
    recordEvalTrace(run.id, {
      kind: 'provider_request',
      providerCallIndex: timing.providerCallIndex,
      messageCount: messages.length,
      payloadChars: payload.length,
      toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
      temperature: body.temperature,
      providerMessages: messages.length > 6 ? [messages[0], ...messages.slice(-5)] : messages,
    });
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    if (isOpenRouterEndpoint(llmEndpoint)) {
      headers['HTTP-Referer'] = OPENROUTER_APP_URL;
      headers['X-OpenRouter-Title'] = OPENROUTER_APP_TITLE;
    }
    let response;
    let rejectedBody = '';
    for (;;) {
      try {
        response = await fetch(llmEndpoint, {
          method: 'POST',
          headers,
          body: payload,
          signal: requestTimeout.signal,
        });
      } catch (error) {
        requestTimeout.cleanup();
        timing.trace('request_failed', {
          error: error?.code || error?.message || 'provider request failed',
        });
        if (requestTimeout.timedOut && !run.abortController.signal.aborted)
          throw this._markProviderError(provider1.providerTimeoutError());
        throw this._markProviderError(error);
      }
      if (response.ok) break;
      const errorText = await readBoundedResponseText(response);
      const forcedChoice = typeof body.tool_choice === 'object' || body.tool_choice === 'required';
      const toolChoiceRejected =
        (response.status === 400 || response.status === 422) &&
        forcedChoice &&
        !run.providerToolChoiceUnsupported &&
        /tool[_\s-]?choice/i.test(errorText);
      if (!toolChoiceRejected) {
        rejectedBody = errorText;
        break;
      }
      run.providerToolChoiceUnsupported = true;
      timing.trace('tool_choice_downgraded', { error: `http_${response.status}` });
      body.tool_choice = 'auto';
      payload = JSON.stringify(body);
    }
    if (!response.ok) {
      const toolHint = provider1.providerToolHint(run, response.status);
      const error = new Error(
        `API error ${response.status}: ${rr.redactProviderErrorMessage(rejectedBody)}${toolHint}`
      );
      requestTimeout.cleanup();
      timing.trace('request_rejected', { error: `http_${response.status}` });
      throw this._markProviderError(error, response.status);
    }
    try {
      timing.trace('response_headers_received', {
        servedModelId: response.headers?.get?.('x-openrouter-model') || undefined,
      });
      let servedModelRecorded = false;
      for await (const data of provider1.streamSseData(response, {
        onFirstChunk: () => timing.trace('first_stream_chunk'),
      })) {
        if (data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data);
          if (!servedModelRecorded && typeof parsed.model === 'string') {
            servedModelRecorded = true;
            timing.trace('served_model', { servedModelId: parsed.model });
          }
          await this._processOpenAIChunk(run, parsed);
        } catch (error) {
          if (error?.code === 'REPETITIVE_OUTPUT') throw error;
          console.warn('[Orchestrator] Failed to parse chunk:', error.message);
        }
      }
      timing.trace('stream_completed');
    } catch (error) {
      timing.trace('stream_failed', {
        error: error?.code || error?.message || 'provider stream failed',
      });
      if (requestTimeout.timedOut && !run.abortController.signal.aborted)
        throw this._markProviderError(provider1.providerTimeoutError());
      throw this._markProviderError(error);
    } finally {
      requestTimeout.cleanup();
    }
    const tail = run.thinkParser.flush();
    if (tail.reasoning) {
      run.hasReasoning = true;
      this._emitEvent(run.id, { type: 'reasoning', data: tail.reasoning });
    }
    if (tail.content) this._emitReadableAnswer(run, tail.content);
    await provider1.finalizeProviderTurn(this, run, {
      allowRecovery,
      recovery,
      tools,
      rerun: (nextTools, options) => this._executeOpenAI(run, nextTools, options),
    });
  }
  async _processOpenAIChunk(run, parsed) {
    this._recordCompletionUsage(run, parsed.usage);
    const choice = parsed.choices?.[0];
    this._recordCompletionReason(run, choice?.finish_reason);
    const delta = choice?.delta;
    if (!delta) return;
    if (!run.thinkParser) run.thinkParser = createThinkParser();
    const structuredReasoning = delta.reasoning_content ?? delta.reasoning;
    if (structuredReasoning) {
      run.hasReasoning = true;
      this._emitEvent(run.id, { type: 'reasoning', data: structuredReasoning });
    }
    if (delta.content) {
      const { content, reasoning } = run.thinkParser.push(delta.content);
      if (reasoning) {
        run.hasReasoning = true;
        this._emitEvent(run.id, { type: 'reasoning', data: reasoning });
      }
      if (content) this._emitReadableAnswer(run, content);
    }
    if (!delta.tool_calls || delta.tool_calls.length === 0) return;
    if (!run.activeToolCalls) run.activeToolCalls = new Map();
    for (const tc of delta.tool_calls) {
      const index = Number(tc.index ?? 0);
      const toolCall = run.activeToolCalls.get(index);
      if (!toolCall) {
        const created = {
          id: tc.id,
          type: 'function',
          function: {
            name: tc.function?.name || '',
            arguments: this._normalizeToolArguments(tc.function?.arguments),
          },
        };
        run.activeToolCalls.set(index, created);
        provider1.emitToolStart(this, run, created);
        continue;
      }
      if (tc.id) toolCall.id = tc.id;
      if (tc.function?.arguments)
        toolCall.function.arguments = this._mergeToolArguments(
          toolCall.function.arguments,
          tc.function.arguments
        );
      if (tc.function?.name) toolCall.function.name = tc.function.name;
    }
  }
  _parseJsonArguments(rawArgs) {
    try {
      if (rawArgs == null || rawArgs === '') return {};
      return typeof rawArgs === 'object' ? rawArgs : JSON.parse(rawArgs);
    } catch (_) {
      return {};
    }
  }
  _buildAnthropicMessages(run) {
    const messages = [];
    const pushMessage = (role, content) => {
      if (!content) return;
      const last = messages[messages.length - 1];
      if (last && last.role === role) {
        last.content = Array.isArray(last.content)
          ? last.content.concat(content)
          : `${last.content}\n\n${content}`;
        return;
      }
      messages.push({ role, content });
    };
    for (const msg of run.conversationHistory) {
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'tool')
        pushMessage('user', [
          { type: 'tool_result', tool_use_id: msg.tool_call_id, content: msg.content || '' },
        ]);
      else if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        const content = [];
        if (msg._anthropicThinking?.signature)
          content.push({
            type: 'thinking',
            thinking: msg._anthropicThinking.thinking,
            signature: msg._anthropicThinking.signature,
          });
        if (msg.content) content.push({ type: 'text', text: msg.content });
        content.push(
          ...msg.tool_calls.map((toolCall) => ({
            type: 'tool_use',
            id: toolCall.id,
            name: toolCall.function?.name,
            input: this._parseJsonArguments(toolCall.function?.arguments),
          }))
        );
        pushMessage('assistant', content);
      } else if (Array.isArray(msg.content))
        pushMessage(msg.role, msg.content.map(toAnthropicBlock).filter(Boolean));
      else pushMessage(msg.role, msg.content || '');
    }
    return messages.filter((m) => m.role !== 'system');
  }
  async _executeAnthropic(run, tools, { allowRecovery = true, recovery = false } = {}) {
    const { llmEndpoint, apiKey, modelName } = run.config;
    const timing = provider1.startProviderTiming(run, 'anthropic');
    const reasoningEnabled = modelSupportsReasoning(modelName);
    this._compactProviderHistory(run);
    const body = {
      model: modelName.replace('anthropic:', ''),
      max_tokens: reasoningEnabled
        ? THINKING_BUDGET_TOKENS + FINAL_OUTPUT_TOKENS
        : FINAL_OUTPUT_TOKENS,
      stream: true,
      messages: this._buildAnthropicMessages(run),
    };
    const effectiveToolChoice = this._getEffectiveToolChoice(run);
    const forcingTool = effectiveToolChoice !== 'auto' && effectiveToolChoice !== 'none';
    if (reasoningEnabled && !forcingTool && !recovery)
      body.thinking = { type: 'enabled', budget_tokens: THINKING_BUDGET_TOKENS };
    const eligibleSkills = this.skillManager.getEligibleSnapshot();
    body.system = this._buildSystemPrompt(run, eligibleSkills);
    if (effectiveToolChoice !== 'none' && tools.length > 0) {
      body.tools = tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
      }));
      body.tool_choice =
        effectiveToolChoice === 'required'
          ? { type: 'any' }
          : effectiveToolChoice === 'auto'
            ? { type: 'auto' }
            : { type: 'tool', name: effectiveToolChoice };
    }
    const requestTimeout = rr.createTimeoutSignal(
      run.abortController.signal,
      rr.getProviderTimeoutMs(modelName, this.runResilience.requestTimeoutMs)
    );
    let response;
    try {
      try {
        response = await fetch(llmEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
          signal: requestTimeout.signal,
        });
      } catch (error) {
        timing.trace('request_failed', {
          error: error?.code || error?.message || 'provider request failed',
        });
        if (requestTimeout.timedOut && !run.abortController.signal.aborted)
          throw this._markProviderError(provider1.providerTimeoutError());
        throw this._markProviderError(error);
      }
      timing.trace('response_headers_received');
      if (!response.ok) {
        let errorText = '';
        try {
          errorText = await readBoundedResponseText(response);
        } catch (error) {
          if (requestTimeout.timedOut && !run.abortController.signal.aborted)
            throw this._markProviderError(provider1.providerTimeoutError());
          throw this._markProviderError(error);
        }
        const toolHint = provider1.providerToolHint(run, response.status);
        timing.trace('request_rejected', { error: `http_${response.status}` });
        const error = new Error(
          `Anthropic API error ${response.status}: ${rr.redactProviderErrorMessage(errorText)}${toolHint}`
        );
        throw this._markProviderError(error, response.status);
      }
      try {
        for await (const data of provider1.streamSseData(response, {
          trimLine: true,
          onFirstChunk: () => timing.trace('first_stream_chunk'),
        })) {
          let event;
          try {
            event = JSON.parse(data);
          } catch (e) {
            console.warn('[Orchestrator] Failed to parse Anthropic event:', e.message);
            continue;
          }
          await this._processAnthropicEvent(run, event);
        }
        timing.trace('stream_completed');
      } catch (error) {
        timing.trace('stream_failed', {
          error: error?.code || error?.message || 'provider stream failed',
        });
        if (requestTimeout.timedOut && !run.abortController.signal.aborted)
          throw this._markProviderError(provider1.providerTimeoutError());
        throw this._markProviderError(error);
      }
    } finally {
      requestTimeout.cleanup();
    }
    await provider1.finalizeProviderTurn(this, run, {
      allowRecovery,
      recovery,
      tools,
      rerun: (nextTools, options) => this._executeAnthropic(run, nextTools, options),
    });
  }
  async _processAnthropicEvent(run, event) {
    if (event.type === 'message_start') {
      this._recordCompletionUsage(run, event.message?.usage);
      this._recordCompletionReason(run, event.message?.stop_reason);
      return;
    }
    if (event.type === 'message_delta') {
      this._recordCompletionUsage(run, event.usage);
      this._recordCompletionReason(run, event.delta?.stop_reason);
      return;
    }
    if (event.type === 'content_block_delta') {
      if (event.delta.type === 'text_delta') this._emitReadableAnswer(run, event.delta.text);
      else if (event.delta.type === 'thinking_delta') {
        if (!run.thinkingBlock) run.thinkingBlock = { thinking: '', signature: '' };
        run.hasReasoning = true;
        run.thinkingBlock.thinking += event.delta.thinking || '';
        this._emitEvent(run.id, { type: 'reasoning', data: event.delta.thinking || '' });
      } else if (event.delta.type === 'signature_delta') {
        if (!run.thinkingBlock) run.thinkingBlock = { thinking: '', signature: '' };
        run.thinkingBlock.signature += event.delta.signature || '';
      } else if (event.delta.type === 'input_json_delta') {
        const block =
          (Number.isInteger(event.index)
            ? run.activeToolCalls?.get(event.index)
            : run.activeToolCall) || run.activeToolCall;
        if (block)
          block.function.arguments = this._mergeToolArguments(
            block.function.arguments,
            event.delta.partial_json
          );
      }
      return;
    }
    if (event.type !== 'content_block_start' || event.content_block.type !== 'tool_use') return;
    const contentBlock = event.content_block;
    const initialInput = contentBlock.input;
    const hasInitialInput =
      initialInput != null &&
      !(typeof initialInput === 'object' && Object.keys(initialInput).length === 0);
    const toolCall = {
      id: contentBlock.id,
      type: 'function',
      function: {
        name: contentBlock.name,
        arguments: hasInitialInput ? this._normalizeToolArguments(initialInput) : '',
      },
    };
    run.activeToolCalls ||= new Map();
    const index = Number.isInteger(event.index) ? event.index : run.activeToolCalls.size;
    run.activeToolCalls.set(index, toolCall);
    run.activeToolCall = toolCall;
    provider1.emitToolStart(this, run, toolCall);
  }
}
