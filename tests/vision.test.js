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
import { createStubSkillManager, makeToolCall as makeCall } from './helpers/runOrchestrator.js';
import { same } from './helpers/assertions.js';
const SMALL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+g6wAAAAASUVORK5CYII=';
const PAGE_URL = 'https://example.test/page';
const pageSnap = { url: PAGE_URL };
const eq = (actual, expected) => expect(actual).toBe(expected);
const matches = (actual, expected) => expect(actual).toMatchObject(expected);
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
const actPageRun = (pageActions = {}, extra = {}) =>
  chatRun({ pageActions: { enabled: true, ...pageActions }, ...extra });
const captureReturning = (value) => vi.fn().mockResolvedValue(value);
const pageCapture = () => captureReturning({ dataUrl: SMALL_PNG, url: PAGE_URL });
const toolNames = async (orch, run) =>
  (await orch._buildTools(run)).map((tool) => tool.function.name);
afterEach(() => {
  vi.restoreAllMocks();
});
it('takes no arguments and states when to look', () => {
  const tool = getLookAtPageTool();
  expect(tool.function.name).toBe('look_at_page');
  expect(tool.function.description).toContain('what do you see on this page');
  expect(tool.function.parameters.properties).toEqual({});
});
describe('lookAtPageAvailable', () => {
  const capture = () => null;
  it('is offered to a vision model on a chat run', () => {
    eq(lookAtPageAvailable(chatRun(), capture), true);
  });
  it('is never offered to a text-only model', () => {
    const run = chatRun({ config: { provider: 'api', modelName: 'gpt-3.5-turbo' } });
    eq(lookAtPageAvailable(run, capture), false);
  });
  it('is not offered without a capture function or to Hermes', () => {
    const hermes = chatRun({ config: { provider: 'hermes', modelName: 'gpt-4o' } });
    expect([
      lookAtPageAvailable(chatRun(), null),
      lookAtPageAvailable(hermes, capture),
      lookAtPageAvailable({ ...hermes, pageActions: { enabled: true } }, capture),
    ]).toEqual([false, false, false]);
  });
  it('is offered to vision-capable Act runs unless the site or destination is blocked', () => {
    expect([
      lookAtPageAvailable(chatRun({ pageActions: { enabled: true } }), capture),
      lookAtPageAvailable(chatRun({ pageActions: { enabled: true, siteBlocked: true } }), capture),
      lookAtPageAvailable(
        chatRun({ pageActions: { enabled: true, privateDestinationBlocked: true } }),
        capture
      ),
    ]).toEqual([true, false, false]);
  });
});
it('attaches a bounded screenshot and tells the model it is there', async () => {
  const run = chatRun();
  const capture = pageCapture();
  const result = await lookAtRunPage(run, capture);
  matches(result, { success: true, result: { attached: true } });
  expect(capture).toHaveBeenCalledWith(7);
  const pending = drainPendingScreenshots(run);
  expect(pending).toHaveLength(1);
  eq(pending[0].dataUrl, SMALL_PNG);
  expect(pending[0].label).toContain('Screenshot of the visible page');
  expect(pending[0].label).toContain(PAGE_URL);
  eq(getVisionState(run).screenshots, 1);
});
it('returns a result instead of throwing when capture is refused or unusable', async () => {
  const cases = [
    null,
    vi.fn().mockRejectedValue(new Error('activeTab required')),
    captureReturning(null),
    captureReturning({ dataUrl: 'not-an-image' }),
    captureReturning({
      dataUrl: `data:image/png;base64,${'A'.repeat(VISION_CAPS.maxBase64Chars + 8)}`,
    }),
  ];
  for (const capture of cases) {
    const run = chatRun();
    const result = await lookAtRunPage(run, capture);
    matches(result, { success: true, result: { error: 'SCREENSHOT_UNAVAILABLE' } });
    expect(drainPendingScreenshots(run)).toEqual([]);
    eq(getVisionState(run).screenshots, 0);
  }
});
it('captures the active Act target tab, falling back to the source tab', async () => {
  const run = actPageRun({ targetTabId: 12, snapshot: pageSnap });
  const capture = pageCapture();
  const result = await lookAtRunPage(run, capture);
  eq(result.result.attached, true);
  expect(capture).toHaveBeenCalledWith(12);
  drainPendingScreenshots(run);
  const fallbackRun = actPageRun({ snapshot: pageSnap });
  const fallbackCapture = pageCapture();
  await lookAtRunPage(fallbackRun, fallbackCapture);
  expect(fallbackCapture).toHaveBeenCalledWith(7);
});
it('never falls back to the user source tab for an errand without a work tab', async () => {
  const errand = actPageRun({ errand: true, targetTabId: null, snapshot: pageSnap });
  const capture = pageCapture();
  const refused = await lookAtRunPage(errand, capture);
  matches(refused, { success: true, result: { error: 'SCREENSHOT_UNAVAILABLE' } });
  expect(capture).not.toHaveBeenCalled();
  expect(drainPendingScreenshots(errand)).toEqual([]);
  const activeErrand = actPageRun({ errand: true, targetTabId: 19, snapshot: pageSnap });
  const errandCapture = pageCapture();
  const attached = await lookAtRunPage(activeErrand, errandCapture);
  eq(attached.result.attached, true);
  expect(errandCapture).toHaveBeenCalledWith(19);
  drainPendingScreenshots(activeErrand);
});
it('refuses captures on blocked Act runs and sensitive Act origins without calling capture', async () => {
  const cases = [
    actPageRun({ siteBlocked: true, snapshot: pageSnap }),
    actPageRun({ privateDestinationBlocked: true, snapshot: pageSnap }),
    actPageRun({ snapshot: { url: 'https://accounts.google.com/signin' } }),
    chatRun({ pageActions: { enabled: true, documentUrl: 'https://vault.bitwarden.com/vault' } }),
  ];
  for (const run of cases) {
    const capture = pageCapture();
    const result = await lookAtRunPage(run, capture);
    matches(result, { success: true, result: { error: 'SCREENSHOT_UNAVAILABLE' } });
    expect(result.result.message).toBeTruthy();
    expect(capture).not.toHaveBeenCalled();
    expect(drainPendingScreenshots(run)).toEqual([]);
    eq(getVisionState(run).screenshots, 0);
  }
});
it('refuses an Act capture when the captured tab reports a sensitive origin', async () => {
  const run = actPageRun({ snapshot: pageSnap });
  const capture = captureReturning({
    dataUrl: SMALL_PNG,
    url: 'https://accounts.google.com/signin',
  });
  const result = await lookAtRunPage(run, capture);
  matches(result, { success: true, result: { error: 'SCREENSHOT_UNAVAILABLE' } });
  expect(capture).toHaveBeenCalledTimes(1);
  expect(drainPendingScreenshots(run)).toEqual([]);
  eq(getVisionState(run).screenshots, 0);
});
it('stops after the per-run screenshot budget', async () => {
  const run = chatRun();
  const capture = pageCapture();
  for (let index = 0; index < VISION_CAPS.maxScreenshotsPerRun; index += 1) {
    const allowed = await lookAtRunPage(run, capture);
    eq(allowed.result.attached, true);
    drainPendingScreenshots(run);
  }
  const refused = await lookAtRunPage(run, capture);
  eq(refused.result.error, 'SCREENSHOT_BUDGET_SPENT');
  expect(capture).toHaveBeenCalledTimes(VISION_CAPS.maxScreenshotsPerRun);
});
it('honours an aborted run', async () => {
  const controller = new AbortController();
  controller.abort();
  const run = chatRun({ abortController: controller });
  await expect(
    lookAtRunPage(run, captureReturning({ dataUrl: SMALL_PNG }), { signal: controller.signal })
  ).rejects.toMatchObject({ name: 'AbortError' });
});
it('drains each queued screenshot once', async () => {
  const run = chatRun();
  await lookAtRunPage(run, captureReturning({ dataUrl: SMALL_PNG }));
  expect(drainPendingScreenshots(run)).toHaveLength(1);
  expect(drainPendingScreenshots(run)).toEqual([]);
});
it('keeps an image that already fits and rejects anything malformed', async () => {
  await expect(boundScreenshot(SMALL_PNG)).resolves.toBe(SMALL_PNG);
  await expect(boundScreenshot('https://example.test/page.png')).resolves.toBeNull();
  await expect(boundScreenshot('data:text/plain;base64,abc')).resolves.toBeNull();
  await expect(boundScreenshot(undefined)).resolves.toBeNull();
});
describe('RunOrchestrator wiring', () => {
  const makeOrchestrator = (options = {}) =>
    new RunOrchestrator(createStubSkillManager(), {
      webSearchPageReader: vi.fn(),
      pageScreenshotCapture: vi.fn(),
      ...options,
    });
  it('offers the tool to a vision model and withholds it from a text-only model', async () => {
    const orch = makeOrchestrator();
    const visionRun = chatRun();
    orch.activeRuns.set(visionRun.id, visionRun);
    same(await toolNames(orch, visionRun), expect.arrayContaining(['look_at_page', 'read_url']));
    const textRun = chatRun({
      id: 'run-2',
      config: { provider: 'api', modelName: 'gpt-3.5-turbo' },
    });
    expect(await toolNames(orch, textRun)).not.toContain('look_at_page');
  });
  it('offers look_at_page during a vision-capable Act run but not on blocked or Hermes Act runs', async () => {
    const orch = makeOrchestrator();
    const actRun = actPageRun({ targetTabId: 12, snapshot: pageSnap }, { id: 'act-run-1' });
    orch.activeRuns.set(actRun.id, actRun);
    expect(await toolNames(orch, actRun)).toContain('look_at_page');
    const blockedRun = actPageRun(
      { privateDestinationBlocked: true, snapshot: pageSnap },
      { id: 'act-run-2' }
    );
    expect(await toolNames(orch, blockedRun)).not.toContain('look_at_page');
    const hermesActRun = chatRun({
      id: 'act-run-3',
      config: { provider: 'hermes', modelName: 'gpt-4o' },
      pageActions: { enabled: true, snapshot: pageSnap },
    });
    expect(await toolNames(orch, hermesActRun)).not.toContain('look_at_page');
  });
  it('dispatches look_at_page during an Act run to the active target tab', async () => {
    const capture = pageCapture();
    const orch = makeOrchestrator({ pageScreenshotCapture: capture });
    const run = actPageRun({ targetTabId: 12, snapshot: pageSnap }, { id: 'act-dispatch-1' });
    orch.activeRuns.set(run.id, run);
    const result = await orch.executeTool(run.id, makeCall('look-act-1', 'look_at_page', '{}'));
    matches(result, { success: true, result: { attached: true } });
    expect(capture).toHaveBeenCalledWith(12);
    expect(drainPendingScreenshots(run)).toHaveLength(1);
  });
  it('refuses look_at_page dispatch on sensitive Act origins and Hermes Act runs', async () => {
    const cases = [
      actPageRun(
        { targetTabId: 12, snapshot: { url: 'https://accounts.google.com/signin' } },
        { id: 'act-sensitive-1' }
      ),
      chatRun({
        id: 'hermes-act-1',
        config: { provider: 'hermes', modelName: 'gpt-4o' },
        pageActions: { enabled: true, snapshot: pageSnap },
      }),
    ];
    for (const run of cases) {
      const capture = vi.fn();
      const orch = makeOrchestrator({ pageScreenshotCapture: capture });
      orch.activeRuns.set(run.id, run);
      const result = await orch.executeTool(
        run.id,
        makeCall(`look-${run.id}`, 'look_at_page', '{}')
      );
      matches(result, { success: true, result: { error: 'SCREENSHOT_UNAVAILABLE' } });
      expect(capture).not.toHaveBeenCalled();
    }
  });
  it('appends a queued screenshot as a user message carrying the image', async () => {
    const orch = makeOrchestrator();
    const run = chatRun();
    await lookAtRunPage(
      run,
      captureReturning({ dataUrl: SMALL_PNG, url: 'https://example.test/' })
    );
    run.conversationHistory = [];
    orch.capabilities.runAfterTool(run, orch);
    expect(run.conversationHistory).toHaveLength(1);
    const [message] = run.conversationHistory;
    eq(message.role, 'user');
    expect(message._promptPaulContext).toEqual({ type: 'media' });
    eq(message.content[0].type, 'text');
    expect(message.content[1]).toEqual({ type: 'image_url', image_url: { url: SMALL_PNG } });
    orch.capabilities.runAfterTool(run, orch);
    expect(run.conversationHistory).toHaveLength(1);
  });
});
