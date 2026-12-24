/** @fileoverview Extracts text from PDF documents by parsing their bytes with pdf.js. Runs in the chat extension page (not the service worker).
 * @module pdfExtractor */
let pdfjsLibPromise = null;
function loadPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('../../libs/pdf.min.mjs').then((pdfjsLib) => {
      pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('libs/pdf.worker.min.mjs');
      return pdfjsLib;
    });
  }
  return pdfjsLibPromise;
}
function fetchArrayBuffer(url, isLocal) {
  if (!isLocal) {
    return fetch(url).then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.arrayBuffer();
    });
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => {
      // file:// requests report status 0 on success (no HTTP status line).
      const ok = xhr.status === 0 || (xhr.status >= 200 && xhr.status < 300);
      if (ok && xhr.response && xhr.response.byteLength > 0) resolve(xhr.response);
      else reject(new Error(`HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('file access denied'));
    xhr.send();
  });
}
export async function extractPdfText(url) {
  const isLocal = typeof url === 'string' && url.startsWith('file:');
  let buffer;
  try {
    buffer = await fetchArrayBuffer(url, isLocal);
  } catch (error) {
    console.error('pdfExtractor: fetch failed', { url, isLocal, reason: error.message });
    if (isLocal) {
      throw new Error(
        'Cannot read this local PDF. Enable "Allow access to file URLs" for Prompt Paul ' +
          `in chrome://extensions, then reload the PDF and try again. (${error.message})`,
        { cause: error }
      );
    }
    throw new Error(`Could not download the PDF (${error.message}).`, { cause: error });
  }
  let pdf;
  try {
    const pdfjsLib = await loadPdfJs();
    // verbosity 0 (ERRORS) silences harmless font-parser warnings.
    pdf = await pdfjsLib.getDocument({ data: buffer, verbosity: 0 }).promise;
  } catch (error) {
    throw new Error(`Could not parse the PDF (${error.message}).`, { cause: error });
  }
  const numPages = pdf.numPages;
  const pageLimit = Math.min(numPages, 300);
  const pageTexts = [];
  for (let pageNum = 1; pageNum <= pageLimit; pageNum += 1) {
    const page = await pdf.getPage(pageNum);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) => (typeof item.str === 'string' ? item.str : ''))
      .join(' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (text) pageTexts.push(text);
  }
  const metadata = await pdf.getMetadata().catch(() => null);
  const fullText = pageTexts.join('\n\n');
  if (!fullText) {
    throw new Error(
      'No selectable text found in this PDF (it may be a scanned/image-only document).'
    );
  }
  return {
    text: fullText,
    title: metadata?.info?.Title || '',
    numPages,
    truncated: numPages > pageLimit,
  };
}
