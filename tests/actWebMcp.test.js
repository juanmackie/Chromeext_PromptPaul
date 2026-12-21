/**
 * @fileoverview Optional WebMCP page tools: runtime discovery and execution,
 * bounded normalization, unconditional confirmation gating, and receipts that
 * stay unverified. Tool arguments never reach events or the journal.
 * @module actWebMcpTests
 */
import fs from 'node:fs';
import { getPageActionCheckpoint } from '../src/utils/pageActionCheckpoint.js';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  WEBMCP_UNTRUSTED_RESULT_NOTICE,
  boundWebMcpToolText,
  classifyWebMcpTool,
  isWebMcpToolVisible,
  normalizeWebMcpTool,
  normalizeWebMcpToolList,
} from '../src/act/WebMcpTools.js';
import { PAGE_WEBMCP_CAPS, normalizePageActionArgs } from '../src/utils/pageActionPolicy.js';

// --- page runtime -----------------------------------------------------------
// Exercise the shipped content-script functions without loading unrelated code.
const runtimeSource = fs
  .readFileSync(new URL('../content_script_page_actions.js', import.meta.url), 'utf8')
  .slice(
    fs
      .readFileSync(new URL('../content_script_page_actions.js', import.meta.url), 'utf8')
      .indexOf('  // --- WEBMCP PAGE TOOLS (OPTIONAL) ---'),
    fs
      .readFileSync(new URL('../content_script_page_actions.js', import.meta.url), 'utf8')
      .indexOf('  async function executePageAction(')
  );

function createModelContext(tools = [], overrides = {}) {
  const listeners = new Map();
  return {
    getTools: vi.fn(async () => tools),
    executeTool: vi.fn(async () => 'done'),
    addEventListener: vi.fn((type, listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    }),
    emit(type) {
      for (const listener of listeners.get(type) || []) listener({ type });
    },
    ...overrides,
  };
}

function createRuntime(modelContext) {
  const context = vm.createContext({
    document: modelContext === undefined ? {} : { modelContext },
    setTimeout,
    clearTimeout,
    AbortController,
    capPageActionText(value, maxLength = 320) {
      // Mirror the shipped helper without the NUL-strip regex lint exception.
      return String(value || '')
        .split(String.fromCharCode(0))
        .join('')
        .replace(/\s+/gu, ' ')
        .trim()
        .slice(0, maxLength);
    },
  });
  vm.runInContext(
    `${runtimeSource}\nthis.__webmcp = { listPageActionWebMcpTools, callPageActionWebMcpTool };`,
    context
  );
  return context.__webmcp;
}

// --- orchestrator harness ---------------------------------------------------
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

function makeSnapshot() {
  return {
    snapshotId: 'page-snap-1',
    url: 'https://example.test/todos',
    title: 'Todos',
    header: 'Current page',
    content: '[0] <button label="Add">',
    footer: 'End of page',
    webMcpAvailable: true,
    elements: [{ index: 0, tag: 'button', label: 'Add', text: 'Add', sensitive: false }],
  };
}

function makeCall(id, name, args) {
  return { id, function: { name, arguments: JSON.stringify(args) } };
}

async function startRun(executor, { journal = false, documentProvider = null } = {}) {
  const calls = [];
  const orch = new RunOrchestrator(createStubSkillManager(), {
    pageActionExecutor: async (tabId, actionName, args) => {
      calls.push({ actionName, args });
      return executor(actionName, args);
    },
    ...(documentProvider ? { pageActionDocumentProvider: documentProvider } : {}),
  });
  const events = [];
  const emit = (runId, event) => {
    events.push(event);
    // Let the real emitter record the journal entry when asked, so a test can
    // assert what would persist rather than only what was emitted.
    if (journal) RunOrchestrator.prototype._emitEvent.call(orch, runId, event);
  };
  orch._emitEvent = emit;
  const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
  return { orch, runId, calls, events };
}

function confirmationOf(events) {
  return events.find((event) => event.type === 'page_action_confirmation');
}

afterEach(() => {
  vi.useRealTimers();
});

describe('WebMCP page runtime', () => {
  it('probes live annotations and re-reads the tool set after a toolchange', async () => {
    const modelContext = createModelContext([{ name: 'add_todo' }]);
    const runtime = createRuntime(modelContext);
    await runtime.listPageActionWebMcpTools();
    await runtime.listPageActionWebMcpTools();
    // The listing is cached until the page announces a change.
    expect(modelContext.getTools).toHaveBeenCalledTimes(1);

    modelContext.getTools.mockResolvedValue([{ name: 'add_todo' }, { name: 'remove_todo' }]);
    modelContext.emit('toolchange');
    const relisted = await runtime.listPageActionWebMcpTools();
    expect(modelContext.getTools).toHaveBeenCalledTimes(2);
    expect(relisted.tools.map((tool) => tool.name)).toEqual(['add_todo', 'remove_todo']);

    // The page upgrades the tool after it was listed; the probe must see it.
    modelContext.getTools.mockResolvedValue([
      { name: 'add_todo', annotations: { consequentialHint: true } },
    ]);
    const probe = await runtime.callPageActionWebMcpTool({ name: 'add_todo' });
    expect(probe).toMatchObject({
      probe: true,
      name: 'add_todo',
      annotations: { consequentialHint: true },
    });
    expect(modelContext.executeTool).not.toHaveBeenCalled();
  });

  it('bounds a result, aborts a timeout, and rejects malformed or oversized arguments', async () => {
    const bounded = createRuntime(
      createModelContext([{ name: 'read_tool' }], {
        executeTool: vi.fn(async () => 'r'.repeat(5_000)),
      })
    );
    const result = await bounded.callPageActionWebMcpTool({
      name: 'read_tool',
      arguments: { text: 'Buy milk' },
      approve: true,
    });
    expect(result).toMatchObject({ ok: true, truncated: true, navigated: false });
    expect(result.text).toHaveLength(PAGE_WEBMCP_CAPS.maxResultChars);

    vi.useFakeTimers();
    let aborted = false;
    const slow = createRuntime(
      createModelContext([{ name: 'slow_tool' }], {
        executeTool: vi.fn(
          (_tool, _input, { signal }) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                aborted = true;
                reject(new Error('aborted'));
              });
            })
        ),
      })
    );
    const pending = slow.callPageActionWebMcpTool({ name: 'slow_tool', approve: true });
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(pending).resolves.toMatchObject({ ok: false, error: 'WEBMCP_TIMEOUT' });
    expect(aborted).toBe(true);
    vi.useRealTimers();

    const guarded = createRuntime(createModelContext([{ name: 'add_todo' }]));
    await expect(
      guarded.callPageActionWebMcpTool({ name: 'add_todo', arguments: ['nope'], approve: true })
    ).resolves.toMatchObject({ error: 'WEBMCP_ARGUMENTS_INVALID' });
    await expect(
      guarded.callPageActionWebMcpTool({
        name: 'add_todo',
        arguments: { text: 'y'.repeat(PAGE_WEBMCP_CAPS.maxInputChars + 1) },
        approve: true,
      })
    ).resolves.toMatchObject({ error: 'WEBMCP_ARGUMENTS_INVALID' });
    // Unavailable page API and a missing tool are reported, never thrown.
    await expect(
      createRuntime(undefined).callPageActionWebMcpTool({ name: 'add_todo' })
    ).resolves.toMatchObject({ available: false, error: 'WEBMCP_UNAVAILABLE' });
    await expect(guarded.callPageActionWebMcpTool({ name: 'gone' })).resolves.toMatchObject({
      error: 'WEBMCP_TOOL_UNAVAILABLE',
    });
  });
});

describe('WebMCP tool normalization', () => {
  it('keeps a bounded record, hides debugging tools, and caps the listed count', () => {
    const tool = normalizeWebMcpTool({
      name: 'add_todo',
      description: `  Add a todo item ${'x'.repeat(400)}  `,
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      annotations: { readOnlyHint: true, extra: 'ignored' },
      execute: () => 'never forwarded',
      source: { some: 'window' },
    });
    expect(tool).toEqual({
      name: 'add_todo',
      description: expect.any(String),
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      annotations: {
        readOnlyHint: true,
        untrustedContentHint: false,
        consequentialHint: false,
        debugging: false,
      },
    });
    expect(tool.description.length).toBe(PAGE_WEBMCP_CAPS.maxDescriptionChars);
    // Page objects are never forwarded: only plain, bounded metadata crosses over.
    expect(tool).not.toHaveProperty('execute');
    expect(tool).not.toHaveProperty('source');

    const tools = normalizeWebMcpToolList([
      { name: 'ok_tool' },
      { name: 'ok_tool', description: 'duplicate' },
      { name: '' },
      { name: 'has space' },
      { name: 'big_schema', inputSchema: { blob: 'y'.repeat(PAGE_WEBMCP_CAPS.maxSchemaChars) } },
      { name: 'debug_probe', annotations: { debugging: true } },
      ...Array.from({ length: 50 }, (_unused, index) => ({ name: `tool_${index}` })),
    ]);
    // Unusable names and duplicates are dropped, and the list stays capped.
    expect(tools.slice(0, 3).map((entry) => entry.name)).toEqual([
      'ok_tool',
      'big_schema',
      'debug_probe',
    ]);
    expect(tools).toHaveLength(PAGE_WEBMCP_CAPS.maxTools);
    // An oversized schema is dropped rather than truncated into a lie.
    expect(tools[1].inputSchema).toBeNull();
    // A developer debugging tool stays visible in the list but is never callable.
    expect(isWebMcpToolVisible(tools[2])).toBe(false);
    expect(classifyWebMcpTool(tools[2])).toMatchObject({ allowed: false, risk: 'prohibited' });
  });

  it('requires confirmation for every tool and forces high risk on a consequential hint', () => {
    const readOnly = classifyWebMcpTool({ name: 'search', annotations: { readOnlyHint: true } });
    expect(readOnly).toMatchObject({
      allowed: true,
      readOnly: true,
      requiresConfirmation: true,
      untrusted: true,
      risk: 'read-only',
    });
    expect(readOnly.reason).toMatch(/untrusted/);

    const plain = classifyWebMcpTool({ name: 'add_todo' });
    expect(plain).toMatchObject({ allowed: true, readOnly: false, requiresConfirmation: true });

    const consequential = classifyWebMcpTool({
      name: 'book_flight',
      annotations: { consequentialHint: true },
    });
    expect(consequential.requiresConfirmation).toBe(true);
    expect(consequential.reason).toMatch(/hard-to-reverse change/);
    // A page-declared read-only hint cannot downgrade a consequential tool.
    expect(
      classifyWebMcpTool({
        name: 'pay',
        annotations: { readOnlyHint: true, consequentialHint: true },
      })
    ).toMatchObject({ requiresConfirmation: true, risk: 'high' });

    expect(boundWebMcpToolText({ text: 'z'.repeat(PAGE_WEBMCP_CAPS.maxResultChars + 50) })).toEqual(
      {
        text: 'z'.repeat(PAGE_WEBMCP_CAPS.maxResultChars),
        truncated: true,
      }
    );
    expect(WEBMCP_UNTRUSTED_RESULT_NOTICE).toMatch(/untrusted page content/);
    // Only a listed tool name with bounded JSON arguments is accepted.
    expect(normalizePageActionArgs('page_webmcp_call', { name: '../evil' }).valid).toBe(false);
    expect(normalizePageActionArgs('page_webmcp_call', {}).valid).toBe(false);
    expect(
      normalizePageActionArgs('page_webmcp_call', { name: 'add_todo', arguments: ['nope'] }).valid
    ).toBe(false);
  });
});

describe('Act WebMCP tools', () => {
  it('keeps Act on the DOM path when the page exposes no WebMCP API', async () => {
    const { orch, runId, calls } = await startRun((actionName) => {
      if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
      return { success: true, available: false, tools: [] };
    });
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));
    const result = await orch.executeTool(runId, makeCall('tools-1', 'page_webmcp_tools', {}));
    expect(result.result).toMatchObject({ available: false, tools: [] });
    expect(result.result.message).toMatch(/Continue with the DOM page actions/);

    calls.length = 0;
    await orch.executeTool(
      runId,
      makeCall('find-1', 'page_find_text', { query: 'Add', snapshotId: 'page-snap-1' })
    );
    expect(calls.map((call) => call.actionName)).toEqual(['page_find_text']);
  });

  it('lists visible page tools and closes the listing path with a verified receipt', async () => {
    const { orch, runId, events } = await startRun((actionName) => {
      if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
      return {
        success: true,
        available: true,
        tools: [
          {
            name: 'add_todo',
            description: 'Add one todo',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: true },
          },
          { name: 'debug_probe', annotations: { debugging: true } },
        ],
      };
    });
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));
    const result = await orch.executeTool(runId, makeCall('tools-1', 'page_webmcp_tools', {}));

    expect(result.result).toMatchObject({
      available: true,
      toolCount: 1,
      actionReceipt: {
        disposition: 'delivered_verified',
        evidence: { kind: 'webmcp_tool_list', matched: true },
      },
    });
    // A developer debugging tool is listed by the page but hidden from Act.
    expect(result.result.tools.map((tool) => tool.name)).toEqual(['add_todo']);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'page_action_state',
        state: 'complete',
        action: 'page_webmcp_tools',
        target: { label: 'page tools', risk: 'read-only' },
      })
    );
  });

  it('confirms a read-only-declared tool and returns an untrusted, unverified receipt', async () => {
    const { orch, runId, calls, events } = await startRun((actionName, args) => {
      if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
      if (args.approve !== true)
        return {
          success: true,
          available: true,
          probe: true,
          name: args.name,
          annotations: { readOnlyHint: true, untrustedContentHint: true },
        };
      return { success: true, available: true, ok: true, text: 'order 42 shipped' };
    });
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));
    orch.activeRuns.get(runId).pageActions.freshActionSnapshotAfterUnverified = true;

    const pending = orch.executeTool(
      runId,
      makeCall('call-1', 'page_webmcp_call', {
        name: 'get_order_status',
        arguments: { timeframe: 'today' },
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmation = confirmationOf(events);
    expect(confirmation).toMatchObject({ action: 'page_webmcp_call', risk: 'high' });
    expect(confirmation.summary).toContain('get_order_status');
    // A page-declared read-only hint never dispatches without the human card.
    expect(calls.filter((call) => call.args?.approve === true)).toHaveLength(0);

    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    const result = await pending;
    expect(result.result).toMatchObject({
      ok: true,
      toolResult: 'order 42 shipped',
      untrusted: true,
    });
    // A tool result is its own report, so the mutation stays unverified.
    expect(result.result.actionReceipt).toMatchObject({
      disposition: 'delivered_unverified',
      evidence: { kind: 'webmcp_tool_result' },
    });
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      status: 'uncertain_delivery',
      actionName: 'page_webmcp_call',
      receipt: { disposition: 'delivered_unverified' },
    });
    // A prior fresh-snapshot exemption must not survive an unverified tool call.
    expect(orch.activeRuns.get(runId).pageActions.freshActionSnapshotAfterUnverified).toBe(false);
  });

  it('revalidates the document after approval and blocks a redirect during confirmation', async () => {
    let currentUrl = 'https://example.test/todos';
    const { orch, runId, calls, events } = await startRun(
      (actionName, args) => {
        if (actionName === 'page_get_state') {
          return { success: true, snapshot: { ...makeSnapshot(), url: currentUrl } };
        }
        if (args?.approve !== true) {
          return {
            success: true,
            available: true,
            probe: true,
            name: args.name,
            annotations: { readOnlyHint: true },
          };
        }
        return { success: true, available: true, ok: true, text: 'should not run' };
      },
      { documentProvider: async () => ({ url: currentUrl }) }
    );
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));

    const pending = orch.executeTool(
      runId,
      makeCall('call-1', 'page_webmcp_call', { name: 'read_tool' })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmation = confirmationOf(events);
    expect(confirmation).toMatchObject({ action: 'page_webmcp_call' });
    expect(calls.filter((call) => call.args?.approve === true)).toHaveLength(0);

    currentUrl = 'http://127.0.0.1:8080/admin';
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    const result = await pending;
    expect(result.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
    expect(calls.filter((call) => call.args?.approve === true)).toHaveLength(0);
    expect(orch.activeRuns.get(runId).pageActions.siteBlocked).toBe(true);
  });

  it('keeps an unverified delivery when a private destination stops the approved tool call', async () => {
    const { orch, runId, calls, events } = await startRun((actionName, args) => {
      if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
      if (args.approve !== true)
        return { success: true, available: true, probe: true, name: args.name, annotations: {} };
      const error = new Error('private destination');
      error.code = 'PAGE_ACTION_PRIVATE_DESTINATION';
      throw error;
    });
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));

    const pending = orch.executeTool(
      runId,
      makeCall('call-1', 'page_webmcp_call', { name: 'write_tool' })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    orch.resolvePageActionDecision(runId, confirmationOf(events).confirmationId, true);
    const { result } = await pending;
    expect(result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');

    // The tool may have run before the block, so the receipt stays uncertain
    // and the saved mission keeps the action identity for an explicit resume.
    const run = orch.activeRuns.get(runId);
    expect(run.pageActions.lastActionReceipt).toMatchObject({
      disposition: 'delivered_unverified',
      evidence: { kind: 'private_destination_blocked' },
    });
    expect(run.pageActions.recoveryCheckpoint).toMatchObject({
      actionName: 'page_webmcp_call',
      toolCallId: 'call-1',
    });
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      status: 'uncertain_delivery',
      actionName: 'page_webmcp_call',
      toolCallId: 'call-1',
      receipt: { disposition: 'delivered_unverified' },
    });

    const retry = await orch.executeTool(
      runId,
      makeCall('retry', 'page_webmcp_call', { name: 'write_tool' })
    );
    expect(retry.result.error).toBe('PAGE_ACTION_INSPECTION_REQUIRED');
    expect(calls.filter((call) => call.args?.approve === true)).toHaveLength(1);
    const inspect = await orch.executeTool(runId, makeCall('inspect', 'page_get_state', {}));
    expect(inspect.result.error).toBe('PAGE_ACTION_PRIVATE_DESTINATION');
  });

  it('forces an explicit card for a consequential tool and dispatches nothing on denial', async () => {
    const { orch, runId, calls, events } = await startRun((actionName, args) => {
      if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
      if (args.approve !== true)
        return {
          success: true,
          available: true,
          probe: true,
          name: args.name,
          annotations: { consequentialHint: true },
        };
      return { success: true, available: true, ok: true, text: 'booked' };
    });
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));

    const pending = orch.executeTool(
      runId,
      makeCall('call-1', 'page_webmcp_call', {
        name: 'book_flight',
        arguments: { flightId: 'AB12' },
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmation = confirmationOf(events);
    expect(confirmation).toMatchObject({ action: 'page_webmcp_call', risk: 'high' });
    expect(confirmation.summary).toContain('book_flight');
    expect(calls.filter((call) => call.args?.approve === true)).toHaveLength(0);

    orch.resolvePageActionDecision(runId, confirmation.confirmationId, false);
    await expect(pending).resolves.toMatchObject({ result: { error: 'PAGE_ACTION_DENIED' } });
    expect(
      events
        .filter((e) => e.type === 'page_action_state' && e.action === 'page_webmcp_call')
        .map((e) => e.state)
    ).toEqual(['running', 'complete']);
    expect(calls.filter((call) => call.args?.approve === true)).toHaveLength(0);
  });

  it.each(['blocked', 'budget'])(
    'ends the activity indicator on %s without executing',
    async (reason) => {
      const { orch, runId, calls, events } = await startRun((name) =>
        name === 'page_get_state'
          ? { success: true, snapshot: makeSnapshot() }
          : {
              success: true,
              available: true,
              probe: true,
              annotations: { debugging: reason === 'blocked' },
            }
      );
      await orch.executeTool(runId, makeCall('initial', 'page_get_state', {}));
      orch.activeRuns.get(runId).pageActions.budgets.mutation = 999;
      const pending = orch.executeTool(
        runId,
        makeCall('no-dispatch', 'page_webmcp_call', { name: 'test_tool' })
      );
      if (reason === 'budget') {
        await new Promise((resolve) => setTimeout(resolve, 0));
        orch.resolvePageActionDecision(runId, confirmationOf(events).confirmationId, true);
      }
      const response = await pending;
      expect(response.result.error).toBe(
        reason === 'blocked' ? 'PAGE_ACTION_BLOCKED' : 'PAGE_ACTION_LIMIT'
      );
      expect(calls.some((c) => c.args?.approve === true)).toBe(false);
      expect(
        events
          .filter((e) => e.type === 'page_action_state' && e.action === 'page_webmcp_call')
          .map((e) => e.state)
      ).toEqual(['running', 'complete']);
    }
  );

  it.each(['WEBMCP_TOOL_FAILED', 'WEBMCP_TIMEOUT'])(
    'distinguishes a missing tool from an ambiguous %s',
    async (failure) => {
      const { orch, runId, events, calls } = await startRun((actionName, args) => {
        if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
        if (args.name === 'gone_tool')
          return {
            success: true,
            available: true,
            error: 'WEBMCP_TOOL_UNAVAILABLE',
            message: 'The page no longer exposes that tool.',
          };
        if (args.approve !== true)
          return { success: true, available: true, probe: true, name: args.name, annotations: {} };
        return { success: true, available: true, ok: false, error: failure };
      });
      await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));

      const missing = await orch.executeTool(
        runId,
        makeCall('call-1', 'page_webmcp_call', { name: 'gone_tool' })
      );
      expect(missing.result).toMatchObject({ error: 'WEBMCP_TOOL_UNAVAILABLE' });
      expect(missing.result.actionReceipt.disposition).toBe('not_delivered');
      const completions = () =>
        events.filter((event) => event.action === 'page_webmcp_call' && event.state === 'complete');
      expect(completions()).toEqual([
        expect.objectContaining({
          receipt: missing.result.actionReceipt,
          target: { label: 'gone_tool', risk: 'high' },
        }),
      ]);

      const pendingFailed = orch.executeTool(
        runId,
        makeCall('call-2', 'page_webmcp_call', { name: 'read_tool' })
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      orch.resolvePageActionDecision(runId, confirmationOf(events).confirmationId, true);
      const failed = await pendingFailed;
      expect(await getPageActionCheckpoint(runId)).toMatchObject({
        status: 'uncertain_delivery',
        actionName: 'page_webmcp_call',
        toolCallId: 'call-2',
        receipt: { disposition: 'delivered_unverified' },
      });
      expect(failed.result).toMatchObject({ ok: false, error: failure });
      expect(completions()).toHaveLength(2);
      expect(completions()[1]).toMatchObject({
        receipt: failed.result.actionReceipt,
        target: { label: 'read_tool', risk: 'high' },
      });
      expect(failed.result.actionReceipt).toMatchObject({
        disposition: 'delivered_unverified',
        evidence: { kind: 'webmcp_tool_failed' },
      });

      const retry = await orch.executeTool(
        runId,
        makeCall('retry', 'page_webmcp_call', { name: 'read_tool' })
      );
      expect(retry.result.error).toBe('PAGE_ACTION_INSPECTION_REQUIRED');
      expect(calls.filter((c) => c.args?.approve === true)).toHaveLength(1);
      await orch.executeTool(runId, makeCall('inspect', 'page_get_state', {}));
      const next = await orch.executeTool(
        runId,
        makeCall('next', 'page_webmcp_call', { name: 'gone_tool' })
      );
      expect(next.result.error).toBe('WEBMCP_TOOL_UNAVAILABLE');
    }
  );

  it.each([
    [{ preDispatch: true }, 'not_delivered'],
    [{ code: 'PAGE_ACTION_MESSAGE_FAILED', notDelivered: true }, 'not_delivered'],
    [{ code: 'PAGE_ACTION_MESSAGE_FAILED' }, 'delivered_unverified'],
    [{ preDispatch: false }, 'delivered_unverified'],
  ])('records bridge failure %j as %s', async (failure, disposition) => {
    const { orch, runId, events } = await startRun((action, args) => {
      if (action === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
      if (!args.approve) return { success: true, available: true, probe: true, annotations: {} };
      throw Object.assign(new Error('bridge closed'), failure);
    });
    await orch.executeTool(runId, makeCall('state', 'page_get_state', {}));
    const pending = orch.executeTool(
      runId,
      makeCall('bridge', 'page_webmcp_call', { name: 'write_tool' })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    orch.resolvePageActionDecision(runId, confirmationOf(events).confirmationId, true);
    const { result } = await pending;
    expect(result.actionReceipt.disposition).toBe(disposition);
    // A bridge failure ends the activity indicator in its error state, not as
    // a completed tool call with a receipt.
    expect(
      events
        .filter(
          (event) => event.type === 'page_action_state' && event.action === 'page_webmcp_call'
        )
        .map((event) => event.state)
    ).toEqual(['running', 'error']);
    const saved = await getPageActionCheckpoint(runId);
    if (disposition === 'not_delivered')
      expect(saved?.status ?? 'cleared').toMatch(/^(paused|cleared)$/);
    else
      expect(saved).toMatchObject({
        status: 'uncertain_delivery',
        receipt: { disposition: 'delivered_unverified' },
      });
  });

  it('never puts tool arguments into events, the journal, or the confirmation', async () => {
    const secret = 'sender-42-confidential';
    const { orch, runId, events } = await startRun(
      (actionName, args) => {
        if (actionName === 'page_get_state') return { success: true, snapshot: makeSnapshot() };
        if (args.approve !== true)
          return {
            success: true,
            available: true,
            probe: true,
            name: args.name,
            annotations: { readOnlyHint: true },
          };
        return { success: true, available: true, ok: true, text: 'sent' };
      },
      { journal: true }
    );
    await orch.executeTool(runId, makeCall('state-1', 'page_get_state', {}));

    const pending = orch.executeTool(
      runId,
      makeCall('call-1', 'page_webmcp_call', {
        name: 'send_message',
        arguments: { body: secret },
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const confirmation = confirmationOf(events);
    expect(confirmation.summary).toContain('send_message');
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    await pending;

    // The card, the emitted events, and the persisted journal carry the tool
    // name only; the argument payload stays between the model and the page.
    expect(JSON.stringify(confirmation)).not.toContain(secret);
    expect(JSON.stringify(events)).not.toContain(secret);
    const run = orch.activeRuns.get(runId);
    expect(JSON.stringify(run.eventJournal || [])).not.toContain(secret);
  });
});
