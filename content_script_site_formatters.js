/** @fileoverview Bounded site-aware extraction formatters for Reddit, GitHub, and feeds. @module content_script_site_formatters */
(() => {
  'use strict';
  const SITE_EXTRACTOR_CAPS = {
    itemText: 600,
    redditComments: 60,
    redditDepth: 8,
    totalChars: 24000,
    feedItems: 20,
    feedSnippet: 300,
  };
  function clampExtractorText(text, cap) {
    const clean = String(text || '')
      .replace(/\u0000/g, '') // eslint-disable-line no-control-regex
      .replace(/\r\n/g, '\n')
      .trim();
    if (!clean || cap <= 0) return '';
    if (clean.length <= cap) return clean;
    return `${clean.slice(0, Math.max(0, cap - 13))}… [truncated]`;
  }
  function clampInlineText(text, cap) {
    return clampExtractorText(text, cap)
      .replace(/\s*\n+\s*/g, ' ')
      .trim();
  }
  function formatRedditThread(thread, caps = {}) {
    const limits = { ...SITE_EXTRACTOR_CAPS, ...caps };
    const post = thread?.post || {};
    const rawComments = Array.isArray(thread?.comments) ? thread.comments : [];
    const title = clampInlineText(post.title, limits.itemText);
    const body = clampExtractorText(post.body, limits.itemText);
    if (!title && !body && rawComments.length === 0) return '';
    const lines = [];
    if (title) lines.push(`## Reddit thread: ${title}`, '');
    const meta = [];
    if (post.subreddit) meta.push(`r/${clampInlineText(post.subreddit, 100)}`);
    if (post.author) meta.push(`u/${clampInlineText(post.author, 100)}`);
    if (Number.isFinite(post.score)) meta.push(`Score: ${post.score}`);
    if (meta.length) lines.push(`- ${meta.join(' · ')}`, '');
    if (body) lines.push(body, '');
    const renderedComments = [];
    for (const comment of rawComments.slice(0, limits.redditComments)) {
      if (!comment) continue;
      const depth = Number.isFinite(comment.depth)
        ? Math.max(0, Math.min(limits.redditDepth, comment.depth))
        : 0;
      const who = comment.author ? `u/${clampInlineText(comment.author, 100)}` : 'unknown';
      const score = Number.isFinite(comment.score) ? ` (${comment.score})` : '';
      const text = clampExtractorText(comment.body, limits.itemText).replace(/\s*\n+\s*/g, ' ');
      if (text) renderedComments.push(`${'  '.repeat(depth)}- ${who}${score}: ${text}`);
    }
    if (renderedComments.length > 0) lines.push('### Comments', '', ...renderedComments);
    const out = lines.join('\n').trim();
    if (out.length > limits.totalChars) {
      return `${out.slice(0, limits.totalChars - 13)}… [truncated]`;
    }
    return out;
  }
  const GITHUB_LABELS = { repo: 'Repository', issues: 'Issue', pull: 'Pull request' };
  function formatGitHubMetadata(meta, caps = {}) {
    const limits = { ...SITE_EXTRACTOR_CAPS, ...caps };
    const kind = meta?.kind === 'issues' || meta?.kind === 'pull' ? meta.kind : 'repo';
    const lines = [`### ${GITHUB_LABELS[kind]} metadata`, ''];
    let used = 0;
    for (const field of Array.isArray(meta?.fields) ? meta.fields : []) {
      if (!Array.isArray(field) || field.length < 2) continue;
      const label = clampInlineText(field[0], 40);
      const value = clampInlineText(field[1], limits.itemText);
      if (!label || !value) continue;
      lines.push(`- ${label}: ${value}`);
      if (++used >= 12) break;
    }
    return used === 0 ? '' : lines.join('\n');
  }
  const XML_ENTITIES = {
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&amp;': '&',
  };
  function decodeXmlEntities(text) {
    return String(text || '').replace(
      /&(?:lt|gt|quot|#39|apos|amp);/g,
      (entity) => XML_ENTITIES[entity]
    );
  }
  function xmlTextToPlainText(raw) {
    const text = String(raw || '');
    const cdata = text.match(/<!\[CDATA\[([\s\S]*?)]]>/);
    if (cdata) {
      return String(cdata[1])
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    return decodeXmlEntities(
      text
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    );
  }
  function extractXmlTag(block, tag) {
    const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
    return match ? match[1] : '';
  }
  function firstXmlTag(block, tags) {
    for (const tag of tags) {
      const raw = extractXmlTag(block, tag);
      if (raw) return raw;
    }
    return '';
  }
  function parseFeedXml(xmlText, caps = {}) {
    const limits = { ...SITE_EXTRACTOR_CAPS, ...caps };
    const source = String(xmlText || '');
    const isRss = /<rss[\s>]/i.test(source);
    const isAtom = /<feed[\s>]/i.test(source);
    if (!isRss && !isAtom) return null;
    const itemTag = isRss ? 'item' : 'entry';
    const headEnd = source.search(new RegExp(`<${itemTag}[\\s>]`, 'i'));
    const head = headEnd === -1 ? source : source.slice(0, headEnd);
    const title = clampInlineText(
      xmlTextToPlainText(extractXmlTag(head, 'title')),
      limits.itemText
    );
    const itemBlocks = source.match(new RegExp(`<${itemTag}[\\s\\S]*?</${itemTag}>`, 'gi')) || [];
    const items = itemBlocks.slice(0, limits.feedItems).map((block) => {
      const itemTitle = clampInlineText(
        xmlTextToPlainText(extractXmlTag(block, 'title')),
        limits.itemText
      );
      const hrefMatch = block.match(/<link\b[^>]*\bhref=["']([^"']+)["']/i);
      const link = hrefMatch
        ? clampInlineText(hrefMatch[1], 500)
        : clampInlineText(xmlTextToPlainText(extractXmlTag(block, 'link')), 500);
      const date = clampInlineText(
        xmlTextToPlainText(firstXmlTag(block, ['pubDate', 'updated', 'published'])),
        60
      );
      const snippet = clampExtractorText(
        xmlTextToPlainText(
          firstXmlTag(block, ['description', 'summary', 'content:encoded', 'content'])
        ),
        limits.feedSnippet
      );
      return { title: itemTitle, link, date, snippet };
    });
    const usable = items.filter((item) => item.title || item.link || item.snippet);
    if (!usable.length) return null;
    return { kind: isRss ? 'rss' : 'atom', title, items: usable };
  }
  function formatFeedXml(xmlText, caps = {}) {
    let feed;
    try {
      feed = parseFeedXml(xmlText, caps);
    } catch (_) {
      return '';
    }
    if (!feed) return '';
    const lines = [feed.title ? `## Feed: ${feed.title}` : '## Feed', ''];
    for (const item of feed.items) {
      lines.push(`### ${item.title || item.link || '(untitled entry)'}`, '');
      const meta = [item.date, item.link].filter(Boolean);
      if (meta.length) lines.push(meta.join(' · '), '');
      if (item.snippet) lines.push(item.snippet, '');
    }
    const limits = { ...SITE_EXTRACTOR_CAPS, ...caps };
    const out = lines.join('\n').trim();
    if (out.length > limits.totalChars) {
      return `${out.slice(0, limits.totalChars - 13)}… [truncated]`;
    }
    return out;
  }
  globalThis.PromptPaulSiteFormatters = Object.freeze({
    SITE_EXTRACTOR_CAPS,
    clampExtractorText,
    clampInlineText,
    formatRedditThread,
    formatGitHubMetadata,
    parseFeedXml,
    formatFeedXml,
  });
})();
