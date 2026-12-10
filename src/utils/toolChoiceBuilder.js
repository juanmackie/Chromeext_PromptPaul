/**
 * @fileoverview Shared utility for building tool_choice payloads for LLM API requests.
 * Note: Policy decisions (e.g., preserving skill_view in 'none' mode) are now handled
 * by the orchestrator. This file contains only mechanical formatting functions.
 * @module toolChoiceBuilder
 */

/**
 * Normalizes tool_choice value to a consistent string format.
 * Handles both string and array formats stored in user instructions.
 * @param {string|Array|undefined} tc - The tool_choice value to normalize
 * @returns {string} Normalized tool_choice: 'none', 'auto', or a tool name
 */
export function normalizeToolChoice(tc) {
  if (!tc) return 'none';
  if (Array.isArray(tc)) {
    if (tc.length === 0) return 'none';
    return tc[0];
  }
  return String(tc);
}

/**
 * Formats raw tool definitions into OpenAI-compatible format.
 * @param {Array} tools - Raw tool definitions with name, description, and parameters (string or object)
 * @returns {Array} Formatted tools array
 */
export function formatToolsForLlm(tools) {
  return tools
    .map((tool) => {
      try {
        const parameters =
          typeof tool.parameters === 'string' ? JSON.parse(tool.parameters) : tool.parameters || {};

        return {
          type: 'function',
          function: {
            name: tool.name,
            description: tool.description,
            parameters: parameters,
          },
        };
      } catch (e) {
        console.error(`toolChoiceBuilder: Error parsing parameters for tool ${tool.name}:`, e);
        return null;
      }
    })
    .filter((tool) => tool !== null);
}
