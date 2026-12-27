/** @fileoverview Runtime message handling for run lifecycle, tool access, and Act mission control. @module runMessages */
import {
  GENERIC_ACT_CONTINUATION_INSTRUCTION,
  resolveResumeInstruction,
  safeTabOrigin,
} from '../utils/pageActionCheckpoint.js';
import { loadStoredProfiles } from './providerRuntime.js';
import { startProcedureCapture, stopProcedureCapture } from './pageAction.js';
import {
  actionDispatcher,
  extensionOnly,
  failureResponse,
  reply,
  replyFailure,
  replyFalse,
  respondAsync,
} from './messageUtils.js';
const inFlight = new Set();
const MAX_CORRECTION_CHARS = 4_000;
const EXPIRED_INPUT =
  'This question is no longer waiting for an answer (it timed out or the run ended). Send a new message to continue.';
const fail = (message) => {
  throw new Error(message);
};
const reject = (dependencies, sendResponse, error) =>
  dependencies.rejectUnauthorizedMessage(sendResponse, error);
const readTab = (chrome, tabId) =>
  Promise.resolve()
    .then(() => chrome.tabs.get(tabId))
    .catch(() => null);
async function resolveActSourceTab({ chrome, resolvePanelTabId }, sender, preferredTabId) {
  const tabId = Number(preferredTabId) || null;
  if (tabId != null && (await readTab(chrome, tabId))) return tabId;
  return resolvePanelTabId(sender?.tab?.id ?? null, { rejectUnsupportedActive: true });
}
async function resolveTabOrigin(chrome, tabId) {
  if (!Number.isInteger(tabId)) return null;
  const tab = await readTab(chrome, tabId);
  return (tab && safeTabOrigin(tab.url)) || null;
}
const describeTab = (tab, fallbackId = null) => ({
  id: Number(tab?.id ?? fallbackId) || null,
  title: String(tab?.title || '').slice(0, 120),
  url: String(tab?.url || '').slice(0, 200),
});
const destError = (checkpointRunId, reason, savedTab, proposedTab) => {
  const error = new Error(
    reason === 'changed'
      ? 'The saved page now shows a different site. Choose where to continue this Act task.'
      : 'The original page for this Act task is no longer open. Choose where to continue it.'
  );
  error.destinationChoice = {
    missionRunId: checkpointRunId,
    reason,
    savedTab,
    proposedTab: proposedTab ? describeTab(proposedTab) : null,
  };
  return error;
};
async function resolveSourceTab(d, sender, request, checkpoint, checkpointRunId) {
  const savedTabId = Number(checkpoint.sourceTabId) || null;
  const confirmedTabId = Number(request.confirmedSourceTabId) || null;
  const askDestination = async (reason, savedTab) => {
    const proposedId = await d.resolvePanelTabId(sender?.tab?.id ?? null, {
      rejectUnsupportedActive: true,
    });
    const proposedTab = proposedId != null ? await readTab(d.chrome, proposedId) : null;
    return destError(checkpointRunId, reason, savedTab, proposedTab);
  };
  if (confirmedTabId != null) {
    if (!(await readTab(d.chrome, confirmedTabId)))
      fail('The chosen page is no longer open. Open it and resume again.');
    return confirmedTabId;
  }
  if (savedTabId == null) return resolveActSourceTab(d, sender, null);
  const savedTab = await readTab(d.chrome, savedTabId);
  if (!savedTab) throw await askDestination('missing', describeTab(null, savedTabId));
  const expectedOrigin = checkpoint.sourceTabOrigin || null;
  const savedOrigin = safeTabOrigin(savedTab.url);
  if (expectedOrigin && savedOrigin && savedOrigin !== expectedOrigin)
    throw await askDestination('changed', describeTab(savedTab));
  return savedTabId;
}
async function notifyHermesStart(provider, trackFeatureUsed) {
  if (provider !== 'hermes') return;
  try {
    await trackFeatureUsed?.('hermes');
  } catch (_) {
    /* best effort */
  }
}
async function startResumedRun(d, opts) {
  const { checkpoint, instruction, sourceTabId, sourceTabOrigin, actCheckpoint, clearWarning } =
    opts;
  const effectiveConfig = await d.resolveStoredRunConfig({
    ...{ profileId: checkpoint.profileId, pageActions: true, pageActionsMultiTab: true },
    ...{ sourceTabId, sourceTabOrigin, tool_choice: 'auto', webSearch: false },
    ...{ userInstruction: instruction, actCheckpoint },
    messages: [{ role: 'user', content: instruction }],
  });
  const ownerToken = d.randomId();
  const runId = await d.runOrchestrator.startRun(effectiveConfig, ownerToken);
  await notifyHermesStart(effectiveConfig.provider, d.trackFeatureUsed);
  try {
    await d.clearPageActionCheckpoint(opts.checkpointRunId);
  } catch (error) {
    (d.logger || console).warn?.(`[RunMessages] ${clearWarning}: ${error.message}`);
  }
  return { runId, ownerToken, sourceTabId: d.runOrchestrator.getRun(runId)?.sourceTabId ?? null };
}
function guardResume(send, checkpointRunId, noun) {
  if (!checkpointRunId || !inFlight.has(checkpointRunId)) return false;
  return reply(send, {
    success: false,
    error: `${noun} ${checkpointRunId} is already being resumed.`,
  });
}
function startResume(send, checkpointRunId, prepare) {
  Promise.resolve()
    .then(prepare)
    .then((result) => send({ success: true, resumed: true, ...result }))
    .catch((error) =>
      send(
        failureResponse(
          error,
          error.destinationChoice
            ? { requiresDestinationChoice: true, ...error.destinationChoice }
            : {}
        )
      )
    )
    .finally(() => checkpointRunId && inFlight.delete(checkpointRunId));
}
function resolveWait(request, sender, dependencies, config) {
  const { isAuthorizedRunRequest, runOrchestrator, sendResponse: send } = dependencies;
  if (!runOrchestrator.activeRuns.has(request.runId))
    return replyFailure(send, config.expiredMessage, { expired: true });
  if (!isAuthorizedRunRequest(request, sender))
    return replyFailure(send, config.unauthorizedMessage);
  const run = runOrchestrator.activeRuns.get(request.runId);
  if (run.sourceTabId == null || request.sourceTabId !== run.sourceTabId)
    return replyFailure(send, config.mismatchMessage);
  return config.resolve(request)
    ? reply(send, { success: true })
    : replyFailure(send, config.expiredMessage, { expired: true });
}
async function prepareStartRun(d, sender, config, ownerToken) {
  const effectiveConfig = await d.resolveStoredRunConfig(config);
  if (
    effectiveConfig.provider === 'hermes' &&
    d.hermesSessionResetLock.isLocked(effectiveConfig.profileId)
  )
    fail('Hermes New chat is still resetting the previous session.');
  if (effectiveConfig.pageActions || effectiveConfig.errand) {
    effectiveConfig.sourceTabId = await resolveActSourceTab(
      { chrome: d.chrome, resolvePanelTabId: d.resolvePanelTabId },
      sender,
      effectiveConfig.sourceTabId
    );
    if (effectiveConfig.sourceTabId == null)
      fail('Act needs an active web page. Open a web page and try again.');
    effectiveConfig.sourceTabOrigin = await resolveTabOrigin(d.chrome, effectiveConfig.sourceTabId);
  }
  if (effectiveConfig.provider === 'hermes') effectiveConfig.webSearch = false;
  const runId = await d.runOrchestrator.startRun(effectiveConfig, ownerToken);
  await notifyHermesStart(effectiveConfig.provider, d.trackFeatureUsed);
  return runId;
}
async function resumeMission(d, sender, request, checkpointRunId) {
  const checkpoint = await d.getPageActionCheckpoint(checkpointRunId);
  if (!checkpoint) fail('The Act mission is no longer available.');
  if (!checkpoint.profileId) fail('The Act mission is missing its saved connection.');
  if (d.runOrchestrator?.activeRuns?.has(checkpointRunId))
    fail('This Act mission is already running.');
  const sourceTabId = await resolveSourceTab(d, sender, request, checkpoint, checkpointRunId);
  if (sourceTabId == null)
    fail('Act needs an active web page. Open the page you were working on and try again.');
  const confirmedTabId = Number(request.confirmedSourceTabId);
  if (Number.isInteger(confirmedTabId)) {
    const resolvedOrigin = safeTabOrigin((await readTab(d.chrome, sourceTabId))?.url);
    if (resolvedOrigin) checkpoint.sourceTabOrigin = resolvedOrigin;
  }
  const sourceTabOrigin =
    checkpoint.sourceTabOrigin || (await resolveTabOrigin(d.chrome, sourceTabId)) || '';
  const instruction =
    resolveResumeInstruction(checkpoint.instruction) || GENERIC_ACT_CONTINUATION_INSTRUCTION;
  return startResumedRun(d, {
    checkpoint,
    checkpointRunId,
    instruction,
    sourceTabId,
    sourceTabOrigin,
    actCheckpoint: checkpoint,
    clearWarning: 'Could not clear resumed Act mission',
  });
}
async function correctMission(d, request, checkpointRunId, instruction) {
  const checkpoint = await d.getPageActionCheckpoint(checkpointRunId);
  if (!checkpoint)
    fail('The paused Act task is no longer available. Send a new message to continue.');
  if (d.runOrchestrator?.activeRuns?.has(checkpointRunId))
    fail('This Act task is still running. Stop it before changing the task.');
  if (!checkpoint.profileId)
    fail('The paused Act task is missing its saved connection. Send a new message to continue.');
  const savedTabId = checkpoint.sourceTabId;
  if (!Number.isInteger(savedTabId))
    fail(
      'The paused Act task has no saved page. Return to the page and send the changed instruction again.'
    );
  const tab = await readTab(d.chrome, savedTabId);
  if (!tab)
    fail(
      'The saved page for this Act task is no longer open. Reopen it and send the changed instruction again.'
    );
  const expectedOrigin = checkpoint.sourceTabOrigin || null;
  const currentOrigin = safeTabOrigin(tab.url);
  if (!expectedOrigin || !currentOrigin)
    fail(
      'The saved page could not be verified. Return to the original page and send the changed instruction again.'
    );
  if (currentOrigin !== expectedOrigin)
    fail(
      'The saved page now shows a different site. Return to the original page and send the changed instruction again.'
    );
  return startResumedRun(d, {
    checkpoint,
    checkpointRunId,
    instruction,
    sourceTabId: savedTabId,
    sourceTabOrigin: currentOrigin,
    actCheckpoint: { ...checkpoint, planner: null },
    clearWarning: 'Could not clear corrected Act task',
  });
}
async function approveSite(d, request, decisionRun, pending) {
  const current = await d.pageActionDocumentProvider(
    decisionRun.pageActions.targetTabId ||
      (decisionRun.pageActions.errand ? null : decisionRun.sourceTabId)
  );
  if (d.getPageActionSiteOrigin(current?.url) !== pending.documentOrigin)
    throw new Error('The target site changed. Re-inspect before approving a site policy.');
  await d.pageActionSitePolicyStore.update(pending.siteOrigin, 'allow_low_risk');
  if (decisionRun.pageActions.pendingConfirmation !== pending)
    return replyFailure(
      d.sendResponse,
      'The approval expired. The site policy was saved, but no action was approved.',
      { expired: true }
    );
  decisionRun.pageActions.sitePolicies = {
    ...decisionRun.pageActions.sitePolicies,
    [pending.siteOrigin]: 'allow_low_risk',
  };
  const accepted = d.runOrchestrator.resolvePageActionDecision(
    request.runId,
    request.confirmationId,
    true,
    false
  );
  return accepted
    ? reply(d.sendResponse, { success: true })
    : replyFailure(d.sendResponse, 'The approval is no longer waiting.', { expired: true });
}
async function modelSupport(d) {
  const { selectedProfile, defaultProfile } = await loadStoredProfiles(d.chrome.storage.local, {
    fallbackToFirst: true,
  });
  const profile = d.resolvePreferredProfile({ selectedProfile, defaultProfile });
  return {
    ...{ success: true, supportsTools: d.getProfileToolSupport(profile) },
    modelName: String(profile?.modelName || '').slice(0, 256),
  };
}
const runHandlers = {
  startRun(request, sender, d) {
    if (!d.extensionPageSender)
      return reply(d.sendResponse, { error: 'Runs must start from a Prompt Paul page.' });
    const ownerToken = d.randomId();
    prepareStartRun(d, sender, request.config || {}, ownerToken)
      .then((runId) =>
        d.sendResponse({
          ...{ runId, ownerToken },
          sourceTabId: d.runOrchestrator.getRun(runId)?.sourceTabId ?? null,
        })
      )
      .catch((error) => d.sendResponse({ error: error.message }));
    return true;
  },
  resumeActRun: extensionOnly((request, sender, d) => {
    const send = d.sendResponse;
    const checkpointRunId = String(request.checkpointRunId || '').trim();
    if (checkpointRunId) {
      if (guardResume(send, checkpointRunId, 'Act mission')) return true;
      inFlight.add(checkpointRunId);
    }
    startResume(send, checkpointRunId, () => resumeMission(d, sender, request, checkpointRunId));
    return true;
  }, 'Act resume must come from Prompt Paul.'),
  resumeActCorrection: extensionOnly((request, sender, d) => {
    const send = d.sendResponse;
    const checkpointRunId =
      typeof request.checkpointRunId === 'string' ? request.checkpointRunId.trim() : '';
    const instruction = typeof request.instruction === 'string' ? request.instruction.trim() : '';
    if (!checkpointRunId) return replyFailure(send, 'A checkpoint run id is required.');
    if (!instruction)
      return replyFailure(send, 'Enter the changed instruction to continue the Act task.');
    if (instruction.length > MAX_CORRECTION_CHARS)
      return replyFailure(
        send,
        `The changed instruction must be ${MAX_CORRECTION_CHARS} characters or fewer.`
      );
    if (guardResume(send, checkpointRunId, 'Act task')) return true;
    inFlight.add(checkpointRunId);
    startResume(send, checkpointRunId, () =>
      correctMission(d, request, checkpointRunId, instruction)
    );
    return true;
  }, 'Act task correction must come from Prompt Paul.'),
  executeRun(request, sender, d) {
    const { isAuthorizedRunRequest, logger, runOrchestrator } = d;
    const send = d.sendResponse;
    const { runId, requestConfig } = request;
    if (!isAuthorizedRunRequest(request, sender))
      return reject(d, send, 'Run execution is not authorized.');
    if (!runOrchestrator.getRun(runId))
      return replyFalse(send, { error: `Run ${runId} not found` });
    if (!requestConfig || typeof requestConfig !== 'object')
      return replyFalse(send, { error: 'A valid run configuration is required.' });
    void runOrchestrator.execute(runId, requestConfig).catch((error) => {
      (logger || console).error('Background: Run execution failed after acknowledgement:', error);
    });
    return replyFalse(send, { success: true, accepted: true });
  },
  executeTool(request, sender, d) {
    if (!d.isAuthorizedRunRequest(request, sender))
      return reject(d, d.sendResponse, 'Tool execution is not authorized.');
    return respondAsync(
      d.sendResponse,
      d.runOrchestrator.executeTool(request.runId, request.toolCall),
      (result) => result,
      (error) => ({ error: error.message, code: String(error.code || '').slice(0, 80) })
    );
  },
  hermesApprovalDecision(request, sender, d) {
    const { isAuthorizedRunRequest, runOrchestrator } = d;
    const send = d.sendResponse;
    if (!isAuthorizedRunRequest(request, sender))
      return replyFailure(send, 'Hermes approval is not authorized.');
    const run = runOrchestrator.activeRuns.get(request.runId);
    if (
      !run ||
      run.config?.provider !== 'hermes' ||
      (run.sourceTabId != null && request.sourceTabId !== run.sourceTabId)
    )
      return replyFailure(send, 'Hermes run was not found.');
    return respondAsync(
      send,
      runOrchestrator.resolveHermesApproval(request.runId, request.approvalId, request.choice),
      (success) => ({ success }),
      (error) => ({ success: false, error: error.message })
    );
  },
  getRunJournal(request, sender, d) {
    const { chrome, extensionPageSender, getRunJournalStorageKey, runOrchestrator } = d;
    const send = d.sendResponse;
    if (!extensionPageSender)
      return replyFailure(send, 'Run journals are available only to Prompt Paul pages.');
    const key = getRunJournalStorageKey();
    chrome.storage.session
      .get([key])
      .then((result) => {
        const journals = result?.[key] || {};
        const requested = request.runId ? journals[request.runId] : null;
        const activeRun = request.runId ? runOrchestrator.getRun(request.runId) : null;
        send({
          success: true,
          journal: activeRun ? runOrchestrator.getRunJournal(request.runId) : requested || null,
          active: Boolean(activeRun),
          ...(activeRun?.ownerToken ? { ownerToken: activeRun.ownerToken } : {}),
        });
      })
      .catch((error) => send({ success: false, error: error.message }));
    return true;
  },
  getTools: extensionOnly((request, sender, d) =>
    reply(d.sendResponse, { tools: d.runOrchestrator.getToolImplementations() })
  ),
};
const actHandlers = {
  getActModelSupport: extensionOnly(
    (request, sender, d) =>
      respondAsync(
        d.sendResponse,
        modelSupport(d),
        (result) => result,
        () => ({ success: false, error: 'Model support status is unavailable.' })
      ),
    'Model support status requires a Prompt Paul extension page.'
  ),
  setPageActionSitePolicy: extensionOnly(
    (request, sender, d) =>
      respondAsync(
        d.sendResponse,
        d.pageActionSitePolicyStore.update(request.origin, request.policy),
        (policies) => ({ success: true, policies })
      ),
    'Site policy changes require a Prompt Paul extension page.'
  ),
  pageActionDecision(request, sender, d) {
    const send = d.sendResponse;
    const decisionRun = d.runOrchestrator.activeRuns.get(request.runId);
    if (!d.extensionPageSender)
      return replyFailure(send, 'Approval decisions must come from the Prompt Paul extension.');
    if (!decisionRun)
      return replyFailure(
        send,
        'This approval is no longer waiting (the run ended, timed out, or was stopped). Send a new message to continue.',
        { expired: true }
      );
    if (!d.isAuthorizedRunRequest(request, sender))
      return replyFailure(
        send,
        'This approval could not be verified for the current run. Reload Prompt Paul and try again.'
      );
    const senderTabId = request.sourceTabId ?? sender?.tab?.id;
    if (decisionRun.sourceTabId == null || senderTabId !== decisionRun.sourceTabId)
      return replyFailure(send, 'Approval decision does not match the run source tab.');
    if (request.allowSite === true && request.approved === true) {
      const pending = decisionRun.pageActions?.pendingConfirmation;
      if (!pending || pending.id !== request.confirmationId || !pending.siteOrigin)
        return replyFailure(send, 'The site approval is no longer waiting.', { expired: true });
      void approveSite(d, request, decisionRun, pending).catch((error) =>
        replyFailure(send, error)
      );
      return true;
    }
    const accepted = d.runOrchestrator.resolvePageActionDecision(
      request.runId,
      request.confirmationId,
      request.approved === true,
      request.approveAll === true
    );
    if (accepted) return reply(send, { success: true });
    return replyFailure(
      send,
      'This approval is no longer waiting (it was already answered or timed out).',
      { expired: true }
    );
  },
  pageUserInputResponse(request, sender, d) {
    return resolveWait(request, sender, d, {
      ...{
        expiredMessage: EXPIRED_INPUT,
        unauthorizedMessage: 'User input response is not authorized.',
      },
      mismatchMessage: 'User input response does not match the run.',
      resolve: (req) =>
        d.runOrchestrator.resolvePageUserInput(req.runId, req.requestId, req.answer),
    });
  },
  pageManualInterventionResume(request, sender, d) {
    return resolveWait(request, sender, d, {
      ...{ expiredMessage: 'This step is no longer waiting (it timed out or the run ended).' },
      ...{ unauthorizedMessage: 'Manual-intervention response is not authorized.' },
      mismatchMessage: 'Manual-intervention response does not match the run.',
      resolve: (req) =>
        d.runOrchestrator.resolvePageManualIntervention(
          req.runId,
          req.requestId,
          req.resume === undefined ? true : req.resume === true
        ),
    });
  },
  abortRun(request, sender, d) {
    const { isAuthorizedRunRequest, runOrchestrator } = d;
    const send = d.sendResponse;
    if (!isAuthorizedRunRequest(request, sender))
      return reject(d, send, 'Run abort is not authorized.');
    return respondAsync(
      send,
      runOrchestrator.abort(request.runId),
      (success) => ({ success: success !== false }),
      (error) => ({ success: false, error: error.message })
    );
  },
  pauseActRunForChange: extensionOnly((request, sender, d) => {
    const { isAuthorizedRunRequest, runOrchestrator } = d;
    const send = d.sendResponse;
    if (!runOrchestrator.activeRuns?.has(request.runId))
      return replyFailure(send, 'This Act task is no longer running.', { expired: true });
    if (!isAuthorizedRunRequest(request, sender))
      return replyFailure(send, 'Act task change is not authorized.');
    return respondAsync(
      send,
      runOrchestrator.pauseActRunForChange(request.runId),
      (result) => result,
      (error) => ({ success: false, error: error.message })
    );
  }, 'Act task changes must come from Prompt Paul.'),
  startProcedureCapture: extensionOnly(
    (request, sender, d) =>
      respondAsync(
        d.sendResponse,
        (async () => {
          const tabId = await resolveActSourceTab(d, sender, request.tabId);
          if (tabId == null)
            return { success: false, error: 'Open a supported web page to record a procedure.' };
          return (d.startProcedureCapture || startProcedureCapture)(tabId);
        })(),
        (result) => result,
        (error) => ({ success: false, error: error.message })
      ),
    'Procedure recording requires a Prompt Paul extension page.'
  ),
  stopProcedureCapture: extensionOnly(
    (request, sender, d) =>
      respondAsync(
        d.sendResponse,
        (async () => {
          const tabId = await resolveActSourceTab(d, sender, request.tabId);
          if (tabId == null)
            return {
              success: false,
              error: 'Open a supported web page to stop procedure recording.',
            };
          return (d.stopProcedureCapture || stopProcedureCapture)(tabId);
        })(),
        (result) => result,
        (error) => ({ success: false, error: error.message })
      ),
    'Procedure recording requires a Prompt Paul extension page.'
  ),
};
export const runActionHandlers = runHandlers;
export const pageActionActionHandlers = actHandlers;
export const handleRunMessage = actionDispatcher(runHandlers);
export const handlePageActionMessage = actionDispatcher(actHandlers);
