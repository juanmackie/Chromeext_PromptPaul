/** @fileoverview Fire-and-forget usage analytics for side-panel and notch */
/** @module chatUsageAnalytics */
export function trackInstructionUsage(instructionId, source = 'side_panel') {
  const id = typeof instructionId === 'string' ? instructionId.trim() : '';
  if (!id) return;
  try {
    chrome.runtime.sendMessage(
      {
        action: 'trackInstructionUsage',
        instructionId: id,
        source: source === 'notch' ? 'notch' : 'side_panel',
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  } catch (_) {
    /* ignore */
  }
}
