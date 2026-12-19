import { afterEach, describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  clearPageActionCheckpoint,
  GENERIC_ACT_CONTINUATION_INSTRUCTION,
  getPageActionCheckpoint,
  listPageActionCheckpoints,
  PAGE_ACTION_CHECKPOINT_STORAGE_KEY,
  PAGE_ACTION_CHECKPOINT_TTL_MS,
  REDACTED_TASK_DETAIL,
  resetPageActionCheckpointsForTests,
  savePageActionCheckpoint,
} from '../src/utils/pageActionCheckpoint.js';

afterEach(() => {
  resetPageActionCheckpointsForTests();
  delete globalThis.chrome;
});

function createSkillManager() {
  return {
    resolveSkill: () => null,
    getEligibleSnapshot: () => [],
    getSkillsList: () => [],
    getSlashCommands: () => [],
  };
}

function installCheckpointStorage(storageData = {}) {
  const local = {
    get: vi.fn((keys, callback) => {
      const key = Array.isArray(keys) ? keys[0] : keys;
      callback({ [key]: structuredClone(storageData[key] || []) });
    }),
    set: vi.fn((value, callback) => {
      Object.assign(storageData, structuredClone(value));
      callback();
    }),
  };
  globalThis.chrome = { runtime: {}, storage: { local } };
  return local;
}

describe('pageActionCheckpoint', () => {
  it('hydrates durable mission records once and avoids read-modify-write for each checkpoint update', async () => {
    const storageData = {};
    const local = {
      get: vi.fn((keys, callback) => {
        const key = Array.isArray(keys) ? keys[0] : keys;
        callback({ [key]: structuredClone(storageData[key] || []) });
      }),
      set: vi.fn((value, callback) => {
        Object.assign(storageData, structuredClone(value));
        callback();
      }),
    };
    globalThis.chrome = { runtime: {}, storage: { local } };
    resetPageActionCheckpointsForTests();

    await savePageActionCheckpoint({ runId: 'run-cache', status: 'in_flight' });
    await savePageActionCheckpoint({ runId: 'run-cache', status: 'uncertain_delivery' });
    await clearPageActionCheckpoint('run-cache');

    expect(local.get).toHaveBeenCalledTimes(1);
    expect(local.set).toHaveBeenCalledTimes(3);
    expect(storageData.promptPaulActCheckpointsV1).toEqual([]);
  });

  it('invalidates the mission cache when another extension context writes checkpoints', async () => {
    const storageData = {};
    const listeners = new Set();
    const local = {
      get: vi.fn((keys, callback) => {
        callback({
          [PAGE_ACTION_CHECKPOINT_STORAGE_KEY]: structuredClone(
            storageData[PAGE_ACTION_CHECKPOINT_STORAGE_KEY] || []
          ),
        });
      }),
      set: vi.fn((value, callback) => {
        Object.assign(storageData, structuredClone(value));
        callback();
      }),
    };
    globalThis.chrome = {
      runtime: {},
      storage: {
        local,
        onChanged: {
          addListener: (listener) => listeners.add(listener),
          removeListener: (listener) => listeners.delete(listener),
        },
      },
    };
    resetPageActionCheckpointsForTests();

    expect(await listPageActionCheckpoints()).toEqual([]);
    storageData[PAGE_ACTION_CHECKPOINT_STORAGE_KEY] = [
      { runId: 'background-run', status: 'in_flight' },
    ];
    for (const listener of listeners) {
      listener(
        {
          [PAGE_ACTION_CHECKPOINT_STORAGE_KEY]: {
            newValue: storageData[PAGE_ACTION_CHECKPOINT_STORAGE_KEY],
          },
        },
        'local'
      );
    }

    expect(await listPageActionCheckpoints()).toMatchObject([{ runId: 'background-run' }]);
    expect(local.get).toHaveBeenCalledTimes(2);
  });

  it('preserves twelve short checklist descriptions and restores one active step', async () => {
    await savePageActionCheckpoint({
      runId: 'twelve',
      status: 'paused',
      instruction: 'Continue the public checklist',
      planner: {
        active: true,
        currentSubGoalIndex: 8,
        subGoals: Array.from({ length: 12 }, (_, index) => ({
          description: `S${index}`,
          status: index < 8 ? 'completed' : index === 8 ? 'in_progress' : 'pending',
        })),
      },
    });
    const checkpoint = await getPageActionCheckpoint('twelve');
    expect(checkpoint.planner.subGoals).toHaveLength(12);
    const orchestrator = new RunOrchestrator(createSkillManager());
    orchestrator._emitEvent = vi.fn();
    const id = await orchestrator.startRun({
      pageActions: true,
      sourceTabId: 7,
      messages: [{ role: 'user', content: checkpoint.instruction }],
      actCheckpoint: checkpoint,
    });
    const plan = orchestrator.getRun(id).pageActions.planner;
    expect(plan.subGoals).toHaveLength(12);
    expect(plan.subGoals[0].description).toBe('S0');
    expect(plan.currentSubGoalIndex).toBe(8);
    expect(plan.subGoals.filter((goal) => goal.status === 'in_progress')).toHaveLength(1);
  });

  it('round-trips bounded quota metadata without labels and restores it on resume', async () => {
    await savePageActionCheckpoint({
      runId: 'quota-run',
      status: 'paused',
      instruction: 'Review three articles',
      planner: {
        active: true,
        subGoals: [{ description: 'Read articles', status: 'in_progress' }],
        quota: {
          target: 3,
          done: [
            { key: 'key-1', label: 'First article title', status: 'done', evidenceVersion: 2 },
            { key: 'key-2', label: 'Second article title', status: 'skipped', evidenceVersion: 2 },
          ],
        },
      },
    });
    const checkpoint = await getPageActionCheckpoint('quota-run');
    expect(checkpoint.planner.quota).toEqual({
      target: 3,
      done: [
        { key: 'key-1', status: 'done', evidenceVersion: 2 },
        { key: 'key-2', status: 'skipped', evidenceVersion: 2 },
      ],
    });
    expect(JSON.stringify(checkpoint)).not.toMatch(/article title/i);

    const orchestrator = new RunOrchestrator(createSkillManager());
    orchestrator._emitEvent = vi.fn();
    const id = await orchestrator.startRun({
      pageActions: true,
      sourceTabId: 7,
      messages: [{ role: 'user', content: checkpoint.instruction }],
      actCheckpoint: checkpoint,
    });
    expect(orchestrator.getRun(id).pageActions.planner).toMatchObject({
      quota: {
        target: 3,
        done: [
          { key: 'key-1', status: 'done' },
          { key: 'key-2', status: 'skipped' },
        ],
      },
      evidenceVersion: 2,
      lastUpdateEvidenceVersion: 2,
    });
  });

  it('caps oversized quota metadata from storage', async () => {
    await savePageActionCheckpoint({
      runId: 'quota-big',
      status: 'paused',
      planner: {
        active: true,
        subGoals: [{ description: 'Work', status: 'in_progress' }],
        quota: {
          target: 999,
          done: Array.from({ length: 60 }, (_, index) => ({
            key: `k${index}`,
            label: `Item ${index}`,
            status: 'done',
            evidenceVersion: 1,
          })),
        },
      },
    });
    const checkpoint = await getPageActionCheckpoint('quota-big');
    expect(checkpoint.planner.quota.target).toBe(50);
    expect(checkpoint.planner.quota.done).toHaveLength(50);
    expect(JSON.stringify(checkpoint)).not.toMatch(/Item \d/);
  });

  it('caps done and skipped quota entries separately without losing done progress', async () => {
    const entries = [
      ...Array.from({ length: 12 }, (_, index) => ({
        key: `skip-${index}`,
        status: 'skipped',
        evidenceVersion: 1,
      })),
      ...Array.from({ length: 50 }, (_, index) => ({
        key: `done-${index}`,
        status: 'done',
        evidenceVersion: 1,
      })),
    ];
    await savePageActionCheckpoint({
      runId: 'quota-mixed-cap',
      status: 'paused',
      instruction: 'Review fifty items',
      planner: {
        active: true,
        subGoals: [{ description: 'Work', status: 'in_progress' }],
        quota: { target: 50, done: entries },
      },
    });
    const checkpoint = await getPageActionCheckpoint('quota-mixed-cap');
    expect(checkpoint.planner.quota.done.filter((entry) => entry.status === 'done')).toHaveLength(
      50
    );
    expect(
      checkpoint.planner.quota.done.filter((entry) => entry.status === 'skipped')
    ).toHaveLength(12);

    const orchestrator = new RunOrchestrator(createSkillManager());
    orchestrator._emitEvent = vi.fn();
    const id = await orchestrator.startRun({
      pageActions: true,
      sourceTabId: 7,
      messages: [{ role: 'user', content: checkpoint.instruction }],
      actCheckpoint: checkpoint,
    });
    const restored = orchestrator.getRun(id).pageActions.planner.quota.done;
    expect(restored.filter((entry) => entry.status === 'done')).toHaveLength(50);
    expect(restored.filter((entry) => entry.status === 'skipped')).toHaveLength(12);
  });
  it('stores bounded execution metadata without note text or secrets', async () => {
    await savePageActionCheckpoint({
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
      planner: {
        active: true,
        currentSubGoalIndex: 0,
        replanCount: 1,
        notesCount: 2,
        subGoals: [
          {
            description: 'Complete the public form',
            status: 'blocked',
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
          },
        ],
      },
    });

    const checkpoint = await getPageActionCheckpoint('run-1');
    expect(checkpoint).toMatchObject({
      runId: 'run-1',
      sourceTabId: 7,
      targetTabId: 8,
      actionName: 'page_click',
      status: 'in_flight',
    });
    expect(checkpoint.planner.subGoals[0]).not.toHaveProperty('outcome');
    expect(checkpoint.planner.subGoals[0]).toMatchObject({
      status: 'blocked',
      blockReason: 'The safe control was not available.',
      completionEvidence: { subGoalIndex: 0, evidenceKind: 'button_state' },
    });
    expect(JSON.stringify(checkpoint)).not.toMatch(/password was entered/i);
  });

  it('keeps an uncertain mutation checkpoint and restores it only through explicit resume', async () => {
    const orchestrator = new RunOrchestrator(createSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionExecutor: async (_tabId, actionName) => {
        if (actionName === 'page_get_state') {
          return {
            success: true,
            snapshot: {
              snapshotId: 'snapshot-1',
              url: 'https://example.test/form',
              title: 'Form',
              elements: [{ index: 0, tag: 'input', label: 'Search' }],
            },
          };
        }
        const error = new Error('bridge timed out after delivery');
        error.code = 'PAGE_ACTION_TIMEOUT';
        throw error;
      },
    });
    orchestrator._emitEvent = vi.fn();
    const runId = await orchestrator.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      messages: [{ role: 'user', content: '1. Fill the search field\n2. Review results' }],
    });
    await orchestrator.executeTool(runId, {
      id: 'plan-1',
      function: {
        name: 'page_update_plan',
        arguments: JSON.stringify({
          steps: [
            { description: 'Fill the search field', status: 'in_progress' },
            { description: 'Review results', status: 'pending' },
          ],
        }),
      },
    });
    await orchestrator.executeTool(runId, {
      id: 'state-1',
      function: { name: 'page_get_state', arguments: '{}' },
    });
    await orchestrator.executeTool(runId, {
      id: 'input-1',
      function: {
        name: 'page_input',
        arguments: JSON.stringify({ snapshotId: 'snapshot-1', index: 0, text: 'query' }),
      },
    });

    const checkpoint = await getPageActionCheckpoint(runId);
    expect(checkpoint).toMatchObject({
      runId,
      actionName: 'page_input',
      status: 'in_flight',
    });

    checkpoint.planner.subGoals[0].status = 'blocked';
    checkpoint.planner.subGoals[0].blockReason = 'The first page was unavailable.';
    const resumedId = await orchestrator.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
      messages: [{ role: 'user', content: checkpoint.instruction }],
      actCheckpoint: checkpoint,
    });
    const resumed = orchestrator.getRun(resumedId);
    expect(resumed.pageActions.snapshot).toBeNull();
    expect(resumed.pageActions.recoveryCheckpoint).toMatchObject({
      actionName: 'page_input',
      evidence: 'unknown_delivery_after_restart_or_task_change',
    });
    expect(resumed.pageActions.planner.subGoals[0]).toMatchObject({
      status: 'skipped',
      blockReason: 'The first page was unavailable.',
    });
    expect(orchestrator._buildSystemPrompt(resumed, [])).toContain('ACT RECOVERY');
    expect(orchestrator.getRunJournal(resumedId).pageActions.recovery).toMatchObject({
      actionName: 'page_input',
      evidence: 'unknown_delivery_after_restart_or_task_change',
    });
    expect((await orchestrator._buildTools(resumed)).map((tool) => tool.function.name)).toEqual([
      'page_get_state',
    ]);
  });

  it('settles an unverified delivery checkpoint to paused on a later inspection', async () => {
    const orchestrator = new RunOrchestrator(createSkillManager(), {
      pageActionPolicyProvider: async () => true,
      pageActionExecutor: async (_tabId, actionName) => ({
        success: true,
        snapshot: {
          snapshotId: actionName === 'page_get_state' ? 'snapshot-1' : 'snapshot-2',
          url: 'https://example.test/form',
          elements: [{ index: 0, tag: 'button', label: 'Save draft' }],
        },
      }),
    });
    orchestrator._emitEvent = () => {};
    const runId = await orchestrator.startRun({
      pageActions: true,
      sourceTabId: 7,
      profileId: 'default',
      provider: 'api',
    });
    await orchestrator.executeTool(runId, {
      id: 'state-2',
      function: { name: 'page_get_state', arguments: '{}' },
    });
    const result = await orchestrator.executeTool(runId, {
      id: 'click-uncertain',
      function: {
        name: 'page_click',
        arguments: JSON.stringify({ snapshotId: 'snapshot-1', index: 0 }),
      },
    });

    expect(result.result.actionReceipt.disposition).toBe('delivered_unverified');
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      runId,
      status: 'uncertain_delivery',
      actionName: 'page_click',
    });
    await orchestrator.executeTool(runId, {
      id: 'state-after-uncertain',
      function: { name: 'page_get_state', arguments: '{}' },
    });
    // The inspection settles the delivery uncertainty (status becomes
    // paused) but must not delete the mid-run record: a worker death before
    // the terminal decision would otherwise lose the mission. Termination
    // makes the final keep/clear decision. The stale unverified receipt must
    // not be re-persisted, or the next resume would recreate a false
    // uncertainty and force a redundant re-inspection.
    expect(await getPageActionCheckpoint(runId)).toMatchObject({
      runId,
      status: 'paused',
      receipt: null,
    });
  });

  it('drops mission records after the durable retention window', async () => {
    await savePageActionCheckpoint({
      runId: 'run-fresh',
      status: 'paused',
      savedAt: Date.now(),
    });
    await savePageActionCheckpoint({
      runId: 'run-stale',
      status: 'paused',
      savedAt: Date.now() - PAGE_ACTION_CHECKPOINT_TTL_MS - 1_000,
    });

    const records = await listPageActionCheckpoints();
    expect(records.map((record) => record.runId)).toEqual(['run-fresh']);
  });

  it('bounds records and clears a completed run checkpoint', async () => {
    for (let index = 0; index < 12; index += 1) {
      await savePageActionCheckpoint({
        runId: `run-${index}`,
        actionName: 'page_input',
        status: 'in_flight',
        actionHash: `hash-${index}`,
      });
    }
    const records = await listPageActionCheckpoints();
    expect(records).toHaveLength(8);
    expect(records[0].runId).toBe('run-4');

    await clearPageActionCheckpoint('run-11');
    expect(await getPageActionCheckpoint('run-11')).toBeNull();
  });

  it('drops records with an unknown checkpoint status at the boundary', async () => {
    await expect(
      savePageActionCheckpoint({ runId: 'run-bogus', status: 'bogus_status', profileId: 'p1' })
    ).rejects.toThrow();
    await savePageActionCheckpoint({ runId: 'run-valid', status: 'paused', profileId: 'p1' });

    expect(await getPageActionCheckpoint('run-bogus')).toBeNull();
    expect((await listPageActionCheckpoints()).map((record) => record.runId)).toEqual([
      'run-valid',
    ]);
  });

  it('expires warm-cached records past the retention window on every read', async () => {
    const storageData = {};
    const local = installCheckpointStorage(storageData);
    resetPageActionCheckpointsForTests();
    const start = 1_700_000_000_000;
    let now = start;
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await savePageActionCheckpoint({ runId: 'run-warm', status: 'paused', savedAt: start });
      expect(await getPageActionCheckpoint('run-warm')).toMatchObject({ runId: 'run-warm' });

      now = start + PAGE_ACTION_CHECKPOINT_TTL_MS + 1_000;

      expect(await getPageActionCheckpoint('run-warm')).toBeNull();
      expect(await listPageActionCheckpoints()).toEqual([]);
      // Warm path: expiry is learned from the cache, with no second storage read.
      expect(local.get).toHaveBeenCalledTimes(1);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('expires records past the retention window on a cold storage read', async () => {
    const start = 1_700_000_000_000;
    const afterWindow = start + PAGE_ACTION_CHECKPOINT_TTL_MS + 1_000;
    const storageData = {
      [PAGE_ACTION_CHECKPOINT_STORAGE_KEY]: [
        { runId: 'run-cold', status: 'paused', savedAt: start },
        { runId: 'run-cold-fresh', status: 'paused', savedAt: afterWindow },
      ],
    };
    const local = installCheckpointStorage(storageData);
    resetPageActionCheckpointsForTests();
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => afterWindow);
    try {
      expect(await getPageActionCheckpoint('run-cold')).toBeNull();
      expect((await listPageActionCheckpoints()).map((record) => record.runId)).toEqual([
        'run-cold-fresh',
      ]);
      expect(local.get).toHaveBeenCalledTimes(1);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('prunes expired records from storage on the next checkpoint write', async () => {
    const storageData = {};
    installCheckpointStorage(storageData);
    resetPageActionCheckpointsForTests();
    const start = 1_700_000_000_000;
    let now = start;
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await savePageActionCheckpoint({
        runId: 'run-expired',
        status: 'paused',
        savedAt: start,
      });

      now = start + PAGE_ACTION_CHECKPOINT_TTL_MS + 1_000;
      await savePageActionCheckpoint({ runId: 'run-next', status: 'paused', savedAt: now });

      expect(storageData[PAGE_ACTION_CHECKPOINT_STORAGE_KEY].map((record) => record.runId)).toEqual(
        ['run-next']
      );
      expect((await listPageActionCheckpoints()).map((record) => record.runId)).toEqual([
        'run-next',
      ]);
    } finally {
      dateNow.mockRestore();
    }
  });

  it('keeps only a bounded page origin for destination checks', async () => {
    const storageData = {};
    installCheckpointStorage(storageData);
    resetPageActionCheckpointsForTests();
    await savePageActionCheckpoint({
      runId: 'run-origin',
      status: 'paused',
      sourceTabOrigin: 'https://mail.example.com/inbox?secret=1#frag',
    });
    await savePageActionCheckpoint({
      runId: 'run-bad-origin',
      status: 'paused',
      sourceTabOrigin: 'javascript:alert(1)',
    });
    await savePageActionCheckpoint({ runId: 'run-no-origin', status: 'paused' });

    expect((await getPageActionCheckpoint('run-origin')).sourceTabOrigin).toBe(
      'https://mail.example.com'
    );
    expect((await getPageActionCheckpoint('run-bad-origin')).sourceTabOrigin).toBeNull();
    // Older records without the field stay readable.
    expect((await getPageActionCheckpoint('run-no-origin')).sourceTabOrigin).toBeNull();
  });

  it('round-trips sub-goal attempt counts through the stored attempts field', async () => {
    const storageData = {};
    installCheckpointStorage(storageData);
    resetPageActionCheckpointsForTests();
    await savePageActionCheckpoint({
      runId: 'run-attempts',
      status: 'paused',
      planner: {
        active: true,
        currentSubGoalIndex: 0,
        subGoals: [{ description: 'Step one', status: 'in_progress', attemptCount: 3 }],
      },
    });

    const storedGoal = storageData[PAGE_ACTION_CHECKPOINT_STORAGE_KEY][0].planner.subGoals[0];
    expect(storedGoal).toMatchObject({ attempts: 3 });
    expect(storedGoal).not.toHaveProperty('attemptCount');
    expect((await getPageActionCheckpoint('run-attempts')).planner.subGoals[0].attempts).toBe(3);

    // Force a cold re-read of the stored record.
    resetPageActionCheckpointsForTests();
    expect((await getPageActionCheckpoint('run-attempts')).planner.subGoals[0].attempts).toBe(3);
  });

  it('reads attempt counts from older stored records using either field name', async () => {
    const savedAt = Date.now();
    const storageData = {
      [PAGE_ACTION_CHECKPOINT_STORAGE_KEY]: [
        {
          runId: 'run-stored-attempts',
          status: 'paused',
          savedAt,
          planner: {
            active: true,
            subGoals: [{ description: 'Stored step', status: 'in_progress', attempts: 3 }],
          },
        },
        {
          runId: 'run-stored-attempt-count',
          status: 'paused',
          savedAt,
          planner: {
            active: true,
            subGoals: [{ description: 'Writer step', status: 'in_progress', attemptCount: 2 }],
          },
        },
        {
          runId: 'run-stored-attempts-both',
          status: 'paused',
          savedAt,
          planner: {
            active: true,
            // Both fields present with different values: keep the larger
            // count instead of discarding attempts behind a zero attemptCount.
            subGoals: [
              { description: 'Both step', status: 'in_progress', attemptCount: 0, attempts: 3 },
            ],
          },
        },
      ],
    };
    installCheckpointStorage(storageData);
    resetPageActionCheckpointsForTests();

    expect(
      (await getPageActionCheckpoint('run-stored-attempts')).planner.subGoals[0].attempts
    ).toBe(3);
    expect(
      (await getPageActionCheckpoint('run-stored-attempt-count')).planner.subGoals[0].attempts
    ).toBe(2);
    expect(
      (await getPageActionCheckpoint('run-stored-attempts-both')).planner.subGoals[0].attempts
    ).toBe(3);
  });

  it('resumes a redacted instruction with the generic continuation, never the placeholder', async () => {
    await savePageActionCheckpoint({
      runId: 'run-sensitive',
      status: 'paused',
      instruction: 'Type the password hunter2 into the login form',
      planner: {
        active: true,
        subGoals: [{ description: 'Enter the password', status: 'pending' }],
      },
    });

    const checkpoint = await getPageActionCheckpoint('run-sensitive');
    expect(checkpoint.instruction).toBe(GENERIC_ACT_CONTINUATION_INSTRUCTION);
    // Only the instruction is normalized; other fields keep the placeholder.
    expect(checkpoint.planner.subGoals[0].description).toBe(REDACTED_TASK_DETAIL);
    expect(JSON.stringify(checkpoint)).not.toContain('hunter2');
  });

  it('treats a legacy redaction placeholder as redacted', async () => {
    await savePageActionCheckpoint({
      runId: 'run-legacy-redacted',
      status: 'paused',
      instruction: REDACTED_TASK_DETAIL,
    });

    expect((await getPageActionCheckpoint('run-legacy-redacted')).instruction).toBe(
      GENERIC_ACT_CONTINUATION_INSTRUCTION
    );
  });
});
