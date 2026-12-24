/** @fileoverview Shared utility for building tool_choice payloads for LLM API requests.
 * @module toolChoiceBuilder */
export function normalizeToolChoice(tc) {
  if (!tc) return 'none';
  if (Array.isArray(tc)) return tc.length === 0 ? 'none' : tc[0];
  return String(tc);
}
export function formatToolsForLlm(tools) {
  return tools
    .map((tool) => {
      try {
        const parameters =
          typeof tool.parameters === 'string' ? JSON.parse(tool.parameters) : tool.parameters || {};
        return {
          type: 'function',
          function: { name: tool.name, description: tool.description, parameters },
        };
      } catch (error) {
        console.error(`toolChoiceBuilder: Error parsing parameters for tool ${tool.name}:`, error);
        return null;
      }
    })
    .filter((tool) => tool !== null);
}
