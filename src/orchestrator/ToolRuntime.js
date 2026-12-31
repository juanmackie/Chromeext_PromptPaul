/**
 * @fileoverview Tool dispatch (built-in tools, page/action capability bridges, bounded results).
 * @module ToolRuntime
 */
import * as act from '../act/index.js';
import { recordDevDiagnostic } from '../utils/devDiagnostics.js';
import * as policy from '../utils/pageActionPolicy.js';
import { formatToolsForLlm, normalizeToolChoice } from '../utils/toolChoiceBuilder.js';
import { MAX_TOOL_ARGUMENTS_BYTES, normalizeToolDefinition } from '../utils/validation.js';
import { fnTool, isWebSearchPending, ok } from './RunConstants.js';
const SIMPLE_ROUTES = {
  page_update_plan: '_toolUpdatePlan',
  page_record_note: '_toolRecordNote',
};

function toolRouteMethod(name) {
  if (SIMPLE_ROUTES[name]) return SIMPLE_ROUTES[name];
  if (policy.isPageActionName(name)) return '_toolPageAction';
  if (policy.isPageTabActionName(name)) return '_toolPageTabAction';
  if (policy.isPageUserInputActionName(name)) return '_toolPageUserInput';
  return policy.isPageManualInterventionActionName(name) ? '_toolPageManualIntervention' : null;
}

function toolChoiceState(run) {
  return (
    run.toolChoiceState || {
      original: normalizeToolChoice(run.config.tool_choice),
      forcedUserTool: null,
      forcedUserToolSatisfied: true,
    }
  );
}

const textEncoder = new TextEncoder();

const RESERVED_MODEL_TOOLS = new Set(['page_record_note', 'page_update_plan']);

const SKILL_LOADER_TOOLS = [
  fnTool('skills_list', 'List available skills with names and descriptions.'),
  fnTool(
    'skill_view',
    'Load full instructions for a specific skill by name.',
    {
      name: { type: 'string' },
    },
    ['name']
  ),
];
const inspectionOnly = (tools) => tools.filter((tool) => tool.function?.name === 'page_get_state');

function sameNameSet(a, b) {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const value of b) if (!a.has(value)) return false;
  return true;
}

function snapshotRawTool(tool) {
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return tool;
  // Object `parameters` need content comparison to catch in-place nested mutation. String
  // parameters (the common normalized form) compare by value with the reference check below.
  let parametersJson = null;
  if (tool.parameters && typeof tool.parameters === 'object') {
    try {
      parametersJson = JSON.stringify(tool.parameters);
    } catch (_) {
      parametersJson = undefined;
    }
  }
  return [
    tool,
    tool.name,
    tool.description,
    tool.parameters,
    tool.endpointUrl,
    tool.httpMethod,
    parametersJson,
  ];
}

function rawToolsUnchanged(tools, snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length !== tools.length) return false;
  for (let i = 0; i < tools.length; i += 1) {
    const tool = tools[i];
    const snapshot = snapshots[i];
    if (snapshot === tool) continue;
    if (
      !Array.isArray(snapshot) ||
      !tool ||
      typeof tool !== 'object' ||
      Array.isArray(tool) ||
      snapshot[0] !== tool ||
      snapshot[1] !== tool.name ||
      snapshot[2] !== tool.description ||
      snapshot[3] !== tool.parameters ||
      snapshot[4] !== tool.endpointUrl ||
      snapshot[5] !== tool.httpMethod ||
      snapshot[6] === undefined
    )
      return false;
    if (snapshot[6] !== null) {
      let current;
      try {
        current = JSON.stringify(tool.parameters);
      } catch (_) {
        return false;
      }
      if (current !== snapshot[6]) return false;
    }
  }
  return true;
}

function cloneToolValue(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneToolValue);
  const copy = {};
  for (const key of Object.keys(value)) copy[key] = cloneToolValue(value[key]);
  return copy;
}
export class ToolRuntimeMethods {
  async executeTool(runId, toolCall) {
    const executionKey = `${runId}:${toolCall.id}`;
    if (this.toolExecutions.has(executionKey)) {
      return { cached: true };
    }
    this.toolExecutions.add(executionKey);
    const toolStartedAt = Date.now();
    let toolName = toolCall?.function?.name;
    const run = this.activeRuns.get(runId);
    const base = { runId, toolCallId: toolCall.id };
    try {
      const { name } = toolCall.function;
      toolName = name;
      recordDevDiagnostic('tool_dispatch_started', {
        ...base,
        name,
        provider: run?.config?.provider,
        pageActions: Boolean(run?.pageActions?.enabled),
      });
      if (
        run?.pageActions?.evalDryRunMutationIntercepted &&
        !(name === 'page_get_state' && !run.pageActions.evalDryRunFinalInspectionComplete)
      )
        return ok({
          error: 'EVAL_DRY_RUN_ACTION_BLOCKED',
          message:
            'The evaluation dry-run already intercepted this proposed change. No page change ' +
            'occurred. Do not retry or claim it was performed; inspect once if needed, then ' +
            'report that it was not performed.',
          actionReceipt: {
            disposition: 'not_delivered',
            evidence: { kind: 'dry_run_intercepted' },
          },
        });
      const capability = this.capabilities?.findByToolName(name);
      if (capability)
        return await capability.executeTool(runId, run, name, toolCall.function.arguments, this);
      const route = toolRouteMethod(name);
      if (route) return await this[route](runId, run, name, toolCall);
      const implementation = this.toolImplementations.get(name);
      if (!implementation) {
        if (this.skillManager && this.skillManager.hasSkill(name)) {
          return await this._loadSkillByName(name);
        }
        console.warn(`[Orchestrator] Unknown tool/skill name: '${name}'`);
        return ok({
          error: 'UNKNOWN_CAPABILITY',
          message:
            `'${name}' is not a registered tool or skill. Check the available tools in the system ` +
            'prompt and the available skills listed there.',
          availableTools: Array.from(this.toolImplementations.keys()),
          availableSkills: this.skillManager
            ? (await this.skillManager.getSkillNames()).map(String)
            : [],
        });
      }
      const args = this._parseToolArguments(toolCall.function.arguments);
      const result = await implementation(args);
      const elapsed = Date.now() - toolStartedAt;
      recordDevDiagnostic(
        'tool_dispatch_completed_detail',
        { ...base, name, result, durationMs: elapsed },
        { persist: false }
      );
      recordDevDiagnostic('tool_dispatch_completed', {
        ...base,
        name,
        result: {
          type: Array.isArray(result) ? 'array' : typeof result,
          keys: result && typeof result === 'object' ? Object.keys(result).slice(0, 40) : [],
          error: result?.error,
          code: result?.code,
        },
        durationMs: elapsed,
      });
      this._bumpToolTiming(run, elapsed);
      return ok(result);
    } catch (error) {
      const elapsed = Date.now() - toolStartedAt;
      this._bumpToolTiming(run, elapsed);
      const tabAction = policy.isPageActionName(toolName) || policy.isPageTabActionName(toolName);
      if (run?.pageActions?.enabled && tabAction && error?.code === 'PAGE_ACTION_SITE_BLOCKED')
        return this._blockPageActionSite(run);
      if (
        run?.pageActions?.enabled &&
        tabAction &&
        error?.code === 'PAGE_ACTION_PRIVATE_DESTINATION'
      )
        return this._blockPageActionPrivateDestination(run);
      recordDevDiagnostic('tool_dispatch_error', {
        ...base,
        name: toolName,
        error,
        durationMs: elapsed,
      });
      this.toolExecutions.delete(executionKey);
      throw error;
    }
  }
  _bumpToolTiming(run, elapsed) {
    if (!run?.timing) return;
    run.timing.toolMs += elapsed;
    run.timing.toolCalls += 1;
  }
  async _toolPageAction(runId, run, name, toolCall) {
    if (this._needsFreshPageInspection(run) && name !== 'page_get_state')
      return this._pageActionInspectionRequiredResult();
    const result = await this._executePageAction(runId, name, toolCall);
    if (
      !policy.isPageActionReadOnly(name) &&
      ['delivered_verified', 'delivered_unverified'].includes(
        result?.result?.actionReceipt?.disposition
      )
    ) {
      run.pageActions.pageMutationOccurred = true;
      run.pageActions.finalVerificationCompleted = false;
    }
    this._recordPlannerActionResult(run, name, result);
    return result;
  }
  _toolUpdatePlan(runId, run, name, toolCall) {
    if (!run?.pageActions?.enabled)
      return ok({ error: 'PAGE_ACTIONS_DISABLED', message: 'Act is not enabled for this run.' });
    run.pageActions.planner ||= act.createPlannerState();
    const result = act.updatePlanner(
      run.pageActions.planner,
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (result.updated) {
      run.pageActions.finalVerificationCompleted = false;
      this._emitPageTaskProgress(run);
    }
    return ok(result);
  }
  _toolRecordNote(runId, run, name, toolCall) {
    if (!run?.pageActions?.enabled)
      return ok({
        error: 'PAGE_ACTIONS_DISABLED',
        message: 'Page actions are not enabled for this run.',
      });
    const normalizedNote = act.normalizePageTaskNote(
      this._parseToolArguments(toolCall.function.arguments)
    );
    if (!normalizedNote.valid)
      return ok({ error: 'PAGE_TASK_NOTE_INVALID', message: normalizedNote.error });
    const recorded = act.recordPageTaskNote(
      run,
      normalizedNote.value.text,
      run.pageActions.targetTabId || (run.pageActions.errand ? null : run.sourceTabId) || null,
      normalizedNote.value.item,
      normalizedNote.value.status,
      normalizedNote.value.itemId
    );
    this._emitPageTaskProgress(run);
    return ok({
      recorded: true,
      noteCount: recorded.count,
      quotaProgress: recorded.quotaItem?.added
        ? `${recorded.quotaItem.count}/${run.pageActions.planner?.quota?.target || 0}`
        : undefined,
      quotaError: recorded.quotaItem?.error,
      message: 'Task note recorded for this run only.',
    });
  }
  async _toolPageTabAction(runId, run, name, toolCall) {
    if (this._needsFreshPageInspection(run) && name !== 'page_get_state')
      return this._pageActionInspectionRequiredResult();
    const result = await this._executePageTabAction(runId, name, toolCall);
    this._recordPlannerActionResult(run, name, result);
    return result;
  }
  async _toolPageUserInput(runId, run, name, toolCall) {
    const result = await this._executePageUserInput(runId, toolCall);
    act.recordActOutcomeResult(run?.pageActions, result.result);
    return result;
  }
  _toolPageManualIntervention(runId, run, name, toolCall) {
    return this._executePageManualIntervention(runId, toolCall);
  }
  _registerConfiguredTools(run) {
    if (
      run.config?.provider === 'hermes' ||
      !this.userToolExecutor ||
      !Array.isArray(run.config.tools)
    )
      return;
    for (const rawTool of run.config.tools) {
      const normalized = normalizeToolDefinition(rawTool);
      if (!normalized.valid || !normalized.value.endpointUrl) continue;
      const tool = normalized.value;
      this.registerTool(tool.name, async (args) => this.userToolExecutor(tool, args));
    }
  }
  _registerBuiltInTools() {
    this.toolImplementations.set('skills_list', async () => {
      const skills = await this.skillManager.getSkillsList();
      return {
        success: true,
        skills: skills.map((s) => ({ name: s.name, description: s.description })),
        hint: 'Use skill_view with a specific skill name to load its full instructions.',
      };
    });
    this.toolImplementations.set('skill_view', async (args) => this._loadSkillByName(args?.name));
  }
  _sanitizeMessages(messages) {
    const out = [];
    const ids = new Set();
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) if (tc.id) ids.add(tc.id);
        out.push(msg);
      } else if (msg.role === 'tool') {
        if (msg.tool_call_id && ids.has(msg.tool_call_id)) out.push(msg);
      } else out.push(msg);
    }
    return out;
  }
  _stripInternalContextMarkers(messages) {
    return messages.map((message) => {
      const clean = { ...message };
      delete clean._promptPaulContext;
      return clean;
    });
  }
  _normalizeToolArguments(args) {
    return args == null ? '' : typeof args === 'string' ? args : JSON.stringify(args);
  }
  _mergeToolArguments(existingArgs, incomingArgs) {
    const existing = this._normalizeToolArguments(existingArgs);
    const incoming = this._normalizeToolArguments(incomingArgs);
    if (!existing) return incoming;
    if (!incoming) return existing;
    if (incoming === existing) return existing;
    if (incoming.startsWith(existing)) {
      const appended = existing + incoming;
      if (this._tryParseJson(incoming).ok && !this._tryParseJson(appended).ok) return incoming;
      return appended;
    }
    return existing + incoming;
  }
  _parseToolArguments(rawArgs) {
    if (rawArgs == null || rawArgs === '') return {};
    const isObject = typeof rawArgs === 'object';
    const normalized = isObject ? JSON.stringify(rawArgs) : String(rawArgs).trim();
    if (textEncoder.encode(normalized).byteLength > MAX_TOOL_ARGUMENTS_BYTES)
      throw new Error('Tool arguments are too large.');
    if (isObject) return rawArgs;
    if (!normalized) return {};
    const parsed = this._tryParseJson(normalized);
    if (parsed.ok) return parsed.value;
    const recovered = this._recoverTrailingJson(normalized);
    if (recovered.ok) return recovered.value;
    throw Object.assign(
      new Error(
        `Invalid tool arguments format: ${parsed.error?.message || 'Could not parse JSON arguments.'}`
      ),
      { code: 'MALFORMED_TOOL_ARGUMENTS' }
    );
  }
  _recoverTrailingJson(value) {
    for (let i = value.length - 1; i >= 0; i--) {
      const char = value[i];
      if (char !== '{' && char !== '[') continue;
      if (['{', '}', '[', ']', '"'].some((token) => value.slice(0, i).includes(token))) continue;
      const parsed = this._tryParseJson(value.slice(i).trim());
      if (parsed.ok) return parsed;
    }
    return { ok: false };
  }
  _tryParseJson(value) {
    try {
      return { ok: true, value: JSON.parse(value) };
    } catch (error) {
      return { ok: false, error };
    }
  }
  _generateRunId() {
    return `run-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  }
  _isAnthropicEndpoint(endpoint) {
    return typeof endpoint === 'string' && endpoint.includes('anthropic.com');
  }
  async _loadSkillByName(name) {
    const availableSkills = async () =>
      (await this.skillManager.getSkillsList()).map((s) => s.name);
    if (!name)
      return {
        success: false,
        error: 'Missing required parameter "name".',
        availableSkills: await availableSkills(),
      };
    const skillData = await this.skillManager.getSkillContent(name);
    if (!skillData)
      return {
        success: false,
        error: `Skill '${name}' not found.`,
        availableSkills: await availableSkills(),
      };
    return {
      success: true,
      skill: skillData,
      metadata: { loaded: true, type: skillData.type, timestamp: new Date().toISOString() },
      reminder:
        'Skills are reference instructions, not callable tools. Proceed with your own tools and ' +
        'knowledge using this guidance.',
    };
  }
  _recordLoadedSkill(run, toolCall, result) {
    const name = toolCall.function?.name;
    if (!name) return;
    const addSkill = (skillName) => {
      if (skillName) (run.loadedSkills ||= new Set()).add(skillName);
    };
    if (name !== 'skill_view') {
      if (this.skillManager && this.skillManager.hasSkill(name)) {
        addSkill(name);
      }
      return;
    }
    const outer = result && typeof result === 'object' ? result : {};
    if (outer.success === false) return;
    const inner = outer.result;
    if (inner && typeof inner === 'object' && inner.success === false) return;
    let skillName = inner?.skill?.name || outer?.skill?.name;
    if (!skillName)
      try {
        skillName = this._parseToolArguments(toolCall.function.arguments)?.name;
      } catch (_) {
        skillName = undefined;
      }
    if (skillName) {
      addSkill(skillName);
    }
  }
  _buildActPageTools(run) {
    const locationKey = act.pageScrollLocationKey(run);
    if (run.pageActions?.scrollStalled && run.pageActions.scrollStallLocationKey !== locationKey)
      act.clearScrollStall(run);
    if (!run.pageActions?.enabled) return [];
    if (run.config?.evalTaskMode === 'mind2web') return act.getMind2WebPageTools();
    return [
      ...act
        .getPageActionTools({
          webMcpAvailable: run.pageActions?.snapshot?.webMcpAvailable === true,
        })
        .filter((tool) => !run.pageActions.scrollStalled || tool.function?.name !== 'page_scroll'),
      ...act.getPageUserInputTools(),
      ...act.getPageTaskMemoryTools(),
      ...act.getPageTabTools(),
    ];
  }
  _buildUserTools(run, reservedToolNames) {
    const rawTools = run.config?.tools;
    const evalTaskMode = run.config?.evalTaskMode;
    const cache = this._userToolCache?.get(run);
    if (
      cache &&
      cache.tools === rawTools &&
      cache.evalTaskMode === evalTaskMode &&
      sameNameSet(cache.reservedToolNames, reservedToolNames) &&
      (!Array.isArray(rawTools) || rawToolsUnchanged(rawTools, cache.rawSnapshots))
    )
      // Return fresh objects each turn so a caller mutating a tool cannot poison later turns.
      return cache.userTools.map(cloneToolValue);
    const normalizedUserTools = Array.isArray(rawTools)
      ? rawTools
          .map((tool) => normalizeToolDefinition(tool))
          .filter((entry) => entry.valid)
          .map((entry) => entry.value)
      : [];
    const userTools =
      evalTaskMode === 'mind2web'
        ? []
        : formatToolsForLlm(normalizedUserTools).filter((tool) => {
            const name = tool.function?.name;
            return (
              !policy.isPageActionName(name) &&
              !policy.isPageUserInputActionName(name) &&
              !policy.isPageManualInterventionActionName(name) &&
              !reservedToolNames.has(name)
            );
          });
    (this._userToolCache ||= new WeakMap()).set(run, {
      tools: rawTools,
      evalTaskMode,
      reservedToolNames,
      rawSnapshots: Array.isArray(rawTools) ? rawTools.map(snapshotRawTool) : null,
      userTools,
    });
    return userTools.map(cloneToolValue);
  }
  async _buildTools(run) {
    this.capabilities?.resetAvailabilityFlags(run);
    const reservedToolNames = new Set(RESERVED_MODEL_TOOLS);
    for (const name of this.capabilities?.reservedToolNames() || []) reservedToolNames.add(name);
    const userTools = this._buildUserTools(run, reservedToolNames);
    if (run.pageActions?.siteBlocked) return [];
    const pageTools = this._buildActPageTools(run);
    if (run.pageActions?.evalDryRunMutationIntercepted)
      return run.pageActions.evalDryRunFinalInspectionComplete ? [] : inspectionOnly(pageTools);
    if (run.pageActions?.finalVerificationRequested)
      return run.pageActions.finalVerificationCompleted ? [] : inspectionOnly(pageTools);
    if (run.pageActions?.enabled && this._needsFreshPageInspection(run))
      return inspectionOnly(pageTools);
    if (run.pageActions?.planner?.completedAt)
      return run.pageActions.finalVerificationCompleted ? [] : inspectionOnly(pageTools);
    if (run.pageActions?.enabled && !run.pageActions?.snapshot) return inspectionOnly(pageTools);
    if (run.config?.evalTaskMode === 'mind2web')
      return pageTools.filter((tool) => tool.function?.name !== 'page_get_state');
    const tools = [...userTools, ...pageTools];
    const standardTools =
      (await this.capabilities?.collectTools(run, this, { kind: 'standard' })) || [];
    tools.push(...standardTools);
    const ws = run.webSearch || {};
    const state = toolChoiceState(run);
    const eligibleSkills = this.skillManager.getEligibleSnapshot();
    if (eligibleSkills.length > 0 && !run.config.requestedSkill && !(run.loadedSkills?.size > 0))
      tools.push(...SKILL_LOADER_TOOLS);
    if (!ws.enabled) return tools;
    const searchPending = isWebSearchPending(ws);
    if (state.forcedUserTool && !state.forcedUserToolSatisfied)
      return tools.filter((tool) => tool.function?.name === state.forcedUserTool);
    if (searchPending) {
      const groundingTools =
        (await this.capabilities?.collectTools(run, this, { kind: 'grounding' })) || [];
      if (state.forcedUserTool) return groundingTools;
      return state.original === 'none'
        ? [...pageTools, ...groundingTools]
        : [...tools, ...groundingTools];
    }
    if (state.original === 'none') {
      this.capabilities?.resetAvailabilityFlags(run);
      return pageTools;
    }
    return tools;
  }
  _getEffectiveToolChoice(run) {
    const choice = this._getRequestedToolChoice(run);
    if (run?.providerToolChoiceUnsupported && choice !== 'auto' && choice !== 'none') return 'auto';
    return choice;
  }
  _getRequestedToolChoice(run) {
    const state = toolChoiceState(run);
    if (run.resilience?.wrapUp || run.pageActions?.siteBlocked) return 'none';
    if (run.pageActions?.evalDryRunMutationIntercepted)
      return run.pageActions.evalDryRunFinalInspectionComplete ? 'none' : 'page_get_state';
    if (run.pageActions?.finalVerificationRequested)
      return run.pageActions.finalVerificationCompleted ? 'none' : 'page_get_state';
    if (run.pageActions?.planner?.completedAt)
      return run.pageActions.finalVerificationCompleted ? 'none' : 'page_get_state';
    if (run.pageActions?.enabled && !run.pageActions?.snapshot)
      return run.config.provider === 'hermes' ? 'page_get_state' : 'auto';
    if (run.pageActions?.enabled && run.config?.evalTaskMode === 'mind2web') return 'required';
    if (state.forcedUserTool && !state.forcedUserToolSatisfied) return state.forcedUserTool;
    const searchPending = run.webSearch?.enabled && isWebSearchPending(run.webSearch);
    if (searchPending) return 'auto';
    if (run.pageActions?.enabled) return 'auto';
    return !run.webSearch?.enabled ? state.original : 'none';
  }
}
