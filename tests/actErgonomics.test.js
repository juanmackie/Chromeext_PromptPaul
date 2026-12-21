/**
 * @fileoverview Focused Act tool ergonomics: seamless new-tab page_click
 * routing and conditional WebMCP tool advertisement.
 * @module actErgonomicsTests
 */
import { describe, expect, it } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { getPageActionTools, getPageTabTools } from '../src/act/ActTools.js';
import { normalizePageSnapshot } from '../src/utils/pageDom.js';

function createStubSkillManager() {
  return {
    resolveSkill: () => null,
    getEligibleSnapshot: () => [],
    getSkillsList: () => [],
    getSlashCommands: () => [],
    hasSkill: () => false,
    getSkillNames: () => [],
    getSkillContent: () => null,
  };
}

function makeCall(id, name, args) {
  return { id, function: { name, arguments: JSON.stringify(args) } };
}

function makeSnapshot(extra = {}) {
  return {
    snapshotId: 'page-snap-1',
    url: 'https://example.test/page',
    title: 'Example',
    header: 'Current page',
    content: '[0] <a label="New tab">',
    footer: 'End of page',
    elements: [
      {
        index: 0,
        tag: 'a',
        role: 'link',
        label: 'New tab link',
        text: 'New tab link',
        href: 'https://external.example/docs',
        target: '_blank',
      },
      {
        index: 1,
        tag: 'a',
        role: 'link',
        label: 'Plain link',
        text: 'Plain link',
        href: 'https://external.example/plain',
      },
      {
        index: 2,
        tag: 'a',
        role: 'link',
        label: 'Private link',
        text: 'Private link',
        href: 'http://127.0.0.1:8080/admin',
        target: '_blank',
      },
    ],
    ...extra,
  };
}

function linkUrlForIndex(index) {
  if (index === 0) return 'https://external.example/docs';
  if (index === 1) return 'https://external.example/plain';
  return 'http://127.0.0.1:8080/admin';
}

function startClickRun() {
  const actionCalls = [];
  const tabCalls = [];
  const orch = new RunOrchestrator(createStubSkillManager(), {
    pageActionDocumentProvider: async () => ({ url: 'https://example.test/page' }),
    pageActionExecutor: async (_tabId, actionName, args) => {
      actionCalls.push({ actionName, args });
      if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
      if (actionName === 'page_open_link') {
        return {
          success: true,
          linkUrl: linkUrlForIndex(args.index),
          snapshot: makeSnapshot(),
          actionReceipt: {
            disposition: 'delivered_verified',
            evidence: { kind: 'link_resolved' },
          },
        };
      }
      if (actionName === 'page_click') return { success: true };
      throw new Error(`Unexpected page action: ${actionName}`);
    },
    pageTabExecutor: async (_runId, actionName, args) => {
      tabCalls.push({ actionName, args });
      return { ready: true, targetTabId: 7, tab: { tabId: 7, url: args.url } };
    },
  });
  return { orch, actionCalls, tabCalls };
}

describe('Focused Act tool ergonomics', () => {
  it('routes page_click on a _blank link through the safe page_open_link path', async () => {
    const { orch, actionCalls, tabCalls } = startClickRun();
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('state', 'page_get_state', {}));

    const result = await orch.executeTool(
      runId,
      makeCall('blank-click', 'page_click', { snapshotId: 'page-snap-1', index: 0 })
    );

    expect(result.result.error).toBeUndefined();
    expect(actionCalls.map((call) => call.actionName)).toEqual([
      'page_get_state',
      'page_open_link',
    ]);
    expect(tabCalls).toEqual([
      {
        actionName: 'page_navigate_tab',
        args: { url: 'https://external.example/docs', tabId: 7 },
      },
    ]);
  });

  it('routes an explicit newTab click through page_open_link and keeps plain clicks direct', async () => {
    const { orch, actionCalls, tabCalls } = startClickRun();
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('state', 'page_get_state', {}));

    const direct = await orch.executeTool(
      runId,
      makeCall('plain-click', 'page_click', { snapshotId: 'page-snap-1', index: 1 })
    );
    expect(direct.result.error).toBeUndefined();
    expect(actionCalls.map((call) => call.actionName)).toEqual(['page_get_state', 'page_click']);
    expect(tabCalls).toHaveLength(0);

    await orch.executeTool(runId, makeCall('state-2', 'page_get_state', {}));
    actionCalls.length = 0;
    tabCalls.length = 0;
    const newTab = await orch.executeTool(
      runId,
      makeCall('new-tab-click', 'page_click', {
        snapshotId: 'page-snap-1',
        index: 1,
        newTab: true,
      })
    );
    expect(newTab.result.error).toBeUndefined();
    expect(actionCalls.map((call) => call.actionName)).toEqual(['page_open_link']);
    expect(tabCalls).toHaveLength(1);
  });

  it('blocks a page_click on a _blank private link before opening or clicking', async () => {
    const { orch, actionCalls, tabCalls } = startClickRun();
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    await orch.executeTool(runId, makeCall('state', 'page_get_state', {}));

    const result = await orch.executeTool(
      runId,
      makeCall('private-click', 'page_click', { snapshotId: 'page-snap-1', index: 2 })
    );

    expect(result.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(actionCalls.map((call) => call.actionName)).toEqual(['page_get_state']);
    expect(tabCalls).toHaveLength(0);
  });

  it('omits WebMCP tools unless webMcpAvailable is true and keeps page_open_link internal', async () => {
    expect(getPageActionTools().map((tool) => tool.function.name)).not.toContain(
      'page_webmcp_tools'
    );
    expect(getPageActionTools().map((tool) => tool.function.name)).not.toContain(
      'page_webmcp_call'
    );
    expect(getPageActionTools({ webMcpAvailable: true }).map((tool) => tool.function.name)).toEqual(
      expect.arrayContaining(['page_webmcp_tools', 'page_webmcp_call'])
    );
    expect(getPageTabTools().map((tool) => tool.function.name)).not.toContain('page_open_link');
    expect(normalizePageSnapshot({ webMcpAvailable: true }).webMcpAvailable).toBe(true);
    expect(normalizePageSnapshot({}).webMcpAvailable).toBe(false);

    const orch = new RunOrchestrator(createStubSkillManager());
    const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
    const run = orch.activeRuns.get(runId);
    run.pageActions.snapshot = normalizePageSnapshot(makeSnapshot());
    const without = (await orch._buildTools(run)).map((tool) => tool.function.name);
    expect(without).not.toContain('page_webmcp_tools');
    expect(without).not.toContain('page_webmcp_call');
    expect(without).not.toContain('page_open_link');
    expect(without).toContain('page_click');

    run.pageActions.snapshot = normalizePageSnapshot(makeSnapshot({ webMcpAvailable: true }));
    const withTools = (await orch._buildTools(run)).map((tool) => tool.function.name);
    expect(withTools).toEqual(expect.arrayContaining(['page_webmcp_tools', 'page_webmcp_call']));
  });
});
