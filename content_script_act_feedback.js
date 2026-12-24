/** @fileoverview Act activity indicator shared by the optional notch and on-demand injection. */
(() => {
  if (window.top !== window || window.__promptPaulActFeedbackInstalled === true) return;
  window.__promptPaulActFeedbackInstalled = true;
  const GLOW_HOST_ATTRIBUTE = 'data-prompt-paul-act-glow';
  const GLOW_STYLE = `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483639;
      display: block;
      pointer-events: none;
    }

    /* Soft inward-fading edge glow in the Superwhisper style: the screen
       edges glow without a hard outline, following a window-like corner
       radius, and breathe gently while Act is active. */
    .act-glow-frame {
      position: absolute;
      inset: 0;
      border-radius: 14px;
      box-shadow:
        inset 0 0 3px 2px rgba(34, 73, 233, 0.5),
        inset 0 0 18px 8px rgba(34, 73, 233, 0.5),
        inset 0 0 46px 22px rgba(34, 73, 233, 0.36),
        inset 0 0 90px 28px rgba(34, 73, 233, 0.14);
      animation: act-glow-breathe 2.6s ease-in-out infinite;
    }

    @keyframes act-glow-breathe {
      0%,
      100% {
        opacity: 0.82;
      }
      50% {
        opacity: 1;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .act-glow-frame {
        animation: none;
      }
    }
  `;
  const GLOW_LEASE_MS = 90_000;
  const GLOW_LEASE_CHECK_TIMEOUT_MS = 5_000;
  let glowHost = null;
  let glowRunId = null;
  let glowExpiryTimer = null;
  // The notch can mount or unmount during an active run. Only update its own
  // shell, never a page element that happens to have the same selector.
  let shell = null;
  window.__promptPaulAttachActShell = (element) => {
    shell = element;
    shell?.setAttribute('data-act-running', String(Boolean(glowRunId)));
  };
  // The glow lasts as long as the run owns the page, so a lease is renewed
  // from the background instead of dropping the glow mid-run. A missing
  // answer is a bounded failure and clears it.
  function armGlowLease(runId) {
    clearTimeout(glowExpiryTimer);
    glowExpiryTimer = setTimeout(() => renewGlowLease(runId), GLOW_LEASE_MS);
  }
  function renewGlowLease(runId) {
    glowExpiryTimer = null;
    if (glowRunId !== runId) return;
    let settled = false;
    const checkTimer = setTimeout(() => finish(false), GLOW_LEASE_CHECK_TIMEOUT_MS);
    function finish(active) {
      if (settled) return;
      settled = true;
      clearTimeout(checkTimer);
      if (glowRunId !== runId) return;
      if (active) armGlowLease(runId);
      else setActGlow(false, runId);
    }
    try {
      chrome.runtime.sendMessage({ action: 'notchActRunStateQuery', runId }, (reply) => {
        void chrome.runtime.lastError;
        finish(reply?.active === true);
      });
    } catch (_) {
      finish(false);
    }
  }
  function setActGlow(active, runId) {
    const nextRunId = String(runId || '').slice(0, 128);
    if (!active) {
      if (glowRunId && nextRunId && glowRunId !== nextRunId) return;
      clearTimeout(glowExpiryTimer);
      glowExpiryTimer = null;
      glowHost?.remove();
      shell?.setAttribute('data-act-running', 'false');
      glowHost = null;
      glowRunId = null;
      return;
    }
    if (!nextRunId) return;
    shell?.setAttribute('data-act-running', 'true');
    if (!glowHost?.isConnected) {
      glowHost = document.createElement('div');
      glowHost.setAttribute(GLOW_HOST_ATTRIBUTE, '');
      glowHost.setAttribute('aria-hidden', 'true');
      const glowShadow = glowHost.attachShadow({ mode: 'open' });
      glowShadow.innerHTML = `<style>${GLOW_STYLE}</style><div class="act-glow-frame" aria-hidden="true"></div>`;
      document.documentElement.appendChild(glowHost);
    }
    glowRunId = nextRunId;
    armGlowLease(nextRunId);
  }
  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (request?.action !== 'notchActRunState') return;
    setActGlow(request.active === true, request.runId);
    sendResponse?.({ received: true });
  });
})();
