/** @fileoverview Platform-aware quick action cards for chat context workflows. */
/** @module ChatActionCards */
const MAX_ACTION_CARDS = 6;
const CARD_PROMPTS = {
  'youtube-summary': 'Summarize this YouTube video with key takeaways.',
  'youtube-moment': 'Explain what is happening at the current timestamp.',
  'youtube-chapters': 'Create chapter-by-chapter study notes for this video.',
  'github-summary': 'Summarize this GitHub page with key technical context.',
  'github-risks': 'Review likely bugs, regressions, and missing tests.',
  'gmail-reply': 'Draft a practical reply for this email thread.',
  'gmail-summary': 'Summarize this email thread into decisions and action items.',
  'docs-summary': 'Summarize this document with decisions, risks, and action items.',
  'sheets-insights': 'Identify trends, outliers, and questions from this sheet context.',
  'news-summary': 'Summarize this article and separate facts from open questions.',
  'arxiv-summary': 'Summarize this paper: problem, method, results, and limits.',
  'pdf-summary': 'Summarize this PDF with key claims, numbers, and action points.',
  'generic-summary': 'Summarize the current page with key points and practical takeaways.',
  'generic-research': 'Turn this page into a concise research brief with next steps.',
};
const BASE_PROMPTS = {
  youtube: [
    ['youtube-summary', 'Summarize video'],
    ['youtube-moment', 'Explain this moment'],
    ['youtube-chapters', 'Chapter notes'],
  ],
  github: [
    ['github-summary', 'Summarize page'],
    ['github-risks', 'Review risks'],
  ],
  gmail: [
    ['gmail-reply', 'Draft reply'],
    ['gmail-summary', 'Summarize thread'],
  ],
  'google-docs': [['docs-summary', 'Summarize doc']],
  'google-sheets': [['sheets-insights', 'Find insights']],
  news: [['news-summary', 'Summarize article']],
  arxiv: [['arxiv-summary', 'Summarize paper']],
  pdf: [['pdf-summary', 'Summarize PDF']],
  generic: [
    ['generic-summary', 'Summarize page'],
    ['generic-research', 'Research brief'],
  ],
};
export function inferActionCards(input) {
  const platform = String(input?.platform || '')
    .trim()
    .toLowerCase();
  const base = BASE_PROMPTS[platform] || BASE_PROMPTS.generic;
  return base.slice(0, MAX_ACTION_CARDS).map(([id, title]) => ({
    id,
    title,
    prompt:
      id === 'youtube-moment'
        ? createYouTubeCurrentMomentPrompt({ adapterPayload: input?.platformInfo || {} })
        : CARD_PROMPTS[id],
  }));
}
export function createYouTubeCurrentMomentPrompt(input) {
  const payload = input?.adapterPayload || {};
  const title = stringOr(payload.title, 'this video');
  const channel = stringOr(payload.channel, '');
  const currentTimeSeconds =
    typeof payload.currentTimeSeconds === 'number' && Number.isFinite(payload.currentTimeSeconds)
      ? payload.currentTimeSeconds
      : null;
  const moment =
    currentTimeSeconds === null
      ? ''
      : ` at ${formatYouTubeMomentTimestamp(currentTimeSeconds)} (${currentTimeSeconds} seconds)`;
  const channelLabel = channel ? ` by ${channel}` : '';
  return `Explain what is happening${moment} in the YouTube video "${title}"${channelLabel}. Prioritize the exact moment currently playing, then include brief surrounding context.`;
}
export function formatYouTubeMomentTimestamp(value) {
  const seconds = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainingSeconds = seconds % 60;
  const sec = String(remainingSeconds).padStart(2, '0');
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${sec}`;
  return `${minutes}:${sec}`;
}
function stringOr(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}
