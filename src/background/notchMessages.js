/**
 * @fileoverview Background message routing for the Top Notch capability.
 * @module notchMessages
 */

/**
 * Answer whether an Act run still owns a tab, so its edge glow can outlive one
 * message without becoming unbounded. Only the content script of that tab may
 * ask, and the answer never carries run details.
 */
function handleActGlowQuery(request, sender, dependencies) {
  if (request?.action !== 'notchActRunStateQuery') return false;
  const runId = typeof request.runId === 'string' ? request.runId.slice(0, 128) : '';
  const tabId = sender?.tab?.id;
  const authorized =
    Boolean(runId) &&
    dependencies.isContentScriptSender?.(sender, dependencies.extensionOrigin) === true &&
    Number.isInteger(tabId);
  dependencies.sendResponse({
    active: authorized && dependencies.isNotchActRunActive?.(runId, tabId) === true,
  });
  return true;
}

/** Route UI requests to the Top Notch capability. */
export function handleNotchMessage(request, sender, dependencies) {
  if (handleActGlowQuery(request, sender, dependencies)) return true;
  if (request?.action !== 'notchAction') return null;
  dependencies
    .handleNotchAction(request, sender)
    .then(async (result) => {
      if (result?.success && dependencies.trackFeatureUsed) {
        try {
          await dependencies.trackFeatureUsed('notch');
        } catch (_) {
          // Capability telemetry is best-effort and cannot fail the Notch action.
        }
      }
      return dependencies.sendResponse(result);
    })
    .catch((error) => dependencies.sendResponse({ success: false, error: error.message }));
  return true;
}
