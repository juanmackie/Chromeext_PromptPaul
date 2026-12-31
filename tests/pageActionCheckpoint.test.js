import { afterEach, describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  createStubSkillManager as skills,
  makeToolCall as callOf,
  pageActionFailure,
} from './helpers/runOrchestrator.js';
import {
  clearPageActionCheckpoint,
  GENERIC_ACT_CONTINUATION_INSTRUCTION as GENERIC,
  getPageActionCheckpoint,
  listPageActionCheckpoints,
  PAGE_ACTION_CHECKPOINT_INDEX_KEY as INDEX_KEY,
  PAGE_ACTION_CHECKPOINT_RECORD_KEY_PREFIX as RECORD_PREFIX,
  PAGE_ACTION_CHECKPOINT_STORAGE_KEY as KEY,
  PAGE_ACTION_CHECKPOINT_TTL_MS as TTL,
  REDACTED_TASK_DETAIL as REDACTED,
  resetPageActionCheckpointsForTests as reset,
  savePageActionCheckpoint,
} from '../src/utils/pageActionCheckpoint.js';
import { eq, match } from './helpers/assertions.js';
const save = savePageActionCheckpoint;
const ck = getPageActionCheckpoint;
const list = listPageActionCheckpoints;
const clear = clearPageActionCheckpoint;
const eqAll = (...pairs) => {
  for (let index = 0; index < pairs.length; index += 2) eq(pairs[index], pairs[index + 1]);
};
const g = (description, status, extra = {}) => ({ description, status, ...extra });
const plan = (subGoals, extra = {}) => ({ active: true, ...extra, subGoals });
const entry = (key, status, evidenceVersion = 1, extra = {}) => ({
  key,
  status,
  evidenceVersion,
  ...extra,
});
const paused = (runId, extra = {}) => ({ runId, status: 'paused', ...extra });
const saveP = (runId, extra = {}) => save(paused(runId, extra));
const recordKey = (runId) => `${RECORD_PREFIX}${runId}`;
afterEach(() => {
  reset();
  delete globalThis.chrome;
  vi.unstubAllGlobals();
});
function freezeNow(start) {
  let now = start;
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  return { set: (value) => (now = value), restore: () => spy.mockRestore() };
}
function installStorage(storageData = {}, { listeners } = {}) {
  const local = {
    get: vi.fn((keys, callback) => {
      const requested = Array.isArray(keys) ? keys : [keys];
      const result = {};
      for (const key of requested) {
        if (Object.hasOwn(storageData, key)) result[key] = structuredClone(storageData[key]);
      }
      callback(result);
    }),
    set: vi.fn((value, callback) => {
      Object.assign(storageData, structuredClone(value));
      callback();
    }),
    remove: vi.fn((keys, callback) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete storageData[key];
      callback();
    }),
  };
  const storage = listeners
    ? {
        local,
        onChanged: {
          addListener: (fn) => listeners.add(fn),
          removeListener: (fn) => listeners.delete(fn),
        },
      }
    : { local };
  globalThis.chrome = { runtime: {}, storage };
  return local;
}
function makeOrch(executor, emit = vi.fn()) {
  const orch = new RunOrchestrator(skills(), {
    pageActionPolicyProvider: async () => true,
    pageActionExecutor: executor,
  });
  orch._emitEvent = emit;
  return orch;
}
const mission = (orch, options = {}) =>
  orch.startRun({
    pageActions: true,
    sourceTabId: 7,
    profileId: 'default',
    provider: 'api',
    ...options,
  });
async function resume(checkpoint) {
  const orch = new RunOrchestrator(skills());
  orch._emitEvent = vi.fn();
  const id = await orch.startRun({
    pageActions: true,
    sourceTabId: 7,
    messages: [{ role: 'user', content: checkpoint.instruction }],
    actCheckpoint: checkpoint,
  });
  return { orch, id, run: orch.getRun(id) };
}
async function calls(orch, runId, list) {
  for (const [id, name, args] of list) await orch.executeTool(runId, callOf(id, name, args));
}
describe('pageActionCheckpoint', () => {
  it('reads fresh storage inside every write so a concurrent update is never overwritten', async () => {
    const storageData = {};
    const local = installStorage(storageData);
    reset();
    await save({ runId: 'run-cache', status: 'in_flight' });
    await save({ runId: 'run-cache', status: 'uncertain_delivery' });
    await clear('run-cache');
    eqAll(local.get.mock.calls.length, 3, local.set.mock.calls.length, 3);
    expect(storageData[KEY]).toBeUndefined();
    expect(storageData[INDEX_KEY].runs).toEqual([]);
    expect(storageData[recordKey('run-cache')]).toBeUndefined();
  });
  it('preserves an unnotified cross-context write during local save and clear', async () => {
    const storageData = {};
    const local = installStorage(storageData);
    reset();
    expect(await list()).toEqual([]);
    const savedAt = Date.now();
    storageData[KEY] = [{ runId: 'other-context', status: 'in_flight', savedAt }];
    await saveP('local-run', { savedAt });
    eq(
      (await list())
        .map((record) => record.runId)
        .sort()
        .join(','),
      'local-run,other-context'
    );
    expect(storageData[KEY]).toBeUndefined();
    storageData[KEY] = [{ runId: 'other-context-2', status: 'in_flight', savedAt }];
    await clear('local-run');
    eq(
      (await list())
        .map((record) => record.runId)
        .sort()
        .join(','),
      'other-context,other-context-2'
    );
    eq(local.get.mock.calls.length, 4);
  });
  it('serializes checkpoint writes through Web Locks across extension contexts', async () => {
    let tail = Promise.resolve();
    const lockCalls = [];
    vi.stubGlobal('navigator', {
      locks: {
        request(name, callback) {
          lockCalls.push(name);
          const pending = tail.then(() => callback());
          tail = pending.catch(() => {});
          return pending;
        },
      },
    });
    installStorage({});
    reset();
    await Promise.all([saveP('run-one'), saveP('run-two'), clear('run-one')]);
    eq(lockCalls.length, 3);
    expect(lockCalls.every((name) => name === 'prompt-paul-act-checkpoints-v1')).toBe(true);
    expect(
      (await list())
        .map((record) => record.runId)
        .sort()
        .join(',')
    ).toBe('run-two');
  });
  it('invalidates the mission cache when another extension context writes checkpoints', async () => {
    const storageData = {};
    const listeners = new Set();
    const local = installStorage(storageData, { listeners });
    reset();
    expect(await list()).toEqual([]);
    storageData[KEY] = [{ runId: 'background-run', status: 'in_flight' }];
    for (const listener of listeners) listener({ [KEY]: { newValue: storageData[KEY] } }, 'local');
    match(await list(), [{ runId: 'background-run' }]);
    eq(local.get.mock.calls.length, 2);
  });
  it('preserves twelve short checklist descriptions and restores one active step', async () => {
    await saveP('twelve', {
      instruction: 'Continue the public checklist',
      planner: plan(
        Array.from({ length: 12 }, (_, i) =>
          g(`S${i}`, i < 8 ? 'completed' : i === 8 ? 'in_progress' : 'pending')
        ),
        { currentSubGoalIndex: 8 }
      ),
    });
    const checkpoint = await ck('twelve');
    eq(checkpoint.planner.subGoals.length, 12);
    const { run } = await resume(checkpoint);
    const cached = run.pageActions.planner;
    eqAll(cached.subGoals.length, 12, cached.subGoals[0].description, 'S0');
    eq(cached.currentSubGoalIndex, 8);
    eq(cached.subGoals.filter((goal) => goal.status === 'in_progress').length, 1);
  });
  it('round-trips bounded quota metadata without labels and restores it on resume', async () => {
    await saveP('quota-run', {
      instruction: 'Review three articles',
      planner: plan([g('Read articles', 'in_progress')], {
        quota: {
          target: 3,
          done: [
            entry('key-1', 'done', 2, { label: 'First article title' }),
            entry('key-2', 'skipped', 2, { label: 'Second article title' }),
          ],
        },
      }),
    });
    const checkpoint = await ck('quota-run');
    expect(checkpoint.planner.quota).toEqual({
      target: 3,
      done: [
        { key: 'key-1', status: 'done', evidenceVersion: 2 },
        { key: 'key-2', status: 'skipped', evidenceVersion: 2 },
      ],
    });
    expect(JSON.stringify(checkpoint)).not.toMatch(/article title/i);
    const { run } = await resume(checkpoint);
    match(run.pageActions.planner, {
      quota: {
        target: 3,
        done: [
          { key: 'key-1', status: 'done' },
          { key: 'key-2', status: 'skipped' },
        ],
      },
    });
    match(run.pageActions.planner, { evidenceVersion: 2, lastUpdateEvidenceVersion: 2 });
  });
  it('caps oversized quota metadata from storage', async () => {
    await saveP('quota-big', {
      planner: plan([g('Work', 'in_progress')], {
        quota: {
          target: 999,
          done: Array.from({ length: 60 }, (_, i) =>
            entry(`k${i}`, 'done', 1, { label: `Item ${i}` })
          ),
        },
      }),
    });
    const checkpoint = await ck('quota-big');
    eqAll(checkpoint.planner.quota.target, 50, checkpoint.planner.quota.done.length, 50);
    expect(JSON.stringify(checkpoint)).not.toMatch(/Item \d/);
  });
  it('caps done and skipped quota entries separately without losing done progress', async () => {
    const entries = [
      ...Array.from({ length: 12 }, (_, i) => entry(`skip-${i}`, 'skipped')),
      ...Array.from({ length: 50 }, (_, i) => entry(`done-${i}`, 'done')),
    ];
    await saveP('quota-mixed-cap', {
      instruction: 'Review fifty items',
      planner: plan([g('Work', 'in_progress')], { quota: { target: 50, done: entries } }),
    });
    const checkpoint = await ck('quota-mixed-cap');
    eq(checkpoint.planner.quota.done.filter((item) => item.status === 'done').length, 50);
    eq(checkpoint.planner.quota.done.filter((item) => item.status === 'skipped').length, 12);
    const { run } = await resume(checkpoint);
    const restored = run.pageActions.planner.quota.done;
    eqAll(
      restored.filter((item) => item.status === 'done').length,
      50,
      restored.filter((item) => item.status === 'skipped').length,
      12
    );
  });
  it('stores bounded execution metadata without note text or secrets', async () => {
    await save({
      runId: 'run-1',
      sourceTabId: 7,
      targetTabId: 8,
      profileId: 'default',
      provider: 'api',
      instruction: 'Complete the public form',
      actionName: 'page_click',
      toolCallId: 'tool-1',
      actionHash: 'hash-1',
      snapshotId: 'snapshot-1',
      status: 'in_flight',
      budgets: { observation: 2, navigation: 1, mutation: 3 },
      planner: plan(
        [
          g('Complete the public form', 'blocked', {
            blockReason: 'The safe control was not available.',
            outcome: 'The password was entered',
            attemptCount: 1,
            completionEvidence: {
              subGoalIndex: 0,
              disposition: 'delivered_verified',
              actionName: 'page_click',
              evidenceKind: 'button_state',
              receiptId: 1,
            },
          }),
        ],
        { currentSubGoalIndex: 0, replanCount: 1, notesCount: 2 }
      ),
    });
    const checkpoint = await ck('run-1');
    match(checkpoint, { runId: 'run-1', sourceTabId: 7, targetTabId: 8 });
    match(checkpoint, { actionName: 'page_click', status: 'in_flight' });
    expect(checkpoint.planner.subGoals[0]).not.toHaveProperty('outcome');
    match(checkpoint.planner.subGoals[0], { status: 'blocked' });
    match(checkpoint.planner.subGoals[0], { blockReason: 'The safe control was not available.' });
    match(checkpoint.planner.subGoals[0].completionEvidence, { subGoalIndex: 0 });
    match(checkpoint.planner.subGoals[0].completionEvidence, { evidenceKind: 'button_state' });
    expect(JSON.stringify(checkpoint)).not.toMatch(/password was entered/i);
  });
  it('keeps an uncertain mutation checkpoint and restores it only through explicit resume', async () => {
    const orch = makeOrch(async (_t, actionName) => {
      if (actionName === 'page_get_state')
        return {
          success: true,
          snapshot: {
            snapshotId: 'snapshot-1',
            url: 'https://example.test/form',
            title: 'Form',
            elements: [{ index: 0, tag: 'input', label: 'Search' }],
          },
        };
      throw pageActionFailure('PAGE_ACTION_TIMEOUT', 'bridge timed out after delivery');
    });
    const runId = await mission(orch, {
      messages: [{ role: 'user', content: '1. Fill the search field\n2. Review results' }],
    });
    await calls(orch, runId, [
      [
        'plan-1',
        'page_update_plan',
        { steps: [g('Fill the search field', 'in_progress'), g('Review results', 'pending')] },
      ],
      ['state-1', 'page_get_state', '{}'],
      ['input-1', 'page_input', { snapshotId: 'snapshot-1', index: 0, text: 'query' }],
    ]);
    const checkpoint = await ck(runId);
    match(checkpoint, { runId, actionName: 'page_input', status: 'in_flight' });
    checkpoint.planner.subGoals[0].status = 'blocked';
    checkpoint.planner.subGoals[0].blockReason = 'The first page was unavailable.';
    const resumedId = await mission(orch, {
      messages: [{ role: 'user', content: checkpoint.instruction }],
      actCheckpoint: checkpoint,
    });
    const resumed = orch.getRun(resumedId);
    eq(resumed.pageActions.snapshot, null);
    match(resumed.pageActions.recoveryCheckpoint, {
      actionName: 'page_input',
      evidence: 'unknown_delivery_after_restart_or_task_change',
    });
    match(resumed.pageActions.planner.subGoals[0], {
      status: 'skipped',
      blockReason: 'The first page was unavailable.',
    });
    expect(orch._buildSystemPrompt(resumed, [])).toContain('ACT RECOVERY');
    match(orch.getRunJournal(resumedId).pageActions.recovery, {
      actionName: 'page_input',
      evidence: 'unknown_delivery_after_restart_or_task_change',
    });
    deepNames(await orch._buildTools(resumed), ['page_get_state']);
  });
  it('settles an unverified delivery checkpoint to paused on a later inspection', async () => {
    const orch = makeOrch(
      async (_t, actionName) => ({
        success: true,
        snapshot: {
          snapshotId: actionName === 'page_get_state' ? 'snapshot-1' : 'snapshot-2',
          url: 'https://example.test/form',
          elements: [{ index: 0, tag: 'button', label: 'Save draft' }],
        },
      }),
      () => {}
    );
    const runId = await mission(orch);
    await orch.executeTool(runId, callOf('state-2', 'page_get_state', '{}'));
    const result = await orch.executeTool(
      runId,
      callOf('click-uncertain', 'page_click', { snapshotId: 'snapshot-1', index: 0 })
    );
    eq(result.result.actionReceipt.disposition, 'delivered_unverified');
    match(await ck(runId), { runId, actionName: 'page_click', status: 'uncertain_delivery' });
    await orch.executeTool(runId, callOf('state-after', 'page_get_state', '{}'));
    const savedCheckpoint = await ck(runId);
    eqAll(
      savedCheckpoint.runId,
      runId,
      savedCheckpoint.status,
      'paused',
      savedCheckpoint.receipt,
      null
    );
  });
  it('drops mission records after the durable retention window', async () => {
    await saveP('run-fresh', { savedAt: Date.now() });
    await saveP('run-stale', { savedAt: Date.now() - TTL - 1_000 });
    expect((await list()).map((record) => record.runId)).toEqual(['run-fresh']);
  });
  it('bounds records and clears a completed run checkpoint', async () => {
    for (let index = 0; index < 12; index += 1)
      await save({
        runId: `run-${index}`,
        actionName: 'page_input',
        status: 'in_flight',
        actionHash: `hash-${index}`,
      });
    const records = await list();
    eqAll(records.length, 8, records[0].runId, 'run-4');
    await clear('run-11');
    eq(await ck('run-11'), null);
  });
  it('drops records with an unknown checkpoint status at the boundary', async () => {
    await expect(
      save({ runId: 'run-bogus', status: 'bogus_status', profileId: 'p1' })
    ).rejects.toThrow();
    await saveP('run-valid', { profileId: 'p1' });
    eq(await ck('run-bogus'), null);
    expect((await list()).map((record) => record.runId)).toEqual(['run-valid']);
  });
  it('expires warm-cached records past the retention window on every read', async () => {
    const local = installStorage({});
    reset();
    const start = 1_700_000_000_000;
    const clock = freezeNow(start);
    try {
      await saveP('run-warm', { savedAt: start });
      match(await ck('run-warm'), { runId: 'run-warm' });
      clock.set(start + TTL + 1_000);
      eq(await ck('run-warm'), null);
      expect(await list()).toEqual([]);
      eq(local.get.mock.calls.length, 1);
    } finally {
      clock.restore();
    }
  });
  it('expires records past the retention window on a cold storage read', async () => {
    const start = 1_700_000_000_000;
    const after = start + TTL + 1_000;
    const local = installStorage({
      [KEY]: [paused('run-cold', { savedAt: start }), paused('run-cold-fresh', { savedAt: after })],
    });
    reset();
    const clock = freezeNow(after);
    try {
      eq(await ck('run-cold'), null);
      expect((await list()).map((record) => record.runId)).toEqual(['run-cold-fresh']);
      eq(local.get.mock.calls.length, 1);
    } finally {
      clock.restore();
    }
  });
  it('prunes expired records from storage on the next checkpoint write', async () => {
    const storageData = {};
    installStorage(storageData);
    reset();
    const start = 1_700_000_000_000;
    const clock = freezeNow(start);
    try {
      await saveP('run-expired', { savedAt: start });
      clock.set(start + TTL + 1_000);
      await saveP('run-next', { savedAt: start + TTL + 1_000 });
      expect(storageData[INDEX_KEY].runs.map((entry) => entry.runId)).toEqual(['run-next']);
      expect(storageData[recordKey('run-expired')]).toBeUndefined();
      expect(storageData[recordKey('run-next')]).toBeDefined();
      expect((await list()).map((record) => record.runId)).toEqual(['run-next']);
    } finally {
      clock.restore();
    }
  });
  it('keeps only a bounded page origin for destination checks', async () => {
    installStorage({});
    reset();
    await saveP('run-origin', { sourceTabOrigin: 'https://mail.example.com/inbox?secret=1#frag' });
    await saveP('run-bad-origin', { sourceTabOrigin: 'javascript:alert(1)' });
    await saveP('run-no-origin');
    eq((await ck('run-origin')).sourceTabOrigin, 'https://mail.example.com');
    eq((await ck('run-bad-origin')).sourceTabOrigin, null);
    eq((await ck('run-no-origin')).sourceTabOrigin, null);
  });
  it('round-trips sub-goal attempt counts through the stored attempts field', async () => {
    const storageData = {};
    installStorage(storageData);
    reset();
    await saveP('run-attempts', {
      planner: plan([g('Step one', 'in_progress', { attemptCount: 3 })]),
    });
    const stored = storageData[recordKey('run-attempts')].planner.subGoals[0];
    match(stored, { attempts: 3 });
    expect(stored).not.toHaveProperty('attemptCount');
    eq((await ck('run-attempts')).planner.subGoals[0].attempts, 3);
    reset();
    eq((await ck('run-attempts')).planner.subGoals[0].attempts, 3);
  });
  it('reads attempt counts from older stored records using either field name', async () => {
    const savedAt = Date.now();
    const records = [
      paused('run-stored-attempts', {
        savedAt,
        planner: plan([g('Stored step', 'in_progress', { attempts: 3 })]),
      }),
      paused('run-stored-attempt-count', {
        savedAt,
        planner: plan([g('Writer step', 'in_progress', { attemptCount: 2 })]),
      }),
      paused('run-stored-attempts-both', {
        savedAt,
        planner: plan([g('Both step', 'in_progress', { attemptCount: 0, attempts: 3 })]),
      }),
    ];
    installStorage({ [KEY]: records });
    reset();
    eqAll(
      (await ck('run-stored-attempts')).planner.subGoals[0].attempts,
      3,
      (await ck('run-stored-attempt-count')).planner.subGoals[0].attempts,
      2
    );
    eq((await ck('run-stored-attempts-both')).planner.subGoals[0].attempts, 3);
  });
  it('resumes a redacted instruction with the generic continuation, never the placeholder', async () => {
    await saveP('run-sensitive', {
      instruction: 'Type the password hunter2 into the login form',
      planner: plan([g('Enter the password', 'pending')]),
    });
    const checkpoint = await ck('run-sensitive');
    eqAll(
      checkpoint.instruction,
      GENERIC,
      checkpoint.planner.subGoals[0].description,
      'Enter the password'
    );
    expect(JSON.stringify(checkpoint)).not.toContain('hunter2');
  });
  it('preserves topic words in instructions and steps while redacting literal secret values', async () => {
    await saveP('run-benign', {
      instruction: 'Compare API token pricing and check payment history',
      planner: plan([
        g('Compare API token pricing', 'in_progress'),
        g('Check payment history', 'pending'),
      ]),
    });
    const benign = await ck('run-benign');
    eqAll(
      benign.instruction,
      'Compare API token pricing and check payment history',
      benign.planner.subGoals[0].description,
      'Compare API token pricing',
      benign.planner.subGoals[1].description,
      'Check payment history'
    );
    await saveP('run-secret-values', {
      instruction: 'Connect with password=hunter2',
      planner: plan([
        g('Use sk-test-1234567890abcdef', 'in_progress', {
          blockReason: 'Authorization: Bearer abcdefghijklmnop',
        }),
      ]),
    });
    const secret = await ck('run-secret-values');
    eqAll(secret.instruction, GENERIC, secret.planner.subGoals[0].description, REDACTED);
    eq(secret.planner.subGoals[0].blockReason, REDACTED);
    expect(JSON.stringify(secret)).not.toMatch(/hunter2|sk-test|Bearer/i);
  });
  it('treats a legacy redaction placeholder as redacted', async () => {
    await saveP('run-legacy', { instruction: REDACTED });
    eq((await ck('run-legacy')).instruction, GENERIC);
  });
  it('writes only the changed record key and index during save', async () => {
    const storageData = {};
    const local = installStorage(storageData);
    reset();
    await saveP('run-one', { savedAt: Date.now() });
    expect(local.get.mock.calls[0][0]).toEqual([
      KEY,
      INDEX_KEY,
      'promptPaulActCheckpointsV2Cleanup',
    ]);
    expect(Object.keys(local.set.mock.calls[0][0]).sort()).toEqual(
      [INDEX_KEY, recordKey('run-one')].sort()
    );
    expect(local.remove.mock.calls.length).toBe(0);
    local.get.mockClear();
    local.set.mockClear();
    local.remove.mockClear();
    await saveP('run-two', { savedAt: Date.now() });
    eqAll(local.get.mock.calls.length, 1, local.set.mock.calls.length, 1);
    expect(local.get.mock.calls[0][0]).toEqual([
      KEY,
      INDEX_KEY,
      'promptPaulActCheckpointsV2Cleanup',
    ]);
    expect(Object.keys(local.set.mock.calls[0][0]).sort()).toEqual(
      [INDEX_KEY, recordKey('run-two')].sort()
    );
    expect(local.remove.mock.calls.length).toBe(0);
    expect((await list()).map((record) => record.runId)).toEqual(['run-one', 'run-two']);
  });
  it('reads, clears, and resumes records stored under V2 per-run keys', async () => {
    const storageData = {};
    installStorage(storageData);
    reset();
    const savedAt = Date.now();
    await saveP('run-v2-resume', {
      instruction: 'Continue from storage',
      savedAt,
      planner: plan([g('Step', 'in_progress')]),
    });
    eq((await ck('run-v2-resume')).runId, 'run-v2-resume');
    expect((await list()).map((record) => record.runId)).toEqual(['run-v2-resume']);
    const { id, run } = await resume(await ck('run-v2-resume'));
    match(run.pageActions.planner, { active: true });
    eq(await ck('run-v2-resume'), null);
    match(await ck(id), { runId: id, status: 'in_flight' });
    await clear(id);
    eq(await ck(id), null);
    expect(await list()).toEqual([]);
  });
  it('migrates and reads legacy V1 records alongside V2 records without losing either', async () => {
    const storageData = {};
    installStorage(storageData);
    reset();
    const savedAt = Date.now();
    storageData[KEY] = [
      paused('legacy-expired', { savedAt: savedAt - TTL - 1_000 }),
      paused('legacy-a', { savedAt, instruction: 'Legacy A' }),
      paused('v2-b', { savedAt, instruction: 'Legacy duplicate' }),
    ];
    storageData[INDEX_KEY] = { version: 2, runs: [{ runId: 'v2-b', savedAt }] };
    storageData[recordKey('v2-b')] = paused('v2-b', { savedAt, instruction: 'V2 B' });
    const listed = await list();
    expect(listed.map((record) => record.runId)).toEqual(['legacy-a', 'v2-b']);
    eqAll(listed[0].instruction, 'Legacy A', listed[1].instruction, 'V2 B');
    eq((await ck('legacy-a')).instruction, 'Legacy A');
    await saveP('v2-c', { savedAt });
    expect(storageData[KEY]).toBeUndefined();
    expect(storageData[INDEX_KEY].runs.map((entry) => entry.runId)).toEqual([
      'legacy-a',
      'v2-b',
      'v2-c',
    ]);
    expect(storageData[recordKey('legacy-a')]).toBeDefined();
    eq(storageData[recordKey('v2-b')].instruction, 'V2 B');
    expect((await list()).map((record) => record.runId)).toEqual(['legacy-a', 'v2-b', 'v2-c']);
  });
  it('clears a legacy V1 record and preserves mixed V2 records', async () => {
    const storageData = {};
    installStorage(storageData);
    reset();
    const savedAt = Date.now();
    storageData[KEY] = [paused('legacy-clear', { savedAt }), paused('legacy-keep', { savedAt })];
    storageData[INDEX_KEY] = { version: 2, runs: [{ runId: 'v2-keep', savedAt }] };
    storageData[recordKey('v2-keep')] = paused('v2-keep', { savedAt });
    await clear('legacy-clear');
    expect(storageData[KEY]).toBeUndefined();
    eq(await ck('legacy-clear'), null);
    expect((await list()).map((record) => record.runId).sort()).toEqual(['legacy-keep', 'v2-keep']);
  });
  it('caps V2 storage at eight records and removes evicted per-run keys', async () => {
    const storageData = {};
    installStorage(storageData);
    reset();
    const savedAt = Date.now();
    for (let index = 0; index < 12; index += 1)
      await save({ runId: `cap-${index}`, status: 'in_flight', savedAt: savedAt + index });
    expect(storageData[INDEX_KEY].runs.map((entry) => entry.runId)).toEqual([
      'cap-4',
      'cap-5',
      'cap-6',
      'cap-7',
      'cap-8',
      'cap-9',
      'cap-10',
      'cap-11',
    ]);
    for (let index = 0; index < 4; index += 1)
      expect(storageData[recordKey(`cap-${index}`)]).toBeUndefined();
    for (let index = 4; index < 12; index += 1)
      expect(storageData[recordKey(`cap-${index}`)]).toBeDefined();
    expect((await list()).map((record) => record.runId)).toEqual([
      'cap-4',
      'cap-5',
      'cap-6',
      'cap-7',
      'cap-8',
      'cap-9',
      'cap-10',
      'cap-11',
    ]);
  });
  it('preserves an unnotified V2 write from another context during local save and clear', async () => {
    const storageData = {};
    installStorage(storageData);
    reset();
    const savedAt = Date.now();
    await saveP('local-v2', { savedAt });
    expect((await list()).map((record) => record.runId)).toEqual(['local-v2']);
    storageData[recordKey('remote-v2')] = paused('remote-v2', { savedAt });
    storageData[INDEX_KEY] = {
      version: 2,
      runs: [
        { runId: 'local-v2', savedAt },
        { runId: 'remote-v2', savedAt },
      ],
    };
    await saveP('local-v2-next', { savedAt });
    eq(
      (await list())
        .map((record) => record.runId)
        .sort()
        .join(','),
      'local-v2,local-v2-next,remote-v2'
    );
    storageData[recordKey('remote-v2-clear')] = paused('remote-v2-clear', { savedAt });
    storageData[INDEX_KEY].runs.push({ runId: 'remote-v2-clear', savedAt });
    await clear('local-v2');
    eq(
      (await list())
        .map((record) => record.runId)
        .sort()
        .join(','),
      'local-v2-next,remote-v2,remote-v2-clear'
    );
    expect(storageData[recordKey('local-v2')]).toBeUndefined();
  });
  it('invalidates the mission cache on V2 index or record changes and ignores unrelated keys', async () => {
    const storageData = {};
    const listeners = new Set();
    const local = installStorage(storageData, { listeners });
    reset();
    const savedAt = Date.now();
    await saveP('run-cache-v2', { savedAt });
    expect((await list()).map((record) => record.runId)).toEqual(['run-cache-v2']);
    const readsBefore = local.get.mock.calls.length;
    storageData[recordKey('run-cache-v2-other')] = paused('run-cache-v2-other', { savedAt });
    storageData[INDEX_KEY] = {
      version: 2,
      runs: [
        { runId: 'run-cache-v2', savedAt },
        { runId: 'run-cache-v2-other', savedAt },
      ],
    };
    for (const listener of listeners)
      listener(
        {
          [recordKey('run-cache-v2-other')]: {
            newValue: storageData[recordKey('run-cache-v2-other')],
          },
        },
        'local'
      );
    expect((await list()).map((record) => record.runId)).toEqual([
      'run-cache-v2',
      'run-cache-v2-other',
    ]);
    expect(local.get.mock.calls.length).toBeGreaterThan(readsBefore);
    const readsAfter = local.get.mock.calls.length;
    storageData[recordKey('run-cache-v2-ignored')] = paused('run-cache-v2-ignored', { savedAt });
    for (const listener of listeners)
      listener(
        {
          [recordKey('run-cache-v2-ignored')]: {
            newValue: storageData[recordKey('run-cache-v2-ignored')],
          },
        },
        'session'
      );
    await list();
    eq(local.get.mock.calls.length, readsAfter);
    for (const listener of listeners) listener({ [INDEX_KEY]: { newValue: undefined } }, 'local');
    await list();
    expect(local.get.mock.calls.length).toBeGreaterThan(readsAfter);
  });
  it('propagates quota failures without dropping existing V2 or legacy records', async () => {
    const storageData = {};
    const local = installStorage(storageData);
    reset();
    const savedAt = Date.now();
    await saveP('stored-v2', { savedAt });
    storageData[KEY] = [paused('legacy-retained', { savedAt })];
    local.set.mockImplementationOnce(() => {
      throw new Error('QUOTA_BYTES quota exceeded');
    });
    await expect(saveP('over-quota', { savedAt })).rejects.toThrow('QUOTA_BYTES quota exceeded');
    eq(storageData[KEY].length, 1);
    expect(storageData[recordKey('over-quota')]).toBeUndefined();
    reset();
    expect((await list()).map((record) => record.runId).sort()).toEqual([
      'legacy-retained',
      'stored-v2',
    ]);
  });
  it('retries cleanup of removed record keys on the next write', async () => {
    const storageData = {};
    const local = installStorage(storageData);
    reset();
    const savedAt = Date.now();
    await saveP('clear-remove-fail', { savedAt });
    local.remove.mockImplementationOnce(() => {
      throw new Error('remove failed');
    });
    await clear('clear-remove-fail');
    eq(await ck('clear-remove-fail'), null);
    expect(storageData[recordKey('clear-remove-fail')]).toBeDefined();
    await saveP('next-record', { savedAt });
    expect(storageData[recordKey('clear-remove-fail')]).toBeUndefined();
  });
  it('retries cleanup after a restart using the stored cleanup tombstone', async () => {
    const storageData = {};
    const local = installStorage(storageData);
    reset();
    const savedAt = Date.now();
    await saveP('restart-clean', { savedAt });
    local.remove.mockImplementationOnce(() => {
      throw new Error('remove failed');
    });
    await clear('restart-clean');
    expect(storageData[recordKey('restart-clean')]).toBeDefined();
    expect(storageData.promptPaulActCheckpointsV2Cleanup?.keys).toContain(
      recordKey('restart-clean')
    );
    reset();
    await saveP('after-restart', { savedAt });
    expect(storageData[recordKey('restart-clean')]).toBeUndefined();
    expect(storageData.promptPaulActCheckpointsV2Cleanup).toBeUndefined();
  });
  it('ignores malformed cleanup tombstones and removes stale or empty tombstones', async () => {
    const storageData = { apiKey: 'keep-me' };
    const local = installStorage(storageData);
    reset();
    storageData.promptPaulActCheckpointsV2Cleanup = {
      version: 1,
      keys: ['apiKey', 'promptPaulActCheckpointsV2:run-clean'],
    };
    await saveP('run-clean', { savedAt: Date.now() });
    eq(storageData.apiKey, 'keep-me');
    expect(storageData.promptPaulActCheckpointsV2Cleanup).toBeUndefined();
    storageData.promptPaulActCheckpointsV2Cleanup = { version: 1, keys: [] };
    await saveP('run-clean-two', { savedAt: Date.now() });
    expect(storageData.promptPaulActCheckpointsV2Cleanup).toBeUndefined();
    expect(local.remove).toHaveBeenCalled();
  });
  it('does not cache a failed read and propagates storage errors', async () => {
    const storageData = {};
    const local = installStorage(storageData);
    reset();
    local.get.mockImplementationOnce(() => {
      throw new Error('storage read failed');
    });
    await expect(list()).rejects.toThrow('storage read failed');
    await saveP('after-read-failure', { savedAt: Date.now() });
    eq((await ck('after-read-failure')).runId, 'after-read-failure');
  });
  it('keeps secrets out of every stored V2 key and index', async () => {
    const storageData = {};
    installStorage(storageData);
    reset();
    await saveP('run-v2-secret', {
      instruction: 'Connect with password=hunter2',
      planner: plan([g('Use sk-test-1234567890abcdef', 'in_progress')]),
    });
    const raw = JSON.stringify(storageData);
    expect(raw).not.toMatch(/hunter2|sk-test/i);
    const checkpoint = await ck('run-v2-secret');
    eqAll(checkpoint.instruction, GENERIC, checkpoint.planner.subGoals[0].description, REDACTED);
  });
  it('registers the storage change listener for save-only contexts', async () => {
    const listeners = new Set();
    const storageData = {};
    installStorage(storageData, { listeners });
    reset();
    await saveP('local-first');
    eq(listeners.size, 1);
    const savedAt = Date.now();
    storageData[INDEX_KEY] = {
      version: 2,
      runs: [
        { runId: 'local-first', savedAt },
        { runId: 'remote-run', savedAt },
      ],
    };
    storageData[recordKey('remote-run')] = {
      ...paused('remote-run', { savedAt }),
      instruction: 'Remote task',
      goals: [],
    };
    for (const listener of listeners)
      listener(
        {
          [INDEX_KEY]: { newValue: storageData[INDEX_KEY] },
          [recordKey('remote-run')]: { newValue: storageData[recordKey('remote-run')] },
        },
        'local'
      );
    const names = (await list()).map((record) => record.runId).sort();
    expect(names).toEqual(['local-first', 'remote-run']);
  });
  it('migrates a legacy record even when a stale index entry lacks its V2 record key', async () => {
    const storageData = {};
    installStorage(storageData);
    reset();
    const savedAt = Date.now();
    storageData[KEY] = [
      { runId: 'X', status: 'paused', savedAt, instruction: 'Legacy X', goals: [] },
    ];
    storageData[INDEX_KEY] = { version: 2, runs: [{ runId: 'X', savedAt }] };
    await saveP('Y');
    const names = (await list()).map((record) => record.runId).sort();
    expect(names).toEqual(['X', 'Y']);
    expect(storageData[KEY]).toBeUndefined();
    expect(storageData[recordKey('X')]).toBeDefined();
  });
  it('ignores corrupt tail index entries instead of displacing valid runs', async () => {
    const storageData = {};
    installStorage(storageData);
    reset();
    const savedAt = Date.now();
    const runs = Array.from({ length: 8 }, (_, index) => ({
      runId: `valid-${index}`,
      savedAt,
    }));
    storageData[INDEX_KEY] = {
      version: 2,
      runs: [...runs, { runId: '', savedAt: 'bad' }, { runId: 'bad', savedAt: -1 }, null],
    };
    for (const entry of runs)
      storageData[recordKey(entry.runId)] = {
        ...paused(entry.runId, { savedAt }),
        instruction: `Task ${entry.runId}`,
        goals: [],
      };
    const names = (await list()).map((record) => record.runId).sort();
    eq(names.length, 8);
    expect(names).toContain('valid-0');
    expect(names).toContain('valid-7');
  });
});
const deepNames = (tools, expected) =>
  expect(tools.map((tool) => tool.function.name)).toEqual(expected);
