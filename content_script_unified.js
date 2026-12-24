/** @fileoverview Consolidated content extraction script. Includes Readability, Turndown, YouTube transcript extraction, and message listening. @module contentScriptUnified */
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
  const countAll = (selector) => document.querySelectorAll(selector).length;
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
    const info = youtubeHostAndPath(url);
    return Boolean(
      info &&
      ['/watch', '/live', '/shorts', '/embed'].some((prefix) => info.path.startsWith(prefix))
    );
  }
  function getYouTubeVideoId(url = window.location.href) {
    const info = youtubeHostAndPath(url);
    if (!info) return null;
    const v = info.parsed.searchParams.get('v');
    if (v) return v;
    const parts = info.path.split('/').filter(Boolean);
    if (parts.length >= 2 && ['live', 'shorts', 'embed'].includes(parts[0])) return parts[1];
    return null;
  }
  // --- 3. STRATEGY: VIDEO (UNIFIED) ---
  async function extractVideo() {
    const url = window.location.href;
    if (isYouTubePage(url))
      return (await extractYouTubeTranscript()) || createYouTubeFallback(null);
    return extractVideoMetadata();
  }
  // --- 3a. YOUTUBE CONFIG HELPERS ---
  function getYtcfg(key) {
    if (typeof window.ytcfg === 'function') return window.ytcfg(key);
    if (window.ytcfg?.data_?.[key] !== undefined) return window.ytcfg.data_[key];
    if (window.ytcfg?.get) return window.ytcfg.get(key);
    return null;
  }
  function extractYtcfgFromScripts() {
    let apiKey = null;
    let contextStr = null;
    for (const script of document.querySelectorAll('script:not([src])')) {
      const text = script.textContent;
      if (!text) continue;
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
      if (apiKey && contextStr) break;
    }
    return apiKey && contextStr ? { apiKey, context: contextStr } : null;
  }
  async function fetchPlayerFromInnerTube(videoId) {
    let apiKey = getYtcfg('INNERTUBE_API_KEY');
    let context = getYtcfg('INNERTUBE_CONTEXT');
    if (!apiKey || !context) {
      const fallback = extractYtcfgFromScripts();
      if (!fallback) return null;
      apiKey = fallback.apiKey;
      context = fallback.context;
    }
    const resp = await fetch(
      `https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ context, videoId }),
      }
    );
    return resp.ok ? await resp.json() : null;
  }
  async function getYouTubePlayerResponse() {
    if (window.ytInitialPlayerResponse) return window.ytInitialPlayerResponse;
    const scriptResult = findPlayerResponseInScripts();
    if (scriptResult) return scriptResult;
    const polled = await pollForPlayerResponse();
    if (polled) return polled;
    const result = getYouTubeVideoId() ? await fetchPlayerFromInnerTube(getYouTubeVideoId()) : null;
    return result || null;
  }
  async function pollForPlayerResponse() {
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (window.ytInitialPlayerResponse) return window.ytInitialPlayerResponse;
      if (i === 5) {
        const scriptResult = findPlayerResponseInScripts();
        if (scriptResult) return scriptResult;
      }
    }
    return null;
  }
  function findPlayerResponseInScripts() {
    for (const script of document.querySelectorAll('script')) {
      const text = script.textContent;
      if (!text || !text.includes('ytInitialPlayerResponse')) continue;
      const match =
        text.match(/ytInitialPlayerResponse\s*=\s*({.+?});/) ||
        text.match(/var\s+ytInitialPlayerResponse\s*=\s*({.+?});/);
      if (!match?.[1]) continue;
      try {
        return JSON.parse(match[1]);
      } catch {} // eslint-disable-line no-empty
    }
    return null;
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
      captions.sort((a, b) => (a.languageCode === 'en' ? -1 : b.languageCode === 'en' ? 1 : 0));
      const response = await fetch(captions[0].baseUrl);
      const xmlDoc = new DOMParser().parseFromString(await response.text(), 'text/xml');
      const transcriptLines = Array.from(xmlDoc.getElementsByTagName('text')).map((node) => {
        const text = node.textContent
          .replace(/&#39;/g, "'")
          .replace(/&quot;/g, '"')
          .trim();
        const startSec = parseFloat(node.getAttribute('start') || '0');
        return `[${String(Math.floor(startSec / 60)).padStart(2, '0')}:${String(Math.floor(startSec % 60)).padStart(2, '0')}] ${text}`;
      });
      let formattedContent = `## Video: ${metadata.title}\n**Channel:** ${metadata.byline}  \n`;
      if (metadata.uploadDate) formattedContent += `**Published:** ${metadata.uploadDate}  \n`;
      if (metadata.viewCount) formattedContent += `**Views:** ${metadata.viewCount}  \n\n`;
      formattedContent += `### Transcript\n\n${transcriptLines.join('\n')}`;
      return { ...metadata, type: 'youtube-transcript', data: formattedContent };
    } catch (e) {
      console.error('PromptPaul: YouTube extraction error:', e);
      return createYouTubeFallback(null);
    }
  }
  function getYouTubeMetadata(playerResponse) {
    const videoDetails = playerResponse?.videoDetails || {};
    const microformat = playerResponse?.microformat?.playerMicroformatRenderer || {};
    const domTitle =
      queryText('h1.ytd-watch-metadata yt-formatted-string') ||
      queryText('h1.title yt-formatted-string');
    const channelDom = queryText('#owner #channel-name a') || queryText('ytd-channel-name a');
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
      data: `## Video: ${metadata.title}\n\n**Note: No transcript available (captions are disabled or not found).**\n\n**Description:**\n${metadata.description || 'No description available.'}`,
    };
  }
  function extractVideoMetadata() {
    const videoTag = document.querySelector('video');
    if (!videoTag) return null;
    console.log('PromptPaul: Video tag detected, extracting metadata...');
    const ogTitle = metaContent('meta[property="og:title"]');
    const ogSiteName = metaContent('meta[property="og:site_name"]');
    const ogDescription = metaContent('meta[property="og:description"]');
    const author = metaContent('meta[name="author"]') || queryText('[itemprop="author"]');
    const siteName = ogSiteName || window.location.hostname.replace('www.', '');
    return {
      type: 'universal-video',
      title: ogTitle || document.title,
      siteName,
      byline: author || '',
      excerpt: ogDescription || '',
      data: `## Video found on ${siteName}\n\n**Title:** ${ogTitle || document.title}\n**Description:** ${ogDescription || 'No description available.'}\n\n*Note: Transcript extraction is only supported for YouTube.*`,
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
    } catch (e) {
      console.warn('PromptPaul: Readability failed', e);
    }
    return null;
  }
  // --- 4a. STRATEGY: FALLBACK (web2md-style) ---
  function extractFallback() {
    const converter = getTurndownService();
    if (!converter) return null;
    try {
      const clone = document.body.cloneNode(true);
      const NOISE =
        'script, style, noscript, nav, header, footer, aside, .sidebar, .side, .ads, .advertisement, .social, .share, #header, #footer, #sidebar';
      clone.querySelectorAll(NOISE).forEach((el) => el.remove());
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
    } catch (e) {
      console.warn('PromptPaul: Fallback extraction failed', e);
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
    if (host === 'youtube.com' && /^\/(?:watch|live|shorts|embed)/.test(path)) {
      return {
        platform: 'youtube',
        label: 'YouTube video',
        title: document.title.replace(/\s*-\s*YouTube\s*$/i, '').trim(),
        channel: queryText('#owner #channel-name a') || queryText('ytd-channel-name a'),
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
      .map((el) => (el.textContent || '').trim())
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
  function collectPageSignals(url, platformInfo, bodyText) {
    const text = String(bodyText || '');
    const platform = platformInfo?.platform || null;
    const codeBlockCount = countAll('pre, code');
    const tableCount = countAll('table');
    const listItemCount = countAll('li');
    const headingCount = countAll('h1, h2, h3, h4, h5, h6');
    const paragraphCount = countAll('p');
    const linkCount = countAll('a');
    const imageCount = document.images.length;
    const hasCanvas = countAll('canvas') > 2;
    const hasVideo = countAll('video') > 0;
    const hasDenseInteractiveUi = countAll('[contenteditable]') > 5;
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
    return String(text || '')
      .replace(/\u0000/gu, '') // eslint-disable-line no-control-regex
      .replace(/\r\n/gu, '\n')
      .replace(/\n{4,}/gu, '\n\n\n')
      .trim();
  }
  function countPatternMatches(text, pattern) {
    return (String(text || '').match(pattern) || []).length;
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
    const weightedPatterns = [
      [/^#{1,6}\s+/gm, 180],
      [/^```/gm, 260],
      [/^\|.*\|$/gm, 45],
      [/^\s*(?:[-*+]|\d+\.)\s+/gm, 30],
      [/^\s*>\s+/gm, 25],
      [/`[^`\n]+`/g, 8],
    ];
    let score = content.length + Math.min(content.split('\n').length, 200) * 2;
    for (const [pattern, weight] of weightedPatterns)
      score += countPatternMatches(content, pattern) * weight;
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
      .sort((a, b) => b.score - a.score || b.contentLength - a.contentLength);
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
  function isFeedDocument() {
    const contentType = String(document.contentType || '').toLowerCase();
    if (!contentType.includes('xml')) return false;
    const root = document.documentElement;
    return Boolean(root && /^(rss|feed)$/i.test(root.nodeName || ''));
  }
  function collectRedditThread(platformInfo) {
    const postEl = document.querySelector('shreddit-post');
    if (!postEl) return null;
    const selectText = (selector) => document.querySelector(selector)?.textContent?.trim() || '';
    const scoreRaw = parseInt(postEl.getAttribute('score'), 10);
    const thread = {
      post: {
        title: clampInlineText(
          postEl.getAttribute('post-title') || selectText('h1') || '',
          ADAPTER_CAPS.itemText
        ),
        author: clampInlineText(postEl.getAttribute('author'), 100),
        subreddit:
          platformInfo?.subreddit ||
          clampInlineText(postEl.getAttribute('subreddit-prefixed-name'), 100),
        score: Number.isFinite(scoreRaw) ? scoreRaw : undefined,
        body: clampExtractorText(
          postEl.querySelector('[slot="text-body"]')?.innerText || '',
          ADAPTER_CAPS.itemText
        ),
      },
      comments: [],
    };
    const seenBodies = new Set();
    for (const el of document.querySelectorAll('shreddit-comment')) {
      if (thread.comments.length >= ADAPTER_CAPS.redditComments) break;
      const text = clampExtractorText(
        el.querySelector('[slot="comment"]')?.innerText || '',
        ADAPTER_CAPS.itemText
      ).replace(/\s*\n+\s*/g, ' ');
      if (!text || seenBodies.has(text)) continue;
      seenBodies.add(text);
      const depthRaw = parseInt(el.getAttribute('depth'), 10);
      const scoreValue = parseInt(el.getAttribute('score'), 10);
      thread.comments.push({
        author: clampInlineText(el.getAttribute('author'), 100),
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
    const selectText = (selector) => document.querySelector(selector)?.textContent?.trim() || '';
    const listText = (selector, limit) =>
      Array.from(document.querySelectorAll(selector))
        .slice(0, limit)
        .map((el) => (el.textContent || '').trim())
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
      pushField('Title', selectText('bdi.js-issue-title, .js-issue-title, h1 .markdown-title'));
      pushField('State', selectText('.State, span.State'), 40);
      pushField('Author', selectText('a.author'), 100);
      const labels = listText('.IssueLabel', 8);
      if (labels.length) fields.push(['Labels', labels.join(', ')]);
      return { kind, fields };
    }
    if (platformInfo.githubOwner && platformInfo.githubRepo) {
      fields.push(['Repository', `${platformInfo.githubOwner}/${platformInfo.githubRepo}`]);
    }
    pushField('Description', selectText('[itemprop="about"], .repo-description p, p.f4.my-3'));
    const visibility =
      listText('span.Label').find((label) => /^(public|private)$/i.test(label)) || '';
    pushField('Visibility', visibility, 20);
    pushField('Language', selectText('[itemprop="programmingLanguage"]'), 60);
    pushField('Stars', selectText('#repo-stars-counter-star, #repo-stars-counter'), 20);
    const topics = listText('a.topic-tag', 6);
    if (topics.length) fields.push(['Topics', topics.join(', ')]);
    return { kind: 'repo', fields };
  }
  // --- 5. MAIN ROUTER (TWO-PASS COMPARISON) ---
  const ADAPTER_SCORE_BONUS = 1500;
  async function extractPlatformAdapter(_url, platformInfo) {
    try {
      if (isFeedDocument()) {
        const feedMarkdown = formatFeedXml(document.documentElement.outerHTML);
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
    } catch (e) {
      console.warn('PromptPaul: Platform adapter failed, falling back', e);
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
    const adapterCandidate = await extractPlatformAdapter(url, platformInfo);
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
      const MAX_WIDTH = 1280;
      if (canvas.width <= MAX_WIDTH) return canvas.toDataURL('image/jpeg', 0.8);
      const scale = MAX_WIDTH / canvas.width;
      const lowResCanvas = document.createElement('canvas');
      lowResCanvas.width = MAX_WIDTH;
      lowResCanvas.height = canvas.height * scale;
      lowResCanvas
        .getContext('2d')
        .drawImage(canvas, 0, 0, lowResCanvas.width, lowResCanvas.height);
      return lowResCanvas.toDataURL('image/jpeg', 0.7);
    } catch (e) {
      console.warn('PromptPaul: Failed to capture video frame', e);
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
        .catch((e) => sendResponse({ success: false, error: e.toString() }));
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
          const data = result ? result.data : '';
          const response = {
            success: !!data,
            content: data,
            data,
            title: result ? result.title : document.title,
            siteName: result ? result.siteName : '',
            byline: result ? result.byline : '',
            excerpt: result ? result.excerpt : '',
            lang: result ? result.lang : '',
            url: window.location.href,
            platform: result ? result.platform || null : null,
            platformInfo: result ? result.platformInfo || null : null,
            readStrategy: result ? result.readStrategy || 'auto' : 'auto',
            extractionSource: result ? result.extractionSource || null : null,
            extractionReason: result ? result.extractionReason || null : null,
            error: result ? null : 'Extraction failed',
          };
          console.log('PromptPaul Content Script: Sending response:', response.success);
          sendResponse(response);
        })
        .catch((e) => {
          _pendingTabContentRequest = false;
          console.error('PromptPaul Content Script: Error in handler:', e);
          sendResponse({ success: false, error: e.toString() });
        });
      return true;
    }
  });
  console.log('PromptPaul: Unified content script (v2) loaded.');
})();
