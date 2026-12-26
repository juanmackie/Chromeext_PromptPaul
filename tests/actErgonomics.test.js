import { describe, expect, it } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  createStubSkillManager,
  makeToolCall as makeCall,
  pageActionReceipt,
  pageElement,
} from './helpers/runOrchestrator.js';
import { getPageActionTools, getPageTabTools } from '../src/act/ActTools.js';
import { normalizePageSnapshot } from '../src/utils/pageDom.js';
import { normalizePageActionArgs } from '../src/utils/pageActionPolicy.js';
import { same } from './helpers/assertions.js';
const LINK_URLS = [
  'https://external.example/docs',
  'https://external.example/plain',
  'http://127.0.0.1:8080/admin',
];
const matches = (actual, expected) => expect(actual).toMatchObject(expected);
const names = (tools) => tools.map((tool) => tool.function.name);
const link = (index, label, target) => ({
  index,
  tag: 'a',
  role: 'link',
  label,
  text: label,
  href: LINK_URLS[index],
  ...(target ? { target } : {}),
});
function makeSnapshot(extra = {}) {
  return {
    snapshotId: 'page-snap-1',
    url: 'https://example.test/page',
    title: 'Example',
    header: 'Current page',
    content: '[0] <a label="New tab">',
    footer: 'End of page',
    elements: [
      link(0, 'New tab link', '_blank'),
      link(1, 'Plain link'),
      link(2, 'Private link', '_blank'),
    ],
    ...extra,
  };
}
async function startClick() {
  const actionCalls = [];
  const tabCalls = [];
  const orch = new RunOrchestrator(createStubSkillManager(), {
    pageActionDocumentProvider: async () => ({ url: 'https://example.test/page' }),
    pageActionExecutor: async (_tabId, actionName, args) => {
      actionCalls.push({ actionName, args });
      if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
      if (actionName === 'page_click') return { success: true };
      if (actionName !== 'page_open_link') {
        throw new Error(`Unexpected page action: ${actionName}`);
      }
      return {
        success: true,
        linkUrl: LINK_URLS[args.index],
        snapshot: makeSnapshot(),
        actionReceipt: pageActionReceipt('delivered_verified', { kind: 'link_resolved' }),
      };
    },
    pageTabExecutor: async (_runId, actionName, args) => {
      tabCalls.push({ actionName, args });
      return { ready: true, targetTabId: 7, tab: { tabId: 7, url: args.url } };
    },
  });
  const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
  await orch.executeTool(runId, makeCall('state', 'page_get_state', {}));
  return { orch, runId, actionCalls, tabCalls };
}
it('routes page_click on a _blank link through the safe page_open_link path', async () => {
  const { orch, runId, actionCalls, tabCalls } = await startClick();
  const result = await orch.executeTool(
    runId,
    makeCall('blank-click', 'page_click', { snapshotId: 'page-snap-1', index: 0 })
  );
  expect([result.result.error, actionCalls.map((call) => call.actionName), tabCalls]).toEqual([
    undefined,
    ['page_get_state', 'page_open_link'],
    [{ actionName: 'page_navigate_tab', args: { url: LINK_URLS[0], tabId: 7 } }],
  ]);
});
it('routes an explicit newTab click through page_open_link and keeps plain clicks direct', async () => {
  const { orch, runId, actionCalls, tabCalls } = await startClick();
  const direct = await orch.executeTool(
    runId,
    makeCall('plain-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
  );
  expect([direct.result.error, actionCalls.map((call) => call.actionName), tabCalls]).toEqual([
    undefined,
    ['page_get_state', 'page_click'],
    [],
  ]);
  await orch.executeTool(runId, makeCall('state-2', 'page_get_state', {}));
  actionCalls.length = 0;
  tabCalls.length = 0;
  const newTab = await orch.executeTool(
    runId,
    makeCall('new-tab-click', 'page_click', { snapshotId: 'page-snap-1', index: 1, newTab: true })
  );
  expect([
    newTab.result.error,
    actionCalls.map((call) => call.actionName),
    tabCalls.length,
  ]).toEqual([undefined, ['page_open_link'], 1]);
});
it('blocks a page_click on a _blank private link before opening or clicking', async () => {
  const { orch, runId, actionCalls, tabCalls } = await startClick();
  const result = await orch.executeTool(
    runId,
    makeCall('private-click', 'page_click', { snapshotId: 'page-snap-1', index: 2 })
  );
  expect([result.result.error, actionCalls.map((call) => call.actionName), tabCalls]).toEqual([
    'PAGE_ACTION_PRIVATE_DESTINATION',
    ['page_get_state'],
    [],
  ]);
});
it('advertises page_mark with a bounded label, clear mode, and conditional target requirements', () => {
  const mark = getPageActionTools().find((tool) => tool.function.name === 'page_mark');
  expect(mark).toBeTruthy();
  const { properties, anyOf } = mark.function.parameters;
  expect(properties.snapshotId).toMatchObject({ type: 'string' });
  expect(properties.index).toMatchObject({ type: 'integer', minimum: 0 });
  expect(properties.label).toMatchObject({ type: 'string', maxLength: 80 });
  expect(properties.clear).toMatchObject({ type: 'boolean' });
  expect(properties.title).toMatchObject({ type: 'string', maxLength: 80 });
  expect(anyOf).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ required: ['clear'] }),
      expect.objectContaining({ required: ['snapshotId', 'index'] }),
    ])
  );
});
it('routes page_mark through the read-only executor and rejects sensitive targets', async () => {
  const calls = [];
  const snapshot = makeSnapshot();
  const orch = new RunOrchestrator(createStubSkillManager(), {
    pageActionExecutor: async (_tabId, actionName, args) => {
      calls.push({ actionName, args });
      if (actionName === 'page_get_state') return { success: true, snapshot };
      return {
        success: true,
        actionReceipt: pageActionReceipt('delivered_verified', { kind: 'element_marked' }),
      };
    },
  });
  orch._emitEvent = () => {};
  const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
  await orch.executeTool(runId, makeCall('state', 'page_get_state', {}));
  const marked = await orch.executeTool(
    runId,
    makeCall('mark', 'page_mark', { snapshotId: 'page-snap-1', index: 1, label: 'Open this link' })
  );
  expect(marked.result.error).toBeUndefined();
  expect(calls.at(-1)).toMatchObject({
    actionName: 'page_mark',
    args: { snapshotId: 'page-snap-1', index: 1, label: 'Open this link' },
  });
  const cleared = await orch.executeTool(runId, makeCall('clear', 'page_mark', { clear: true }));
  expect(cleared.result.error).toBeUndefined();
  expect(calls.at(-1)).toEqual({ actionName: 'page_mark', args: { clear: true } });
  const callsBeforeSensitive = calls.length;
  orch.activeRuns.get(runId).pageActions.snapshot.elements[1].sensitive = true;
  const blocked = await orch.executeTool(
    runId,
    makeCall('sensitive-mark', 'page_mark', { snapshotId: 'page-snap-1', index: 1 })
  );
  expect([blocked.result.error, calls.length]).toEqual([
    'PAGE_ACTION_BLOCKED',
    callsBeforeSensitive,
  ]);
});

describe('Act prompt guidance for page_mark', () => {
  it('lists page_mark and tells the agent to use it when asked where to click', () => {
    const orch = new RunOrchestrator(createStubSkillManager());
    const prompt = orch._buildSystemPrompt({ config: {}, pageActions: { enabled: true } }, []);
    expect(prompt).toContain('page_mark');
    expect(prompt).toContain('Use page_mark when the user asks where');
  });
});

it('omits WebMCP tools unless webMcpAvailable is true and keeps page_open_link internal', async () => {
  const defaultNames = names(getPageActionTools());
  expect(defaultNames).not.toContain('page_webmcp_tools');
  expect(defaultNames).not.toContain('page_webmcp_call');
  expect(names(getPageActionTools({ webMcpAvailable: true }))).toEqual(
    expect.arrayContaining(['page_webmcp_tools', 'page_webmcp_call'])
  );
  expect([
    names(getPageTabTools()).includes('page_open_link'),
    normalizePageSnapshot({ webMcpAvailable: true }).webMcpAvailable,
    normalizePageSnapshot({}).webMcpAvailable,
  ]).toEqual([false, true, false]);
  const orch = new RunOrchestrator(createStubSkillManager());
  const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
  const run = orch.activeRuns.get(runId);
  run.pageActions.snapshot = normalizePageSnapshot(makeSnapshot());
  const without = names(await orch._buildTools(run));
  expect([
    without.includes('page_webmcp_tools'),
    without.includes('page_webmcp_call'),
    without.includes('page_open_link'),
    without.includes('page_click'),
  ]).toEqual([false, false, false, true]);
  run.pageActions.snapshot = normalizePageSnapshot(makeSnapshot({ webMcpAvailable: true }));
  const withTools = names(await orch._buildTools(run));
  expect(withTools).toEqual(expect.arrayContaining(['page_webmcp_tools', 'page_webmcp_call']));
});
it('routes page_input on select and scalar controls to the matching internal action', async () => {
  const calls = [];
  const elements = [
    { index: 0, tag: 'select', label: 'Country', value: 'United States', sensitive: false },
    { index: 1, tag: 'input', type: 'range', label: 'Volume', value: '50', sensitive: false },
    { index: 2, tag: 'input', type: 'text', label: 'Query', value: '', sensitive: false },
    pageElement(3, 'input', 'One-time code', { type: 'number', value: '', sensitive: true }),
  ];
  const snapshot = () => ({ ...makeSnapshot(), elements });
  const receipt = (kind) => pageActionReceipt('delivered_verified', { kind, matched: true });
  const kinds = { page_select: 'selected_option_match', page_set_value: 'scalar_value_match' };
  const orch = new RunOrchestrator(createStubSkillManager(), {
    pageActionPolicyProvider: async () => true,
    pageActionExecutor: async (_tabId, actionName, args) => {
      calls.push({ actionName, args });
      if (actionName === 'page_get_state') return { success: true, snapshot: snapshot() };
      return {
        success: true,
        snapshot: snapshot(),
        actionReceipt: receipt(kinds[actionName] || 'input_value_match'),
      };
    },
  });
  orch._emitEvent = () => {};
  const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
  await orch.executeTool(runId, makeCall('state', 'page_get_state', {}));
  const snapshotId = 'page-snap-1';
  const scenarios = [
    ['select-via-input', { index: 0, text: 'Japan' }, 'page_select', { index: 0, option: 'Japan' }],
    ['range-via-input', { index: 1, text: '75' }, 'page_set_value', { index: 1, value: '75' }],
    ['text-input', { index: 2, text: 'ada' }, 'page_input', { index: 2, text: 'ada' }],
  ];
  for (const [id, extra, expectedAction, expectedArgs] of scenarios) {
    const result = await orch.executeTool(
      runId,
      makeCall(id, 'page_input', { snapshotId, ...extra })
    );
    matches(result.result.actionReceipt, receipt(kinds[expectedAction] || 'input_value_match'));
    matches(calls.at(-1), { actionName: expectedAction, args: { snapshotId, ...expectedArgs } });
  }
  const callsBeforeBlocked = calls.length;
  const blocked = await orch.executeTool(
    runId,
    makeCall('sensitive-via-input', 'page_input', { snapshotId, index: 3, text: '123456' })
  );
  same([blocked.result.error, calls.length], ['PAGE_ACTION_BLOCKED', callsBeforeBlocked]);
  matches(normalizePageActionArgs('page_input', { snapshotId, index: 0, value: 'Japan' }), {
    valid: true,
    value: { text: 'Japan' },
  });
});
