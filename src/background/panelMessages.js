/** @fileoverview Extension surface message handlers: panel, diagnostics, analytics, search, skills, content, instructions. @module panelMessages */
import { MAX_PROMPT_INSTRUCTION_CHARS } from '../prompts.js';
import {
  actionDispatcher,
  extensionOnly,
  reply,
  replyFailure,
  replyFalse,
  respondAsync,
} from './messageUtils.js';
const normalizeContext = (request) =>
  request.context && typeof request.context === 'object' && !Array.isArray(request.context)
    ? request.context
    : {};
const contentResponse = (result, responseAction, tabId, includeSourceTabId) => ({
  action: responseAction,
  ...(includeSourceTabId ? { sourceTabId: tabId } : {}),
  success: result.success,
  isPdf: result.isPdf || false,
  pdfUrl: result.pdfUrl || null,
  content: result.content,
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
export const panelActionHandlers = {
  openPromptPaulFromSelection(request, sender, d) {
    if (
      !d.isContentScriptSender(sender, d.extensionOrigin) ||
      !d.requestMatchesSenderTab(sender, request.tabId)
    )
      return d.rejectUnauthorizedMessage(
        d.sendResponse,
        'Selection handoff must come from its tab.'
      );
    const selectedText = String(request.selectedText || '').trim();
    if (!selectedText)
      return replyFalse(d.sendResponse, { success: false, error: 'No selected text provided' });
    d.openPromptPaulForSelection(sender.tab.id, selectedText, sender.tab.windowId)
      .then(() => d.sendResponse({ success: true }))
      .catch((error) => {
        console.error('Background: Failed to open Prompt Paul from selection:', error);
        d.sendResponse({ success: false, error: error.message });
      });
    return true;
  },
  openChat: extensionOnly((request, sender, d) => {
    const context = normalizeContext(request);
    const requestedTabId = context.tabId || request.tabId || sender.tab?.id;
    d.resolvePanelTabId(requestedTabId)
      .then(async (tabId) => {
        if (!tabId) return d.openChatInTab();
        try {
          return await d.openChatWithContext({ ...context, tabId });
        } catch (error) {
          (d.logger || console).warn(
            'Background: Side panel open failed; opening chat tab:',
            error.message
          );
          return d.openChatInTab();
        }
      })
      .then((result) => d.sendResponse(result))
      .catch((error) => d.sendResponse({ success: false, error: error.message }));
    return true;
  }, 'Chat opening must come from Prompt Paul.'),
  openOptionsPage: extensionOnly((request, sender, { chrome, sendResponse }) => {
    const setup = ['api', 'codex', 'hermes'].includes(request.setup) ? request.setup : '';
    chrome.tabs.create({
      url: chrome.runtime.getURL(setup ? `options.html?setup=${setup}#connection` : 'options.html'),
    });
    return reply(sendResponse, { success: true });
  }, 'Options must be opened by Prompt Paul.'),
};
export const devDiagnosticsActionHandlers = {
  devDiagnostic(request, sender, d) {
    const authorized =
      d.isExtensionSender(sender, d.extensionOrigin) ||
      (d.isContentScriptSender(sender, d.extensionOrigin) &&
        (request.tabId == null || d.requestMatchesSenderTab(sender, request.tabId)));
    if (!authorized) return d.rejectUnauthorizedMessage(d.sendResponse);
    return replyFalse(d.sendResponse, { success: d.recordRemoteDevDiagnostic(request.entry) });
  },
  devDiagnosticsStatus(request, sender, d) {
    const authorized =
      d.isExtensionSender(sender, d.extensionOrigin) ||
      d.isContentScriptSender(sender, d.extensionOrigin);
    if (!authorized) return d.rejectUnauthorizedMessage(d.sendResponse);
    return replyFalse(d.sendResponse, d.getDevDiagnosticsStatus());
  },
};
export const analyticsActionHandlers = {
  trackInstructionUsage: extensionOnly((request, sender, d) => {
    const instructionId =
      typeof request.instructionId === 'string' ? request.instructionId.trim().slice(0, 256) : '';
    if (!instructionId) return replyFalse(d.sendResponse, { success: false });
    d.sendResponse({ success: true });
    Promise.resolve(
      d.trackInstructionUsageById(
        instructionId,
        request.source === 'notch' ? 'notch' : 'side_panel'
      )
    ).catch(() => {});
    return false;
  }, 'Usage analytics must come from Prompt Paul.'),
};
export const improveInstructionActionHandlers = {
  improveInstruction(request, sender, d) {
    if (!d.isExtensionSender(sender, d.extensionOrigin))
      return d.rejectUnauthorizedMessage(d.sendResponse);
    const prompt = String(request.prompt || '');
    if (prompt.length > MAX_PROMPT_INSTRUCTION_CHARS)
      return replyFailure(
        d.sendResponse,
        `Prompt must be ${MAX_PROMPT_INSTRUCTION_CHARS} characters or fewer.`
      );
    return respondAsync(
      d.sendResponse,
      d.improveInstructionForProfile(prompt),
      (content) => ({ success: true, content }),
      (error) => ({
        success: false,
        capability: error.capability === 'unsupported' ? 'unsupported' : undefined,
        error: error.message,
      })
    );
  },
};
const readActiveTabContent = (responseAction, noTabError, includeSourceTabId, logLabel) =>
  extensionOnly(
    (
      request,
      sender,
      { chrome, executeTabContentExtraction, friendlyRuntimeErrorMessage, sendResponse }
    ) => {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (!tabs || !tabs[0] || !tabs[0].id) {
          sendResponse({ action: responseAction, success: false, error: noTabError });
          return;
        }
        const tabId = tabs[0].id;
        executeTabContentExtraction(tabId)
          .then((result) =>
            sendResponse(contentResponse(result, responseAction, tabId, includeSourceTabId))
          )
          .catch((error) => {
            console.error(`Background: ${logLabel}`, error.message);
            sendResponse({
              action: responseAction,
              success: false,
              error: friendlyRuntimeErrorMessage(error),
              readStrategy: 'auto',
            });
          });
      });
      return true;
    },
    'Page extraction must come from Prompt Paul.'
  );
export const pageContentActionHandlers = {
  getLoadContent: readActiveTabContent(
    'loadContentResponse',
    'No active tab found',
    true,
    'Failed to load tab content:'
  ),
  getTabContent: readActiveTabContent(
    'tabContentResponse',
    'No tab context',
    false,
    'Failed to read tab content:'
  ),
};
export const searchActionHandlers = {
  getWebSearchStatus: extensionOnly((request, sender, { chrome, sendResponse }) => {
    chrome.storage.local.get(['searchProvider', 'braveSearchApiKey'], (result) => {
      const provider = result.searchProvider === 'brave' ? 'brave' : 'exa';
      sendResponse({
        configured: provider === 'exa' || Boolean(result.braveSearchApiKey),
        provider,
      });
    });
    return true;
  }),
};
const skillAction = (handler) =>
  extensionOnly((request, sender, { sendResponse, skillManager }) =>
    handler(request, skillManager, sendResponse)
  );
export const skillActionHandlers = {
  getSkills: skillAction((request, skills, send) => {
    const respondWithSkills = () => {
      const payload = {
        skills: skills.getSkillsList(),
        slashCommands: skills.getSlashCommands(),
      };
      if (typeof skills.getSkillsRevision === 'function')
        payload.revision = skills.getSkillsRevision();
      return payload;
    };
    if (typeof skills.whenSettled !== 'function') {
      send(respondWithSkills());
      return true;
    }
    return respondAsync(
      send,
      skills.whenSettled().then(respondWithSkills),
      (response) => response,
      (error) => ({ error: error.message })
    );
  }),
  getSkillContent: skillAction((request, skills, send) =>
    respondAsync(
      send,
      skills.getSkillContent(request.name),
      (content) => ({ content }),
      (error) => ({ error: error.message })
    )
  ),
  resolveSkill: skillAction((request, skills, send) =>
    reply(send, { skill: skills.resolveSkill(request.name) })
  ),
  getSkillSnapshot: skillAction((request, skills, send) => {
    send({ snapshot: skills.getEligibleSnapshot(), promptText: skills.formatForPrompt() });
    return true;
  }),
  saveCustomSkill: skillAction((request, skills, send) =>
    respondAsync(
      send,
      skills.saveCustomSkill(request.skillMd),
      (result) => result,
      (error) => ({ success: false, error: error.message })
    )
  ),
};
export const handlePanelMessage = actionDispatcher(panelActionHandlers);
export const handleDevDiagnosticsMessage = actionDispatcher(devDiagnosticsActionHandlers);
export const handleAnalyticsMessage = actionDispatcher(analyticsActionHandlers);
export const handleImproveInstructionMessage = actionDispatcher(improveInstructionActionHandlers);
export const handlePageContentMessage = actionDispatcher(pageContentActionHandlers);
export const handleSearchMessage = actionDispatcher(searchActionHandlers);
export const handleSkillMessage = actionDispatcher(skillActionHandlers);
export function handleExternalPanelMessage(request, sender, dependencies) {
  const { openChatWithContext, sendResponse } = dependencies;
  if (!request || request.action !== 'openChat') {
    sendResponse({ success: false, error: 'Unsupported external action' });
    return undefined;
  }
  const context = normalizeContext(request);
  const externalTabId =
    Number.isInteger(sender?.tab?.id) && sender.tab.id >= 0 ? sender.tab.id : null;
  if (externalTabId === null)
    return replyFalse(sendResponse, {
      success: false,
      error: 'External chat links must come from a browser tab.',
    });
  openChatWithContext({ ...context, tabId: externalTabId })
    .then((result) => sendResponse(result))
    .catch((error) => sendResponse({ success: false, error: error.message }));
  return true;
}
