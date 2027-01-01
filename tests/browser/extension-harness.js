(() => {
  const sendRuntimeMessage = (message) =>
    new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        resolve(
          error
            ? { success: false, code: 'EXTENSION_MESSAGE_FAILED', error: error.message }
            : response || { success: false, error: 'Empty extension response.' }
        );
      });
    });
  const findTargetTab = (targetUrl) =>
    new Promise((resolve) => {
      chrome.tabs.query({ url: `${String(targetUrl)}*` }, (tabs) => {
        resolve(tabs.find((tab) => tab.url?.startsWith(String(targetUrl))) || null);
      });
    });
  const sendPageAction = (tabId, message) =>
    new Promise((resolve) => {
      try {
        chrome.tabs.sendMessage(tabId, message, { frameId: 0 }, (response) => {
          const error = chrome.runtime.lastError;
          resolve(
            error
              ? { success: false, code: 'PAGE_ACTION_NO_CONTENT_SCRIPT', error: error.message }
              : response || { success: false, error: 'Empty page-action response.' }
          );
        });
      } catch (error) {
        resolve({ success: false, code: 'PAGE_ACTION_NO_CONTENT_SCRIPT', error: error.message });
      }
    });
  const getTabId = async (targetUrl) => (await findTargetTab(targetUrl))?.id || null;
  const noContentScript = () => ({ success: false, code: 'PAGE_ACTION_NO_CONTENT_SCRIPT' });
  const pendingConfirmations = new Map();
  const pendingManualInterventions = new Map();
  const toolResults = new Map();
  const sourceTabs = new Map();
  const runTokens = new Map();
  const pageSnapshots = new Map();
  const runMetrics = new Map();
  const evaluationResults = new Map();
  const tokenOf = (runId) => runTokens.get(String(runId)) || '';
  const sourceTabOf = (runId) =>
    sourceTabs.has(String(runId)) ? sourceTabs.get(String(runId)) : null;
  const recordRun = (response, sourceTabId) => {
    if (!response?.runId) return response;
    const id = String(response.runId);
    sourceTabs.set(id, sourceTabId ?? null);
    runTokens.set(id, response.ownerToken || '');
    return response;
  };
  const MAX_TIMING_MS = 24 * 60 * 60 * 1_000;
  const MAX_TIMING_COUNT = 1_000_000;
  const boundedTimingMs = (value) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.round(Math.min(MAX_TIMING_MS, Math.max(0, value)));
  };
  const boundedTimingCount = (value) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.floor(Math.min(MAX_TIMING_COUNT, Math.max(0, value)));
  };
  const boundedTiming = (timing) => ({
    totalMs: boundedTimingMs(timing.totalMs) ?? 0,
    providerMs: boundedTimingMs(timing.providerMs) ?? 0,
    toolMs: boundedTimingMs(timing.toolMs) ?? 0,
    firstTokenMs: boundedTimingMs(timing.firstTokenMs),
    providerCalls: boundedTimingCount(timing.providerCalls) ?? 0,
    toolCalls: boundedTimingCount(timing.toolCalls) ?? 0,
    retries: boundedTimingCount(timing.retries) ?? 0,
    failures: boundedTimingCount(timing.failures) ?? 0,
  });
  const emptyMetrics = {
    confirmationCards: 0,
    progressCards: 0,
    manualInterventions: 0,
    userInputRequests: 0,
    timing: null,
  };
  chrome.runtime.onMessage.addListener((request) => {
    if (request.action === 'orchestratorEvent') {
      const type = request.event?.type;
      if (request.runId) {
        const metrics = runMetrics.get(String(request.runId)) || { ...emptyMetrics };
        if (type === 'page_action_confirmation') metrics.confirmationCards += 1;
        if (type === 'page_task_progress') metrics.progressCards += 1;
        if (type === 'page_manual_intervention_request') metrics.manualInterventions += 1;
        if (type === 'page_user_input_request') metrics.userInputRequests += 1;
        if (
          ['complete', 'error', 'aborted'].includes(type) &&
          request.event?.timing &&
          typeof request.event.timing === 'object'
        ) {
          metrics.timing = boundedTiming(request.event.timing);
        }
        runMetrics.set(String(request.runId), metrics);
      }
      if (type === 'page_action_confirmation')
        pendingConfirmations.set(request.runId, request.event);
      if (type === 'page_manual_intervention_request') {
        pendingManualInterventions.set(request.runId, request.event);
      }
    }
    if (request.action === 'TEST_RUN_TASK_RESULT' && request.taskId) {
      evaluationResults.set(String(request.taskId), request);
    }
  });
  async function ensurePageActionRuntime(tabId) {
    const [probe] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => Boolean(window.PROMPT_PAUL_PAGE_ACTIONS_LOADED),
    });
    if (!probe?.result) {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content_script_page_actions.js'],
      });
    }
  }
  async function sendPageActionRun(tabId, runId, pageAction, args) {
    const result = await sendPageAction(tabId, { action: 'pageAction', runId, pageAction, args });
    if (result?.snapshot) pageSnapshots.set(runId, result.snapshot);
    return result;
  }
  const abortRequest = (runId) =>
    sendRuntimeMessage({ action: 'abortRun', runId, ownerToken: tokenOf(runId) });
  window.pageActionHarness = Object.freeze({
    async attachSelectionSource(targetUrl, selectedText = 'Previous selection') {
      const tabId = await getTabId(targetUrl);
      if (!tabId) return noContentScript();
      await chrome.storage.session.set({
        pendingPanelAction: {
          action: 'setSelectedText',
          actionId: `browser-selection-${Date.now()}`,
          selectedText,
          tabId,
          fromStartChat: true,
          queuedAt: Date.now(),
        },
      });
      return { success: true, tabId };
    },
    async ping(targetUrl) {
      const tabId = await getTabId(targetUrl);
      if (!tabId) return noContentScript();
      await ensurePageActionRuntime(tabId);
      return sendPageAction(tabId, { action: 'pageActionPing' });
    },
    async pingTabId(tabId) {
      const id = Number(tabId);
      const tab = await chrome.tabs.get(id);
      if (/^https?:/u.test(String(tab.url || ''))) await ensurePageActionRuntime(id);
      return sendPageAction(id, { action: 'pageActionPing' });
    },
    async sendFromContentScript(tabId, message) {
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: Number(tabId) },
        func: (payload) =>
          new Promise((resolve) => {
            chrome.runtime.sendMessage(payload, (response) => {
              resolve(
                chrome.runtime.lastError ? { error: chrome.runtime.lastError.message } : response
              );
            });
          }),
        args: [message],
      });
      return result?.result || { success: false, error: 'Empty content-script response.' };
    },
    async directAction(targetUrl, runId, pageAction, args = {}) {
      const tabId = await getTabId(targetUrl);
      if (!tabId) return noContentScript();
      await ensurePageActionRuntime(tabId);
      const currentArgs = { ...args };
      if (
        pageAction !== 'page_get_state' &&
        !currentArgs.elementKey &&
        Number.isInteger(Number(currentArgs.index))
      ) {
        const element = pageSnapshots
          .get(runId)
          ?.elements?.find((candidate) => candidate.index === Number(currentArgs.index));
        if (element?.elementKey) currentArgs.elementKey = element.elementKey;
      }
      return sendPageActionRun(tabId, runId, pageAction, currentArgs);
    },
    async setTrustedMode(enabled) {
      await chrome.storage.local.set({ pageActionsStrictMode: !enabled });
      return { success: true };
    },
    async startEvaluationTask(targetUrl, taskId, task, profileId, options = {}) {
      const sourceTabId = await getTabId(targetUrl);
      if (!sourceTabId) return noContentScript();
      const response = await sendRuntimeMessage({
        action: 'TEST_RUN_TASK',
        taskId,
        task,
        profileId,
        ...(options.taskMode ? { taskMode: options.taskMode } : {}),
        ...(Number.isFinite(options.temperature) ? { temperature: options.temperature } : {}),
        sourceTabId,
        dryRun: false,
      });
      return recordRun(response, sourceTabId);
    },
    getEvaluationResult: (taskId) => evaluationResults.get(String(taskId)) || null,
    getRunMetrics: (runId) => ({ ...(runMetrics.get(String(runId)) || {}) }),
    async startRun(targetUrl, multiTab = false, extraConfig = {}) {
      const sourceTabId = await getTabId(targetUrl);
      if (!sourceTabId) return noContentScript();
      const response = await sendRuntimeMessage({
        action: 'startRun',
        config: {
          pageActions: true,
          pageActionsMultiTab: Boolean(multiTab),
          sourceTabId,
          tool_choice: 'auto',
          messages: [],
          ...extraConfig,
        },
      });
      return recordRun(response, sourceTabId);
    },
    getConfirmation: (runId) => pendingConfirmations.get(String(runId)) || null,
    getManualIntervention: (runId) => pendingManualInterventions.get(String(runId)) || null,
    async resumeManualIntervention(runId, resume = true) {
      const request = pendingManualInterventions.get(String(runId));
      if (!request) return { success: false, error: 'No pending manual intervention.' };
      const response = await sendRuntimeMessage({
        action: 'pageManualInterventionResume',
        runId,
        requestId: request.requestId,
        ownerToken: tokenOf(runId),
        resume: Boolean(resume),
        sourceTabId: sourceTabOf(runId),
      });
      if (response?.success) pendingManualInterventions.delete(String(runId));
      return response;
    },
    async resolveConfirmation(
      targetUrl,
      runId,
      approved = true,
      approveAll = false,
      overrides = {}
    ) {
      const confirmation = pendingConfirmations.get(String(runId));
      if (!confirmation) return { success: false, error: 'No pending confirmation.' };
      const response = await sendRuntimeMessage({
        action: 'pageActionDecision',
        runId,
        confirmationId: confirmation.confirmationId,
        ownerToken: tokenOf(runId),
        approved: Boolean(approved),
        approveAll: Boolean(approveAll),
        sourceTabId: sourceTabs.has(String(runId))
          ? sourceTabs.get(String(runId))
          : await getTabId(targetUrl),
        ...overrides,
      });
      if (response?.success) pendingConfirmations.delete(String(runId));
      return response;
    },
    getJournal: (runId) => sendRuntimeMessage({ action: 'getRunJournal', runId }),
    executeTool(runId, id, name, args = {}) {
      const request = sendRuntimeMessage({
        action: 'executeTool',
        runId,
        ownerToken: tokenOf(runId),
        toolCall: { id, function: { name, arguments: JSON.stringify(args) } },
      });
      request.then((result) => toolResults.set(`${runId}:${id}`, result));
      return request;
    },
    getToolResult: (runId, id) => toolResults.get(`${runId}:${id}`) || null,
    abortRun: (runId) => abortRequest(runId),
    async abortAllRuns() {
      const results = [];
      for (const runId of [...runTokens.keys()]) results.push(await abortRequest(runId));
      runTokens.clear();
      return results;
    },
    async findTab(targetUrl) {
      const tab = await findTargetTab(targetUrl);
      return tab ? { id: tab.id, url: tab.url } : null;
    },
  });
  document.getElementById('status').dataset.ready = 'true';
})();
