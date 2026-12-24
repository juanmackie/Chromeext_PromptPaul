/** @fileoverview Platform-aware quick action cards for chat context workflows. */
/** @module ChatActionCards */
const MAX_ACTION_CARDS = 6;
// prettier-ignore
const BASE_PROMPTS = {
  youtube: [
    ['youtube-summary', 'Summarize video', 'Summarize this YouTube video with key takeaways.'],
    ['youtube-moment', 'Explain this moment', 'Explain what is happening at the current timestamp.'],
    ['youtube-chapters', 'Chapter notes', 'Create chapter-by-chapter study notes for this video.'],
  ],
  github: [
    ['github-summary', 'Summarize page', 'Summarize this GitHub page with key technical context.'],
    ['github-risks', 'Review risks', 'Review likely bugs, regressions, and missing tests.'],
  ],
  gmail: [
    ['gmail-reply', 'Draft reply', 'Draft a practical reply for this email thread.'],
    ['gmail-summary', 'Summarize thread', 'Summarize this email thread into decisions and action items.'],
  ],
  'google-docs': [['docs-summary', 'Summarize doc', 'Summarize this document with decisions, risks, and action items.']],
  'google-sheets': [['sheets-insights', 'Find insights', 'Identify trends, outliers, and questions from this sheet context.']],
  news: [['news-summary', 'Summarize article', 'Summarize this article and separate facts from open questions.']],
  arxiv: [['arxiv-summary', 'Summarize paper', 'Summarize this paper: problem, method, results, and limits.']],
  pdf: [['pdf-summary', 'Summarize PDF', 'Summarize this PDF with key claims, numbers, and action points.']],
  generic: [
    ['generic-summary', 'Summarize page', 'Summarize the current page with key points and practical takeaways.'],
    ['generic-research', 'Research brief', 'Turn this page into a concise research brief with next steps.'],
  ],
};
const PROMPTS = BASE_PROMPTS;
export function inferActionCards(input) {
  const platform = String(input?.platform || '')
    .trim()
    .toLowerCase();
  const base = PROMPTS[platform] || PROMPTS.generic;
  return base.slice(0, MAX_ACTION_CARDS).map(([id, title, prompt]) => ({
    id,
    title,
    prompt: hydratePrompt(id, prompt, input),
  }));
}
// prettier-ignore
export function createYouTubeCurrentMomentPrompt(input) {
  const payload = input?.adapterPayload || {};
  const title = stringOr(payload.title, 'this video');
  const channel = stringOr(payload.channel, '');
  const currentTimeSeconds = typeof payload.currentTimeSeconds === 'number' && Number.isFinite(payload.currentTimeSeconds) ? payload.currentTimeSeconds : null;
  const moment = currentTimeSeconds === null ? '' : ` at ${formatYouTubeMomentTimestamp(currentTimeSeconds)} (${currentTimeSeconds} seconds)`;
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
function hydratePrompt(id, prompt, input) {
  if (id !== 'youtube-moment') return prompt;
  return createYouTubeCurrentMomentPrompt({ adapterPayload: input?.platformInfo || {} });
}
function stringOr(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}
