/**
 * @fileoverview Runtime message handling for run lifecycle and tool access.
 * @module runMessages
 */

import {
  GENERIC_ACT_CONTINUATION_INSTRUCTION,
  resolveResumeInstruction,
  safeTabOrigin,
} from '../utils/pageActionCheckpoint.js';

// One background owner per mission handoff: a second panel resuming the
// same checkpoint while the first resume is in flight is rejected instead
// of starting a duplicate run for the same mission.
const actResumeInFlight = new Set();

// Upper bound for a user-edited instruction that starts a corrected Act task.
const MAX_ACT_CORRECTION_INSTRUCTION_CHARS = 4_000;

/**
 * Pick the tab an Act run should use: the requested tab when it still exists,
 * otherwise the page open in the panel's browser window.
 * @param {object} dependencies - { chrome, resolvePanelTabId }
 * @param {object} sender
 * @param {number|string|null} preferredTabId
 * @returns {Promise<number|null>}
 */
async function resolveActSourceTab({ chrome, resolvePanelTabId }, sender, preferredTabId) {
  const tabId = Number(preferredTabId) || null;
  if (tabId != null) {
    try {
      await chrome.tabs.get(tabId);
      return tabId;
    } catch (_) {
      // The saved tab is gone (for example after a browser restart).
    }
  }
  return resolvePanelTabId(sender?.tab?.id ?? null, { rejectUnsupportedActive: true });
}

/** Bounded origin of a resolved Act source tab, or null when unavailable. */
async function resolveTabOrigin(chrome, tabId) {
  if (!Number.isInteger(tabId) || typeof chrome?.tabs?.get !== 'function') return null;
  try {
    return safeTabOrigin((await chrome.tabs.get(tabId))?.url) || null;
  } catch (_) {
    return null;
  }
}

/** Route run lifecycle messages using injected platform and authorization dependencies. */
export function handleRunMessage(request, sender, dependencies) {
  const {
    chrome,
    clearPageActionCheckpoint,
    extensionPageSender,
    getPageActionCheckpoint,
    getRunJournalStorageKey,
    hermesSessionResetLock,
    isAuthorizedRunRequest,
    randomId,
    rejectUnauthorizedMessage,
    resolvePanelTabId,
    resolveStoredRunConfig,
    runOrchestrator,
    sendResponse,
    trackFeatureUsed = () => Promise.resolve(),
    logger = console,
  } = dependencies;

  if (request.action === 'startRun') {
    if (!extensionPageSender) {
      sendResponse({ error: 'Runs must start from a Prompt Paul page.' });
      return true;
    }

    const config = request.config || {};
    const ownerToken = randomId();
    Promise.resolve()
      .then(async () => {
        const effectiveConfig = await resolveStoredRunConfig(config);
        if (
          effectiveConfig.provider === 'hermes' &&
          hermesSessionResetLock.isLocked(effectiveConfig.profileId)
        ) {
          throw new Error('Hermes New chat is still resetting the previous session.');
        }
        if (effectiveConfig.pageActions || effectiveConfig.errand) {
          effectiveConfig.sourceTabId = await resolveActSourceTab(
            { chrome, resolvePanelTabId },
            sender,
            effectiveConfig.sourceTabId
          );
          if (effectiveConfig.sourceTabId == null) {
            throw new Error('Act needs an active web page. Open a web page and try again.');
          }
          effectiveConfig.sourceTabOrigin = await resolveTabOrigin(
            chrome,
            effectiveConfig.sourceTabId
          );
        }
        if (effectiveConfig.provider === 'hermes') effectiveConfig.webSearch = false;
        const runId = await runOrchestrator.startRun(effectiveConfig, ownerToken);
        if (effectiveConfig.provider === 'hermes') {
          try {
            await trackFeatureUsed('hermes');
          } catch (_) {
            // Capability telemetry is best-effort and cannot fail a run.
          }
        }
        return runId;
      })
      .then((runId) =>
        sendResponse({
          runId,
          ownerToken,
          sourceTabId: runOrchestrator.getRun(runId)?.sourceTabId ?? null,
        })
      )
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  if (request.action === 'resumeActRun') {
    if (!extensionPageSender) {
      return rejectUnauthorizedMessage(sendResponse, 'Act resume must come from Prompt Paul.');
    }
    const checkpointRunId = String(request.checkpointRunId || '').trim();
    if (checkpointRunId && actResumeInFlight.has(checkpointRunId)) {
      sendResponse({
        success: false,
        error: `Act mission ${checkpointRunId} is already being resumed.`,
      });
      return true;
    }
    if (checkpointRunId) actResumeInFlight.add(checkpointRunId);
    Promise.resolve()
      .then(async () => {
        const checkpoint = await getPageActionCheckpoint(checkpointRunId);
        if (!checkpoint) throw new Error('The Act mission is no longer available.');
        if (!checkpoint.profileId) {
          throw new Error('The Act mission is missing its saved connection.');
        }
        // A mission whose run is still live (e.g. a mid-run paused snapshot)
        // must not be resumed as a second concurrent run.
        if (runOrchestrator?.activeRuns?.has(checkpointRunId)) {
          throw new Error('This Act mission is already running.');
        }
        // Bind the resumed run to the mission's exact saved page. When that
        // tab is gone or now shows a different origin, never silently retarget
        // the panel's active tab: ask the user to choose the destination.
        // Only legacy records without a saved tab fall back to the open page.
        // The run always inspects fresh.
        const savedTabId = Number(checkpoint.sourceTabId) || null;
        const confirmedTabId = Number(request.confirmedSourceTabId) || null;
        const readTab = async (tabId) => {
          try {
            return await chrome.tabs.get(tabId);
          } catch (_) {
            return null;
          }
        };
        const describeTab = (tab, fallbackId = null) => ({
          id: Number(tab?.id ?? fallbackId) || null,
          title: String(tab?.title || '').slice(0, 120),
          url: String(tab?.url || '').slice(0, 200),
        });
        const requireDestinationChoice = (reason, savedTab, proposedTab) => {
          const error = new Error(
            reason === 'changed'
              ? 'The saved page now shows a different site. Choose where to continue this Act task.'
              : 'The original page for this Act task is no longer open. Choose where to continue it.'
          );
          error.destinationChoice = {
            missionRunId: checkpointRunId,
            reason,
            savedTab,
            proposedTab,
          };
          throw error;
        };
        // Every branch below either assigns it or throws.
        let sourceTabId;
        if (confirmedTabId != null) {
          const confirmed = await readTab(confirmedTabId);
          if (!confirmed) {
            throw new Error('The chosen page is no longer open. Open it and resume again.');
          }
          sourceTabId = confirmedTabId;
        } else if (savedTabId != null) {
          const savedTab = await readTab(savedTabId);
          if (!savedTab) {
            const proposedId = await resolvePanelTabId(sender?.tab?.id ?? null, {
              rejectUnsupportedActive: true,
            });
            const proposed = proposedId != null ? await readTab(proposedId) : null;
            requireDestinationChoice(
              'missing',
              describeTab(null, savedTabId),
              proposed ? describeTab(proposed) : null
            );
          }
          const expectedOrigin = checkpoint.sourceTabOrigin || null;
          const savedOrigin = safeTabOrigin(savedTab.url);
          if (expectedOrigin && savedOrigin && savedOrigin !== expectedOrigin) {
            const proposedId = await resolvePanelTabId(sender?.tab?.id ?? null, {
              rejectUnsupportedActive: true,
            });
            const proposed = proposedId != null ? await readTab(proposedId) : null;
            requireDestinationChoice(
              'changed',
              describeTab(savedTab),
              proposed ? describeTab(proposed) : null
            );
          }
          sourceTabId = savedTabId;
        } else {
          sourceTabId = await resolveActSourceTab({ chrome, resolvePanelTabId }, sender, null);
        }
        if (sourceTabId == null) {
          throw new Error(
            'Act needs an active web page. Open the page you were working on and try again.'
          );
        }
        // A destination the user chose becomes the identity later resumes
        // compare against.
        if (confirmedTabId != null) {
          const resolvedOrigin = safeTabOrigin((await readTab(sourceTabId))?.url);
          if (resolvedOrigin) checkpoint.sourceTabOrigin = resolvedOrigin;
        }
        const sourceTabOrigin =
          checkpoint.sourceTabOrigin || (await resolveTabOrigin(chrome, sourceTabId)) || '';
        const instruction =
          resolveResumeInstruction(checkpoint.instruction) || GENERIC_ACT_CONTINUATION_INSTRUCTION;
        const effectiveConfig = await resolveStoredRunConfig({
          profileId: checkpoint.profileId,
          pageActions: true,
          pageActionsMultiTab: true,
          sourceTabId,
          sourceTabOrigin,
          tool_choice: 'auto',
          webSearch: false,
          userInstruction: instruction,
          messages: [{ role: 'user', content: instruction }],
          actCheckpoint: checkpoint,
        });
        const ownerToken = randomId();
        const runId = await runOrchestrator.startRun(effectiveConfig, ownerToken);
        if (effectiveConfig.provider === 'hermes') {
          try {
            await trackFeatureUsed('hermes');
          } catch (_) {
            // Capability telemetry is best-effort and cannot fail a resumed run.
          }
        }
        // The successor record is already durable (startRun awaited it) and
        // the orchestrator cleared the predecessor itself. A failed clear here
        // can only leave a duplicate mission, so it must never turn a started
        // run into a reported failure.
        try {
          await clearPageActionCheckpoint(checkpointRunId);
        } catch (error) {
          logger.warn?.(`[RunMessages] Could not clear resumed Act mission: ${error.message}`);
        }
        return {
          runId,
          ownerToken,
          sourceTabId: runOrchestrator.getRun(runId)?.sourceTabId ?? null,
        };
      })
      .then((result) => sendResponse({ success: true, resumed: true, ...result }))
      .catch((error) =>
        sendResponse({
          success: false,
          error: error.message,
          ...(error.destinationChoice
            ? { requiresDestinationChoice: true, ...error.destinationChoice }
            : {}),
        })
      )
      .finally(() => {
        if (checkpointRunId) actResumeInFlight.delete(checkpointRunId);
      });
    return true;
  }

  if (request.action === 'resumeActCorrection') {
    if (!extensionPageSender) {
      return rejectUnauthorizedMessage(
        sendResponse,
        'Act task correction must come from Prompt Paul.'
      );
    }
    const checkpointRunId =
      typeof request.checkpointRunId === 'string' ? request.checkpointRunId.trim() : '';
    const instruction = typeof request.instruction === 'string' ? request.instruction.trim() : '';
    if (!checkpointRunId) {
      sendResponse({ success: false, error: 'A checkpoint run id is required.' });
      return true;
    }
    if (!instruction) {
      sendResponse({
        success: false,
        error: 'Enter the changed instruction to continue the Act task.',
      });
      return true;
    }
    if (instruction.length > MAX_ACT_CORRECTION_INSTRUCTION_CHARS) {
      sendResponse({
        success: false,
        error: `The changed instruction must be ${MAX_ACT_CORRECTION_INSTRUCTION_CHARS} characters or fewer.`,
      });
      return true;
    }
    if (actResumeInFlight.has(checkpointRunId)) {
      sendResponse({
        success: false,
        error: `Act task ${checkpointRunId} is already being resumed.`,
      });
      return true;
    }
    actResumeInFlight.add(checkpointRunId);
    Promise.resolve()
      .then(async () => {
        const checkpoint = await getPageActionCheckpoint(checkpointRunId);
        if (!checkpoint) {
          throw new Error(
            'The paused Act task is no longer available. Send a new message to continue.'
          );
        }
        // A paused checkpoint whose run is still live must not be resumed as
        // a second concurrent run. Stop it before changing the task.
        if (runOrchestrator?.activeRuns?.has(checkpointRunId)) {
          throw new Error('This Act task is still running. Stop it before changing the task.');
        }
        if (!checkpoint.profileId) {
          throw new Error(
            'The paused Act task is missing its saved connection. Send a new message to continue.'
          );
        }
        // Bind the corrected task to the paused task's exact saved page. When
        // that tab is gone or now shows a different site, never silently
        // retarget the panel's active tab: leave the task stopped and let the
        // user return to the page and retry.
        const savedTabId = checkpoint.sourceTabId;
        if (!Number.isInteger(savedTabId)) {
          throw new Error(
            'The paused Act task has no saved page. Return to the page and send the changed instruction again.'
          );
        }
        let tab;
        try {
          tab = await chrome.tabs.get(savedTabId);
        } catch (_) {
          // The saved tab is gone (for example after a browser restart).
        }
        if (!tab) {
          throw new Error(
            'The saved page for this Act task is no longer open. Reopen it and send the changed instruction again.'
          );
        }
        const expectedOrigin = checkpoint.sourceTabOrigin || null;
        const currentOrigin = safeTabOrigin(tab.url);
        if (!expectedOrigin || !currentOrigin) {
          throw new Error(
            'The saved page could not be verified. Return to the original page and send the changed instruction again.'
          );
        }
        if (currentOrigin !== expectedOrigin) {
          throw new Error(
            'The saved page now shows a different site. Return to the original page and send the changed instruction again.'
          );
        }
        const effectiveConfig = await resolveStoredRunConfig({
          profileId: checkpoint.profileId,
          pageActions: true,
          pageActionsMultiTab: true,
          sourceTabId: savedTabId,
          // The origin checks above proved both values non-empty and equal.
          sourceTabOrigin: currentOrigin,
          tool_choice: 'auto',
          webSearch: false,
          userInstruction: instruction,
          messages: [{ role: 'user', content: instruction }],
          actCheckpoint: { ...checkpoint, planner: null },
        });
        const ownerToken = randomId();
        const runId = await runOrchestrator.startRun(effectiveConfig, ownerToken);
        if (effectiveConfig.provider === 'hermes') {
          try {
            await trackFeatureUsed('hermes');
          } catch (_) {
            // Capability telemetry is best-effort and cannot fail a corrected run.
          }
        }
        // The successor record is already durable (startRun awaited it) and
        // the orchestrator cleared the predecessor itself. A failed clear here
        // can only leave a duplicate mission, so it must never turn a started
        // run into a reported failure.
        try {
          await clearPageActionCheckpoint(checkpointRunId);
        } catch (error) {
          logger.warn?.(`[RunMessages] Could not clear corrected Act task: ${error.message}`);
        }
        return {
          runId,
          ownerToken,
          sourceTabId: runOrchestrator.getRun(runId)?.sourceTabId ?? null,
        };
      })
      .then((result) => sendResponse({ success: true, resumed: true, ...result }))
      .catch((error) => sendResponse({ success: false, error: error.message }))
      .finally(() => {
        actResumeInFlight.delete(checkpointRunId);
      });
    return true;
  }

  if (request.action === 'executeRun') {
    const { runId, requestConfig } = request;
    if (!isAuthorizedRunRequest(request, sender)) {
      return rejectUnauthorizedMessage(sendResponse, 'Run execution is not authorized.');
    }
    // A run can span many model turns, approvals, navigations, and tab
    // recoveries. Do not hold the runtime message channel open for that whole
    // lifetime: Chrome may close a long-lived channel when the side panel or
    // service-worker event is recycled, even though the run is still active.
    // Terminal state is delivered through orchestratorEvent and persisted in
    // the run journal; this response only acknowledges that execution was
    // accepted by the worker.
    if (!runOrchestrator.getRun(runId)) {
      sendResponse({ error: `Run ${runId} not found` });
      return false;
    }
    if (!requestConfig || typeof requestConfig !== 'object') {
      sendResponse({ error: 'A valid run configuration is required.' });
      return false;
    }
    void runOrchestrator.execute(runId, requestConfig).catch((error) => {
      logger.error('Background: Run execution failed after acknowledgement:', error);
    });
    sendResponse({ success: true, accepted: true });
    return false;
  }

  if (request.action === 'executeTool') {
    const { runId, toolCall } = request;
    if (!isAuthorizedRunRequest(request, sender)) {
      return rejectUnauthorizedMessage(sendResponse, 'Tool execution is not authorized.');
    }
    runOrchestrator
      .executeTool(runId, toolCall)
      .then((result) => {
        sendResponse(result);
      })
      .catch((error) => {
        sendResponse({ error: error.message, code: String(error.code || '').slice(0, 80) });
      });
    return true;
  }

  if (request.action === 'hermesApprovalDecision') {
    if (!isAuthorizedRunRequest(request, sender)) {
      sendResponse({ success: false, error: 'Hermes approval is not authorized.' });
      return true;
    }
    const run = runOrchestrator.activeRuns.get(request.runId);
    if (
      !run ||
      run.config?.provider !== 'hermes' ||
      (run.sourceTabId != null && request.sourceTabId !== run.sourceTabId)
    ) {
      sendResponse({ success: false, error: 'Hermes run was not found.' });
      return true;
    }
    runOrchestrator
      .resolveHermesApproval(request.runId, request.approvalId, request.choice)
      .then((success) => sendResponse({ success }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === 'getRunJournal') {
    if (!extensionPageSender) {
      sendResponse({
        success: false,
        error: 'Run journals are available only to Prompt Paul pages.',
      });
      return true;
    }
    const key = getRunJournalStorageKey();
    chrome.storage.session
      .get([key])
      .then((result) => {
        const journals = result?.[key] || {};
        const requested = request.runId ? journals[request.runId] : null;
        const activeRun = request.runId ? runOrchestrator.getRun(request.runId) : null;
        sendResponse({
          success: true,
          journal: activeRun ? runOrchestrator.getRunJournal(request.runId) : requested || null,
          active: Boolean(activeRun),
          ...(activeRun?.ownerToken ? { ownerToken: activeRun.ownerToken } : {}),
        });
      })
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === 'getTools') {
    if (!extensionPageSender) {
      return rejectUnauthorizedMessage(sendResponse);
    }
    sendResponse({ tools: runOrchestrator.getToolImplementations() });
    return true;
  }

  return null;
}
