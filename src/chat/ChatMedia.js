/** @fileoverview Media type detection, analysis prompt selection, and dropped-file preparation. */
/** @module ChatMedia */
import { buildExplainPrompt, buildSummarizePrompt, buildAnalyzePrompt } from '../prompts.js';
export const MediaType = { IMAGE: 'image', VIDEO: 'video', AUDIO: 'audio', TEXT: 'text' };
export function getMediaAnalysisPrompt(actionType, mediaData, customInstruction = null) {
  const mediaType = mediaData?.type || 'content';
  if (actionType === 'summarize') return buildSummarizePrompt(mediaType, true);
  if (actionType === 'explain') return buildExplainPrompt(mediaType);
  if (actionType === 'custom' && customInstruction) return customInstruction;
  return buildAnalyzePrompt(mediaType);
}
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const ALLOWED_MIME_PREFIXES = ['image/', 'video/', 'audio/'];
export const MAX_DOCUMENT_CHARS = 200_000;
// A UTF-8 prefix of this size decodes to more than MAX_DOCUMENT_CHARS UTF-16 units:
// even astral characters or decoding errors consume at most 4 bytes per UTF-16 unit.
export const MAX_DOCUMENT_READ_BYTES = MAX_DOCUMENT_CHARS * 4 + 16;
const DOCUMENT_EXTENSIONS = ['.txt', '.md', '.markdown', '.csv', '.json'];
export function getDocumentExtension(name) {
  const match = String(name || '')
    .toLowerCase()
    .match(/\.[a-z0-9]+$/);
  return match ? match[0] : '';
}
export function isDocumentFile(file) {
  return DOCUMENT_EXTENSIONS.includes(getDocumentExtension(file?.name));
}
const tooLargeError = (file) => ({
  valid: false,
  error: `File too large: ${file.name} (${(file.size / (1024 * 1024)).toFixed(1)} MB, max 20 MB)`,
});
export function validateDroppedFile(file) {
  if (isDocumentFile(file))
    return file.size > MAX_FILE_SIZE ? tooLargeError(file) : { valid: true };
  const validPrefix = ALLOWED_MIME_PREFIXES.some((prefix) => file.type.startsWith(prefix));
  if (!validPrefix)
    return {
      valid: false,
      error: `Unsupported file type: ${file.type || file.name || 'unknown'} (images, video, audio, or .txt/.md/.csv/.json documents only)`,
    };
  return file.size > MAX_FILE_SIZE ? tooLargeError(file) : { valid: true };
}
export function readBlobAsBase64(blob, name = 'clipboard-image') {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      const commaIdx = result.indexOf(',');
      resolve({
        base64: commaIdx !== -1 ? result.slice(commaIdx + 1) : result,
        mimeType: blob.type || 'image/png',
        name: blob.name || name,
      });
    };
    reader.onerror = () => reject(new Error(`Failed to read file: ${blob.name || name}`));
    reader.readAsDataURL(blob);
  });
}
async function readFileAsText(file) {
  if (typeof file?.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error(`Failed to read file: ${file?.name || 'document'}`));
    reader.readAsText(file);
  });
}
export async function readFileAsDocumentText(file) {
  let raw;
  let truncatedByRead = false;
  try {
    const size = Number.isFinite(file?.size) ? file.size : 0;
    if (typeof file?.slice === 'function' && size > MAX_DOCUMENT_READ_BYTES) {
      truncatedByRead = true;
      raw = await readFileAsText(file.slice(0, MAX_DOCUMENT_READ_BYTES));
    } else {
      raw = await readFileAsText(file);
    }
  } catch (error) {
    throw new Error(`Failed to read file: ${file?.name || 'document'}`, { cause: error });
  }
  const sanitize = (value) =>
    String(value || '')
      .replace(/\u0000/g, '') // eslint-disable-line no-control-regex
      .replace(/\r\n/g, '\n');
  let text = sanitize(raw);
  if (truncatedByRead && text.length < MAX_DOCUMENT_CHARS) {
    // A mostly-NUL prefix can sanitize below the cap while later bytes contain real text.
    // Fall back to the full file (already bounded at 20 MB by validation) to match exact
    // whole-file sanitization; normal large documents never take this path.
    try {
      raw = await readFileAsText(file);
    } catch (error) {
      throw new Error(`Failed to read file: ${file?.name || 'document'}`, { cause: error });
    }
    text = sanitize(raw);
    truncatedByRead = false;
  }
  let truncated = truncatedByRead;
  if (text.length > MAX_DOCUMENT_CHARS) {
    text = `${text.slice(0, MAX_DOCUMENT_CHARS - 13)}… [truncated]`;
    truncated = true;
  }
  return {
    name: file.name || 'document',
    mimeType: file.type || 'text/plain',
    size: file.size,
    text: text.trim(),
    truncated,
  };
}
export async function prepareDroppedFile(file) {
  const validation = validateDroppedFile(file);
  if (!validation.valid) return { kind: 'invalid', error: validation.error };
  if (isDocumentFile(file)) {
    const doc = await readFileAsDocumentText(file);
    if (!doc.text) return { kind: 'invalid', error: `${doc.name} is empty or unreadable.` };
    return {
      kind: 'document',
      preview: {
        type: MediaType.TEXT,
        name: doc.name,
        mimeType: doc.mimeType,
        size: doc.size,
        truncated: doc.truncated,
        lineCount: doc.text.split('\n').length,
      },
      instruction: 'Analyze this attached document.',
      text: doc.text,
    };
  }
  const fileData = await readBlobAsBase64(file, file.name);
  const mediaType = file.type.startsWith('video/')
    ? MediaType.VIDEO
    : file.type.startsWith('audio/')
      ? MediaType.AUDIO
      : MediaType.IMAGE;
  const instruction = `Analyze this ${mediaType === MediaType.VIDEO ? 'Video' : mediaType === MediaType.AUDIO ? 'Audio' : 'Image'}.`;
  return {
    kind: 'media',
    mediaData: {
      type: mediaType,
      mimeType: fileData.mimeType,
      base64: fileData.base64,
      textPrompt: instruction,
    },
    instruction,
  };
}
