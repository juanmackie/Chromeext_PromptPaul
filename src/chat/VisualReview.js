/**
 * @fileoverview Gate automatic page screenshots for visual-review prompts.
 *
 * A screenshot leaves the machine, so it is captured only when both conditions
 * hold: the user asked about how the page looks, and the selected model can read
 * images. Every other case stays text-only and silent, and no path throws.
 *
 * @module VisualReview
 */

import { MediaType } from './ChatMedia.js';
import { modelSupportsVision } from '../utils/profileRouting.js';

/**
 * Wording that asks about appearance rather than content. Deliberately narrow:
 * each match can send page pixels to the provider.
 * @type {RegExp[]}
 */
const VISUAL_REVIEW_PATTERNS = [
  /\bvisual(ly)?\b/i,
  /\bscreenshots?\b/i,
  /\blooks?\b.{0,30}\b(good|bad|right|wrong|off|broken|fine|ok|okay|correct|weird|inconsistent|cluttered|cramped)\b/i,
  /\bhow (?:does |do )?(?:it|this|that|the (?:page|site|screen|layout|design|ui)) looks?\b/i,
  /\b(review|check|audit|critique|evaluate|assess|improve|fix)\b.{0,60}\b(ui|ux|layout|styling|css|spacing|alignment|contrast|typography|readability|rendering|design)\b/i,
  /\b(ui|ux|layout|styling|css|spacing|alignment|contrast|typography|readability|rendering)\b.{0,40}\b(look|wrong|off|broken|bad|issue|problem|fix|improve|review|messed|inconsistent)\b/i,
  /\b(misaligned|overlapping|cut off|hard to read)\b/i,
];

/** Largest screenshot width kept for the provider. */
const VISUAL_REVIEW_MAX_WIDTH = 1_280;

/**
 * Ceiling for the encoded screenshot, in base64 characters. An oversized history
 * message is replaced with a placeholder by the run's transcript clamp (360k
 * characters), which would drop the user's question with it, so the screenshot
 * is re-encoded until it fits well inside that budget.
 */
export const VISUAL_REVIEW_MAX_CHARS = 140_000;

/** Encode attempts, widest and clearest first. */
const ENCODE_ATTEMPTS = [
  { width: VISUAL_REVIEW_MAX_WIDTH, quality: 0.75 },
  { width: 1_024, quality: 0.68 },
  { width: 800, quality: 0.6 },
  { width: 720, quality: 0.52 },
];

/** Base64 image data URL shape: `data:image/png;base64,<payload>`. */
const DATA_URL_SHAPE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i;

/**
 * Read an instruction from a raw string or a structured prompt request.
 * @param {string|{instruction?: string}} promptRequest
 * @returns {string}
 */
function readInstruction(promptRequest) {
  const instruction =
    typeof promptRequest === 'string' ? promptRequest : promptRequest?.instruction;
  return typeof instruction === 'string' ? instruction.trim() : '';
}

/**
 * Whether the user asked a question that a look at the rendered page answers.
 * @param {string|{instruction?: string}} promptRequest - Request about to be sent.
 * @returns {boolean}
 */
export function promptRequestsVisualReview(promptRequest) {
  const instruction = readInstruction(promptRequest);
  if (!instruction) return false;
  return VISUAL_REVIEW_PATTERNS.some((pattern) => pattern.test(instruction));
}

/**
 * Whether to capture the visible page for this request. A screenshot is added
 * only for a visual-review question on a model that can read images, and never
 * on top of media the user attached.
 * @param {object} options
 * @param {string|{instruction?: string}} options.promptRequest - Request about to be sent.
 * @param {Object|null} [options.mediaData] - Media the user already attached.
 * @param {string} [options.modelName] - Selected model name.
 * @returns {boolean}
 */
export function shouldCaptureVisualReview({
  promptRequest,
  mediaData = null,
  modelName = '',
} = {}) {
  if (mediaData) return false;
  if (!modelSupportsVision(modelName)) return false;
  return promptRequestsVisualReview(promptRequest);
}

/**
 * Split a base64 image data URL into its parts.
 * @param {string} dataUrl
 * @returns {{mimeType: string, base64: string}|null}
 */
function parseImageDataUrl(dataUrl) {
  const match = typeof dataUrl === 'string' ? dataUrl.match(DATA_URL_SHAPE) : null;
  return match ? { mimeType: match[1], base64: match[2] } : null;
}

/**
 * Decode a captured data URL. Returns null when the browser cannot decode it.
 * @param {string} dataUrl - Captured image data URL.
 * @returns {Promise<ImageBitmap|null>}
 */
async function decodeScreenshot(dataUrl) {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    return await createImageBitmap(blob);
  } catch {
    return null;
  }
}

/**
 * Re-encode a decoded screenshot as a JPEG at one size and quality.
 * @param {ImageBitmap} bitmap - Decoded capture.
 * @param {{width: number, quality: number}} attempt - Target width and quality.
 * @returns {Promise<string>} Data URL, or '' when encoding fails.
 */
async function encodeJpeg(bitmap, { width, quality }) {
  try {
    const scale = Math.min(1, width / bitmap.width);
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale))
    );
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const encoded = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(encoded);
    });
  } catch {
    return '';
  }
}

/**
 * Turn a tab capture into media the chat media path can send. The image is
 * re-encoded until it fits the transcript budget; a capture that cannot get
 * there returns null instead of displacing the user's question.
 * @param {string} dataUrl - Value from `chrome.tabs.captureVisibleTab`.
 * @param {string} [name='Page screenshot'] - Attachment label.
 * @returns {Promise<{type: string, mimeType: string, base64: string, name: string}|null>}
 */
export async function buildPageScreenshotMedia(dataUrl, name = 'Page screenshot') {
  const captured = parseImageDataUrl(dataUrl);
  if (!captured) return null;

  const bitmap = await decodeScreenshot(dataUrl);
  if (!bitmap) {
    // No image encoder here: keep the capture only when it already fits.
    return captured.base64.length <= VISUAL_REVIEW_MAX_CHARS
      ? { type: MediaType.IMAGE, mimeType: captured.mimeType, base64: captured.base64, name }
      : null;
  }

  try {
    for (const attempt of ENCODE_ATTEMPTS) {
      const parsed = parseImageDataUrl(await encodeJpeg(bitmap, attempt));
      if (parsed && parsed.base64.length <= VISUAL_REVIEW_MAX_CHARS) {
        return { type: MediaType.IMAGE, mimeType: parsed.mimeType, base64: parsed.base64, name };
      }
    }
    return null;
  } finally {
    bitmap.close?.();
  }
}
