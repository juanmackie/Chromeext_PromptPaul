/**
 * @fileoverview Parent wiring for saved-memory and recent-work model tools and
 * their backup settings: tool offering, dispatch, and restore validation.
 * @module capabilityWiring.test
 */

import { describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import { normalizeBackupPayload } from '../src/utils/validation.js';
import { runRecentWorkQuery } from '../src/context/index.js';

function createSkillManager() {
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

function chatRun(overrides = {}) {
  return {
    id: 'run-1',
    sourceTabId: 7,
    config: { provider: 'api', modelName: 'gpt-4o' },
    pageActions: { enabled: false },
    abortController: new AbortController(),
    ...overrides,
  };
}

function makeOrchestrator(options = {}) {
  return new RunOrchestrator(createSkillManager(), {
    webSearchPageReader: vi.fn(),
    ...options,
  });
}

function toolNames(tools) {
  return tools.map((tool) => tool.function.name);
}

describe('saved memory and recent work tool wiring', () => {
  it('offers and executes remember only when saved memory is enabled', async () => {
    const store = {
      isEnabled: vi.fn().mockResolvedValue(true),
      add: vi.fn().mockResolvedValue({
        ok: true,
        entry: { id: 'mem_1', text: 'Client ACME uses Net 30 terms' },
        entries: [{ id: 'mem_1', text: 'Client ACME uses Net 30 terms' }],
      }),
    };
    const orch = makeOrchestrator({ memoryStore: store });
    const run = chatRun();
    orch.activeRuns.set(run.id, run);

    expect(toolNames(await orch._buildTools(run))).toContain('remember');
    expect(run.memoryToolAvailable).toBe(true);

    const result = await orch.executeTool(run.id, {
      id: 'call-remember',
      function: {
        name: 'remember',
        arguments: JSON.stringify({ text: 'Client ACME uses Net 30 terms' }),
      },
    });
    expect(result.success).toBe(true);
    expect(result.result.saved).toBe(true);
    expect(store.add).toHaveBeenCalledWith('Client ACME uses Net 30 terms');

    store.isEnabled.mockResolvedValue(false);
    const disabledRun = chatRun({ id: 'run-2' });
    orch.activeRuns.set(disabledRun.id, disabledRun);
    expect(toolNames(await orch._buildTools(disabledRun))).not.toContain('remember');
    expect(disabledRun.memoryToolAvailable).toBe(false);
  });

  it('offers recent_work to chat runs and dispatches a bounded query', async () => {
    const now = Date.now();
    const loadEntries = vi.fn().mockResolvedValue([
      {
        url: 'https://example.test/client-proposal',
        title: 'Client proposal',
        host: 'example.test',
        visitedAt: now - 60_000,
      },
    ]);
    const orch = makeOrchestrator({
      recentWorkLoader: loadEntries,
      recentWorkEnabledProvider: async () => true,
    });
    const run = chatRun();
    orch.activeRuns.set(run.id, run);

    expect(toolNames(await orch._buildTools(run))).toContain('recent_work');
    expect(run.recentWorkToolAvailable).toBe(true);

    const result = await orch.executeTool(run.id, {
      id: 'call-recent',
      function: { name: 'recent_work', arguments: JSON.stringify({ query: 'client' }) },
    });
    expect(result.success).toBe(true);
    expect(result.result.entries[0]).toMatchObject({
      title: 'Client proposal',
      host: 'example.test',
    });
    expect(loadEntries).toHaveBeenCalledTimes(1);
  });

  it('refuses a hallucinated recent_work call on Act and Hermes runs without loading history', async () => {
    const loadEntries = vi.fn().mockResolvedValue([]);
    const orch = makeOrchestrator({
      recentWorkLoader: loadEntries,
      recentWorkEnabledProvider: async () => true,
    });
    const actRun = chatRun({
      id: 'act-dispatch',
      pageActions: { enabled: true, snapshot: { url: 'https://example.test/page' } },
    });
    orch.activeRuns.set(actRun.id, actRun);
    const actResult = await orch.executeTool(actRun.id, {
      id: 'call-act-recent',
      function: { name: 'recent_work', arguments: '{}' },
    });
    expect(actResult.result.error).toBe('RECENT_WORK_UNAVAILABLE');
    const direct = await runRecentWorkQuery(actRun, {}, { loadEntries });
    expect(direct.result.error).toBe('RECENT_WORK_UNAVAILABLE');
    expect(loadEntries).not.toHaveBeenCalled();
  });

  it('withholds recent_work from Act and Hermes runs', async () => {
    const orch = makeOrchestrator({
      recentWorkLoader: async () => [],
      recentWorkEnabledProvider: async () => true,
    });
    const actRun = chatRun({
      id: 'act-run',
      pageActions: { enabled: true, snapshot: { url: 'https://example.test/page' } },
    });
    expect(toolNames(await orch._buildTools(actRun))).not.toContain('recent_work');

    const hermesRun = chatRun({
      id: 'hermes-run',
      config: { provider: 'hermes', modelName: 'hermes' },
    });
    expect(toolNames(await orch._buildTools(hermesRun))).not.toContain('recent_work');
  });

  it('accepts memory, recent-work, and strict-mode settings in backup validation', () => {
    const stamp = new Date().toISOString();
    const result = normalizeBackupPayload({
      local: {
        memoryEntries: [
          { id: 'mem_1', text: 'Prefers concise answers', createdAt: stamp, updatedAt: stamp },
        ],
        memoryEnabled: true,
        recentWorkEnabled: false,
        pageActionsStrictMode: true,
      },
      sync: {},
    });
    expect(result.valid).toBe(true);
    expect(result.value.local.memoryEntries).toHaveLength(1);
    expect(result.value.local.memoryEnabled).toBe(true);
    expect(result.value.local.recentWorkEnabled).toBe(false);
    expect(result.value.local.pageActionsStrictMode).toBe(true);
  });
});
