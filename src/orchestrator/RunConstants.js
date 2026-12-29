/**
 * @fileoverview Shared orchestrator constants and prompt fragments.
 * @module RunConstants
 */
import { codedError } from '../utils/runtimeErrors.js';

const TOKEN_LIMIT_REASONS = new Set([
  'length',
  'max_tokens',
  'max_completion_tokens',
  'model_length',
  'context_length',
]);

const STREAM_EVENT_TYPES = new Set(['content', 'reasoning', 'stream_batch']);

const PAGE_TASK_PROGRESS_TRIGGER_TYPES = new Set([
  'page_action_state',
  'page_action_confirmation',
  'page_action_decision',
  'page_user_input_request',
  'page_manual_intervention_request',
  'page_manual_intervention_resumed',
  'page_action_notice',
  'page_action_warning',
]);

export const ok = (result) => ({ success: true, result });

export function isWebSearchPending(webSearch) {
  return Boolean(webSearch?.outcome === 'idle' && !(webSearch?.attempts > 0));
}

export function fnTool(name, description, properties = {}, required = []) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties, required },
    },
  };
}

export function appendSyntheticToolTurn(run, toolCall, content) {
  run.conversationHistory.push(
    { role: 'assistant', content: null, tool_calls: [toolCall] },
    { role: 'tool', tool_call_id: toolCall.id, name: toolCall.function.name, content }
  );
}

function isTokenLimitReason(reason) {
  return TOKEN_LIMIT_REASONS.has(
    String(reason || '')
      .trim()
      .toLowerCase()
  );
}

export const P = {
  ERR_ERRAND_ADDRESS: 'The errand address must be a valid public http(s) URL.',
  ERR_ERRAND_PRIVATE:
    'An errand cannot open a private or local address from this page. Use a public ' +
    'http(s) URL.',
  ERR_ERRAND_SOURCE: 'An errand needs an open web page or an explicit http(s) destination URL.',
  ERR_ERRAND_PAGE: 'The errand page must be a valid public http(s) URL.',
  ERR_ERRAND_DEST: 'The errand destination must be a valid public http(s) URL.',
  ERR_ACT_BLOCKED: 'Act is blocked on this site. Review its policy in Options.',
  ERR_ERRAND_OPEN: 'Background errand tabs are not available in this worker.',
  ERR_ERRAND_NOT_READY: 'The background errand tab did not become ready. Try again.',
  ERR_ERRAND_STARTED:
    'An errand needs the open page it was started from. Open a web page and try again.',
  ERRAND_URL_ERROR: 'A valid public http(s) errand URL is required.',
  MARKUP_RECOVERY_PROMPT:
    'Your previous output contained <tool_call> markup text instead of a real tool ' +
    'call. Never emit tool calls as text or markup. Use the function-call tool ' +
    'interface for page actions, or provide a natural-language final answer without ' +
    'markup. Retry the turn correctly now.',
  CORE_INSTRUCTIONS:
    'OUTPUT FORMATTING: Always use plain text and Unicode characters. Never use LaTeX ' +
    'notation (e.g., write → instead of \\rightarrow, ≠ instead of \\neq, ≥ instead of ' +
    '\\geq, ≤ instead of \\leq). Use Unicode symbols directly.',
  MAX_TOOL_CALL_RETRIES: 3,
  BUDGET_WRAP_UP_PROMPT:
    'The run is at its limit. Stop using tools and provide the best concise final ' +
    'answer now. State any unfinished work or limitation clearly.',
  REPETITION_ERROR:
    'The model returned repetitive output and the response was stopped. Retry the ' + 'request.',
  MAX_ACT_PLANNER_CONTINUATIONS: 3,
  MAX_READABLE_PAGES: 3,
  ACT_PLANNER_CONTINUATION_PROMPT:
    'Continue the Act task. The planner still has unresolved sub-goals. Use the ' +
    'available page tools to complete or explicitly block each remaining goal; do not ' +
    'give a final answer until the planner has verified progress.',
  OPENAI_REASONING_OUTPUT_TOKENS: 8192,
  EMPTY_REASONING_RECOVERY_PROMPT:
    'The previous response contained internal reasoning but no final answer. Provide ' +
    'the final answer now. Do not explain your reasoning; return only the concise ' +
    'answer to the original request.',
  STREAM_COALESCE_MS: 100,
  STREAM_COALESCE_MAX_CHARS: 8_000,
  TOKEN_LIMIT_REASONS,
  STREAM_EVENT_TYPES,
  PAGE_TASK_PROGRESS_TRIGGER_TYPES,
  codedError,
  isTokenLimitReason,
};
