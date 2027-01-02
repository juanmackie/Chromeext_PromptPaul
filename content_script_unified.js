/**
 * @fileoverview Consolidated content extraction script. Includes Readability,
 *   Turndown, YouTube transcript extraction, and message listening.
 * @module contentScriptUnified
 */
(function () {
  const devTrace = (event, data = {}) => {
    try {
      window.__PROMPT_PAUL_DEV_TRACE__?.(event, data);
    } catch (_) {} // eslint-disable-line no-empty
  };
  // --- 1. SETUP & UTILS ---
  if (window.PROMPT_PAUL_LOADED) {
    console.log('PromptPaul: Content script already loaded, skipping registration.');
    return;
  }
  window.PROMPT_PAUL_LOADED = true;
  const queryText = (selector) => document.querySelector(selector)?.textContent?.trim() || '';
  const metaContent = (selector) => document.querySelector(selector)?.content?.trim() || '';
  let turndownService = null;
  function getTurndownService() {
    if (turndownService || typeof TurndownService === 'undefined') return turndownService;
    turndownService = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
    turndownService.remove(
      'script style noscript head img picture video audio iframe svg canvas map object embed'.split(
        ' '
      )
    );
    return turndownService;
  }
  // --- 2. VIDEO DETECTION ---
  function isVideoSite(url) {
    return /^(https?:\/\/)?(www\.)?(youtube|vimeo|loom|wistia)\.com/.test(url);
  }
  function youtubeHostAndPath(url) {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
      if (host !== 'youtube.com') return null;
      return { parsed, path: parsed.pathname || '' };
    } catch {
      return null;
    }
  }
  function isYouTubePage(url) {
    const youtubeLocation = youtubeHostAndPath(url);
    return Boolean(
      youtubeLocation &&
      ['/watch', '/live', '/shorts', '/embed'].some((prefix) =>
        youtubeLocation.path.startsWith(prefix)
      )
    );
  }
  function getYouTubeVideoId(url = window.location.href) {
    const youtubeLocation = youtubeHostAndPath(url);
    if (!youtubeLocation) return null;
    const videoId = youtubeLocation.parsed.searchParams.get('v');
    if (videoId) return videoId;
    const pathSegments = youtubeLocation.path.split('/').filter(Boolean);
    if (pathSegments.length >= 2 && ['live', 'shorts', 'embed'].includes(pathSegments[0]))
      return pathSegments[1];
    return null;
  }
  const YOUTUBE_CHANNEL_SELECTORS = ['#owner #channel-name a', 'ytd-channel-name a'];
  function getYouTubeChannelName() {
    return queryText(YOUTUBE_CHANNEL_SELECTORS[0]) || queryText(YOUTUBE_CHANNEL_SELECTORS[1]);
  }
  // --- 3. STRATEGY: VIDEO (UNIFIED) ---
  async function extractVideo() {
    const url = window.location.href;
    if (isYouTubePage(url)) return extractYouTubeTranscript();
    return extractVideoMetadata();
  }
  // --- 3a. YOUTUBE CONFIG HELPERS ---
  const YOUTUBE_SCRIPT_SCAN_LIMITS = Object.freeze({
    maxScripts: 200,
    maxChars: 8_000_000,
  });
  // Wait only when inline YouTube markers suggest hydration may still deliver a player response.
  const YOUTUBE_PLAYER_WAIT_MS = 300;
  const YOUTUBE_PLAYER_POLL_MS = 100;
  const YOUTUBE_INNERTUBE_TIMEOUT_MS = 1_500;
  function forEachYouTubeScript(selector, callback) {
    let scannedScripts = 0;
    let scannedChars = 0;
    for (const script of document.querySelectorAll(selector)) {
      if (scannedScripts >= YOUTUBE_SCRIPT_SCAN_LIMITS.maxScripts) break;
      const text = script.textContent;
      if (!text) continue;
      scannedScripts += 1;
      if (scannedChars + text.length > YOUTUBE_SCRIPT_SCAN_LIMITS.maxChars) {
        if (scannedChars >= YOUTUBE_SCRIPT_SCAN_LIMITS.maxChars) break;
        continue;
      }
      scannedChars += text.length;
      if (callback(text) === true) break;
    }
  }
  function getYouTubeConfig(key) {
    if (typeof window.ytcfg === 'function') return window.ytcfg(key);
    if (window.ytcfg?.data_?.[key] !== undefined) return window.ytcfg.data_[key];
    if (window.ytcfg?.get) return window.ytcfg.get(key);
    return null;
  }
  function extractYouTubeConfigFromScripts() {
    let apiKey = null;
    let contextStr = null;
    forEachYouTubeScript('script:not([src])', (text) => {
      if (!apiKey && text.includes('INNERTUBE_API_KEY')) {
        const match = text.match(/INNERTUBE_API_KEY["']?\s*[,=]\s*["']([^"']+)["']/);
        if (match) apiKey = match[1];
      }
      if (!contextStr && text.includes('INNERTUBE_CONTEXT')) {
        const match = text.match(/INNERTUBE_CONTEXT["']?\s*[,=]\s*({.+?});/);
        if (match) {
          try {
            contextStr = JSON.parse(match[1]);
          } catch (_) {} // eslint-disable-line no-empty
        }
      }
      return Boolean(apiKey && contextStr);
    });
    return apiKey && contextStr ? { apiKey, context: contextStr } : null;
  }
  async function fetchPlayerFromInnerTube(videoId) {
    let apiKey = getYouTubeConfig('INNERTUBE_API_KEY');
    let context = getYouTubeConfig('INNERTUBE_CONTEXT');
    if (!apiKey || !context) {
      const fallback = extractYouTubeConfigFromScripts();
      if (!fallback) return null;
      apiKey = fallback.apiKey;
      context = fallback.context;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller
      ? setTimeout(() => controller.abort(), YOUTUBE_INNERTUBE_TIMEOUT_MS)
      : null;
    try {
      const response = await fetch(
        `https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ context, videoId }),
          ...(controller ? { signal: controller.signal } : {}),
        }
      );
      if (!response?.ok) return null;
      try {
        return await response.json();
      } catch {
        return null;
      }
    } catch {
      return null;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }
  function parsePlayerResponseFromScript(text) {
    const match =
      text.match(/ytInitialPlayerResponse\s*=\s*({.+?});/) ||
      text.match(/var\s+ytInitialPlayerResponse\s*=\s*({.+?});/);
    if (!match?.[1]) return null;
    try {
      return JSON.parse(match[1]);
    } catch {
      return null;
    }
  }
  function scanYouTubePlayerScripts() {
    const scan = { playerResponse: null, hasMarker: false };
    forEachYouTubeScript('script', (text) => {
      if (text.includes('ytInitialPlayerResponse')) {
        scan.hasMarker = true;
        const playerResponse = parsePlayerResponseFromScript(text);
        if (playerResponse) {
          scan.playerResponse = playerResponse;
          return true;
        }
      }
      if (text.includes('ytInitialData') || text.includes('INNERTUBE')) scan.hasMarker = true;
      return false;
    });
    return scan;
  }
  function findPlayerResponseInScripts() {
    return scanYouTubePlayerScripts().playerResponse;
  }
  async function pollForPlayerResponse() {
    return new Promise((resolve) => {
      let settled = false;
      let observer = null;
      let pollTimer = null;
      let timeoutTimer = null;
      const finish = (playerResponse) => {
        if (settled) return;
        settled = true;
        if (observer) observer.disconnect();
        if (pollTimer) clearInterval(pollTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        resolve(playerResponse || null);
      };
      if (window.ytInitialPlayerResponse) {
        finish(window.ytInitialPlayerResponse);
        return;
      }
      if (typeof MutationObserver === 'function' && document.documentElement) {
        observer = new MutationObserver((records) => {
          if (settled) return;
          if (window.ytInitialPlayerResponse) {
            finish(window.ytInitialPlayerResponse);
            return;
          }
          for (const record of records) {
            for (const node of record.addedNodes || []) {
              if (!node) continue;
              const scripts =
                node.tagName === 'SCRIPT'
                  ? [node]
                  : typeof node.querySelectorAll === 'function'
                    ? node.querySelectorAll('script')
                    : [];
              for (const script of scripts) {
                const text = script.textContent || '';
                if (!text || text.length > YOUTUBE_SCRIPT_SCAN_LIMITS.maxChars) continue;
                const playerResponse = parsePlayerResponseFromScript(text);
                if (playerResponse) {
                  finish(playerResponse);
                  return;
                }
              }
            }
          }
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
      }
      pollTimer = setInterval(() => {
        if (settled) return;
        if (window.ytInitialPlayerResponse) {
          finish(window.ytInitialPlayerResponse);
          return;
        }
        const scriptResult = findPlayerResponseInScripts();
        if (scriptResult) finish(scriptResult);
      }, YOUTUBE_PLAYER_POLL_MS);
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        const playerResponse = window.ytInitialPlayerResponse || findPlayerResponseInScripts();
        finish(playerResponse);
      }, YOUTUBE_PLAYER_WAIT_MS);
      if (window.ytInitialPlayerResponse) finish(window.ytInitialPlayerResponse);
    });
  }
  async function getYouTubePlayerResponse() {
    if (window.ytInitialPlayerResponse) return window.ytInitialPlayerResponse;
    const scriptScan = scanYouTubePlayerScripts();
    if (scriptScan.playerResponse) return scriptScan.playerResponse;
    if (scriptScan.hasMarker) {
      const polled = await pollForPlayerResponse();
      if (polled) return polled;
    }
    const videoId = getYouTubeVideoId();
    return videoId ? await fetchPlayerFromInnerTube(videoId) : null;
  }
  async function extractYouTubeTranscript() {
    try {
      console.log('PromptPaul: Starting YouTube extraction for', window.location.href);
      const playerResponse = await getYouTubePlayerResponse();
      const metadata = getYouTubeMetadata(playerResponse);
      const captions =
        playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks ||
        playerResponse?.captions?.captionsRenderer?.captionTracks;
      if (!captions || captions.length === 0) return createYouTubeFallback(metadata);
      captions.sort((left, right) =>
        left.languageCode === 'en' ? -1 : right.languageCode === 'en' ? 1 : 0
      );
      const response = await fetch(captions[0].baseUrl);
      const xmlDocument = new DOMParser().parseFromString(await response.text(), 'text/xml');
      const transcriptLines = Array.from(xmlDocument.getElementsByTagName('text')).map((node) => {
        const text = node.textContent
          .replace(/&#39;/g, "'")
          .replace(/&quot;/g, '"')
          .trim();
        const startSec = parseFloat(node.getAttribute('start') || '0');
        const minutes = Math.floor(startSec / 60);
        const seconds = Math.floor(startSec % 60);
        return `[${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}] ${text}`;
      });
      let formattedContent = `## Video: ${metadata.title}\n**Channel:** ${metadata.byline}  \n`;
      if (metadata.uploadDate) formattedContent += `**Published:** ${metadata.uploadDate}  \n`;
      if (metadata.viewCount) formattedContent += `**Views:** ${metadata.viewCount}  \n\n`;
      formattedContent += `### Transcript\n\n${transcriptLines.join('\n')}`;
      return { ...metadata, type: 'youtube-transcript', data: formattedContent };
    } catch (error) {
      console.error('PromptPaul: YouTube extraction error:', error);
      return createYouTubeFallback(null);
    }
  }
  function getYouTubeMetadata(playerResponse) {
    const videoDetails = playerResponse?.videoDetails || {};
    const microformat = playerResponse?.microformat?.playerMicroformatRenderer || {};
    const domTitle =
      queryText('h1.ytd-watch-metadata yt-formatted-string') ||
      queryText('h1.title yt-formatted-string');
    const channelDom = getYouTubeChannelName();
    const authorMeta = metaContent('meta[name="author"]') || queryText('[itemprop="author"]');
    const cleanedDocumentTitle = (document.title || '').replace(/\s*-\s*YouTube\s*$/i, '').trim();
    return {
      title:
        videoDetails.title ||
        metaContent('meta[property="og:title"]') ||
        domTitle ||
        cleanedDocumentTitle ||
        'YouTube video',
      siteName: 'YouTube',
      byline: videoDetails.author || channelDom || authorMeta || '',
      viewCount: videoDetails.viewCount ? parseInt(videoDetails.viewCount).toLocaleString() : '',
      uploadDate: microformat.publishDate || '',
      description:
        videoDetails.shortDescription || metaContent('meta[property="og:description"]') || '',
    };
  }
  function createYouTubeFallback(metadataInput) {
    const metadata = metadataInput || getYouTubeMetadata(null);
    return {
      ...metadata,
      data: [
        `## Video: ${metadata.title}`,
        '',
        '**Note: No transcript available (captions are disabled or not found).**',
        '',
        '**Description:**',
        `${metadata.description || 'No description available.'}`,
      ].join('\n'),
    };
  }
  function extractVideoMetadata() {
    const videoElement = document.querySelector('video');
    if (!videoElement) return null;
    console.log('PromptPaul: Video tag detected, extracting metadata...');
    const openGraphTitle = metaContent('meta[property="og:title"]');
    const openGraphSiteName = metaContent('meta[property="og:site_name"]');
    const openGraphDescription = metaContent('meta[property="og:description"]');
    const author = metaContent('meta[name="author"]') || queryText('[itemprop="author"]');
    const siteName = openGraphSiteName || window.location.hostname.replace('www.', '');
    return {
      type: 'universal-video',
      title: openGraphTitle || document.title,
      siteName,
      byline: author || '',
      excerpt: openGraphDescription || '',
      data: [
        `## Video found on ${siteName}`,
        '',
        `**Title:** ${openGraphTitle || document.title}`,
        `**Description:** ${openGraphDescription || 'No description available.'}`,
        '',
        '*Note: Transcript extraction is only supported for YouTube.*',
      ].join('\n'),
    };
  }
  // --- 4. STRATEGY: READABILITY ---
  function extractReadability() {
    if (typeof Readability === 'undefined') return null;
    try {
      const article = new Readability(document.cloneNode(true)).parse();
      if (!article || !article.content) return null;
      const result = {
        title: article.title,
        siteName: article.siteName || '',
        byline: article.byline || '',
        excerpt: article.excerpt || '',
        lang: article.lang || '',
        canonicalUrl: getCanonicalUrl(),
        publishedTime: getPublishedTime(),
      };
      const converter = getTurndownService();
      if (converter) {
        const markdown = converter.turndown(article.content);
        if (markdown.length > 50)
          return { ...result, type: 'readability-markdown', data: markdown };
      }
      if (article.textContent.length > 50)
        return { ...result, type: 'readability-text', data: article.textContent.trim() };
    } catch (error) {
      console.warn('PromptPaul: Readability failed', error);
    }
    return null;
  }
  // --- 4a. STRATEGY: FALLBACK (web2md-style) ---
  const FALLBACK_NOISE_SELECTOR =
    'script, style, noscript, nav, header, footer, aside, .sidebar, .side, .ads, ' +
    '.advertisement, .social, .share, #header, #footer, #sidebar';
  function extractFallback() {
    const converter = getTurndownService();
    if (!converter) return null;
    try {
      const clone = document.body.cloneNode(true);
      clone.querySelectorAll(FALLBACK_NOISE_SELECTOR).forEach((element) => element.remove());
      const markdown = converter.turndown(clone.innerHTML);
      if (markdown.length > 100) {
        return {
          type: 'fallback-markdown',
          title: document.title,
          siteName: window.location.hostname.replace('www.', ''),
          lang: document.documentElement?.lang || '',
          data: markdown,
        };
      }
    } catch (error) {
      console.warn('PromptPaul: Fallback extraction failed', error);
    }
    return null;
  }
  // --- 4b. PLATFORM DETECTION ---
  function detectPlatform(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      return null;
    }
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    const path = parsed.pathname;
    if (isYouTubePage(url)) {
      return {
        platform: 'youtube',
        label: 'YouTube video',
        title: document.title.replace(/\s*-\s*YouTube\s*$/i, '').trim(),
        channel: getYouTubeChannelName(),
        currentTimeSeconds: getCurrentVideoTime(),
        durationSeconds: getCurrentVideoDuration(),
        chapterTitles: getYouTubeChapterTitles(),
        videoId: getYouTubeVideoId(),
      };
    }
    if (host === 'mail.google.com') return { platform: 'gmail', label: 'Gmail' };
    if (host === 'reddit.com' || host.endsWith('.reddit.com')) {
      const subreddit = path.match(/^\/r\/([^/]+)\/comments\//)?.[1];
      if (subreddit)
        return { platform: 'reddit', label: 'Reddit thread', subreddit, permalink: path };
    }
    if (host === 'github.com') {
      const match = path.match(
        /^\/([^/]+)\/(?!$)([^/]+)?(?:\/(tree|issues|pull|discussions)(?:\/([^/?#]+))?)?/
      );
      const kind = match?.[3] === 'issues' ? 'issues' : match?.[3] === 'pull' ? 'pull' : null;
      const number = (kind === 'issues' || kind === 'pull') && match[4] ? match[4] : '';
      return {
        platform: 'github',
        label: 'GitHub',
        githubKind: kind,
        githubOwner: match ? match[1] : '',
        githubRepo: match?.[2] || '',
        githubNumber: number,
      };
    }
    if (host === 'docs.google.com') {
      if (path.startsWith('/document/')) return { platform: 'google-docs', label: 'Google Docs' };
      if (path.startsWith('/spreadsheets/'))
        return { platform: 'google-sheets', label: 'Google Sheets' };
      if (path.startsWith('/presentation/'))
        return { platform: 'google-slides', label: 'Google Slides' };
    }
    if (host.endsWith('arxiv.org') && (path.startsWith('/abs/') || path.startsWith('/pdf/'))) {
      const arxivId = path.match(/\/(\d+\.\d+)/)?.[1] || '';
      return {
        platform: 'arxiv',
        label: 'arXiv paper',
        arxivId,
        absUrl: `https://arxiv.org/abs/${arxivId}`,
        pdfUrl: `https://arxiv.org/pdf/${arxivId}`,
      };
    }
    if (path.endsWith('.pdf')) return { platform: 'pdf', label: 'PDF document' };
    if (host.endsWith('wikipedia.org'))
      return { platform: 'wikipedia', label: 'Wikipedia article' };
    if (
      /^(news|n\.news|m\.news)\./i.test(host) ||
      /\.(reuters|apnews|bbc|cnn|nytimes|washingtonpost|wsj|bloomberg|theguardian)\./i.test(host)
    )
      return { platform: 'news', label: 'News article' };
    if (/(amazon|ebay|walmart|target|bestbuy|etsy)\./i.test(host))
      return { platform: 'shopping', label: 'Shopping page' };
    if (/(booking|airbnb|expedia|tripadvisor|kayak|skyscanner)\./i.test(host))
      return { platform: 'travel', label: 'Travel page' };
    return null;
  }
  function getCurrentVideoTime() {
    const video = document.querySelector('video');
    return video && Number.isFinite(video.currentTime) ? Math.floor(video.currentTime) : null;
  }
  function getCurrentVideoDuration() {
    const video = document.querySelector('video');
    return video && Number.isFinite(video.duration) ? Math.floor(video.duration) : 0;
  }
  function getYouTubeChapterTitles() {
    return Array.from(
      document.querySelectorAll('ytd-macro-markers-list-item-renderer h4, ytd-chapter-renderer h4')
    )
      .map((element) => (element.textContent || '').trim())
      .filter(Boolean)
      .slice(0, 12);
  }
  function determineReadStrategy(input) {
    if (input.adapterMatched) return 'adapter';
    if (input.hasCanvas) return 'hybrid';
    if (input.hasVideo || input.hasDenseInteractiveUi) return 'hybrid';
    if (input.textLength < 500 && input.imageCount > 0) return 'vision';
    return 'dom';
  }
  const PAGE_SIGNAL_SELECTOR = 'pre, code, table, li, p, a, canvas, video, h1, h2, h3, h4, h5, h6';
  function countPageSignals() {
    const counts = {
      codeBlockCount: 0,
      tableCount: 0,
      listItemCount: 0,
      headingCount: 0,
      paragraphCount: 0,
      linkCount: 0,
      canvasCount: 0,
      videoCount: 0,
      contentEditableCount: 0,
    };
    if (typeof document.querySelectorAll === 'function') {
      const matched = document.querySelectorAll(PAGE_SIGNAL_SELECTOR);
      const editable = document.querySelectorAll('[contenteditable]');
      if (matched.length > 0 || editable.length > 0 || !document.getElementsByTagName) {
        for (let index = 0; index < matched.length; index += 1) {
          const tag =
            matched[index].localName || String(matched[index].tagName || '').toLowerCase();
          if (tag === 'pre' || tag === 'code') counts.codeBlockCount += 1;
          else if (tag === 'table') counts.tableCount += 1;
          else if (tag === 'li') counts.listItemCount += 1;
          else if (tag === 'p') counts.paragraphCount += 1;
          else if (tag === 'a') counts.linkCount += 1;
          else if (tag === 'canvas') counts.canvasCount += 1;
          else if (tag === 'video') counts.videoCount += 1;
          else if (tag.length === 2 && tag[0] === 'h' && tag[1] >= '1' && tag[1] <= '6')
            counts.headingCount += 1;
        }
        counts.contentEditableCount = editable.length;
        return counts;
      }
    }
    const elements = document.getElementsByTagName('*');
    for (let index = 0; index < elements.length; index += 1) {
      const element = elements[index];
      const tag = element.localName || '';
      if (tag === 'pre' || tag === 'code') counts.codeBlockCount += 1;
      else if (tag === 'table') counts.tableCount += 1;
      else if (tag === 'li') counts.listItemCount += 1;
      else if (tag === 'p') counts.paragraphCount += 1;
      else if (tag === 'a') counts.linkCount += 1;
      else if (tag === 'canvas') counts.canvasCount += 1;
      else if (tag === 'video') counts.videoCount += 1;
      else if (tag.length === 2 && tag[0] === 'h' && tag[1] >= '1' && tag[1] <= '6')
        counts.headingCount += 1;
      if (element.hasAttribute('contenteditable')) counts.contentEditableCount += 1;
    }
    return counts;
  }
  function collectPageSignals(url, platformInfo, bodyText) {
    const text = String(bodyText || '');
    const platform = platformInfo?.platform || null;
    const {
      codeBlockCount,
      tableCount,
      listItemCount,
      headingCount,
      paragraphCount,
      linkCount,
      canvasCount,
      videoCount,
      contentEditableCount,
    } = countPageSignals();
    const imageCount = document.images.length;
    const hasCanvas = canvasCount > 2;
    const hasVideo = videoCount > 0;
    const hasDenseInteractiveUi = contentEditableCount > 5;
    const adapterMatched = Boolean(platformInfo);
    const isCodeHeavy =
      platform === 'github' ||
      platform === 'gitlab' ||
      codeBlockCount > 4 ||
      (linkCount > 80 && codeBlockCount > 1) ||
      /(code|docs|developer|api|reference)/i.test(url || '');
    const isTableHeavy = platform === 'google-sheets' || tableCount > 2;
    const isListHeavy = listItemCount > 20 || (listItemCount > 8 && text.length < 5000);
    const isArticleLike =
      platform === 'news' ||
      platform === 'wikipedia' ||
      platform === 'arxiv' ||
      platform === 'pdf' ||
      (text.length > 1200 && headingCount <= 20 && !isCodeHeavy && !isTableHeavy);
    return {
      adapterMatched,
      hasCanvas,
      hasVideo,
      hasDenseInteractiveUi,
      textLength: text.length,
      imageCount,
      platform,
      codeBlockCount,
      tableCount,
      listItemCount,
      headingCount,
      paragraphCount,
      linkCount,
      isCodeHeavy,
      isTableHeavy,
      isListHeavy,
      isArticleLike,
    };
  }
  function normalizeExtractionText(text) {
    const source = String(text || '');
    if (
      source.indexOf('\r') === -1 &&
      source.indexOf('\u0000') === -1 &&
      source.indexOf('\n\n\n\n') === -1
    )
      return source.trim();
    return source
      .split('\u0000')
      .join('')
      .replace(/\r\n/g, '\n')
      .replace(/\n{4,}/g, '\n\n\n')
      .trim();
  }
  const MD_WS = (code) =>
    code === 32 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff;
  function countMarkdownStructure(text) {
    const length = text.length;
    let headingCount = 0;
    let fenceCount = 0;
    let tableCount = 0;
    let listItemCount = 0;
    let quoteCount = 0;
    let lineFeedCount = 0;
    let listAllowedFrom = 0;
    let quoteAllowedFrom = 0;
    let nextNonWhitespace = -1;
    let lineStart = 0;
    while (lineStart <= length) {
      let lineEnd = lineStart;
      while (lineEnd < length) {
        const code = text.charCodeAt(lineEnd);
        if (code === 0x0a) {
          lineFeedCount += 1;
          break;
        }
        if (code === 0x0d || code === 0x2028 || code === 0x2029) break;
        lineEnd += 1;
      }
      const first = lineStart < length ? text.charCodeAt(lineStart) : -1;
      if (first === 0x23) {
        let hashes = 0;
        while (
          lineStart + hashes < length &&
          text.charCodeAt(lineStart + hashes) === 0x23 &&
          hashes <= 6
        )
          hashes += 1;
        if (
          hashes >= 1 &&
          hashes <= 6 &&
          lineStart + hashes < length &&
          MD_WS(text.charCodeAt(lineStart + hashes))
        )
          headingCount += 1;
      } else if (
        first === 0x60 &&
        text.charCodeAt(lineStart + 1) === 0x60 &&
        text.charCodeAt(lineStart + 2) === 0x60
      ) {
        fenceCount += 1;
      }
      if (lineEnd - lineStart >= 2 && first === 0x7c && text.charCodeAt(lineEnd - 1) === 0x7c)
        tableCount += 1;
      const firstIsWhitespace = first !== -1 && MD_WS(first);
      const firstCouldBeList =
        first === 0x2d || first === 0x2a || first === 0x2b || (first >= 0x30 && first <= 0x39);
      const firstCouldBeQuote = first === 0x3e;
      const mayStartMarker = firstIsWhitespace || firstCouldBeList || firstCouldBeQuote;
      if (mayStartMarker && (lineStart >= listAllowedFrom || lineStart >= quoteAllowedFrom)) {
        let cursor;
        if (nextNonWhitespace >= lineStart) cursor = nextNonWhitespace;
        else {
          cursor = lineStart;
          while (cursor < length && MD_WS(text.charCodeAt(cursor))) cursor += 1;
          nextNonWhitespace = cursor;
        }
        const cursorCode = cursor < length ? text.charCodeAt(cursor) : -1;
        if (
          lineStart >= listAllowedFrom &&
          cursor < length &&
          (cursorCode === 0x2d ||
            cursorCode === 0x2a ||
            cursorCode === 0x2b ||
            (cursorCode >= 0x30 && cursorCode <= 0x39))
        ) {
          const marker = text.charCodeAt(cursor);
          let markerEnd = -1;
          if (marker === 0x2d || marker === 0x2a || marker === 0x2b) markerEnd = cursor + 1;
          else if (marker >= 0x30 && marker <= 0x39) {
            let digitsEnd = cursor + 1;
            while (digitsEnd < length) {
              const code = text.charCodeAt(digitsEnd);
              if (code < 0x30 || code > 0x39) break;
              digitsEnd += 1;
            }
            if (digitsEnd < length && text.charCodeAt(digitsEnd) === 0x2e)
              markerEnd = digitsEnd + 1;
          }
          if (markerEnd !== -1 && markerEnd < length && MD_WS(text.charCodeAt(markerEnd))) {
            listItemCount += 1;
            let end = markerEnd + 1;
            while (end < length && MD_WS(text.charCodeAt(end))) end += 1;
            listAllowedFrom = end;
          }
        }
        if (lineStart >= quoteAllowedFrom && cursorCode === 0x3e) {
          const markerEnd = cursor + 1;
          if (markerEnd < length && MD_WS(text.charCodeAt(markerEnd))) {
            quoteCount += 1;
            let end = markerEnd + 1;
            while (end < length && MD_WS(text.charCodeAt(end))) end += 1;
            quoteAllowedFrom = end;
          }
        }
      }
      if (lineEnd >= length) break;
      if (
        text.charCodeAt(lineEnd) === 0x0d &&
        lineEnd + 1 < length &&
        text.charCodeAt(lineEnd + 1) === 0x0a
      ) {
        lineFeedCount += 1;
        lineStart = lineEnd + 2;
      } else lineStart = lineEnd + 1;
    }
    let inlineCodeCount = 0;
    let backtick = text.indexOf('`');
    while (backtick !== -1) {
      let cursor = backtick + 1;
      while (cursor < length) {
        const code = text.charCodeAt(cursor);
        if (code === 0x60 || code === 0x0a) break;
        cursor += 1;
      }
      if (cursor >= length) break;
      if (text.charCodeAt(cursor) === 0x60 && cursor > backtick + 1) {
        inlineCodeCount += 1;
        backtick = text.indexOf('`', cursor + 1);
      } else if (text.charCodeAt(cursor) === 0x0a) {
        backtick = text.indexOf('`', cursor + 1);
      } else {
        backtick = text.indexOf('`', backtick + 1);
      }
    }
    return {
      headingCount,
      fenceCount,
      tableCount,
      listItemCount,
      quoteCount,
      inlineCodeCount,
      lineFeedCount,
    };
  }
  function getCanonicalUrl() {
    return document.querySelector('link[rel="canonical"]')?.href || '';
  }
  function getPublishedTime() {
    return (
      metaContent('meta[property="article:published_time"]') ||
      metaContent('meta[name="article:published_time"]') ||
      metaContent('meta[name="date"]') ||
      metaContent('meta[property="og:published_time"]')
    );
  }
  function buildExtractionReason(source, signals) {
    if (source === 'readability') {
      if (signals.isArticleLike) return 'Article-like page favored Readability.';
      return signals.isCodeHeavy || signals.isTableHeavy || signals.isListHeavy
        ? 'Readability still produced the cleaner narrative text.'
        : 'Readability produced the most coherent text extraction.';
    }
    if (signals.isCodeHeavy) return 'Fallback kept code and link structure on a code-heavy page.';
    if (source === 'adapter')
      return 'Structured platform adapter preserved thread or feed context.';
    if (signals.isTableHeavy) return 'Fallback preserved tables and structured content better.';
    if (signals.isListHeavy) return 'Fallback retained list structure better than Readability.';
    if (signals.isArticleLike) return 'Fallback won despite the page reading like an article.';
    return 'Fallback preserved more usable structure.';
  }
  function scoreExtractionCandidate(candidate, source, signals) {
    const content = normalizeExtractionText(candidate?.data || '');
    if (!content) {
      return {
        source,
        score: Number.NEGATIVE_INFINITY,
        content,
        contentLength: 0,
        reason: 'Empty content',
        candidate,
      };
    }
    const structure = countMarkdownStructure(content);
    let score = content.length + Math.min(structure.lineFeedCount + 1, 200) * 2;
    score +=
      structure.headingCount * 180 +
      structure.fenceCount * 260 +
      structure.tableCount * 45 +
      structure.listItemCount * 30 +
      structure.quoteCount * 25 +
      structure.inlineCodeCount * 8;
    if (source === 'readability') {
      score += signals.isArticleLike ? 320 : 80;
      score += signals.textLength > 2000 ? 120 : 0;
      score -= signals.isCodeHeavy ? 220 : 0;
      score -= signals.isTableHeavy ? 120 : 0;
      score -= signals.isListHeavy && !signals.isArticleLike ? 60 : 0;
    } else if (source === 'adapter') {
      score += ADAPTER_SCORE_BONUS;
    } else {
      score += signals.isCodeHeavy ? 320 : 0;
      score += signals.isTableHeavy ? 220 : 0;
      score += signals.isListHeavy ? 140 : 0;
      score -= signals.isArticleLike ? 140 : 0;
      score += signals.platform === 'github' ? 120 : 0;
    }
    if (content.length < 120) score -= 500;
    if (content.length < 400) score -= 150;
    if (content.length > 15000) score += 60;
    return {
      source,
      score,
      content,
      contentLength: content.length,
      reason: buildExtractionReason(source, signals),
      candidate,
    };
  }
  function chooseExtractionResult(
    readabilityResult,
    fallbackResult,
    signals,
    adapterCandidate = null
  ) {
    const scored = [
      readabilityResult && scoreExtractionCandidate(readabilityResult, 'readability', signals),
      fallbackResult && scoreExtractionCandidate(fallbackResult, 'fallback', signals),
      adapterCandidate && scoreExtractionCandidate(adapterCandidate, 'adapter', signals),
    ]
      .filter(Boolean)
      .sort((left, right) => right.score - left.score || right.contentLength - left.contentLength);
    return scored[0] || null;
  }
  // --- 4b-2. SITE ADAPTERS (shared formatters) ---
  const {
    SITE_EXTRACTOR_CAPS: ADAPTER_CAPS,
    clampExtractorText,
    clampInlineText,
    formatRedditThread,
    formatGitHubMetadata,
    formatFeedXml,
  } = globalThis.PromptPaulSiteFormatters;
  const FEED_XML_EDGE_CHARS = 1024;
  function isFeedRootName(name) {
    return /^(rss|feed)$/i.test(String(name || ''));
  }
  function isXmlNameStart(code) {
    return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
  }
  function isXmlNamePart(code) {
    return (
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      (code >= 0x30 && code <= 0x39) ||
      code === 0x5f ||
      code === 0x3a ||
      code === 0x2e ||
      code === 0x2d
    );
  }
  function hasBalancedFeedRoot(source, rootName) {
    const length = source.length;
    const stack = [];
    let rootClosed = false;
    let searchFrom = 0;
    while (searchFrom < length) {
      const tagStart = source.indexOf('<', searchFrom);
      if (tagStart === -1) break;
      let cursor = tagStart + 1;
      let closing = false;
      if (source.charCodeAt(cursor) === 0x2f) {
        closing = true;
        cursor += 1;
      }
      const first = source.charCodeAt(cursor);
      if (isXmlNameStart(first)) {
        const nameStart = cursor;
        cursor += 1;
        while (cursor < length && isXmlNamePart(source.charCodeAt(cursor))) cursor += 1;
        const name = source.slice(nameStart, cursor).toLowerCase();
        let closed = false;
        while (cursor < length) {
          const code = source.charCodeAt(cursor);
          if (code === 0x3e) {
            closed = true;
            break;
          }
          if (code === 0x22 || code === 0x27) {
            const quote = code;
            cursor += 1;
            while (cursor < length && source.charCodeAt(cursor) !== quote) cursor += 1;
            if (cursor >= length) break;
            cursor += 1;
            continue;
          }
          if (code === 0x3c) break;
          cursor += 1;
        }
        if (!closed) {
          searchFrom = tagStart + 1;
          continue;
        }
        const tagEnd = cursor;
        if (closing) {
          if (!stack.length || stack.pop() !== name) return false;
          if (!stack.length) {
            if (rootClosed || name !== rootName) return false;
            rootClosed = true;
          }
        } else {
          if (rootClosed || (!stack.length && name !== rootName)) return false;
          let selfClosingEnd = tagEnd - 1;
          while (selfClosingEnd > tagStart) {
            const code = source.charCodeAt(selfClosingEnd);
            if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) selfClosingEnd -= 1;
            else break;
          }
          if (source.charCodeAt(selfClosingEnd) === 0x2f) {
            if (!stack.length) rootClosed = true;
          } else stack.push(name);
        }
        searchFrom = tagEnd + 1;
        continue;
      }
      if (first === 0x3f) {
        const end = source.indexOf('?>', cursor + 1);
        searchFrom = end === -1 ? tagStart + 1 : end + 2;
        continue;
      }
      if (first === 0x21) {
        if (source.startsWith('<!--', tagStart)) {
          const end = source.indexOf('-->', tagStart + 4);
          searchFrom = end === -1 ? tagStart + 1 : end + 3;
          continue;
        }
        if (source.startsWith('<![CDATA[', tagStart)) {
          const end = source.indexOf(']]>', tagStart + 9);
          searchFrom = end === -1 ? tagStart + 1 : end + 3;
          continue;
        }
        if (source.startsWith('<!DOCTYPE', tagStart)) {
          const end = source.indexOf('>', tagStart + 9);
          searchFrom = end === -1 ? tagStart + 1 : end + 1;
          continue;
        }
      }
      searchFrom = tagStart + 1;
    }
    return rootClosed && stack.length === 0;
  }
  function isFeedXmlSource(xmlText) {
    let source = String(xmlText || '');
    if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
    const head = source.slice(0, FEED_XML_EDGE_CHARS);
    const rootMatch = head.match(
      /^\s*(?:(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)\s*)*(<(rss|feed)(?=[\s>/]))/i
    );
    if (!rootMatch) return false;
    const rootName = rootMatch[2].toLowerCase();
    const tail = source.slice(-FEED_XML_EDGE_CHARS);
    if (!new RegExp(`</${rootName}\\s*>\\s*(?:<!--[\\s\\S]*?-->\\s*)*$`, 'i').test(tail))
      return false;
    return hasBalancedFeedRoot(source, rootName);
  }
  function getFeedDocumentXml() {
    const contentType = String(document.contentType || '').toLowerCase();
    const xmlContentType = /(?:xml|rss|atom)/i.test(contentType);
    const root = document.documentElement;
    if (xmlContentType) {
      if (root && isFeedRootName(root.nodeName)) return root.outerHTML;
      const viewerRoot = document.querySelector('#webkit-xml-viewer-source-xml')?.firstElementChild;
      if (viewerRoot && isFeedRootName(viewerRoot.nodeName)) return viewerRoot.outerHTML;
      return '';
    }
    if (contentType !== 'text/plain') return '';
    const body = document.body;
    if (!body || body.children?.length !== 1) return '';
    const pre = body.firstElementChild;
    if (!pre || pre.nodeName !== 'PRE' || pre.children?.length) return '';
    const xmlText = String(pre.textContent || '');
    return isFeedXmlSource(xmlText) ? xmlText : '';
  }
  function collectRedditThread(platformInfo) {
    const postElement = document.querySelector('shreddit-post');
    if (!postElement) return null;
    const scoreRaw = parseInt(postElement.getAttribute('score'), 10);
    const thread = {
      post: {
        title: clampInlineText(
          postElement.getAttribute('post-title') || queryText('h1') || '',
          ADAPTER_CAPS.itemText
        ),
        author: clampInlineText(postElement.getAttribute('author'), 100),
        subreddit:
          platformInfo?.subreddit ||
          clampInlineText(postElement.getAttribute('subreddit-prefixed-name'), 100),
        score: Number.isFinite(scoreRaw) ? scoreRaw : undefined,
        body: clampExtractorText(
          postElement.querySelector('[slot="text-body"]')?.innerText || '',
          ADAPTER_CAPS.itemText
        ),
      },
      comments: [],
    };
    const seenBodies = new Set();
    for (const commentElement of document.querySelectorAll('shreddit-comment')) {
      if (thread.comments.length >= ADAPTER_CAPS.redditComments) break;
      const text = clampInlineText(
        commentElement.querySelector('[slot="comment"]')?.innerText || '',
        ADAPTER_CAPS.itemText
      );
      if (!text || seenBodies.has(text)) continue;
      seenBodies.add(text);
      const depthRaw = parseInt(commentElement.getAttribute('depth'), 10);
      const scoreValue = parseInt(commentElement.getAttribute('score'), 10);
      thread.comments.push({
        author: clampInlineText(commentElement.getAttribute('author'), 100),
        score: Number.isFinite(scoreValue) ? scoreValue : undefined,
        depth: Number.isFinite(depthRaw) ? depthRaw : 0,
        body: text,
      });
    }
    const formattedText = formatRedditThread(thread);
    return formattedText
      ? {
          type: 'adapter-reddit',
          title: thread.post.title || document.title,
          siteName: 'Reddit',
          data: formattedText,
        }
      : null;
  }
  function collectGitHubMetadataFields(platformInfo) {
    const fields = [];
    const kind = platformInfo?.githubKind || null;
    const queryTextList = (selector, limit) =>
      Array.from(document.querySelectorAll(selector))
        .slice(0, limit)
        .map((element) => (element.textContent || '').trim())
        .filter(Boolean);
    const pushField = (label, value, cap = ADAPTER_CAPS.itemText) => {
      const text = clampInlineText(value, cap);
      if (text) fields.push([label, text]);
    };
    if (kind === 'issues' || kind === 'pull') {
      if (platformInfo.githubOwner && platformInfo.githubRepo) {
        fields.push([
          kind === 'pull' ? 'Pull request' : 'Issue',
          `#${platformInfo.githubNumber || '?'} in ${platformInfo.githubOwner}/${platformInfo.githubRepo}`,
        ]);
      }
      pushField('Title', queryText('bdi.js-issue-title, .js-issue-title, h1 .markdown-title'));
      pushField('State', queryText('.State, span.State'), 40);
      pushField('Author', queryText('a.author'), 100);
      const labels = queryTextList('.IssueLabel', 8);
      if (labels.length) fields.push(['Labels', labels.join(', ')]);
      return { kind, fields };
    }
    if (platformInfo.githubOwner && platformInfo.githubRepo) {
      fields.push(['Repository', `${platformInfo.githubOwner}/${platformInfo.githubRepo}`]);
    }
    pushField('Description', queryText('[itemprop="about"], .repo-description p, p.f4.my-3'));
    const visibility =
      queryTextList('span.Label').find((label) => /^(public|private)$/i.test(label)) || '';
    pushField('Visibility', visibility, 20);
    pushField('Language', queryText('[itemprop="programmingLanguage"]'), 60);
    pushField('Stars', queryText('#repo-stars-counter-star, #repo-stars-counter'), 20);
    const topics = queryTextList('a.topic-tag', 6);
    if (topics.length) fields.push(['Topics', topics.join(', ')]);
    return { kind: 'repo', fields };
  }
  // --- 5. MAIN ROUTER (TWO-PASS COMPARISON) ---
  const ADAPTER_SCORE_BONUS = 1500;
  function extractPlatformAdapter(platformInfo) {
    try {
      const feedXml = getFeedDocumentXml();
      if (feedXml) {
        const feedMarkdown = formatFeedXml(feedXml);
        return feedMarkdown
          ? {
              type: 'adapter-feed',
              title: document.title,
              siteName: window.location.hostname.replace('www.', ''),
              data: feedMarkdown,
            }
          : null;
      }
      if (platformInfo?.platform === 'reddit') return collectRedditThread(platformInfo);
    } catch (error) {
      console.warn('PromptPaul: Platform adapter failed, falling back', error);
    }
    return null;
  }
  async function getUnifiedContent() {
    const url = window.location.href;
    const platformInfo = detectPlatform(url);
    const platform = platformInfo?.platform || null;
    const bodyText = document.body?.innerText || '';
    const pageSignals = collectPageSignals(url, platformInfo, bodyText);
    const readStrategy = determineReadStrategy(pageSignals);
    const traceCompleted = (data) => devTrace('content_extraction_completed', { url, ...data });
    devTrace('content_extraction_started', {
      url,
      platform,
      bodyChars: bodyText.length,
      readStrategy,
    });
    if (isVideoSite(url)) {
      const videoResult = await extractVideo();
      if (videoResult) {
        traceCompleted({
          source: 'video',
          success: true,
          contentChars: String(videoResult.data || '').length,
        });
        return {
          ...videoResult,
          platform,
          platformInfo,
          readStrategy,
          extractionSource: 'video',
          extractionReason: 'Video pages use transcript or metadata extraction.',
        };
      }
    }
    const adapterCandidate = extractPlatformAdapter(platformInfo);
    if (adapterCandidate?.type === 'adapter-feed') {
      const scored = scoreExtractionCandidate(adapterCandidate, 'adapter', pageSignals);
      console.log(
        `PromptPaul: Using adapter (${scored.contentLength} chars, score ${scored.score}) - ${scored.reason}`
      );
      traceCompleted({
        source: 'adapter',
        success: true,
        contentChars: String(adapterCandidate.data || '').length,
        score: scored.score,
        reason: scored.reason,
      });
      return {
        ...adapterCandidate,
        platform,
        platformInfo,
        readStrategy,
        extractionSource: 'adapter',
        extractionReason: scored.reason,
      };
    }
    const readabilityResult = extractReadability();
    const fallbackResult = extractFallback();
    const chosen = chooseExtractionResult(
      readabilityResult,
      fallbackResult,
      pageSignals,
      adapterCandidate
    );
    if (!chosen) {
      traceCompleted({
        success: false,
        source: null,
        readabilityAvailable: Boolean(readabilityResult),
        fallbackAvailable: Boolean(fallbackResult),
        adapterAvailable: Boolean(adapterCandidate),
      });
      return {
        success: false,
        error: 'Extraction failed',
        platform: null,
        platformInfo: null,
        readStrategy,
        extractionSource: null,
      };
    }
    console.log(
      `PromptPaul: Using ${chosen.source} (${chosen.contentLength} chars, score ${chosen.score}) - ${chosen.reason}`
    );
    let finalCandidate = chosen.candidate;
    if (platformInfo?.platform === 'github' && finalCandidate?.data) {
      const metaBlock = formatGitHubMetadata(collectGitHubMetadataFields(platformInfo));
      if (metaBlock)
        finalCandidate = { ...finalCandidate, data: `${metaBlock}\n\n${finalCandidate.data}` };
    }
    traceCompleted({
      source: chosen.source,
      success: true,
      contentChars: String(finalCandidate.data || '').length,
      score: chosen.score,
      reason: chosen.reason,
    });
    return {
      ...finalCandidate,
      platform,
      platformInfo,
      readStrategy,
      extractionSource: chosen.source,
      extractionReason: chosen.reason,
    };
  }
  async function captureVideoFrame() {
    const video = document.querySelector('video');
    if (!video) return null;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      const maxFrameWidth = 1280;
      if (canvas.width <= maxFrameWidth) return canvas.toDataURL('image/jpeg', 0.8);
      const scale = maxFrameWidth / canvas.width;
      const lowResCanvas = document.createElement('canvas');
      lowResCanvas.width = maxFrameWidth;
      lowResCanvas.height = canvas.height * scale;
      lowResCanvas
        .getContext('2d')
        .drawImage(canvas, 0, 0, lowResCanvas.width, lowResCanvas.height);
      return lowResCanvas.toDataURL('image/jpeg', 0.7);
    } catch (error) {
      console.warn('PromptPaul: Failed to capture video frame', error);
      return null;
    }
  }
  // --- 7. MESSAGE LISTENER (CRITICAL FIX) ---
  let _pendingTabContentRequest = false;
  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    devTrace('content_message_received', {
      action: request?.action,
      runId: request?.runId,
      pageAction: request?.pageAction,
    });
    if (request.action === 'captureVideoFrames') {
      if (!document.querySelector('video')) {
        sendResponse({ success: false, error: 'No video element found' });
        return;
      }
      captureVideoFrame()
        .then((frame) => sendResponse({ success: true, frame }))
        .catch((error) => sendResponse({ success: false, error: error.toString() }));
      return true;
    }
    if (request.action === 'getTabContent' || request.action === 'getLoadContent') {
      if (_pendingTabContentRequest) {
        console.log(`PromptPaul Content Script: Skipping duplicate ${request.action} request.`);
        sendResponse({
          success: false,
          error: 'Content extraction is already running for this tab.',
        });
        return true;
      }
      _pendingTabContentRequest = true;
      console.log(`PromptPaul Content Script: Received ${request.action} request.`);
      getUnifiedContent()
        .then((result) => {
          _pendingTabContentRequest = false;
          const data = result.data;
          const response = {
            success: !!data,
            content: data,
            data,
            title: result.title,
            siteName: result.siteName,
            byline: result.byline,
            excerpt: result.excerpt,
            lang: result.lang,
            url: window.location.href,
            platform: result.platform || null,
            platformInfo: result.platformInfo || null,
            readStrategy: result.readStrategy || 'auto',
            extractionSource: result.extractionSource || null,
            extractionReason: result.extractionReason || null,
            error: null,
          };
          console.log('PromptPaul Content Script: Sending response:', response.success);
          sendResponse(response);
        })
        .catch((error) => {
          _pendingTabContentRequest = false;
          console.error('PromptPaul Content Script: Error in handler:', error);
          sendResponse({ success: false, error: error.toString() });
        });
      return true;
    }
  });
  console.log('PromptPaul: Unified content script (v2) loaded.');
})();
