import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  firstConnectMerge,
  mergeSyncValues,
  valuesEqual,
} from '../src/sync/SyncMerge.js';

describe('SyncMerge canonical comparison', () => {
  it('produces canonical JSON with sorted keys and preserved array order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}'
    );
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalJson(undefined)).toBeTypeOf('string');
  });

  it('compares values by canonical JSON and treats undefined as absent', () => {
    expect(valuesEqual({ a: 1, b: [2, 3] }, { b: [2, 3], a: 1 })).toBe(true);
    expect(valuesEqual([1, 2], [2, 1])).toBe(false);
    expect(valuesEqual(undefined, undefined)).toBe(true);
    expect(valuesEqual(undefined, null)).toBe(false);
    expect(valuesEqual(null, undefined)).toBe(false);
    expect(valuesEqual('a', 'a')).toBe(true);
    expect(valuesEqual({ a: 1 }, { a: '1' })).toBe(false);
  });

  it('keeps structural equality identical to canonical JSON edge semantics', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson([undefined, 1])).toBe('[null,1]');
    expect(valuesEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(valuesEqual({ a: undefined }, {})).toBe(true);
    expect(valuesEqual([undefined, 1], [null, 1])).toBe(true);
    expect(valuesEqual([undefined], [])).toBe(false);
    expect(valuesEqual(-0, 0)).toBe(true);
    expect(valuesEqual(NaN, NaN)).toBe(true);
    expect(valuesEqual(NaN, null)).toBe(true);
    expect(valuesEqual(Infinity, -Infinity)).toBe(true);
    expect(valuesEqual(0, NaN)).toBe(false);
    expect(valuesEqual({ a: [{ b: 1, c: undefined }] }, { a: [{ b: 1 }] })).toBe(true);
    expect(valuesEqual({ a: [{ b: 1 }] }, { a: [{ b: 2 }] })).toBe(false);
    expect(valuesEqual({ a: [1, 2] }, { a: [1, 2, 3] })).toBe(false);
  });
});

describe('SyncMerge three-way merge', () => {
  it('pushes local changes, adopts remote changes, and propagates deletions', () => {
    const base = {
      profiles: [{ id: 'p', name: 'A' }],
      exaSearchApiKey: 'old',
      searchProvider: 'exa',
    };
    let result = mergeSyncValues({
      base,
      local: { ...base, exaSearchApiKey: 'new' },
      remote: { ...base, searchProvider: 'brave' },
    });
    expect(result.conflicts).toEqual([]);
    expect(result.values).toEqual({
      profiles: base.profiles,
      exaSearchApiKey: 'new',
      searchProvider: 'brave',
    });

    result = mergeSyncValues({
      base,
      local: { profiles: base.profiles, searchProvider: 'exa' },
      remote: base,
    });
    expect(result.conflicts).toEqual([]);
    expect(result.values).toEqual({ profiles: base.profiles, searchProvider: 'exa' });
    expect(Object.hasOwn(result.values, 'exaSearchApiKey')).toBe(false);

    result = mergeSyncValues({
      base,
      local: base,
      remote: { profiles: base.profiles, searchProvider: 'exa' },
    });
    expect(result.values).toEqual({ profiles: base.profiles, searchProvider: 'exa' });

    result = mergeSyncValues({
      base: { exaSearchApiKey: 'old' },
      local: {},
      remote: {},
    });
    expect(result.values).toEqual({});
    expect(result.conflicts).toEqual([]);

    result = mergeSyncValues({ base: {}, local: { notSyncable: 1 }, remote: {} });
    expect(result.values).toEqual({});
  });

  it('keeps the surviving edit when a scalar change races a deletion', () => {
    const localEdit = mergeSyncValues({
      base: { searchProvider: 'exa' },
      local: { searchProvider: 'brave' },
      remote: {},
    });
    expect(localEdit.values).toEqual({ searchProvider: 'brave' });
    expect(localEdit.conflicts).toEqual(['searchProvider']);
    const remoteEdit = mergeSyncValues({
      base: { searchProvider: 'exa' },
      local: {},
      remote: { searchProvider: 'brave' },
    });
    expect(remoteEdit.values).toEqual({ searchProvider: 'brave' });
    expect(remoteEdit.conflicts).toEqual(['searchProvider']);
  });

  it('keeps remote values on first connect and preserves local-only keys', () => {
    const result = firstConnectMerge({
      local: { searchProvider: 'brave', memoryEnabled: true, notSyncable: 1 },
      remote: { searchProvider: 'exa', exaSearchApiKey: 'remote-key' },
    });
    expect(result.values).toEqual({
      exaSearchApiKey: 'remote-key',
      searchProvider: 'exa',
      memoryEnabled: true,
    });
  });

  it('merges record lists by id with deletion-vs-edit protection and deterministic ordering', () => {
    const base = {
      instructions: [
        { id: 'a', content: 'a0' },
        { id: 'b', content: 'b0' },
        { id: 'c', content: 'c0' },
      ],
    };
    const local = {
      instructions: [
        { id: 'a', content: 'a-local' },
        { id: 'b', content: 'b0' },
        { id: 'd', content: 'd-local' },
      ],
    };
    const remote = {
      instructions: [
        { id: 'a', content: 'a0' },
        { id: 'b', content: 'b-remote' },
        { id: 'c', content: 'c0' },
        { id: 'd', content: 'd-remote' },
      ],
    };
    const forward = mergeSyncValues({ base, local, remote });
    expect(forward.conflicts).toEqual(['instructions']);
    expect(forward.values.instructions.map((record) => record.id)).toEqual(['a', 'b', 'd']);
    expect(forward.values.instructions).toEqual([
      { id: 'a', content: 'a-local' },
      { id: 'b', content: 'b-remote' },
      { id: 'd', content: 'd-remote' },
    ]);
    const backward = mergeSyncValues({ base, local: remote, remote: local });
    expect(backward.values).toEqual(forward.values);
    expect(backward.conflicts).toEqual(forward.conflicts);

    const deletionVsEdit = mergeSyncValues({
      base: { instructions: [{ id: 'x', content: 'old' }] },
      local: { instructions: [] },
      remote: { instructions: [{ id: 'x', content: 'edited' }] },
    });
    expect(deletionVsEdit.values.instructions).toEqual([{ id: 'x', content: 'edited' }]);
    const swappedDeletionVsEdit = mergeSyncValues({
      base: { instructions: [{ id: 'x', content: 'old' }] },
      local: { instructions: [{ id: 'x', content: 'edited' }] },
      remote: { instructions: [] },
    });
    expect(swappedDeletionVsEdit.values.instructions).toEqual([{ id: 'x', content: 'edited' }]);

    const deletionPropagation = mergeSyncValues({
      base: { instructions: [{ id: 'x', content: 'old' }] },
      local: { instructions: [] },
      remote: { instructions: [{ id: 'x', content: 'old' }] },
    });
    expect(deletionPropagation.conflicts).toEqual([]);
    expect(deletionPropagation.values.instructions).toEqual([]);

    const ordered = mergeSyncValues({
      base: {
        instructions: [
          { id: 'b', v: 1 },
          { id: 'a', v: 1 },
        ],
      },
      local: {
        instructions: [
          { id: 'b', v: 2 },
          { id: 'a', v: 1 },
          { id: 'z', v: 1 },
          { id: 'm', v: 1 },
        ],
      },
      remote: {
        instructions: [
          { id: 'b', v: 2 },
          { id: 'a', v: 2 },
        ],
      },
    });
    expect(ordered.values.instructions.map((record) => record.id)).toEqual(['b', 'a', 'm', 'z']);
  });

  it('merges id-less records by stable hash identity', () => {
    const result = mergeSyncValues({
      base: { memoryEntries: [] },
      local: { memoryEntries: [{ text: 'one' }] },
      remote: { memoryEntries: [{ text: 'two' }] },
    });
    expect(result.conflicts).toEqual(['memoryEntries']);
    expect(result.values.memoryEntries).toHaveLength(2);
    expect(result.values.memoryEntries.map((entry) => canonicalJson(entry)).sort()).toEqual([
      canonicalJson({ text: 'one' }),
      canonicalJson({ text: 'two' }),
    ]);

    const same = mergeSyncValues({
      base: { memoryEntries: [] },
      local: { memoryEntries: [{ text: 'same' }] },
      remote: { memoryEntries: [{ text: 'same' }] },
    });
    expect(same.values.memoryEntries).toEqual([{ text: 'same' }]);
  });

  it('merges pinned action sets by membership with base-order survivors', () => {
    const base = { pinnedQuickActions: ['a', 'b', 'c'] };
    let result = mergeSyncValues({
      base,
      local: { pinnedQuickActions: ['a', 'c', 'd'] },
      remote: base,
    });
    expect(result.conflicts).toEqual([]);
    expect(result.values.pinnedQuickActions).toEqual(['a', 'c', 'd']);

    result = mergeSyncValues({
      base,
      local: { pinnedQuickActions: ['a', 'b', 'c', 'd'] },
      remote: { pinnedQuickActions: ['b', 'c'] },
    });
    expect(result.conflicts).toEqual(['pinnedQuickActions']);
    expect(result.values.pinnedQuickActions).toEqual(['b', 'c', 'd']);

    result = mergeSyncValues({
      base: { pinnedQuickActions: ['b', 'a'] },
      local: { pinnedQuickActions: ['b', 'z'] },
      remote: { pinnedQuickActions: ['a', 'b', 'm'] },
    });
    expect(result.values.pinnedQuickActions).toEqual(['b', 'm', 'z']);
    const swapped = mergeSyncValues({
      base: { pinnedQuickActions: ['b', 'a'] },
      local: { pinnedQuickActions: ['a', 'b', 'm'] },
      remote: { pinnedQuickActions: ['b', 'z'] },
    });
    expect(swapped.values).toEqual(result.values);
  });

  it('resolves scalar and object conflicts deterministically and symmetrically', () => {
    const base = {
      searchProvider: 'exa',
      pageActionSitePolicies: { a: 1 },
      notSyncable: 'x',
    };
    const local = {
      searchProvider: 'brave',
      pageActionSitePolicies: { a: 2 },
      notSyncable: 'local',
    };
    const remote = {
      searchProvider: 'exa2',
      pageActionSitePolicies: { a: 3 },
      notSyncable: 'remote',
    };
    const forward = mergeSyncValues({ base, local, remote });
    const backward = mergeSyncValues({ base, local: remote, remote: local });
    expect(forward.values).toEqual({
      searchProvider: 'exa2',
      pageActionSitePolicies: { a: 3 },
    });
    expect(backward.values).toEqual(forward.values);
    expect(forward.conflicts).toHaveLength(2);
    expect(forward.conflicts).toEqual(
      expect.arrayContaining(['searchProvider', 'pageActionSitePolicies'])
    );
    expect(backward.conflicts).toEqual(forward.conflicts);
  });

  it('is symmetric for record-list and set-merge scenarios', () => {
    const scenarios = [
      {
        base: {
          profiles: [{ id: 'p1', name: 'Old' }],
          pinnedQuickActions: ['one', 'two'],
        },
        local: {
          profiles: [
            { id: 'p1', name: 'Local' },
            { id: 'p2', name: 'New' },
          ],
          pinnedQuickActions: ['two', 'three'],
        },
        remote: {
          profiles: [{ id: 'p1', name: 'Remote' }],
          pinnedQuickActions: ['one'],
        },
      },
      {
        base: {
          customSkills: [{ id: 's1', name: 'One' }],
          memoryEntries: [{ id: 'm1', text: 'a' }],
        },
        local: { customSkills: [], memoryEntries: [{ id: 'm2', text: 'b' }] },
        remote: {
          customSkills: [{ id: 's1', name: 'Edited' }],
          memoryEntries: [
            { id: 'm1', text: 'a' },
            { id: 'm3', text: 'c' },
          ],
        },
      },
    ];
    for (const { base, local, remote } of scenarios) {
      const forward = mergeSyncValues({ base, local, remote });
      const backward = mergeSyncValues({ base, local: remote, remote: local });
      expect(forward.values).toEqual(backward.values);
      expect(forward.conflicts).toEqual(backward.conflicts);
    }
  });
});
