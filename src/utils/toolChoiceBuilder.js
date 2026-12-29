/** @fileoverview Shared utility for building tool_choice payloads for LLM API requests.
 * @module toolChoiceBuilder */
export function normalizeToolChoice(tc) {
  if (!tc) return 'none';
  if (Array.isArray(tc)) return tc.length === 0 ? 'none' : tc[0];
  return String(tc);
}
export function formatToolsForLlm(tools) {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters ? JSON.parse(tool.parameters) : {},
    },
  }));
}
