/**
 * @fileoverview Runtime message handling for active-page content extraction.
 * @module pageContentMessages
 */

/** Route page extraction messages using injected browser APIs. */
export function handlePageContentMessage(request, sender, dependencies) {
  const {
    chrome,
    extensionPageSender,
    executeTabContentExtraction,
    friendlyRuntimeErrorMessage,
    rejectUnauthorizedMessage,
    sendResponse,
  } = dependencies;

  if (request.action === 'getLoadContent') {
    if (!extensionPageSender) {
      return rejectUnauthorizedMessage(sendResponse, 'Page extraction must come from Prompt Paul.');
    }
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs && tabs[0] && tabs[0].id) {
        executeTabContentExtraction(tabs[0].id)
          .then((result) => {
            sendResponse({
              action: 'loadContentResponse',
              success: result.success,
              sourceTabId: tabs[0].id,
              isPdf: result.isPdf || false,
              pdfUrl: result.pdfUrl || null,
              content: result.content || result.data,
              title: result.title,
              siteName: result.siteName,
              byline: result.byline,
              excerpt: result.excerpt,
              lang: result.lang,
              url: result.url,
              platform: result.platform || null,
              platformInfo: result.platformInfo || null,
              readStrategy: result.readStrategy || 'auto',
              error: result.error,
            });
          })
          .catch((error) => {
            console.error('Background: Failed to load tab content:', error.message);
            sendResponse({
              action: 'loadContentResponse',
              success: false,
              error: friendlyRuntimeErrorMessage(error),
              readStrategy: 'auto',
            });
          });
      } else {
        sendResponse({
          action: 'loadContentResponse',
          success: false,
          error: 'No active tab found',
        });
      }
    });
    return true;
  }

  if (request.action === 'getTabContent') {
    if (!extensionPageSender) {
      return rejectUnauthorizedMessage(sendResponse, 'Page extraction must come from Prompt Paul.');
    }
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs && tabs[0] && tabs[0].id) {
        executeTabContentExtraction(tabs[0].id)
          .then((result) => {
            sendResponse({
              action: 'tabContentResponse',
              success: result.success,
              isPdf: result.isPdf || false,
              pdfUrl: result.pdfUrl || null,
              content: result.content || result.data,
              title: result.title,
              siteName: result.siteName,
              byline: result.byline,
              excerpt: result.excerpt,
              lang: result.lang,
              url: result.url,
              platform: result.platform || null,
              platformInfo: result.platformInfo || null,
              readStrategy: result.readStrategy || 'auto',
              error: result.error,
            });
          })
          .catch((error) => {
            console.error('Background: Failed to read tab content:', error.message);
            sendResponse({
              action: 'tabContentResponse',
              success: false,
              error: friendlyRuntimeErrorMessage(error),
              readStrategy: 'auto',
            });
          });
      } else {
        sendResponse({ action: 'tabContentResponse', success: false, error: 'No tab context' });
      }
    });
    return true;
  }

  return null;
}
