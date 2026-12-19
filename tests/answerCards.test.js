/**
 * @fileoverview Structured answer card schema, decoding, and runtime boundary.
 * @module answerCards.test
 */

import { describe, expect, it } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  createAnswerCardDecoder,
  createAnswerCardProgressiveParser,
  normalizeAnswerCards,
  validateAnswerCards,
} from '../src/utils/answerSchema.js';

const fence = '```';
const answer = 'Readable answer with all useful facts.';
const cards = {
  version: 1,
  blocks: [
    {
      type: 'summary',
      title: 'Summary',
      text: 'A short summary.',
      points: ['First point'],
      sourceIds: ['src-1'],
    },
    {
      type: 'comparison',
      title: 'Options',
      columns: ['Feature', 'A', 'B'],
      rows: [['Cost', '$1', '$2']],
    },
  ],
};

function wire(payload = cards, text = answer) {
  return `${text}\n\n${fence}promptpaul-cards\n${JSON.stringify(payload)}\n${fence}`;
}

describe('answer card schema', () => {
  it('projects allowed block fields and resolves source ids against host sources', () => {
    expect(normalizeAnswerCards(wire(), { sources: [{ id: 'src-1' }] })).toEqual({
      content: answer,
      answerCards: cards,
      status: 'valid',
    });
    expect(
      validateAnswerCards({ ...cards, extra: true }, { sources: [{ id: 'src-1' }] })
    ).toBeNull();
    expect(
      validateAnswerCards(
        { ...cards, blocks: [{ ...cards.blocks[0], sourceIds: ['https://attacker.test'] }] },
        { sources: [{ id: 'src-1' }] }
      )
    ).toBeNull();
  });

  it('rejects unknown constructs, inconsistent tables, and oversized blocks', () => {
    for (const invalid of [
      {
        version: 1,
        blocks: [{ type: 'summary', title: 'x', text: 'x', points: [], html: '<img>' }],
      },
      {
        version: 1,
        blocks: [{ type: 'comparison', title: 'x', columns: ['A', 'B'], rows: [['one']] }],
      },
      { version: 1, blocks: Array.from({ length: 13 }, () => cards.blocks[0]) },
      {
        version: 1,
        blocks: [{ type: 'summary', title: 'x', text: 'x'.repeat(2_001), points: [] }],
      },
    ]) {
      expect(validateAnswerCards(invalid)).toBeNull();
    }
  });

  it('rejects nesting beyond the scanner bound and oversized payloads', () => {
    const quoted = {
      version: 1,
      blocks: [{ type: 'summary', title: '[{ not nesting', text: 'Readable', points: [] }],
    };
    expect(normalizeAnswerCards(wire(quoted)).answerCards).not.toBeNull();

    const deep = '{"version":1,"blocks":[],"x":' + '['.repeat(8) + '0' + ']'.repeat(8) + '}';
    expect(
      normalizeAnswerCards(`${answer}\n\n${fence}promptpaul-cards\n${deep}\n${fence}`).status
    ).toBe('invalid');
    expect(
      normalizeAnswerCards(wire({ version: 1, blocks: [], note: 'x'.repeat(33 * 1024) })).status
    ).toBe('oversized');
  });

  it('falls back to readable text for malformed, missing, or payload-only output', () => {
    expect(normalizeAnswerCards(wire('not json')).content).toBe(answer);
    expect(
      normalizeAnswerCards(`${answer}\n\n${fence}promptpaul-cards\n{"version":1`).content
    ).toBe(answer);
    expect(normalizeAnswerCards(wire(cards, '')).status).toBe('missing_fallback');
    expect(normalizeAnswerCards(JSON.stringify(cards)).content).toBe(
      'The response did not include a readable answer.'
    );
    expect(normalizeAnswerCards(`${answer}\n${fence}promptpaul-card`).content).toBe(answer);
  });
});

describe('answer card stream decoding', () => {
  it('strips a tagged section across every fence split and leaves ordinary fences intact', () => {
    const input = `One\n${fence}js\nconst x = 1;\n${fence}\n${fence}promptpaul-cards\n${JSON.stringify(cards)}\n${fence}`;
    for (let split = 0; split <= input.length; split += 1) {
      const decoder = createAnswerCardDecoder();
      const output =
        decoder.push(input.slice(0, split)) + decoder.push(input.slice(split)) + decoder.finish();
      expect(output).toBe(`One\n${fence}js\nconst x = 1;\n${fence}\n`);
    }
  });

  it('preserves inline lookalikes, withholds a leading bare envelope, and resumes after one', () => {
    const inline = createAnswerCardDecoder();
    expect(inline.push('Inline ') + inline.push(`${fence}promptpaul-cards`) + inline.finish()).toBe(
      `Inline ${fence}promptpaul-cards`
    );

    const bare = createAnswerCardDecoder();
    expect(bare.push('{"version":1,"blocks":[]}')).toBe('');
    expect(bare.finish()).toBe('');
    const prose = createAnswerCardDecoder();
    expect(prose.push('{"message":"hello"}')).toBe('');
    expect(prose.finish()).toBe('{"message":"hello"}');

    const ordinaryJson = '{"blocks":[1,2]}';
    const ordinary = createAnswerCardDecoder();
    expect(ordinary.push(ordinaryJson)).toBe('');
    expect(ordinary.finish()).toBe(ordinaryJson);
    expect(normalizeAnswerCards(ordinaryJson).content).toBe(ordinaryJson);

    const otherVersion = '{"version":2,"blocks":[]}';
    const versioned = createAnswerCardDecoder();
    expect(versioned.push(otherVersion)).toBe('');
    expect(versioned.finish()).toBe(otherVersion);

    const resumed = createAnswerCardDecoder();
    const misplaced = `Answer\n${fence}promptpaul-cards\n{"version":1}\n${fence}\nMore after tools`;
    expect(
      resumed.push(misplaced.slice(0, 35)) + resumed.push(misplaced.slice(35)) + resumed.finish()
    ).toBe('Answer\n\nMore after tools');
    expect(normalizeAnswerCards(misplaced).content).toBe('Answer\nMore after tools');
  });

  it('handles split markers with CRLF boundaries and hides a partial marker on finish', () => {
    const decoder = createAnswerCardDecoder();
    const input = `Answer\r\n\r\n${fence}promptpaul-cards\r\n${JSON.stringify(cards)}\r\n${fence}\r\n`;
    let output = '';
    for (const piece of input.match(/.{1,7}/gs) || []) output += decoder.push(piece);
    output += decoder.finish();
    expect(output).toBe('Answer\r\n\r\n');
    expect(normalizeAnswerCards(input, { sources: [{ id: 'src-1' }] }).status).toBe('valid');

    const hidden = createAnswerCardDecoder();
    expect(hidden.push(`Readable\n${fence}promptpaul-card`)).toBe('Readable\n');
    expect(hidden.finish()).toBe('');
    hidden.reset();
    expect(hidden.push('New answer')).toBe('New answer');
  });
});

describe('progressive answer cards', () => {
  it('emits only complete valid block prefixes and waits for readable fallback', () => {
    const parser = createAnswerCardProgressiveParser({ sources: [{ id: 'src-1' }] });
    const updates = [];
    for (const chunk of wire().match(/.{1,5}/gs) || []) {
      const update = parser.push(chunk);
      if (update) updates.push(update);
    }
    expect(updates).toHaveLength(2);
    expect(updates[0].blocks[0].type).toBe('summary');
    expect(updates[1]).toEqual(cards);

    const noFallback = createAnswerCardProgressiveParser();
    expect(noFallback.push(`${fence}promptpaul-cards\n${JSON.stringify(cards)}\n${fence}`)).toBe(
      null
    );
  });

  it('invalidates a preview when the block list or root structure becomes malformed', () => {
    const firstBlock = JSON.stringify(cards.blocks[0]);
    const prefix = `Fallback\n${fence}promptpaul-cards\n{"version":1,"blocks":[${firstBlock}`;
    for (const malformedTail of [`${firstBlock}]}`, `,,${firstBlock}]}`, `,]}`, `]} ,"x":true}`]) {
      const parser = createAnswerCardProgressiveParser({ sources: [{ id: 'src-1' }] });
      expect(parser.push(prefix).blocks).toHaveLength(1);
      expect(parser.push(malformedTail)).toMatchObject({ invalid: true });
      expect(parser.push(' a later valid-looking block')).toBeNull();
    }

    const oversized = createAnswerCardProgressiveParser({ sources: [{ id: 'src-1' }] });
    oversized.push(prefix);
    expect(oversized.push(' '.repeat(33 * 1024))).toMatchObject({ invalid: true });
  });
});

function makeRun() {
  return {
    id: 'answer-run',
    config: { answerFormat: 'cards' },
    accumulatedText: '',
    answerWireText: '',
    answerCardDecoder: createAnswerCardDecoder(),
    answerProgressParser: createAnswerCardProgressiveParser(),
    answerTurn: 1,
    progressiveAnswerBlocks: 0,
    answerCards: null,
    outputSafetyCheckLength: 0,
    conversationHistory: [],
    webSearch: { enabled: false, sources: [] },
    pageActions: null,
    resilience: {},
    status: 'streaming',
    completionReason: null,
    completionUsage: null,
    completionProvider: 'fixture',
    hasReasoning: false,
    recoverySucceeded: false,
    tokenLimitReached: false,
    objective: 'Summarize this',
  };
}

function makeHarness(run = makeRun()) {
  const orch = new RunOrchestrator({
    resolveSkill: () => null,
    getEligibleSnapshot: () => [],
    getSkillsList: () => [],
    hasSkill: () => false,
  });
  const emitted = [];
  let terminal = null;
  orch._emitEvent = (_runId, event) => emitted.push(event);
  orch._terminateRun = (_runId, event) => {
    terminal = event;
    run.status = event.type;
  };
  orch.activeRuns.set(run.id, run);
  return { orch, run, emitted, terminal: () => terminal };
}

describe('structured answer runtime boundary', () => {
  // Runtime cards carry no host source ids, so no source resolution is needed.
  const answerCards = {
    version: 1,
    blocks: [{ type: 'summary', title: 'Summary', text: 'Main point', points: ['Fact'] }],
  };
  const runtimeWire = () =>
    `${answer}\n\n${fence}promptpaul-cards\n${JSON.stringify(answerCards)}\n${fence}`;

  it.each(['openai', 'anthropic', 'codex'])(
    'hides incomplete structured sections while %s content streams',
    async (provider) => {
      const { orch, run, emitted } = makeHarness();
      const first = runtimeWire().slice(0, runtimeWire().indexOf(`${fence}promptpaul-cards`) + 8);
      const second = runtimeWire().slice(first.length);
      if (provider === 'openai') {
        await orch._processOpenAIChunk(run, { choices: [{ delta: { content: first } }] });
        await orch._processOpenAIChunk(run, { choices: [{ delta: { content: second } }] });
      } else if (provider === 'anthropic') {
        for (const text of [first, second]) {
          await orch._processAnthropicEvent(run, {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text },
          });
        }
      } else {
        orch._processCodexEvent(run, { type: 'response.output_text.delta', delta: first });
        orch._processCodexEvent(run, { type: 'response.output_text.delta', delta: second });
      }
      expect(
        emitted
          .filter((event) => event.type === 'content')
          .map((event) => event.data)
          .join('')
      ).toBe(`${answer}\n\n`);
      expect(run.answerWireText).toBe(runtimeWire());
      expect(emitted.filter((event) => event.type === 'answer_cards')).toHaveLength(1);
    }
  );

  it('normalizes before assistant history and sends cards only in the live completion event', async () => {
    const { orch, run, terminal } = makeHarness();
    run.answerWireText = runtimeWire();
    run.accumulatedText = answer;
    run.answerCardDecoder.finish();
    await orch._finalizeTextResponse(run);

    expect(run.conversationHistory.at(-1)).toEqual({ role: 'assistant', content: answer });
    expect(terminal()).toMatchObject({ type: 'complete', content: answer, answerCards });
    const journal = orch._journalEvent(terminal());
    expect(journal).toMatchObject({ type: 'complete', content: answer });
    expect(journal).not.toHaveProperty('answerCards');
    expect(JSON.stringify(journal)).not.toContain('promptpaul-cards');
  });

  it('emits monotonic prefix snapshots and clears them when terminal validation fails', async () => {
    const { orch, run, emitted, terminal } = makeHarness();
    const firstBlock = answerCards.blocks[0];
    orch._appendAnswerWire(
      run,
      `${answer}\n\n${fence}promptpaul-cards\n{"version":1,"blocks":[${JSON.stringify(firstBlock)}`
    );
    expect(emitted.filter((event) => event.type === 'answer_cards').at(-1)).toMatchObject({
      answerTurn: 1,
      answerCards: { version: 1, blocks: [firstBlock] },
    });

    orch._appendAnswerWire(run, ',{"type":"unknown","title":"ignored"}]}\n```');
    expect(emitted.filter((event) => event.type === 'answer_cards').at(-1)).toMatchObject({
      answerTurn: 1,
      answerCards: null,
      invalid: true,
    });

    await orch._finalizeTextResponse(run);
    expect(terminal()).not.toHaveProperty('answerCards');
    expect(terminal().content).toBe(answer);
  });

  it('never completes with empty content for a no-prefix incomplete or oversized frame', async () => {
    const fallback = 'The response did not include a readable answer.';
    for (const frame of [
      `${fence}promptpaul-card`,
      `${fence}promptpaul-cards\n{"version":1,"blocks":[`,
      `${fence}promptpaul-cards\n{"version":1,"blocks":[],"extra":"${'x'.repeat(33 * 1024)}"}\n${fence}`,
    ]) {
      const { orch, run, terminal } = makeHarness();
      orch._appendAnswerWire(run, frame);
      expect(orch._shouldRecoverEmptyResponse(run)).toBe(false);
      await orch._finalizeTextResponse(run);
      expect(terminal()).toMatchObject({ type: 'complete', content: fallback });
    }
  });

  it('keeps the runtime Act incompletion notice and journals readable content before truncation', async () => {
    const { orch, run, terminal } = makeHarness();
    run.answerWireText = runtimeWire();
    run.accumulatedText = answer;
    run.pageActions = {
      planner: { active: true, subGoals: [], completedAt: null },
      finalVerificationCompleted: true,
    };
    run.resilience.wrapUp = true;
    await orch._finalizeTextResponse(run);
    expect(terminal().content).toContain('⚠️ Act task incomplete');
    expect(terminal().answerCards).toEqual(answerCards);

    const longAnswer = Array.from(
      { length: 600 },
      (_, index) => `Readable detail number ${index}.`
    ).join(' ');
    const truncated = makeHarness();
    truncated.orch._checkOutputSafety = () => {};
    truncated.run.answerWireText = `${longAnswer}\n\n${fence}promptpaul-cards\n${JSON.stringify(answerCards)}\n${fence}`;
    truncated.run.accumulatedText = longAnswer;
    await truncated.orch._finalizeTextResponse(truncated.run);
    expect(truncated.terminal().content).toBe(longAnswer);
    const journal = truncated.orch._journalEvent(truncated.terminal());
    expect(journal.content).toBe(longAnswer.slice(0, 8_000));
    expect(journal.contentTruncated).toBe(true);
    expect(journal).not.toHaveProperty('answerCards');
  });

  it('does not retry payload-only output or repair an interrupted structured response', async () => {
    const { orch, run } = makeHarness();
    run.answerWireText = '{"version":1,"blocks":[]}';
    run.accumulatedText = '';
    run.resilience = { emptyStreak: 0 };
    expect(orch._shouldRecoverEmptyResponse(run)).toBe(false);

    const interrupted = makeHarness();
    interrupted.orch._appendAnswerWire(
      interrupted.run,
      `${answer}\n\n${fence}promptpaul-cards\n{"version":1`
    );
    interrupted.orch._finishAnswerWireTurn(interrupted.run);
    expect(interrupted.run.accumulatedText).toBe(`${answer}\n\n`);
    expect(interrupted.emitted.map((event) => event.data || '').join('')).not.toContain(
      'promptpaul-cards'
    );
    expect(interrupted.terminal()).toBeNull();
  });

  it('advances answerTurn per provider turn and invalidates the previous projection', () => {
    const { orch, run, emitted } = makeHarness();
    orch._appendAnswerWire(
      run,
      `${answer}\n\n${fence}promptpaul-cards\n{"version":1,"blocks":[${JSON.stringify(answerCards.blocks[0])}`
    );
    orch._resetAnswerWire(run);
    expect(run.answerTurn).toBe(2);
    expect(emitted.filter((event) => event.type === 'answer_cards').at(-1)).toMatchObject({
      answerTurn: 1,
      answerCards: null,
      invalid: true,
    });
  });

  it('adds the format instruction only to the requested run and bounds the wire', () => {
    const { orch, run } = makeHarness();
    expect(orch._buildSystemPrompt(run, [])).toContain('STRUCTURED ANSWER FORMAT');
    run.config.answerFormat = 'other';
    expect(orch._buildSystemPrompt(run, [])).not.toContain('STRUCTURED ANSWER FORMAT');

    orch._emitReadableAnswer = () => {};
    orch._appendAnswerWire(run, 'x'.repeat(256 * 1024));
    expect(run.answerWireText).toHaveLength(256 * 1024);
    expect(() => orch._appendAnswerWire(run, 'x')).toThrow(
      'Structured answer output exceeded the run limit.'
    );
  });
});
