/** @fileoverview Sender and run ownership checks for background message handlers.
 * @module runtimeAuthorization */
export function isExtensionSender(sender, extensionOrigin) {
  return (
    typeof extensionOrigin === 'string' &&
    extensionOrigin.length > 0 &&
    typeof sender?.url === 'string' &&
    sender.url.startsWith(extensionOrigin)
  );
}
export const isContentScriptSender = (sender, extensionOrigin) =>
  !isExtensionSender(sender, extensionOrigin) && Number.isInteger(sender?.tab?.id);
export function requestMatchesSenderTab(sender, requestedTabId) {
  if (requestedTabId == null) return true;
  return Number.isInteger(sender?.tab?.id) && Number(requestedTabId) === sender.tab.id;
}
export function isRunOwner(run, request, sender, extensionOrigin) {
  if (!run || !isExtensionSender(sender, extensionOrigin)) return false;
  const ownerToken = typeof request?.ownerToken === 'string' ? request.ownerToken : '';
  if (!ownerToken || ownerToken !== run.ownerToken) return false;
  if (request?.sourceTabId != null && request.sourceTabId !== run.sourceTabId) return false;
  return true;
}
