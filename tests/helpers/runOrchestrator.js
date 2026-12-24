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
      return { name: skill.name, description: skill.description, instructions: skill.instructions || `Instructions for ${skill.name}`, type: 'built-in', metadata: {} };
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
  return { id, function: { name, arguments: JSON.stringify(args) } };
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
export async function flushEvents() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
export async function waitForEvent(events, type) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (events.some((event) => event.type === type)) return eventOf(events, type);
    await flushEvents();
  }
  throw new Error(`Timed out waiting for ${type}`);
}
export function createActOrchestrator(options = {}, skillOverrides = {}) {
  const events = [];
  const orch = new RunOrchestrator(createStubSkillManager(skillOverrides), options);
  orch._emitEvent = (_runId, event) => events.push(event);
  return { orch, events };
}
export async function startActRun(options = {}, runConfig = {}, fixture = {}) {
  const { snapshot = null, emit = 'collect', skillOverrides = {} } = fixture;
  const events = [];
  const orch = new RunOrchestrator(createStubSkillManager(skillOverrides), options);
  if (emit === 'collect') orch._emitEvent = (_runId, event) => events.push(event);
  if (emit === 'noop') orch._emitEvent = () => {};
  const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto', ...runConfig });
  const run = orch.activeRuns.get(runId);
  if (snapshot) run.pageActions.snapshot = snapshot;
  const call = (id, name, args = {}) => orch.executeTool(runId, makeToolCall(id, name, args));
  return { orch, events, runId, run, call };
}
