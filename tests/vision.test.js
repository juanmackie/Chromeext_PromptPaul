/**
 * @fileoverview Coverage for the model-decided `look_at_page` screenshot: the
 * tool is offered only to a vision-capable chat run, a refused capture returns a
 * result instead of throwing, and the image reaches the transcript as a user
 * message so the model can actually see it.
 * @module vision
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import RunOrchestrator from '../src/orchestrator/RunOrchestrator.js';
import {
  VISION_CAPS,
  boundScreenshot,
  drainPendingScreenshots,
  getLookAtPageTool,
  getVisionState,
  lookAtPageAvailable,
  lookAtRunPage,
} from '../src/vision/index.js';

/** A valid base64 PNG data URL, small enough to pass the bound untouched. */
const SMALL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+g6wAAAAASUVORK5CYII=';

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

function captureReturning(value) {
  return vi.fn().mockResolvedValue(value);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getLookAtPageTool', () => {
  it('takes no arguments and states when to look', () => {
    const tool = getLookAtPageTool();
    expect(tool.function.name).toBe('look_at_page');
    expect(tool.function.description).toContain('what do you see on this page');
    expect(tool.function.parameters.properties).toEqual({});
  });
});

describe('lookAtPageAvailable', () => {
  const capture = () => null;

  it('is offered to a vision model on a chat run', () => {
    expect(lookAtPageAvailable(chatRun(), capture)).toBe(true);
  });

  it('is never offered to a text-only model', () => {
    expect(
      lookAtPageAvailable(
        chatRun({ config: { provider: 'api', modelName: 'gpt-3.5-turbo' } }),
        capture
      )
    ).toBe(false);
  });

  it('is not offered without a capture function, to Act, or to Hermes', () => {
    expect(lookAtPageAvailable(chatRun(), null)).toBe(false);
    expect(lookAtPageAvailable(chatRun({ pageActions: { enabled: true } }), capture)).toBe(false);
    expect(
      lookAtPageAvailable(chatRun({ config: { provider: 'hermes', modelName: 'gpt-4o' } }), capture)
    ).toBe(false);
  });
});

describe('lookAtRunPage', () => {
  it('attaches a bounded screenshot and tells the model it is there', async () => {
    const run = chatRun();
    const capture = captureReturning({ dataUrl: SMALL_PNG, url: 'https://example.test/page' });

    const result = await lookAtRunPage(run, capture);

    expect(result.success).toBe(true);
    expect(result.result.attached).toBe(true);
    expect(capture).toHaveBeenCalledWith(7);
    const pending = drainPendingScreenshots(run);
    expect(pending).toHaveLength(1);
    expect(pending[0].dataUrl).toBe(SMALL_PNG);
    expect(pending[0].label).toContain('Screenshot of the visible page');
    expect(pending[0].label).toContain('https://example.test/page');
    expect(getVisionState(run).screenshots).toBe(1);
  });

  it('returns a result instead of throwing when capture is refused or unusable', async () => {
    const cases = [
      { capture: null },
      { capture: vi.fn().mockRejectedValue(new Error('activeTab required')) },
      { capture: captureReturning(null) },
      { capture: captureReturning({ dataUrl: 'not-an-image' }) },
      {
        capture: captureReturning({
          dataUrl: `data:image/png;base64,${'A'.repeat(VISION_CAPS.maxBase64Chars + 8)}`,
        }),
      },
    ];

    for (const { capture } of cases) {
      const run = chatRun();
      const result = await lookAtRunPage(run, capture);
      expect(result.success).toBe(true);
      expect(result.result.error).toBe('SCREENSHOT_UNAVAILABLE');
      expect(drainPendingScreenshots(run)).toEqual([]);
      expect(getVisionState(run).screenshots).toBe(0);
    }
  });

  it('stops after the per-run screenshot budget', async () => {
    const run = chatRun();
    const capture = captureReturning({ dataUrl: SMALL_PNG, url: 'https://example.test/page' });

    for (let index = 0; index < VISION_CAPS.maxScreenshotsPerRun; index += 1) {
      const allowed = await lookAtRunPage(run, capture);
      expect(allowed.result.attached).toBe(true);
      drainPendingScreenshots(run);
    }

    const refused = await lookAtRunPage(run, capture);
    expect(refused.result.error).toBe('SCREENSHOT_BUDGET_SPENT');
    expect(capture).toHaveBeenCalledTimes(VISION_CAPS.maxScreenshotsPerRun);
  });

  it('honours an aborted run', async () => {
    const controller = new AbortController();
    controller.abort();
    const run = chatRun({ abortController: controller });

    await expect(
      lookAtRunPage(run, captureReturning({ dataUrl: SMALL_PNG }), {
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('drains each queued screenshot once', async () => {
    const run = chatRun();
    await lookAtRunPage(run, captureReturning({ dataUrl: SMALL_PNG }));

    expect(drainPendingScreenshots(run)).toHaveLength(1);
    expect(drainPendingScreenshots(run)).toEqual([]);
  });
});

describe('boundScreenshot', () => {
  it('keeps an image that already fits and rejects anything malformed', async () => {
    await expect(boundScreenshot(SMALL_PNG)).resolves.toBe(SMALL_PNG);
    await expect(boundScreenshot('https://example.test/page.png')).resolves.toBeNull();
    await expect(boundScreenshot('data:text/plain;base64,abc')).resolves.toBeNull();
    await expect(boundScreenshot(undefined)).resolves.toBeNull();
  });
});

describe('RunOrchestrator wiring', () => {
  function makeOrchestrator(options = {}) {
    return new RunOrchestrator(
      {
        resolveSkill: () => null,
        getEligibleSnapshot: () => [],
        getSkillsList: () => [],
        getSlashCommands: () => [],
        hasSkill: () => false,
        getSkillNames: () => [],
        getSkillContent: () => null,
      },
      { webSearchPageReader: vi.fn(), pageScreenshotCapture: vi.fn(), ...options }
    );
  }

  it('offers the tool to a vision model and withholds it from a text-only model', async () => {
    const orch = makeOrchestrator();
    const visionRun = chatRun();
    orch.activeRuns.set(visionRun.id, visionRun);

    const visionTools = (await orch._buildTools(visionRun)).map((tool) => tool.function.name);
    expect(visionTools).toContain('look_at_page');
    expect(visionTools).toContain('read_url');

    const textRun = chatRun({
      id: 'run-2',
      config: { provider: 'api', modelName: 'gpt-3.5-turbo' },
    });
    const textTools = (await orch._buildTools(textRun)).map((tool) => tool.function.name);
    expect(textTools).not.toContain('look_at_page');
  });

  it('appends a queued screenshot as a user message carrying the image', async () => {
    const orch = makeOrchestrator();
    const run = chatRun();
    await lookAtRunPage(
      run,
      captureReturning({ dataUrl: SMALL_PNG, url: 'https://example.test/' })
    );
    run.conversationHistory = [];

    orch._attachPendingScreenshots(run);

    expect(run.conversationHistory).toHaveLength(1);
    const [message] = run.conversationHistory;
    expect(message.role).toBe('user');
    expect(message._promptPaulContext).toEqual({ type: 'media' });
    expect(message.content[0].type).toBe('text');
    expect(message.content[1]).toEqual({
      type: 'image_url',
      image_url: { url: SMALL_PNG },
    });
    // Nothing left to attach twice.
    orch._attachPendingScreenshots(run);
    expect(run.conversationHistory).toHaveLength(1);
  });
});
