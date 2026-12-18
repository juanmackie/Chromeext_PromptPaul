/**
 * @fileoverview Act activity indicator shared by the optional notch and on-demand injection.
 */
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

    .act-glow-frame {
      position: absolute;
      inset: 4px;
      border: 3px solid rgba(34, 73, 233, 0.78);
      border-radius: 10px;
      box-shadow:
        0 0 0 1px rgba(34, 73, 233, 0.34),
        0 0 12px rgba(34, 73, 233, 0.64),
        0 0 30px rgba(34, 73, 233, 0.28),
        inset 0 0 14px rgba(34, 73, 233, 0.2);
      animation: act-glow-pulse 1.8s ease-in-out infinite;
    }

    @keyframes act-glow-pulse {
      0%,
      100% { opacity: 0.76; }
      50% { opacity: 1; }
    }

    @media (prefers-reduced-motion: reduce) {
      .act-glow-frame { animation: none; }
    }
  `;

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
    clearTimeout(glowExpiryTimer);
    glowExpiryTimer = setTimeout(() => setActGlow(false, nextRunId), 90_000);
  }

  chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
    if (request?.action === 'notchActRunState') {
      setActGlow(request.active === true, request.runId);
      sendResponse?.({ received: true });
    }
  });
})();
