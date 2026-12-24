import fs from 'node:fs';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { getPageActionCheckpoint as checkpointOf } from '../src/utils/pageActionCheckpoint.js';
const WMCALL = 'page_webmcp_call';
const GS = 'page_get_state';
const DU = 'delivered_unverified';
const WUNAVAIL = 'WEBMCP_TOOL_UNAVAILABLE';
const UNCERTAIN = 'uncertain_delivery';
const PRIV = 'PAGE_ACTION_PRIVATE_DESTINATION';
const WTOOLS = 'page_webmcp_tools';
const PSTATE = 'page_action_state';
const TODOS = 'https://example.test/todos';
const WTIME = 'WEBMCP_TIMEOUT';
const FIND = 'page_find_text';
const ORDER = 'get_order_status';
const INSPECT = 'PAGE_ACTION_INSPECTION_REQUIRED';
const MSGFAIL = 'PAGE_ACTION_MESSAGE_FAILED';
const CONFIRM = 'page_action_confirmation';
const DV = 'delivered_verified';
const DENIED = 'PAGE_ACTION_DENIED';
const TOOLLIST = 'webmcp_tool_list';
const TOOLRESULT = 'webmcp_tool_result';
const TOOLFAIL = 'webmcp_tool_failed';
const PRIVBLOCK = 'private_destination_blocked';
const BLOCKED = 'PAGE_ACTION_BLOCKED';
const LIMIT = 'PAGE_ACTION_LIMIT';
import {
  createStubSkillManager as skills,
  makePageSnapshot as snap,
  makeToolCall as callOf,
  pageActionReceipt as receipt,
} from './helpers/runOrchestrator.js';
import {
  WEBMCP_UNTRUSTED_RESULT_NOTICE,
  boundWebMcpToolText,
  classifyWebMcpTool,
  isWebMcpToolVisible,
  normalizeWebMcpTool,
  normalizeWebMcpToolList,
} from '../src/act/WebMcpTools.js';
import {
  PAGE_WEBMCP_CAPS as caps,
  normalizePageActionArgs as N,
} from '../src/utils/pageActionPolicy.js';
const source = fs.readFileSync(
  new URL('../content_script_page_actions.js', import.meta.url),
  'utf8'
);
const runtimeSource = source.slice(
  source.indexOf('  // --- WEBMCP PAGE TOOLS (OPTIONAL) ---'),
  source.indexOf('  async function executePageAction(')
);
const eq = (actual, expected) => expect(actual).toBe(expected);
const matchAll = (...pairs) => {
  for (let index = 0; index < pairs.length; index += 2) match(pairs[index], pairs[index + 1]);
};
const eqAll = (...pairs) => {
  for (let index = 0; index < pairs.length; index += 2) eq(pairs[index], pairs[index + 1]);
};
const match = (actual, expected) => expect(actual).toMatchObject(expected);
const deep = (actual, expected) => expect(actual).toEqual(expected);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const checkError = (result, code) => eq(result.result.error, code);
const nextConfirmation = async (events) => {
  await tick();
  return events.find((event) => event.type === CONFIRM);
};
const approved = (calls) => calls.filter((call) => call.args?.approve === true);
const toolStates = (events) =>
  events
    .filter((event) => event.type === PSTATE && event.action === WMCALL)
    .map((event) => event.state);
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
const makeSnapshot = () =>
  snap({
    url: TODOS,
    title: 'Todos',
    content: '[0] <button label="Add">',
    webMcpAvailable: true,
    elements: [{ index: 0, tag: 'button', label: 'Add', text: 'Add', sensitive: false }],
  });
async function startRun(executor, { journal = false, documentProvider = null } = {}) {
  const calls = [];
  const orch = new RunOrchestrator(skills(), {
    pageActionExecutor: async (tabId, actionName, args) => {
      calls.push({ actionName, args });
      return executor(actionName, args);
    },
    ...(documentProvider ? { pageActionDocumentProvider: documentProvider } : {}),
  });
  const events = [];
  orch._emitEvent = (runId, item) => {
    events.push(item);
    if (journal) RunOrchestrator.prototype._emitEvent.call(orch, runId, item);
  };
  const runId = await orch.startRun({ pageActions: true, sourceTabId: 7, tool_choice: 'auto' });
  const tool = (id, name, args = {}) => orch.executeTool(runId, callOf(id, name, args));
  return { orch, runId, calls, events, tool };
}
function webMcpToolsExecutor({
  annotations = {},
  snapshot = makeSnapshot,
  onApproved = () => ({ ok: true, text: 'done' }),
  onProbe,
} = {}) {
  return (actionName, args) => {
    if (actionName === GS) return { success: true, snapshot: snapshot() };
    if (args?.approve !== true)
      return {
        success: true,
        available: true,
        probe: true,
        name: args?.name,
        annotations: onProbe ? onProbe(args) : annotations,
      };
    return { success: true, available: true, ...onApproved(args) };
  };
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
    eq(modelContext.getTools.mock.calls.length, 1);
    modelContext.getTools.mockResolvedValue([{ name: 'add_todo' }, { name: 'remove_todo' }]);
    modelContext.emit('toolchange');
    const relisted = await runtime.listPageActionWebMcpTools();
    eq(modelContext.getTools.mock.calls.length, 2);
    deep(
      relisted.tools.map((tool) => tool.name),
      ['add_todo', 'remove_todo']
    );
    modelContext.getTools.mockResolvedValue([
      { name: 'add_todo', annotations: { consequentialHint: true } },
    ]);
    const probe = await runtime.callPageActionWebMcpTool({ name: 'add_todo' });
    match(probe, { probe: true, name: 'add_todo', annotations: { consequentialHint: true } });
    eq(modelContext.executeTool.mock.calls.length, 0);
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
    match(result, { ok: true, truncated: true, navigated: false });
    eq(result.text.length, caps.maxResultChars);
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
    await expect(pending).resolves.toMatchObject({ ok: false, error: WTIME });
    eq(aborted, true);
    vi.useRealTimers();
    const guarded = createRuntime(createModelContext([{ name: 'add_todo' }]));
    for (const args of [['nope'], { text: 'y'.repeat(caps.maxInputChars + 1) }])
      await expect(
        guarded.callPageActionWebMcpTool({ name: 'add_todo', arguments: args, approve: true })
      ).resolves.toMatchObject({ error: 'WEBMCP_ARGUMENTS_INVALID' });
    await expect(
      createRuntime(undefined).callPageActionWebMcpTool({ name: 'add_todo' })
    ).resolves.toMatchObject({ available: false, error: 'WEBMCP_UNAVAILABLE' });
    await expect(guarded.callPageActionWebMcpTool({ name: 'gone' })).resolves.toMatchObject({
      error: WUNAVAIL,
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
    eqAll(tool.name, 'add_todo', tool.description.length, caps.maxDescriptionChars);
    deep(tool.inputSchema, { type: 'object', properties: { text: { type: 'string' } } });
    deep(tool.annotations, {
      readOnlyHint: true,
      untrustedContentHint: false,
      consequentialHint: false,
      debugging: false,
    });
    deep(Object.keys(tool), ['name', 'description', 'inputSchema', 'annotations']);
    for (const key of ['execute', 'source']) expect(tool).not.toHaveProperty(key);
    const tools = normalizeWebMcpToolList([
      { name: 'ok_tool' },
      { name: 'ok_tool', description: 'duplicate' },
      { name: '' },
      { name: 'has space' },
      { name: 'big_schema', inputSchema: { blob: 'y'.repeat(caps.maxSchemaChars) } },
      { name: 'debug_probe', annotations: { debugging: true } },
      ...Array.from({ length: 50 }, (_unused, i) => ({ name: `tool_${i}` })),
    ]);
    deep(
      tools.slice(0, 3).map((entry) => entry.name),
      ['ok_tool', 'big_schema', 'debug_probe']
    );
    eqAll(tools.length, caps.maxTools, tools[1].inputSchema, null);
    eq(isWebMcpToolVisible(tools[2]), false);
    match(classifyWebMcpTool(tools[2]), { allowed: false, risk: 'prohibited' });
  });
  it('requires confirmation for every tool and forces high risk on a consequential hint', () => {
    const readOnly = classifyWebMcpTool({ name: 'search', annotations: { readOnlyHint: true } });
    match(readOnly, { allowed: true, readOnly: true, requiresConfirmation: true });
    match(readOnly, { untrusted: true, risk: 'read-only' });
    expect(readOnly.reason).toMatch(/untrusted/);
    match(classifyWebMcpTool({ name: 'add_todo' }), { allowed: true, readOnly: false });
    match(classifyWebMcpTool({ name: 'add_todo' }), { requiresConfirmation: true });
    const consequential = classifyWebMcpTool({
      name: 'book_flight',
      annotations: { consequentialHint: true },
    });
    eq(consequential.requiresConfirmation, true);
    expect(consequential.reason).toMatch(/hard-to-reverse change/);
    match(
      classifyWebMcpTool({
        name: 'pay',
        annotations: { readOnlyHint: true, consequentialHint: true },
      }),
      { requiresConfirmation: true, risk: 'high' }
    );
    deep(boundWebMcpToolText({ text: 'z'.repeat(caps.maxResultChars + 50) }), {
      text: 'z'.repeat(caps.maxResultChars),
      truncated: true,
    });
    expect(WEBMCP_UNTRUSTED_RESULT_NOTICE).toMatch(/untrusted page content/);
    eqAll(
      N(WMCALL, { name: '../evil' }).valid,
      false,
      N(WMCALL, {}).valid,
      false,
      N(WMCALL, { name: 'add_todo', arguments: ['nope'] }).valid,
      false
    );
  });
});
describe('Act WebMCP tools', () => {
  it('keeps Act on the DOM path when the page exposes no WebMCP API', async () => {
    const { calls, tool } = await startRun((name) =>
      name === GS
        ? { success: true, snapshot: makeSnapshot() }
        : { success: true, available: false, tools: [] }
    );
    await tool('s1', GS, {});
    const result = await tool('t1', WTOOLS, {});
    match(result.result, { available: false, tools: [] });
    expect(result.result.message).toMatch(/Continue with the DOM page actions/);
    calls.length = 0;
    await tool('f1', FIND, { query: 'Add', snapshotId: 'page-snap-1' });
    deep(
      calls.map((call) => call.actionName),
      [FIND]
    );
  });
  it('lists visible page tools and closes the listing path with a verified receipt', async () => {
    const { events, tool } = await startRun((name) =>
      name === GS
        ? { success: true, snapshot: makeSnapshot() }
        : {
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
          }
    );
    await tool('s1', GS, {});
    const result = await tool('t1', WTOOLS, {});
    match(result.result, { available: true, toolCount: 1 });
    match(result.result.actionReceipt, receipt(DV, { kind: TOOLLIST, matched: true }));
    deep(
      result.result.tools.map((item) => item.name),
      ['add_todo']
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: PSTATE,
        state: 'complete',
        action: WTOOLS,
        target: { label: 'page tools', risk: 'read-only' },
      })
    );
  });
  it('confirms a read-only-declared tool and returns an untrusted, unverified receipt', async () => {
    const { orch, runId, calls, events, tool } = await startRun(
      webMcpToolsExecutor({
        annotations: { readOnlyHint: true, untrustedContentHint: true },
        onApproved: () => ({ ok: true, text: 'order 42 shipped' }),
      })
    );
    await tool('s1', GS, {});
    orch.activeRuns.get(runId).pageActions.freshActionSnapshotAfterUnverified = true;
    const pending = tool('c1', WMCALL, { name: ORDER, arguments: { timeframe: 'today' } });
    const confirmation = await nextConfirmation(events);
    match(confirmation, { action: WMCALL, risk: 'high' });
    expect(confirmation.summary).toContain(ORDER);
    eq(approved(calls).length, 0);
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    const result = await pending;
    match(result.result, { ok: true, toolResult: 'order 42 shipped', untrusted: true });
    match(result.result.actionReceipt, receipt(DU, { kind: TOOLRESULT }));
    match(await checkpointOf(runId), { status: UNCERTAIN, actionName: WMCALL });
    match((await checkpointOf(runId)).receipt, { disposition: DU });
    eq(orch.activeRuns.get(runId).pageActions.freshActionSnapshotAfterUnverified, false);
  });
  it('revalidates the document after approval and blocks a redirect during confirmation', async () => {
    let currentUrl = TODOS;
    const { orch, runId, calls, events, tool } = await startRun(
      webMcpToolsExecutor({
        annotations: { readOnlyHint: true },
        snapshot: () => ({ ...makeSnapshot(), url: currentUrl }),
        onApproved: () => ({ ok: true, text: 'should not run' }),
      }),
      { documentProvider: async () => ({ url: currentUrl }) }
    );
    await tool('s1', GS, {});
    const pending = tool('c1', WMCALL, { name: 'read_tool' });
    const confirmation = await nextConfirmation(events);
    match(confirmation, { action: WMCALL });
    eq(approved(calls).length, 0);
    currentUrl = 'http://127.0.0.1:8080/admin';
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    checkError(await pending, PRIV);
    eqAll(approved(calls).length, 0, orch.activeRuns.get(runId).pageActions.siteBlocked, true);
  });
  it('keeps an unverified delivery when a private destination stops the approved tool call', async () => {
    const { orch, runId, calls, events, tool } = await startRun(
      webMcpToolsExecutor({
        onApproved: () => {
          const error = new Error('private destination');
          error.code = PRIV;
          throw error;
        },
      })
    );
    await tool('s1', GS, {});
    const pending = tool('c1', WMCALL, { name: 'write_tool' });
    const confirmation = await nextConfirmation(events);
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    checkError(await pending, PRIV);
    const run = orch.activeRuns.get(runId);
    match(run.pageActions.lastActionReceipt, receipt(DU, { kind: PRIVBLOCK }));
    match(run.pageActions.recoveryCheckpoint, { actionName: WMCALL, toolCallId: 'c1' });
    const saved = await checkpointOf(runId);
    match(saved, { status: UNCERTAIN, actionName: WMCALL, toolCallId: 'c1' });
    match(saved.receipt, { disposition: DU });
    checkError(await tool('retry', WMCALL, { name: 'write_tool' }), INSPECT);
    eq(approved(calls).length, 1);
    checkError(await tool('inspect', GS, {}), PRIV);
  });
  it('forces an explicit card for a consequential tool and dispatches nothing on denial', async () => {
    const { orch, runId, calls, events, tool } = await startRun(
      webMcpToolsExecutor({
        annotations: { consequentialHint: true },
        onApproved: () => ({ ok: true, text: 'booked' }),
      })
    );
    await tool('s1', GS, {});
    const pending = tool('c1', WMCALL, { name: 'book_flight', arguments: { flightId: 'AB12' } });
    const confirmation = await nextConfirmation(events);
    match(confirmation, { action: WMCALL, risk: 'high' });
    expect(confirmation.summary).toContain('book_flight');
    eq(approved(calls).length, 0);
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, false);
    await expect(pending).resolves.toMatchObject({ result: { error: DENIED } });
    deep(toolStates(events), ['running', 'complete']);
    eq(approved(calls).length, 0);
  });
  it.each(['blocked', 'budget'])(
    'ends the activity indicator on %s without executing',
    async (reason) => {
      const { orch, runId, calls, events, tool } = await startRun(
        webMcpToolsExecutor({ annotations: { debugging: reason === 'blocked' } })
      );
      await tool('initial', GS, {});
      orch.activeRuns.get(runId).pageActions.budgets.mutation = 999;
      const pending = tool('no-dispatch', WMCALL, { name: 'test_tool' });
      if (reason === 'budget') {
        const confirmation = await nextConfirmation(events);
        orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
      }
      checkError(await pending, reason === 'blocked' ? BLOCKED : LIMIT);
      eq(approved(calls).length, 0);
      deep(toolStates(events), ['running', 'complete']);
    }
  );
  it.each(['WEBMCP_TOOL_FAILED', WTIME])(
    'distinguishes a missing tool from an ambiguous %s',
    async (failure) => {
      const { orch, runId, events, calls, tool } = await startRun((actionName, args) => {
        if (actionName === GS) return { success: true, snapshot: makeSnapshot() };
        if (args.name === 'gone_tool')
          return {
            success: true,
            available: true,
            error: WUNAVAIL,
            message: 'The page no longer exposes that tool.',
          };
        if (args.approve !== true)
          return { success: true, available: true, probe: true, name: args.name, annotations: {} };
        return { success: true, available: true, ok: false, error: failure };
      });
      await tool('s1', GS, {});
      const missing = await tool('c1', WMCALL, { name: 'gone_tool' });
      match(missing.result, { error: WUNAVAIL });
      eq(missing.result.actionReceipt.disposition, 'not_delivered');
      const completions = () =>
        events.filter((event) => event.action === WMCALL && event.state === 'complete');
      expect(completions()).toEqual([
        expect.objectContaining({
          receipt: missing.result.actionReceipt,
          target: { label: 'gone_tool', risk: 'high' },
        }),
      ]);
      const pendingFailed = tool('c2', WMCALL, { name: 'read_tool' });
      const confirmation = await nextConfirmation(events);
      orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
      const failed = await pendingFailed;
      match(await checkpointOf(runId), { status: UNCERTAIN, actionName: WMCALL, toolCallId: 'c2' });
      match((await checkpointOf(runId)).receipt, { disposition: DU });
      match(failed.result, { ok: false, error: failure });
      eq(completions().length, 2);
      match(completions()[1], { receipt: failed.result.actionReceipt });
      match(completions()[1], { target: { label: 'read_tool', risk: 'high' } });
      match(failed.result.actionReceipt, receipt(DU, { kind: TOOLFAIL }));
      checkError(await tool('retry', WMCALL, { name: 'read_tool' }), INSPECT);
      eq(approved(calls).length, 1);
      await tool('inspect', GS, {});
      checkError(await tool('next', WMCALL, { name: 'gone_tool' }), WUNAVAIL);
    }
  );
  it.each([
    [{ preDispatch: true }, 'not_delivered'],
    [{ code: MSGFAIL, notDelivered: true }, 'not_delivered'],
    [{ code: MSGFAIL }, DU],
    [{ preDispatch: false }, DU],
  ])('records bridge failure %j as %s', async (failure, disposition) => {
    const { orch, runId, events, tool } = await startRun(
      webMcpToolsExecutor({
        onApproved: () => {
          throw Object.assign(new Error('bridge closed'), failure);
        },
      })
    );
    await tool('state', GS, {});
    const pending = tool('bridge', WMCALL, { name: 'write_tool' });
    const confirmation = await nextConfirmation(events);
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    const { result } = await pending;
    eq(result.actionReceipt.disposition, disposition);
    deep(toolStates(events), ['running', 'error']);
    const saved = await checkpointOf(runId);
    if (disposition === 'not_delivered')
      expect(saved?.status ?? 'cleared').toMatch(/^(paused|cleared)$/);
    else {
      matchAll(saved, { status: UNCERTAIN }, saved.receipt, { disposition: DU });
    }
  });
  it('never puts tool arguments into events, the journal, or the confirmation', async () => {
    const secret = 'sender-42-confidential';
    const { orch, runId, events, tool } = await startRun(
      webMcpToolsExecutor({
        annotations: { readOnlyHint: true },
        onApproved: () => ({ ok: true, text: 'sent' }),
      }),
      { journal: true }
    );
    await tool('s1', GS, {});
    const pending = tool('c1', WMCALL, { name: 'send_message', arguments: { body: secret } });
    const confirmation = await nextConfirmation(events);
    expect(confirmation.summary).toContain('send_message');
    orch.resolvePageActionDecision(runId, confirmation.confirmationId, true);
    await pending;
    expect(JSON.stringify(confirmation)).not.toContain(secret);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(JSON.stringify(orch.activeRuns.get(runId).eventJournal || [])).not.toContain(secret);
  });
});
