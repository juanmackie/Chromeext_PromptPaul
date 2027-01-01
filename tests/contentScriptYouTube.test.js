import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { eq } from './helpers/assertions.js';

const rootDir = new URL('../', import.meta.url);
const unifiedSource = fs.readFileSync(new URL('content_script_unified.js', rootDir), 'utf8');
const sliceStart = unifiedSource.indexOf('  const queryText =');
const sliceEnd = unifiedSource.indexOf('  // --- 4. STRATEGY: READABILITY ---');
if (sliceStart < 0 || sliceEnd < 0) {
  throw new Error('The YouTube extraction section moved; update this slice in the test.');
}
const youtubeSource = unifiedSource.slice(sliceStart, sliceEnd);

const PLAYER_RESPONSE = {
  videoDetails: {
    title: 'T',
    author: 'A',
    viewCount: '10',
    shortDescription: 'desc',
  },
  microformat: { playerMicroformatRenderer: { publishDate: '2024-01-01' } },
  captions: {
    playerCaptionsTracklistRenderer: {
      captionTracks: [{ languageCode: 'en', baseUrl: '/captions.xml' }],
    },
  },
};
const CAPTIONS_XML =
  '<?xml version="1.0"?><transcript>' +
  '<text start="0" dur="2">hello</text>' +
  '<text start="2" dur="2">world</text>' +
  '</transcript>';
const EXPECTED_TRANSCRIPT =
  '## Video: T\n**Channel:** A  \n**Published:** 2024-01-01  \n**Views:** 10  \n\n' +
  '### Transcript\n\n[00:00] hello\n[00:02] world';
const YTCFG_SCRIPT =
  'var ytcfg={d:function(){return {INNERTUBE_API_KEY:"KEY123",' +
  'INNERTUBE_CONTEXT:{client:{clientName:"WEB"}}}}};';
const PLAYER_SCRIPT = `var ytInitialPlayerResponse = ${JSON.stringify(PLAYER_RESPONSE)};`;

function parseXml(xml) {
  const lines = [...xml.matchAll(/<text start="([^"]*)"[^>]*>([^<]*)<\/text>/g)].map((match) => ({
    textContent: match[2],
    getAttribute: (name) => (name === 'start' ? match[1] : null),
  }));
  return { getElementsByTagName: (tag) => (tag === 'text' ? lines : []) };
}

function createDocument({ scripts = [], title = 'T - YouTube', heading = 'T' } = {}) {
  const scriptNodes = scripts.map((text) => ({
    tagName: 'SCRIPT',
    textContent: text,
  }));
  const document = {
    title,
    documentElement: {},
    body: { innerText: '' },
    querySelector(selector) {
      if (selector.includes('yt-formatted-string'))
        return heading ? { textContent: heading } : null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'script' || selector === 'script:not([src])') return scriptNodes;
      return [];
    },
  };
  return { document, scriptNodes };
}

function createFetch({
  innerTubeResponse = PLAYER_RESPONSE,
  innerTubeError = null,
  invalidJson = false,
  innerTubeOk = true,
} = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.includes('/youtubei/v1/player')) {
      if (innerTubeError) throw innerTubeError;
      if (!innerTubeOk) return { ok: false, status: 404, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => {
          if (invalidJson) throw new SyntaxError('Unexpected token');
          return innerTubeResponse;
        },
      };
    }
    if (url.endsWith('/captions.xml')) {
      return { ok: true, status: 200, text: async () => CAPTIONS_XML };
    }
    return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
  };
  return { fetch, calls };
}

function loadYouTubeRuntime({
  scripts = [],
  title = 'T - YouTube',
  heading = 'T',
  url = 'https://www.youtube.com/watch?v=abc123',
  ytcfg = undefined,
  innerTubeResponse,
  innerTubeError = null,
  invalidJson = false,
  innerTubeOk = true,
  fetchImpl = null,
} = {}) {
  const { document, scriptNodes } = createDocument({ scripts, title, heading });
  const observers = [];
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observing = false;
      observers.push(this);
    }
    observe() {
      this.observing = true;
    }
    disconnect() {
      this.observing = false;
    }
  }
  const timers = [];
  const trackedSetTimeout = (callback, delay) => {
    timers.push({ kind: 'timeout', delay });
    return setTimeout(callback, delay);
  };
  const trackedSetInterval = (callback, delay) => {
    timers.push({ kind: 'interval', delay });
    return setInterval(callback, delay);
  };
  const window = { location: { href: url }, ...(ytcfg ? { ytcfg } : {}) };
  const defaultFetch = createFetch({
    innerTubeResponse: innerTubeResponse === undefined ? PLAYER_RESPONSE : innerTubeResponse,
    innerTubeError,
    invalidJson,
    innerTubeOk,
  });
  const fetchState = fetchImpl ? { fetch: fetchImpl, calls: [] } : defaultFetch;
  const context = vm.createContext({
    window,
    document,
    URL,
    fetch: fetchState.fetch,
    DOMParser: class {
      parseFromString(xml) {
        return parseXml(xml);
      }
    },
    MutationObserver: FakeMutationObserver,
    setTimeout: trackedSetTimeout,
    clearTimeout,
    setInterval: trackedSetInterval,
    clearInterval,
    console: { log() {}, warn() {}, error() {} },
  });
  vm.runInContext(
    `${youtubeSource}\nObject.assign(globalThis, { extractYouTubeTranscript, ` +
      'getYouTubePlayerResponse, getYouTubeMetadata, createYouTubeFallback });',
    context
  );
  const appendScript = (text) => {
    const node = { tagName: 'SCRIPT', textContent: text };
    scriptNodes.push(node);
    for (const observer of observers) {
      if (observer.observing) observer.callback([{ addedNodes: [node] }]);
    }
    return node;
  };
  return {
    context,
    window,
    document,
    appendScript,
    scriptNodes,
    fetchCalls: fetchState.calls,
    timers,
  };
}

describe('YouTube player response lookup', () => {
  it('keeps the transcript extraction result when the response is already on window', async () => {
    const runtime = loadYouTubeRuntime();
    runtime.window.ytInitialPlayerResponse = PLAYER_RESPONSE;
    const result = await runtime.context.extractYouTubeTranscript();
    expect(result).toMatchObject({
      type: 'youtube-transcript',
      title: 'T',
      siteName: 'YouTube',
      byline: 'A',
      viewCount: '10',
      uploadDate: '2024-01-01',
      description: 'desc',
    });
    eq(result.data, EXPECTED_TRANSCRIPT);
    eq(runtime.fetchCalls.length, 1);
  });

  it('parses an immediate inline response without calling InnerTube', async () => {
    const runtime = loadYouTubeRuntime({ scripts: [PLAYER_SCRIPT] });
    const result = await runtime.context.extractYouTubeTranscript();
    eq(result.data, EXPECTED_TRANSCRIPT);
    eq(
      runtime.fetchCalls.some((call) => call.url.includes('/youtubei/v1/player')),
      false
    );
  });

  it('waits for a delayed inline script and extracts its transcript', async () => {
    const runtime = loadYouTubeRuntime({
      scripts: ['var ytInitialData = {contents:{}};', YTCFG_SCRIPT],
    });
    setTimeout(() => runtime.appendScript(PLAYER_SCRIPT), 30);
    const started = Date.now();
    const response = await runtime.context.getYouTubePlayerResponse();
    const elapsed = Date.now() - started;
    expect(response).toMatchObject({ videoDetails: { title: 'T' } });
    expect(elapsed).toBeLessThan(250);
    eq(runtime.fetchCalls.length, 0);
  });

  it('waits for delayed hydration that sets window.ytInitialPlayerResponse', async () => {
    const runtime = loadYouTubeRuntime({ scripts: [YTCFG_SCRIPT] });
    setTimeout(() => {
      runtime.window.ytInitialPlayerResponse = PLAYER_RESPONSE;
    }, 30);
    const started = Date.now();
    const response = await runtime.context.getYouTubePlayerResponse();
    const elapsed = Date.now() - started;
    expect(response).toMatchObject({ videoDetails: { title: 'T' } });
    expect(elapsed).toBeLessThan(250);
  });

  it('falls back quickly when the inline player marker is malformed', async () => {
    const runtime = loadYouTubeRuntime({
      scripts: ['var ytInitialPlayerResponse = {"broken":' + 'x'.repeat(200), YTCFG_SCRIPT],
      title: 'Bad - YouTube',
      heading: 'Bad',
      innerTubeOk: false,
    });
    const started = Date.now();
    const result = await runtime.context.extractYouTubeTranscript();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(900);
    eq(result.title, 'Bad');
    expect(result.data).toContain('No transcript available');
  });

  it('bounds the wait when the player marker is missing from the shell', async () => {
    const runtime = loadYouTubeRuntime({
      scripts: ['var ytInitialData = {contents:{}};', YTCFG_SCRIPT],
      title: 'Shell - YouTube',
      heading: 'Shell Title',
      innerTubeOk: false,
    });
    const started = Date.now();
    const result = await runtime.context.extractYouTubeTranscript();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(900);
    eq(result.title, 'Shell Title');
    expect(result.data).toContain('No transcript available');
  });

  it('skips polling and calls InnerTube immediately when no inline marker exists', async () => {
    const runtime = loadYouTubeRuntime({
      scripts: ['var unrelated = 1;'],
      ytcfg: { data_: { INNERTUBE_API_KEY: 'KEY123', INNERTUBE_CONTEXT: { client: {} } } },
    });
    const started = Date.now();
    const result = await runtime.context.extractYouTubeTranscript();
    const elapsed = Date.now() - started;
    eq(result.data, EXPECTED_TRANSCRIPT);
    expect(elapsed).toBeLessThan(100);
    expect(runtime.fetchCalls[0].url).toContain('/youtubei/v1/player');
    eq(
      runtime.timers.some((timer) => timer.kind === 'interval'),
      false
    );
    eq(
      runtime.timers.some((timer) => timer.delay < 1000),
      false
    );
  });

  it('returns metadata fallback without fetching when the URL has no video id', async () => {
    const runtime = loadYouTubeRuntime({
      scripts: [],
      url: 'https://www.youtube.com/watch',
      title: 'No id - YouTube',
      heading: 'Video Title',
    });
    const started = Date.now();
    const result = await runtime.context.extractYouTubeTranscript();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(100);
    eq(result.title, 'Video Title');
    eq(
      result.data,
      '## Video: Video Title\n\n**Note: No transcript available (captions are disabled or not found).**\n\n**Description:**\nNo description available.'
    );
    eq(runtime.fetchCalls.length, 0);
  });

  it('falls back to metadata when InnerTube config is unavailable', async () => {
    const runtime = loadYouTubeRuntime({
      scripts: [],
      title: 'Offline - YouTube',
      heading: 'Offline Title',
    });
    const result = await runtime.context.extractYouTubeTranscript();
    eq(result.title, 'Offline Title');
    eq(runtime.fetchCalls.length, 0);
    expect(result.data).toContain('No transcript available');
  });

  it('falls back to metadata when the InnerTube request fails', async () => {
    const runtime = loadYouTubeRuntime({
      scripts: [],
      ytcfg: { data_: { INNERTUBE_API_KEY: 'KEY123', INNERTUBE_CONTEXT: { client: {} } } },
      title: 'Failed - YouTube',
      heading: 'Failed Title',
      innerTubeError: new Error('network down'),
    });
    const result = await runtime.context.extractYouTubeTranscript();
    eq(result.title, 'Failed Title');
    expect(result.data).toContain('No transcript available');
    eq(runtime.fetchCalls.length, 1);
  });

  it('falls back to metadata when the InnerTube response is not valid JSON', async () => {
    const runtime = loadYouTubeRuntime({
      scripts: [],
      ytcfg: { data_: { INNERTUBE_API_KEY: 'KEY123', INNERTUBE_CONTEXT: { client: {} } } },
      title: 'Bad JSON - YouTube',
      heading: 'Bad JSON Title',
      invalidJson: true,
    });
    const result = await runtime.context.extractYouTubeTranscript();
    eq(result.title, 'Bad JSON Title');
    expect(result.data).toContain('No transcript available');
  });

  it('caps inline script scanning before very late scripts', async () => {
    const scripts = Array.from({ length: 200 }, (_, index) => `var filler${index} = ${index};`);
    scripts.push(PLAYER_SCRIPT);
    const runtime = loadYouTubeRuntime({
      scripts,
      ytcfg: { data_: { INNERTUBE_API_KEY: 'KEY123', INNERTUBE_CONTEXT: { client: {} } } },
      innerTubeResponse: null,
      innerTubeOk: false,
      title: 'Capped - YouTube',
      heading: 'Capped Title',
    });
    const result = await runtime.context.extractYouTubeTranscript();
    eq(result.title, 'Capped Title');
    expect(result.data).toContain('No transcript available');
    expect(runtime.fetchCalls[0].url).toContain('/youtubei/v1/player');
  });
});
