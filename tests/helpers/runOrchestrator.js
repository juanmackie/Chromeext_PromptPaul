import RunOrchestrator from '../../src/orchestrator/RunOrchestrator.js';
export function createStubSkillManager(overrides = {}) {
  const skills = overrides.eligibleSkills || [];
  return {
    resolveSkill(name) {
      if (overrides.resolveSkill) return overrides.resolveSkill(name);
      return null;
    },
    getEligibleSnapshot() {
      return skills;
    },
    getSkillsList() {
      return skills;
    },
    getSlashCommands() {
      return [];
    },
    hasSkill(name) {
      return skills.some((skill) => skill.name === name);
    },
    getSkillNames() {
      return skills.map((skill) => skill.name);
    },
    getSkillContent(name) {
      const skill = skills.find((entry) => entry.name === name);
      if (!skill) return null;
      return {
        name: skill.name,
        description: skill.description,
        instructions: skill.instructions || `Instructions for ${skill.name}`,
        type: 'built-in',
        metadata: {},
      };
    },
  };
}
export function makePageSnapshot(overrides = {}) {
  return {
    snapshotId: 'page-snap-1',
    url: 'https://example.test/form',
    title: 'Example form',
    header: 'Current page',
    content: '[0] <input label="Search">\\n[1] <button label="Open details">',
    footer: 'End of page',
    elements: [
      { index: 0, tag: 'input', label: 'Search', type: 'text', sensitive: false },
      { index: 1, tag: 'button', label: 'Open details', text: 'Open details', sensitive: false },
    ],
    ...overrides,
  };
}
export function makeToolCall(id, name, args = {}) {
  return {
    id,
    function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  };
}
export function pageStateOrSuccess(actionName, snapshot = makePageSnapshot()) {
  return actionName === 'page_get_state' ? { success: true, snapshot } : { success: true };
}
export function eventOf(events, type) {
  return events.find((event) => event.type === type);
}
export function hasEvent(events, type) {
  return events.some((event) => event.type === type);
}
async function flushEvents() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
export async function waitForEvent(events, type) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (events.some((event) => event.type === type)) return eventOf(events, type);
    await flushEvents();
  }
  throw new Error(`Timed out waiting for ${type}`);
}
export function createTestOrchestrator(options = {}, skillOverrides = {}) {
  const orch = new RunOrchestrator(createStubSkillManager(skillOverrides), {
    pageActionExecutor: makePageActionExecutor(),
    ...options,
  });
  orch._emitEvent = () => {};
  return orch;
}
export function actRunConfig(instruction, overrides = {}) {
  return {
    profileId: 'default',
    provider: 'api',
    messages: [{ role: 'user', content: instruction }],
    ...overrides,
  };
}
export function makePageActionExecutor({
  snapshot = makePageSnapshot,
  onCall,
  stateOnly = false,
  respond,
} = {}) {
  return async (tabId, actionName, args = {}) => {
    if (onCall) onCall(tabId, actionName, args);
    const value = typeof snapshot === 'function' ? snapshot() : snapshot;
    if (actionName === 'clearPageActionSession') return { success: true };
    if (respond) return respond({ tabId, actionName, args, snapshot: value });
    if (stateOnly && actionName !== 'page_get_state') return { success: true };
    return { success: true, snapshot: value };
  };
}
export function pageElement(index, tag, label, overrides = {}) {
  return { index, tag, label, sensitive: false, ...overrides };
}
export function pageActionReceipt(disposition, evidence, overrides = {}) {
  return { disposition, evidence, ...overrides };
}
export function pageActionFailure(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}
export function pageTarget(index = 1, overrides = {}) {
  return { snapshotId: 'page-snap-1', index, ...overrides };
}
export function makeProcedure() {
  return {
    version: 1,
    origin: 'https://example.com',
    createdAt: '2026-01-01T00:00:00.000Z',
    steps: [
      {
        index: 0,
        tool: 'page_click',
        role: 'button',
        label: 'Apply filter',
        valueSlot: null,
        expect: null,
        riskClass: 'low',
      },
      {
        index: 1,
        tool: 'page_input',
        role: 'textbox',
        label: 'Search',
        valueSlot: { key: 'query', label: 'Search query', sensitive: false },
        expect: null,
        riskClass: 'medium',
      },
    ],
  };
}
export function makeChatRun(overrides = {}) {
  return {
    id: 'run-1',
    sourceTabId: 7,
    config: { provider: 'api', modelName: 'gpt-4o' },
    pageActions: { enabled: false },
    abortController: new AbortController(),
    ...overrides,
  };
}
export async function startMissionRun(
  options = {},
  instruction = 'Fill the public form',
  fixture = {}
) {
  return startActRun(options, actRunConfig(instruction), fixture);
}
export function makeActPlanner(subGoals, overrides = {}) {
  return { active: true, completedAt: null, currentSubGoalIndex: 0, subGoals, ...overrides };
}
export function makePausedCheckpoint(overrides = {}) {
  return {
    status: 'paused',
    sourceTabId: 7,
    targetTabId: 7,
    profileId: 'default',
    provider: 'api',
    instruction: 'Fill the public form',
    ...overrides,
  };
}
export async function startCheckpointRun(orch, checkpoint, overrides = {}) {
  return orch.startRun({
    pageActions: true,
    sourceTabId: 7,
    tool_choice: 'auto',
    ...actRunConfig(checkpoint.instruction),
    actCheckpoint: checkpoint,
    ...overrides,
  });
}
export async function startActRun(options = {}, runConfig = {}, fixture = {}) {
  const { snapshot = null, emit = 'collect', skillOverrides = {} } = fixture;
  const events = [];
  const orch = new RunOrchestrator(createStubSkillManager(skillOverrides), {
    pageActionExecutor: makePageActionExecutor(),
    ...options,
  });
  if (emit === 'collect') orch._emitEvent = (_runId, event) => events.push(event);
  if (emit === 'noop') orch._emitEvent = () => {};
  const runId = await orch.startRun({
    pageActions: true,
    sourceTabId: 7,
    tool_choice: 'auto',
    ...runConfig,
  });
  const run = orch.activeRuns.get(runId);
  if (snapshot) run.pageActions.snapshot = snapshot;
  const call = (id, name, args = {}) => orch.executeTool(runId, makeToolCall(id, name, args));
  return { orch, events, runId, run, call };
}
