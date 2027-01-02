/** @fileoverview Optional top-centered Prompt Paul quick-action notch. @module contentScriptNotch */
(() => {
  if (window.top !== window || window.__promptPaulNotchRuntimeInstalled === true) return;
  window.__promptPaulNotchRuntimeInstalled = true;
  if (document.querySelector('[data-prompt-paul-notch-host]')) return;
  const STORAGE_KEY = 'notchEnabled';
  const POSITION_STORAGE_KEY = 'notchPosition';
  const PLACEMENT_STORAGE_KEY = 'notchPlacement';
  const DEFAULT_NOTCH_POSITION = 50;
  const DEFAULT_NOTCH_PLACEMENT = 'top';
  const PLACEMENTS = Object.freeze(['top', 'right', 'bottom', 'left']);
  const DRAG_THRESHOLD_PX = 4;
  const THEME_PREFERENCE_KEY = 'themePreference';
  const LEGACY_DARK_THEME_KEY = 'darkTheme';
  const SYSTEM_THEME_QUERY = '(prefers-color-scheme: dark)';
  const PINNED_ACTIONS_KEY = 'pinnedQuickActions';
  const INSTRUCTIONS_KEY = 'instructions';
  const HOST_ATTRIBUTE = 'data-prompt-paul-notch-host';
  const MAX_SELECTION_CHARS = 20_000;
  const MAX_PINNED_ACTIONS = 4;
  let host = null;
  let shadow = null;
  let expanded = false;
  let collapseTimer = null;
  let hoverTimer = null;
  let actEnabled = false;
  let dictationRecognition = null;
  let dictationPanelReady = null;
  let dictationListening = false;
  let themePreference = 'light';
  let notchPosition = DEFAULT_NOTCH_POSITION;
  let notchPlacement = DEFAULT_NOTCH_PLACEMENT;
  let notchPositionDirty = false;
  let pinned = false;
  let dragState = null;
  let dragClickSuppressed = false;
  let dragClickResetTimer = null;
  let notchResizeObserver = null;
  let hostWidth = 0;
  let hostHeight = 0;
  let notchSizeObserved = false;
  let appliedNotchSides = { left: undefined, top: undefined, right: undefined, bottom: undefined };
  let appliedNotchTransform = undefined;
  const systemThemeMediaQuery = window.matchMedia(SYSTEM_THEME_QUERY);
  const styleText = `
    :host { all: initial; position: fixed; top: max(0px, env(safe-area-inset-top)); left: 50%;
      z-index: 2147483640; display: block;
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      transform: translateX(-50%); }
    * {
      box-sizing: border-box; }
    .notch-shell { --notch-spring: cubic-bezier(0.22, 1, 0.36, 1);
      --notch-surface: light-dark(rgba(255, 255, 255, 0.96), rgba(25, 31, 54, 0.97));
      --notch-surface-deep: light-dark(#fcfbf7, #10152a);
      --notch-surface-top: light-dark(#ffffff, #191f36);
      --notch-surface-raised: light-dark(rgba(17, 25, 51, 0.045), rgba(246, 247, 255, 0.055));
      --notch-surface-hover: light-dark(rgba(34, 73, 233, 0.085), rgba(164, 184, 255, 0.12));
      --notch-edge: light-dark(rgba(21, 31, 60, 0.14), rgb(54 65 96 / 0.9));
      --notch-edge-soft: light-dark(rgba(21, 31, 60, 0.08), rgb(54 65 96 / 0.55));
      --notch-ink: light-dark(#111933, #f6f7ff); --notch-ink-strong: light-dark(#151f3c, #ffffff);
      --notch-ink-muted: light-dark(rgba(17, 25, 51, 0.72), rgba(246, 247, 255, 0.76));
      --notch-ink-subtle: light-dark(rgba(17, 25, 51, 0.5), rgba(246, 247, 255, 0.52));
      --notch-ink-faint: light-dark(rgba(17, 25, 51, 0.34), rgba(246, 247, 255, 0.34));
      --notch-brand: light-dark(#2249e9, #a4b8ff);
      --notch-brand-bright: light-dark(#3555ee, #c3ceff);
      --notch-brand-soft: light-dark(rgba(34, 73, 233, 0.1), rgba(164, 184, 255, 0.14));
      --notch-brand-border: light-dark(rgba(34, 73, 233, 0.38), rgba(164, 184, 255, 0.52));
      --notch-brand-border-soft: light-dark(rgba(34, 73, 233, 0.24), rgba(164, 184, 255, 0.3));
      --notch-energy-gradient: linear-gradient(100deg, #2249e9, #a4b8ff 54%, #ffe68c);
      --notch-energy-soft: radial-gradient(
        circle at 18% -30%,
        light-dark(rgba(34, 73, 233, 0.1), rgba(164, 184, 255, 0.14)),
        transparent 46%
      );
      --notch-mark-fill: radial-gradient(
        circle at 68% 28%,
        light-dark(rgba(255, 202, 51, 0.5), rgba(255, 230, 140, 0.55)),
        transparent 42%
      );
      --notch-brand-foreground: light-dark(#ffffff, #10152a);
      --notch-surface-pinned: light-dark(rgba(17, 25, 51, 0.035), rgba(246, 247, 255, 0.038));
      --notch-shadow: light-dark(rgba(21, 31, 60, 0.2), rgba(16, 21, 42, 0.48));
      --notch-shadow-soft: light-dark(rgba(21, 31, 60, 0.12), rgba(16, 21, 42, 0.28));
      --notch-error: light-dark(#b42318, #ffb4ab); position: relative; display: flex;
      flex-direction: column; align-items: center; width: 172px; pointer-events: none;
      color-scheme: dark; font-size: 13px; font-variant-numeric: tabular-nums; line-height: 1.35;
      transition: width 460ms var(--notch-spring); }
    .notch-energy-bar { position: absolute; inset: 0 10% auto; z-index: 2; height: 2px;
      overflow: hidden; border-radius: 0 0 4px 4px; pointer-events: none; }
    .notch-energy-bar::before { position: absolute; inset: 0; border-radius: inherit;
      background: var(--notch-energy-gradient); content: ''; }
    .notch-shell[data-act-running='true'] .notch-energy-bar::before {
      inset: 0 auto 0 0; width: 220%; opacity: 0.94;
      animation: notch-energy-flow 2.4s linear infinite; }
    .notch-shell[data-theme='light'] { color-scheme: light;
      --notch-energy-gradient: linear-gradient(100deg, #2249e9, #3555ee 54%, #ffca33); }
    .notch-shell[data-expanded='true'] {
      width: min(390px, calc(100vw - 24px)); }
    .notch-rail {
      pointer-events: auto; display: flex; cursor: grab; touch-action: none; align-items: center;
      justify-content: center; width: 100%; height: 37px; min-height: 37px; padding: 4px 7px;
      overflow: hidden; border: 1px solid var(--notch-edge); border-top: 0;
      border-radius: 0 0 19px 19px;
      background: var(--notch-energy-soft),
        linear-gradient(180deg, var(--notch-surface-top), var(--notch-surface));
      box-shadow: inset 0 -1px var(--notch-edge-soft), inset 0 1px rgba(255, 255, 255, 0.08),
        0 14px 26px var(--notch-shadow-soft);
      transition: height 460ms var(--notch-spring), border-radius 460ms var(--notch-spring),
        border-color 220ms ease, background-color 220ms ease, box-shadow 240ms ease; }
    .notch-rail:active {
      cursor: grabbing; }
    .notch-shell[data-expanded='true'] .notch-rail { height: 42px; min-height: 42px;
      border-bottom-color: transparent; border-radius: 0;
      box-shadow: inset 0 -1px var(--notch-edge-soft), inset 0 1px rgba(255, 255, 255, 0.08); }
    :is(.notch-toggle, .notch-close, .notch-action) {
      appearance: none; border: 0; font: inherit; cursor: pointer; }
    .notch-toggle { display: flex; align-items: center; justify-content: center; width: 100%;
      height: 28px; padding: 0 8px; border-radius: 14px; background: transparent; }
    .notch-toggle:active {
      transform: scale(0.985); }
    .notch-toggle:is(:hover, :focus-visible) {
      background: var(--notch-surface-hover); }
    :is(.notch-toggle:hover, .notch-toggle:focus-visible) .notch-mark {
      border-color: var(--notch-brand); }
    .notch-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden;
      clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
    :is(.notch-toggle, .notch-close, .notch-action):focus-visible {
      outline: 2px solid var(--notch-brand); outline-offset: 2px; }
    .notch-toggle-content {
      display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; }
    .notch-toggle-name {
      color: var(--notch-ink-muted); font-size: 11px; font-weight: 650; letter-spacing: -0.005em; }
    :is(.notch-mark, .notch-close, .notch-act-submit, .notch-action-icon) {
      display: grid; place-items: center; }
    .notch-mark { width: 19px; height: 19px; border: 1px solid var(--notch-brand-border);
      border-radius: 7px; background: var(--notch-mark-fill), var(--notch-brand-soft);
      color: var(--notch-brand-bright);
      box-shadow: inset 0 1px rgba(255, 255, 255, 0.16), 0 0 14px var(--notch-brand-soft);
      transform: rotate(-3deg); }
    .notch-toggle:hover .notch-mark {
      transform: rotate(3deg) scale(1.04); }
    .notch-mark::before { width: 7px; height: 7px; content: ''; border-radius: 2px 5px 3px 5px;
      background: currentColor; transform: rotate(18deg); }
    .notch-status { width: 5px; height: 5px; margin-left: 1px; border-radius: 50%;
      background: var(--notch-brand); box-shadow: 0 0 0 3px var(--notch-brand-soft); }
    .notch-shell[data-act-running='true'] .notch-status {
      box-shadow: 0 0 0 4px var(--notch-brand-soft), 0 0 12px var(--notch-brand);
      animation: notch-signal 1.1s ease-in-out infinite; }
    .notch-panel { width: 100%; pointer-events: auto; padding: 14px 14px 15px; overflow: hidden;
      border: 1px solid var(--notch-edge); border-top: 0; border-radius: 0 0 24px 24px;
      background: var(--notch-energy-soft),
        linear-gradient(180deg, var(--notch-surface), var(--notch-surface-deep));
      box-shadow: inset 0 1px rgba(255, 255, 255, 0.035),
        0 22px 42px var(--notch-shadow); }
    :is(.notch-panel, .notch-act-form, .notch-pinned-section, .notch-procedures-section)[hidden] {
      display: none; }
    .notch-panel.notch-collapsing {
      animation: notch-fold 200ms ease both; pointer-events: none; }
    .notch-panel:not([hidden]) {
      animation: notch-unfold 480ms var(--notch-spring) both; }
    .notch-panel:not([hidden]) .notch-header {
      animation: notch-settle 420ms var(--notch-spring) 40ms both; }
    .notch-panel:not([hidden]) .notch-site-row {
      animation: notch-settle 420ms var(--notch-spring) 90ms both; }
    .notch-panel:not([hidden]) .notch-action {
      animation: notch-settle 420ms var(--notch-spring) both; }
    .notch-panel:not([hidden]) .notch-action:nth-child(1) {
      animation-delay: 120ms; }
    .notch-panel:not([hidden]) .notch-action:nth-child(2) {
      animation-delay: 155ms; }
    .notch-panel:not([hidden]) .notch-action:nth-child(3) {
      animation-delay: 190ms; }
    .notch-panel:not([hidden]) .notch-action:nth-child(4) {
      animation-delay: 225ms; }
    .notch-panel:not([hidden]) .notch-action:nth-child(5) {
      animation-delay: 260ms; }
    :is(.notch-header, .notch-site-row, .notch-action-label) {
      display: flex; align-items: center; }
    .notch-header {
      justify-content: space-between; gap: 12px; margin-bottom: 9px; padding: 0 2px; }
    .notch-title {
      display: block; color: var(--notch-ink-strong); font-size: 17px; font-weight: 680;
      letter-spacing: -0.035em; line-height: 1.1; }
    .notch-kicker {
      display: block; margin-top: 4px; color: var(--notch-ink-subtle); font-size: 10px;
      font-weight: 600; letter-spacing: 0.015em; }
    .notch-model-status { max-width: 100%; margin-top: 3px; overflow: hidden;
      color: var(--notch-ink-muted); font-size: 9px; font-weight: 650; line-height: 1.2; }
    .notch-close { width: 30px; height: 30px; padding: 0 0 2px;
      border: 1px solid var(--notch-edge-soft); border-radius: 10px;
      background: var(--notch-surface-raised); color: var(--notch-ink-subtle); font-size: 19px;
      line-height: 1; }
    .notch-close:active {
      transform: scale(0.94); }
    .notch-close:hover {
      background: var(--notch-surface-hover); color: var(--notch-ink-strong); }
    .notch-site-row { gap: 7px; min-width: 0; width: fit-content; max-width: 100%;
      margin-bottom: 11px; padding: 5px 8px; border: 1px solid var(--notch-edge-soft);
      border-radius: 9px; background: var(--notch-surface-raised); color: var(--notch-ink-subtle); }
    .notch-site-dot {
      width: 6px; height: 6px; flex: 0 0 auto; border-radius: 50%; background: var(--notch-brand);
      box-shadow: 0 0 8px var(--notch-brand); }
    .notch-site {
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .notch-actions {
      display: grid; gap: 7px; }
    :is(.notch-primary-actions, .notch-utility-actions, .notch-secondary-actions) {
      display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .notch-action { display: flex; align-items: center; gap: 9px; width: 100%; min-height: 39px;
      padding: 8px 10px; border: 1px solid var(--notch-edge-soft); border-radius: 12px;
      background: var(--notch-surface-raised); color: var(--notch-ink); text-align: left;
      box-shadow: inset 0 1px rgba(255, 255, 255, 0.035);
      transition: background-color 180ms ease, border-color 180ms ease, transform 180ms ease,
        box-shadow 180ms ease; }
    .notch-primary-actions .notch-action {
      min-height: 52px; padding: 9px 11px; }
    .notch-primary-actions .notch-action:first-child { grid-column: 1 / -1; min-height: 58px;
      border-color: var(--notch-brand-border-soft); }
    .notch-primary-actions .notch-action-copy {
      width: 100%; }
    .notch-primary-actions .notch-action-label {
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .notch-utility-actions {
      gap: 6px; margin-top: 6px; }
    .notch-utility-action {
      justify-content: center; min-height: 34px; padding: 6px 8px; }
    .notch-utility-action .notch-action-icon {
      width: 18px; height: 18px; }
    .notch-utility-action .notch-action-label {
      font-size: 10px; }
    .notch-utility-action:is(.notch-dictation-active, .notch-act-enabled) {
      border-color: var(--notch-brand-border); background: var(--notch-brand-soft);
      color: var(--notch-ink-strong); }
    .notch-act-form { display: flex; gap: 6px; margin-top: 7px; padding: 5px;
      border: 1px solid var(--notch-brand-border-soft); border-radius: 10px;
      background: var(--notch-surface-top); box-shadow: 0 0 16px var(--notch-brand-soft); }
    .notch-act-input { min-width: 0; flex: 1 1 auto; height: 31px; padding: 0 8px; border: 0;
      outline: none; background: transparent; color: var(--notch-ink); font: inherit; }
    .notch-act-input::placeholder {
      color: var(--notch-ink-faint); }
    .notch-act-submit { width: 31px; height: 31px; flex: 0 0 auto; padding: 0; border: 0;
      border-radius: 7px; background: var(--notch-brand); color: var(--notch-brand-foreground); }
    .notch-act-submit:hover {
      background: var(--notch-brand-bright); }
    .notch-act-submit .notch-action-icon {
      width: 17px; height: 17px; }
    .notch-secondary-actions {
      gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--notch-edge-soft); }
    .notch-secondary-actions .notch-action {
      justify-content: center; min-height: 32px; padding: 6px 8px; text-align: center; }
    .notch-action:hover:not(:disabled) { border-color: var(--notch-brand-border);
      background: var(--notch-surface-hover);
      box-shadow: inset 0 1px rgba(255, 255, 255, 0.06), 0 7px 18px var(--notch-shadow-soft); }
    .notch-action:active:not(:disabled) {
      box-shadow: none; transform: translateY(1px) scale(0.985); }
    .notch-action:disabled {
      cursor: not-allowed; opacity: 0.38; }
    .notch-action-icon { width: 28px; height: 28px; flex: 0 0 auto; border-radius: 9px;
      background: var(--notch-brand-soft); color: var(--notch-brand-bright); }
    .notch-action-icon svg {
      width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-linecap: round;
      stroke-linejoin: round; stroke-width: 1.75; }
    .notch-action-copy {
      min-width: 0; }
    .notch-action-label {
      color: var(--notch-ink); font-size: 11px; font-weight: 640; letter-spacing: -0.01em; }
    .notch-action-hint { display: none; overflow: hidden; margin-top: 2px;
      color: var(--notch-ink-subtle); font-size: 9px; line-height: 1.25; text-overflow: ellipsis; }
    :is(.notch-primary-actions .notch-action-hint, .notch-action:disabled .notch-action-hint) {
      display: block; }
    .notch-pinned-section,
    .notch-procedures-section {
      margin-top: 12px; padding-top: 11px; border-top: 1px solid var(--notch-edge-soft); }
    .notch-section-heading { display: flex; align-items: center; justify-content: space-between;
      margin: 0 3px 7px; color: var(--notch-ink-subtle); font-size: 9px; font-weight: 700; }
    .notch-section-count {
      color: var(--notch-ink-faint); font-variant-numeric: tabular-nums; letter-spacing: 0.03em; }
    .notch-pinned-actions {
      max-height: 166px; overflow-y: auto; scrollbar-width: thin; }
    .notch-pinned-action {
      min-height: 40px; padding: 6px 9px; background: var(--notch-surface-pinned); }
    .notch-pinned-action .notch-action-icon {
      width: 25px; height: 25px; color: var(--notch-brand-bright); }
    .notch-pinned-more {
      margin: 6px 2px 0; color: var(--notch-ink-faint); font-size: 9px; }
    .notch-feedback {
      min-height: 15px; margin: 10px 2px 0; color: var(--notch-ink-subtle); font-size: 10px;
      line-height: 1.35; }
    .notch-feedback[data-tone="error"] {
      color: var(--notch-error); }
    .notch-shell[data-placement='left'] {
      flex-direction: row; width: auto; }
    .notch-shell[data-placement='right'] {
      flex-direction: row-reverse; width: auto; }
    .notch-shell:is([data-placement='left'], [data-placement='right'])[data-expanded='true'] {
      width: auto; }
    .notch-shell[data-placement='bottom'] {
      flex-direction: column-reverse; }
    .notch-shell[data-placement='bottom'] .notch-rail {
      border-top: 0; border-bottom: 1px solid var(--notch-edge); border-radius: 19px 19px 0 0; }
    .notch-shell:is([data-placement='left'], [data-placement='right']) .notch-rail { flex: 0 0 auto;
      width: 37px; min-width: 37px; height: 172px; min-height: 172px; padding: 7px 4px; }
    .notch-shell[data-placement='right'] .notch-rail {
      border-radius: 19px 0 0 19px; }
    .notch-shell:is([data-placement='left'], [data-placement='right']) .notch-toggle-content {
      flex-direction: row; width: auto; gap: 7px; }
    .notch-shell:is([data-placement='left'], [data-placement='right']) .notch-toggle {
      height: 100%; width: auto; padding: 8px 0; }
    .notch-shell[data-placement='bottom'] .notch-panel {
      border-radius: 24px 24px 0 0; animation: none; }
    .notch-shell:is([data-placement='left'], [data-placement='right']) .notch-panel {
      flex: 1 1 auto; width: auto; border-radius: 0 24px 24px 0; animation: none; }
    .notch-shell[data-placement='right'] .notch-panel {
      border-radius: 24px 0 0 24px; }
    .notch-shell:is([data-placement=left],[data-placement=right])[data-expanded=true] .notch-panel {
      width: min(390px, calc(100vw - 24px)); }
    .notch-shell[data-pinned='false']:hover .notch-rail {
      background-color: var(--notch-surface-hover); border-color: var(--notch-brand-border); }
    .notch-shell[data-pinned='true'] .notch-rail {
      border-color: var(--notch-brand-border-soft); }
    @keyframes notch-energy-flow { from {
        transform: translateX(0); }
      to {
        transform: translateX(-54.5455%); } }
    @keyframes notch-signal { 0%, 100% {
        transform: scale(0.9); }
      50% {
        transform: scale(1.25); } }
    @keyframes notch-unfold { from {
        opacity: 0; clip-path: inset(0 5% 100% 5% round 0 0 20px 20px);
        transform: translateY(-8px) scale(0.97); transform-origin: top center; }
      45% {
        opacity: 1; }
      to { opacity: 1; clip-path: inset(-72px round 0 0 24px 24px);
        transform: translateY(0) scale(1); transform-origin: top center; } }
    @keyframes notch-settle { from {
        opacity: 0; transform: translateY(-6px); }
      to {
        opacity: 1; transform: translateY(0); } }
    @keyframes notch-fold { from {
        opacity: 1; transform: translateY(0) scaleY(1); transform-origin: top center; }
      to {
        opacity: 0; transform: translateY(-12px) scaleY(0.88); transform-origin: top center; } }
    @media (prefers-reduced-motion: reduce) { .notch-shell[data-placement='left'] .notch-panel,
      .notch-shell[data-placement='right'] .notch-panel,
      .notch-shell[data-placement='bottom'] .notch-panel {
        animation: none; transition: none; }
      :is(.notch-shell, .notch-status, .notch-action, .notch-panel, .notch-rail),
      .notch-energy-bar::before,
      .notch-panel :is(.notch-header, .notch-site-row, .notch-action) {
        transition: none; animation: none; } }
  
  `;
  function normalizeNotchPosition(position) {
    const numericPosition = Number(position);
    if (!Number.isFinite(numericPosition)) return DEFAULT_NOTCH_POSITION;
    return Math.min(100, Math.max(0, numericPosition));
  }
  function normalizeNotchPlacement(placement) {
    return PLACEMENTS.includes(placement) ? placement : DEFAULT_NOTCH_PLACEMENT;
  }
  function isVerticalPlacement() {
    return notchPlacement === 'left' || notchPlacement === 'right';
  }
  function applyNotchPlacement(placement = notchPlacement) {
    notchPlacement = normalizeNotchPlacement(placement);
    const shell = shadow?.querySelector('.notch-shell');
    if (shell) shell.dataset.placement = notchPlacement;
    applyNotchPosition();
  }
  function measureNotchHost() {
    if (!host) return;
    const box = host.getBoundingClientRect();
    hostWidth = box.width;
    hostHeight = box.height;
  }
  function applyNotchPosition(position = notchPosition) {
    notchPosition = normalizeNotchPosition(position);
    if (!host) return;
    if (!notchSizeObserved) measureNotchHost();
    const vertical = isVerticalPlacement();
    const mainSize = vertical ? window.innerHeight || 1 : window.innerWidth || 1;
    const mainDimension = (vertical ? hostHeight : hostWidth) || 172;
    const edgePadding = Math.min(12, Math.max(0, (mainSize - mainDimension) / 2));
    const minimumCenter = mainDimension / 2 + edgePadding;
    const maximumCenter = mainSize - minimumCenter;
    const requestedCenter = (notchPosition / 100) * mainSize;
    const center =
      maximumCenter < minimumCenter
        ? mainSize / 2
        : Math.min(maximumCenter, Math.max(minimumCenter, requestedCenter));
    const cross = vertical ? notchPlacement : notchPlacement === 'bottom' ? 'bottom' : 'top';
    const mainSide = vertical ? 'top' : 'left';
    const crossValue =
      !vertical && notchPlacement === 'top' ? 'max(0px, env(safe-area-inset-top))' : '0px';
    const desired = {
      left: '',
      top: '',
      right: '',
      bottom: '',
      [cross]: crossValue,
      [mainSide]: `${center}px`,
    };
    for (const side of ['left', 'top', 'right', 'bottom']) {
      const value = desired[side];
      if (appliedNotchSides[side] !== value) {
        host.style[side] = value;
        appliedNotchSides[side] = value;
      }
    }
    const transform = vertical ? 'translateY(-50%)' : 'translateX(-50%)';
    if (appliedNotchTransform !== transform) {
      host.style.transform = transform;
      appliedNotchTransform = transform;
    }
  }
  function normalizeThemePreference(preference, legacyDarkTheme = false) {
    if (['light', 'dark', 'system'].includes(preference)) return preference;
    return legacyDarkTheme === true ? 'dark' : 'light';
  }
  function applyThemePreference(preference, legacyDarkTheme = false) {
    themePreference = normalizeThemePreference(preference, legacyDarkTheme);
    const isDark =
      themePreference === 'dark' ||
      (themePreference === 'system' && Boolean(systemThemeMediaQuery.matches));
    const shell = shadow?.querySelector('.notch-shell');
    if (!shell) return;
    shell.dataset.themePreference = themePreference;
    shell.dataset.theme = isDark ? 'dark' : 'light';
  }
  function handleSystemThemeChange() {
    if (themePreference === 'system') applyThemePreference('system');
  }
  systemThemeMediaQuery.addEventListener('change', handleSystemThemeChange);
  const icons = {
    chat: `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 5.5h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H11l-4.5 3v-3H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z"/>
      <path d="M7 10h10M7 13h6"/>
    </svg>`,
    page: `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 3.5h8l4 4V20a.5.5 0 0 1-.5.5h-11A.5.5 0 0 1 6 20Z"/>
      <path d="M14 3.5V8h4M8.5 12h7M8.5 15h5"/>
    </svg>`,
    selection: `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7 4H5a1 1 0 0 0-1 1v2M17 4h2a1 1 0 0 1 1 1v2M7 20H5a1 1 0 0 1-1-1v-2M17 20h2a1 1 0 0 0 1-1v-2"/>
      <path d="M8 8h8v8H8z"/>
    </svg>`,
    settings: `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m12 3 1.1 1.9 2.2.5.2 2.2 1.7 1.4-1.2 1.9.5 2.2-2 .9-.5 2.2-2.1.5L10 21l-1.1-1.9-2.2-.5-.2-2.2-1.7-1.4 1.2-1.9-.5-2.2 2-.9.5-2.2 2.1-.5Z"/>
      <circle cx="12" cy="12" r="2.5"/>
    </svg>`,
    mic: `<svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="8" y="3" width="8" height="12" rx="4"/>
      <path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6"/>
    </svg>`,
    act: `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m5 3 4 14 3.5-5L18 18l2-2-5.5-6L20 8 5 3Z"/>
    </svg>`,
    send: `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m4 5 16 7-16 7 3-7-3-7Z"/>
      <path d="M7 12h13"/>
    </svg>`,
    pin: `<svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m8 4 8 0 1.5 5-2.5 2.5v3H9v-3L6.5 9 8 4Z"/>
      <path d="M12 14.5V21"/>
    </svg>`,
  };
  function getSelectedText() {
    return String(window.getSelection?.()?.toString() || '')
      .trim()
      .slice(0, MAX_SELECTION_CHARS);
  }
  // O(1) probe for selectionchange, which fires on every drag step: materializing
  // selection text here serializes the growing selection and blocks the page.
  // A whitespace-only selection enables the button and is rejected at send time.
  function hasPageSelection() {
    const selection = window.getSelection?.();
    return Boolean(selection && selection.rangeCount > 0 && !selection.isCollapsed);
  }
  function removeNotchDragListeners() {
    window.removeEventListener('pointermove', handleNotchDragMove, true);
    window.removeEventListener('pointerup', endNotchDrag, true);
    window.removeEventListener('pointercancel', endNotchDrag, true);
  }
  function endNotchDrag(event) {
    if (!dragState || (event && event.pointerId !== dragState.pointerId)) return;
    const moved = dragState.moved;
    dragState = null;
    removeNotchDragListeners();
    if (!moved) return;
    try {
      chrome.storage.local.set({
        [POSITION_STORAGE_KEY]: notchPosition,
        [PLACEMENT_STORAGE_KEY]: notchPlacement,
      });
    } catch (_) {} // eslint-disable-line no-empty
    dragClickSuppressed = true;
    clearTimeout(dragClickResetTimer);
    dragClickResetTimer = window.setTimeout(() => {
      dragClickSuppressed = false;
      dragClickResetTimer = null;
    }, 0);
  }
  function handleNotchDragMove(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    const vertical = isVerticalPlacement();
    const coordinate = vertical ? event.clientY : event.clientX;
    const delta = coordinate - dragState.startCoordinate;
    if (!dragState.moved && Math.abs(delta) < DRAG_THRESHOLD_PX) return;
    dragState.moved = true;
    event.preventDefault();
    const mainSize = vertical ? window.innerHeight || 1 : window.innerWidth || 1;
    notchPositionDirty = true;
    applyNotchPosition(((dragState.startCenter + delta) / mainSize) * 100);
  }
  function beginNotchDrag(event) {
    if (!event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
    clearTimeout(hoverTimer);
    hoverTimer = null;
    const rect = host?.getBoundingClientRect();
    if (!rect) return;
    const vertical = isVerticalPlacement();
    dragState = {
      pointerId: event.pointerId,
      startCoordinate: vertical ? event.clientY : event.clientX,
      startCenter: vertical ? rect.top + rect.height / 2 : rect.left + rect.width / 2,
      moved: false,
    };
    window.addEventListener('pointermove', handleNotchDragMove, {
      capture: true,
      passive: false,
    });
    window.addEventListener('pointerup', endNotchDrag, true);
    window.addEventListener('pointercancel', endNotchDrag, true);
  }
  function handleViewportResize() {
    applyNotchPosition(notchPosition);
  }
  const PROFILE_MODE_LABELS = { codex: 'Codex', hermes: 'Hermes', api: 'API' };
  const asArray = (value) => (Array.isArray(value) ? value : []);
  const OPEN_ERROR = 'Prompt Paul could not open. Try the extension icon.';
  const RELOAD_ERROR = 'Reload this page to reconnect Prompt Paul.';
  function reportRuntimeError(error) {
    const message = String(error?.message || error);
    setFeedback(
      /extension context invalidated/i.test(message) ? RELOAD_ERROR : OPEN_ERROR,
      'error'
    );
  }
  function refreshProfileStatus() {
    const status = shadow?.querySelector('.notch-model-status');
    if (!status) return;
    try {
      chrome.storage.local.get(['profiles', 'lastSelectedProfileId'], (result) => {
        if (chrome.runtime.lastError || !status.isConnected) return;
        const profiles = asArray(result?.profiles);
        const profile =
          profiles.find((candidate) => candidate.id === result?.lastSelectedProfileId) ||
          profiles.find((candidate) => candidate.id === 'default');
        const provider = String(profile?.provider || '')
          .trim()
          .toLowerCase();
        const mode = profile
          ? PROFILE_MODE_LABELS[provider] || (provider ? provider.toUpperCase() : 'API')
          : ' - ';
        const model = String(profile?.modelName || '').trim() || 'Not set';
        const reasoning =
          String(profile?.reasoningLevel || '')
            .trim()
            .toLowerCase() || 'Auto';
        status.textContent = `${mode} · ${model} · ${reasoning}`;
        const label = `Current mode: ${mode}, model: ${model}, reasoning level: ${reasoning}`;
        status.title = `Current mode: ${mode}. Model: ${model}. Reasoning level: ${reasoning}.`;
        status.setAttribute('aria-label', label);
      });
    } catch (_) {} // eslint-disable-line no-empty
  }
  function setFeedback(message, tone = '') {
    const feedback = shadow?.querySelector('.notch-feedback');
    if (!feedback) return;
    feedback.textContent = message;
    if (tone) feedback.dataset.tone = tone;
    else delete feedback.dataset.tone;
  }
  function readPinnedActions() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([PINNED_ACTIONS_KEY, INSTRUCTIONS_KEY], (result) => {
          if (chrome.runtime.lastError) return resolve({ items: [], total: 0 });
          const pinnedIds = asArray(result?.[PINNED_ACTIONS_KEY]);
          const instructions = asArray(result?.[INSTRUCTIONS_KEY]);
          const byId = new Map(
            instructions.map((instruction) => [String(instruction?.id || '').trim(), instruction])
          );
          const items = [...new Set(pinnedIds.map((id) => String(id || '').trim()))]
            .filter((id) => id && byId.has(id))
            .map((id) => ({
              id,
              label: String(byId.get(id).name || 'Untitled prompt')
                .trim()
                .slice(0, 80),
            }));
          resolve({ items: items.slice(0, MAX_PINNED_ACTIONS), total: items.length });
        });
      } catch (_) {
        resolve({ items: [], total: 0 });
      }
    });
  }
  function createPinnedAction(item) {
    const button = document.createElement('button');
    button.className = 'notch-action notch-pinned-action';
    button.type = 'button';
    button.dataset.notchAction = 'runPinnedInstruction';
    button.dataset.instructionId = item.id;
    button.title = item.label;
    button.innerHTML = `
      <span class="notch-action-icon">${icons.pin}</span>
      <span class="notch-action-copy"><span class="notch-action-label"></span></span>
    `;
    button.querySelector('.notch-action-label').textContent = item.label || 'Untitled prompt';
    button.addEventListener('click', () =>
      sendAction('runPinnedInstruction', { instructionId: item.id })
    );
    return button;
  }
  async function renderPinnedActions() {
    const section = shadow?.querySelector('.notch-pinned-section');
    const container = section?.querySelector('.notch-pinned-actions');
    const count = section?.querySelector('.notch-section-count');
    const more = shadow?.querySelector('.notch-pinned-more');
    if (!section || !container) return;
    const { items, total } = await readPinnedActions();
    if (!shadow || !section.isConnected) return;
    container.replaceChildren(...items.map(createPinnedAction));
    section.hidden = items.length === 0;
    if (count) count.textContent = String(total);
    if (more) {
      more.hidden = total <= items.length;
      more.textContent = more.hidden ? '' : `+ ${total - items.length} more in All actions`;
    }
  }
  function createProcedureAction(item) {
    const button = document.createElement('button');
    button.className = 'notch-action notch-pinned-action';
    button.type = 'button';
    button.dataset.notchAction = 'runOriginProcedure';
    button.dataset.skillName = item.name;
    const stepsText = `${item.stepCount} step${item.stepCount === 1 ? '' : 's'}`;
    button.title = `${item.name} (${stepsText}, verified fast path)`;
    button.innerHTML = `
      <span class="notch-action-icon">${icons.act}</span>
      <span class="notch-action-copy"><span class="notch-action-label"></span></span>
    `;
    button.querySelector('.notch-action-label').textContent = `${item.name} · ${stepsText}`;
    button.addEventListener('click', () =>
      sendAction('runOriginProcedure', { skillName: item.name })
    );
    return button;
  }
  async function renderOriginProcedures() {
    const section = shadow?.querySelector('.notch-procedures-section');
    const container = section?.querySelector('.notch-procedures-actions');
    const count = section?.querySelector('.notch-procedures-count');
    if (!section || !container) return;
    let procedures = [];
    try {
      const response = await new Promise((resolve) => {
        chrome.runtime.sendMessage(
          { action: 'notchAction', notchAction: 'listOriginProcedures' },
          (res) => resolve(chrome.runtime.lastError ? null : res)
        );
      });
      if (response?.success && Array.isArray(response.procedures)) procedures = response.procedures;
    } catch (_) {
      procedures = [];
    }
    if (!shadow || !section.isConnected) return;
    container.replaceChildren(...procedures.map(createProcedureAction));
    section.hidden = procedures.length === 0;
    if (count) count.textContent = String(procedures.length);
  }
  function setActEnabled(next) {
    actEnabled = Boolean(next);
    const toggle = shadow?.querySelector('.notch-act-toggle');
    const form = shadow?.querySelector('.notch-act-form');
    const input = shadow?.querySelector('.notch-act-input');
    if (toggle && form) {
      toggle.setAttribute('aria-pressed', String(actEnabled));
      toggle.title = actEnabled ? 'Turn off Act mode' : 'Enable Act mode';
      toggle.classList.toggle('notch-act-enabled', actEnabled);
      form.hidden = !actEnabled;
      if (!actEnabled && input) input.value = '';
    }
    if (actEnabled) input?.focus();
  }
  function updateDictationUI() {
    const button = shadow?.querySelector('.notch-dictation-action');
    const icon = button?.querySelector('.notch-action-icon');
    const label = button?.querySelector('.notch-action-label');
    if (!button || !icon || !label) return;
    button.classList.toggle('notch-dictation-active', dictationListening);
    button.setAttribute('aria-pressed', String(dictationListening));
    button.title = dictationListening ? 'Stop dictation' : 'Dictate an instruction';
    icon.innerHTML = dictationListening ? icons.send : icons.mic;
    label.textContent = dictationListening ? 'Send' : 'Dictate';
  }
  function prepareDictationPanel() {
    dictationPanelReady = new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { action: 'notchAction', notchAction: 'prepareDictation' },
          (response) => {
            const failed = chrome.runtime.lastError || !response?.success || !response.panelToken;
            if (failed) setFeedback(response?.error || OPEN_ERROR, 'error');
            resolve(failed ? null : String(response.panelToken));
          }
        );
      } catch (error) {
        reportRuntimeError(error);
        resolve(null);
      }
    });
    return dictationPanelReady;
  }
  function cancelDictation() {
    const recognition = dictationRecognition;
    dictationRecognition = dictationPanelReady = null;
    dictationListening = false;
    if (recognition) {
      recognition.onend = recognition.onerror = recognition.onresult = null;
      try {
        recognition.stop();
      } catch (_) {} // eslint-disable-line no-empty
    }
    updateDictationUI();
  }
  function startDictation() {
    if (dictationListening) return dictationRecognition?.stop();
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) return setFeedback('Dictation is not available in this browser.', 'error');
    const recognition = new Recognition();
    let finalTranscript = '';
    let hadError = false;
    dictationRecognition = recognition;
    dictationListening = true;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.lang = navigator.language || 'en-US';
    updateDictationUI();
    setFeedback('Listening…');
    recognition.onresult = (event) => {
      let finalText = '';
      let interimText = '';
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const transcript = String(event.results[index][0]?.transcript || '');
        if (event.results[index].isFinal) finalText += transcript;
        else interimText += transcript;
      }
      finalTranscript = `${finalTranscript} ${finalText}`.trim();
      const preview = `${finalTranscript} ${interimText}`.trim();
      const input = shadow?.querySelector('.notch-act-input');
      if (input && actEnabled) input.value = preview;
      setFeedback(preview ? `Listening: ${preview}` : 'Listening…');
    };
    recognition.onerror = (event) => {
      if (event.error === 'aborted') return;
      hadError = true;
      const message =
        event.error === 'not-allowed'
          ? 'Microphone permission is required for dictation.'
          : 'Dictation could not start.';
      setFeedback(message, 'error');
    };
    recognition.onend = async () => {
      if (dictationRecognition !== recognition) return;
      dictationRecognition = null;
      dictationListening = false;
      updateDictationUI();
      const text = finalTranscript.trim();
      const panelToken = text ? await dictationPanelReady : null;
      if (!panelToken) {
        if (!text && !hadError) setFeedback('No instruction heard.', 'error');
        return;
      }
      dictationPanelReady = null;
      sendAction('sendInstruction', {
        textPrompt: text,
        act: actEnabled,
        dictationPanelToken: panelToken,
        includePageContext: true,
      });
    };
    try {
      recognition.start();
      prepareDictationPanel();
    } catch (_) {
      cancelDictation();
      setFeedback('Dictation could not start.', 'error');
    }
  }
  function submitActInstruction(event) {
    event.preventDefault();
    const input = shadow?.querySelector('.notch-act-input');
    const textPrompt = String(input?.value || '').trim();
    if (!textPrompt) {
      setFeedback('Describe the task first.', 'error');
      input?.focus();
      return;
    }
    sendAction('sendInstruction', { textPrompt, act: true });
  }
  function updateSelectionState() {
    if (!shadow) return;
    const button =
      shadow._notchSelectionButton ??
      (shadow._notchSelectionButton = shadow.querySelector(
        '[data-notch-action="explainSelection"]'
      ));
    if (!button) return;
    const selectionAvailable = hasPageSelection();
    if (button._notchSelectionAvailable === selectionAvailable) return;
    button._notchSelectionAvailable = selectionAvailable;
    button.disabled = !selectionAvailable;
    const hint =
      button._notchSelectionHint ??
      (button._notchSelectionHint = button.querySelector('.notch-action-hint'));
    if (hint)
      hint.textContent = selectionAvailable
        ? 'Use the text currently selected on this page'
        : 'Select text to enable';
  }
  function setExpanded(next) {
    expanded = Boolean(next);
    if (!expanded) {
      pinned = false;
      cancelDictation();
      setActEnabled(false);
    }
    const shell = shadow?.querySelector('.notch-shell');
    const panel = shadow?.querySelector('.notch-panel');
    const toggle = shadow?.querySelector('.notch-toggle');
    if (!shell || !panel || !toggle) return;
    clearTimeout(collapseTimer);
    collapseTimer = null;
    panel.classList.remove('notch-collapsing');
    if (expanded) {
      shell.dataset.expanded = 'true';
      panel.hidden = false;
    } else if (!panel.hidden) {
      shell.dataset.expanded = 'false';
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) panel.hidden = true;
      else {
        panel.classList.add('notch-collapsing');
        collapseTimer = setTimeout(() => {
          panel.classList.remove('notch-collapsing');
          panel.hidden = true;
          collapseTimer = null;
        }, 200);
      }
    }
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.title = expanded ? 'Collapse Prompt Paul notch' : 'Open Prompt Paul notch';
    shell.dataset.pinned = String(pinned);
    if (expanded) {
      updateSelectionState();
      void renderPinnedActions();
      void renderOriginProcedures();
    }
  }
  function sendAction(notchAction, details = {}) {
    const payload = { action: 'notchAction', notchAction, ...details };
    const includeSelection =
      ['explainSelection', 'runPinnedInstruction'].includes(notchAction) ||
      (notchAction === 'sendInstruction' && payload.includePageContext !== true);
    if (includeSelection) payload.selectedText = getSelectedText();
    if (notchAction === 'explainSelection' && !payload.selectedText) {
      setFeedback('Select text first.', 'error');
      updateSelectionState();
      return;
    }
    if (notchAction === 'sendInstruction') {
      payload.textPrompt = String(payload.textPrompt || '')
        .trim()
        .slice(0, 20_000);
      if (!payload.textPrompt) {
        setFeedback('Describe the task first.', 'error');
        return;
      }
    }
    setFeedback(
      notchAction === 'sendInstruction' ? 'Sending instruction…' : 'Opening Prompt Paul…'
    );
    try {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) return setFeedback(OPEN_ERROR, 'error');
        if (!response?.success) {
          setFeedback(response?.error || 'Action could not be completed.', 'error');
          return;
        }
        setFeedback('');
        if (notchAction !== 'openOptions') setExpanded(false);
      });
    } catch (error) {
      reportRuntimeError(error);
    }
  }
  function destroy() {
    clearTimeout(collapseTimer);
    collapseTimer = null;
    cancelDictation();
    actEnabled = false;
    dragState = null;
    removeNotchDragListeners();
    clearTimeout(dragClickResetTimer);
    dragClickResetTimer = null;
    dragClickSuppressed = false;
    notchResizeObserver?.disconnect();
    notchResizeObserver = null;
    window.removeEventListener('resize', handleViewportResize);
    document.removeEventListener('selectionchange', updateSelectionState);
    document.removeEventListener('click', handleDocumentClick, true);
    document.removeEventListener('keydown', handleDocumentKeydown, true);
    window.__promptPaulAttachActShell?.(null);
    host?.remove();
    host = null;
    shadow = null;
    expanded = false;
    hostWidth = 0;
    hostHeight = 0;
    notchSizeObserved = false;
    appliedNotchSides = { left: undefined, top: undefined, right: undefined, bottom: undefined };
    appliedNotchTransform = undefined;
  }
  function actionButton(action, icon, label, hint, disabled = false) {
    return `<button class="notch-action" type="button" data-notch-action="${action}"${
      disabled ? ' disabled' : ''
    }>
      <span class="notch-action-icon">${icons[icon]}</span>
      <span class="notch-action-copy">
        <span class="notch-action-label">${label}</span>
        <span class="notch-action-hint">${hint}</span>
      </span>
    </button>`;
  }
  function handleDocumentClick(event) {
    if (expanded && host && !host.contains(event.target)) setExpanded(false);
  }
  function handleDocumentKeydown(event) {
    if (event.key === 'Escape' && expanded) {
      event.preventDefault();
      setExpanded(false);
    }
  }
  function mount() {
    if (host || !document.documentElement) return;
    host = document.createElement('div');
    host.setAttribute(HOST_ATTRIBUTE, '');
    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>${styleText}</style>
      <div class="notch-shell" data-expanded="false" data-placement="top" data-pinned="false" data-theme="light" data-theme-preference="light">
        <span class="notch-energy-bar" aria-hidden="true"></span>
        <div class="notch-rail">
          <button class="notch-toggle" type="button" aria-expanded="false" aria-controls="notch-panel" title="Open Prompt Paul notch">
            <span class="notch-toggle-content">
              <span class="notch-mark" aria-hidden="true"></span>
              <span class="notch-toggle-name">Prompt Paul</span>
              <span class="notch-status" aria-hidden="true"></span>
            </span>
            <span class="notch-sr-only">Open Prompt Paul quick actions. Drag horizontally to move the notch.</span>
          </button>
        </div>
        <section id="notch-panel" class="notch-panel" role="dialog" aria-label="Prompt Paul quick actions" hidden>
          <div class="notch-header"><div><span class="notch-title">Quick actions</span>
              <span class="notch-kicker">Prompt Paul · current page</span>
              <span class="notch-model-status" aria-label="Current mode, model, and reasoning level"
                title="Current mode, model, and reasoning level">Loading model…</span>
            </div>
            <button class="notch-close" type="button" title="Collapse notch" aria-label="Collapse notch">×</button>
          </div>
          <div class="notch-site-row">
            <span class="notch-site-dot" aria-hidden="true"></span><span class="notch-site"></span></div>
          <div class="notch-actions notch-primary-actions" role="toolbar" aria-label="Primary Prompt Paul actions">
            ${actionButton('openChat', 'chat', 'Open chat', 'Ask anything about this page')}
            ${actionButton('summarizePage', 'page', 'Summarize', 'Read and summarize this page')}
            ${actionButton('explainSelection', 'selection', 'Explain', 'Select text to enable', true)}
          </div>
          <div class="notch-utility-actions" role="toolbar" aria-label="Voice and page actions">
            <button class="notch-action notch-utility-action notch-dictation-action" type="button"
              aria-pressed="false" title="Dictate an instruction">
              <span class="notch-action-icon">${icons.mic}</span>
              <span class="notch-action-copy"><span class="notch-action-label">Dictate</span></span>
            </button>
            <button class="notch-action notch-utility-action notch-act-toggle" type="button"
              aria-pressed="false" title="Enable Act mode">
              <span class="notch-action-icon">${icons.act}</span>
              <span class="notch-action-copy"><span class="notch-action-label">Act</span></span>
            </button>
          </div>
          <form class="notch-act-form" aria-label="Act task" hidden>
            <label class="notch-sr-only" for="notch-act-input">Task for Prompt Paul to perform</label>
            <input id="notch-act-input" class="notch-act-input" type="text" maxlength="20000"
              autocomplete="off" placeholder="What should I do on this page?" />
            <button class="notch-act-submit" type="submit" title="Run Act task" aria-label="Run Act task">
              <span class="notch-action-icon">${icons.send}</span></button>
          </form>
          <section class="notch-procedures-section" aria-labelledby="notch-procedures-title" hidden>
            <div class="notch-section-heading"><span id="notch-procedures-title">Site workflows</span>
              <span class="notch-section-count notch-procedures-count" aria-label="Site workflow count"></span></div>
            <div class="notch-actions notch-pinned-actions notch-procedures-actions" role="toolbar" aria-label="Site workflows"></div>
          </section>
          <section class="notch-pinned-section" aria-labelledby="notch-pinned-title" hidden>
            <div class="notch-section-heading"><span id="notch-pinned-title">Pinned prompts</span>
              <span class="notch-section-count" aria-label="Pinned prompt count"></span></div>
            <div class="notch-actions notch-pinned-actions" role="toolbar" aria-label="Pinned prompts"></div>
            <div class="notch-pinned-more" hidden></div>
          </section>
          <div class="notch-secondary-actions" role="toolbar" aria-label="More Prompt Paul actions">
            ${actionButton('openActions', 'selection', 'All actions', 'Open the full action menu')}
            ${actionButton('openOptions', 'settings', 'Settings', 'Manage Prompt Paul')}
          </div>
          <div class="notch-feedback" role="status" aria-live="polite"></div>
        </section></div>
    `;
    document.documentElement.appendChild(host);
    window.__promptPaulAttachActShell?.(shadow.querySelector('.notch-shell'));
    notchPositionDirty = false;
    applyNotchPlacement(notchPlacement);
    applyNotchPosition();
    try {
      chrome.storage.local.get([POSITION_STORAGE_KEY, PLACEMENT_STORAGE_KEY], (result) => {
        if (chrome.runtime.lastError || notchPositionDirty) return;
        applyNotchPlacement(result?.[PLACEMENT_STORAGE_KEY]);
        applyNotchPosition(result?.[POSITION_STORAGE_KEY]);
      });
    } catch (_) {} // eslint-disable-line no-empty
    notchResizeObserver = window.ResizeObserver
      ? new window.ResizeObserver((entries) => {
          const entry = entries?.[entries.length - 1];
          const box = entry?.borderBoxSize?.[0] ?? entry?.contentRect;
          if (box) {
            hostWidth = box.inlineSize ?? box.width ?? hostWidth;
            hostHeight = box.blockSize ?? box.height ?? hostHeight;
          } else if (host) {
            const rect = host.getBoundingClientRect();
            hostWidth = rect.width;
            hostHeight = rect.height;
          } else return;
          notchSizeObserved = true;
          applyNotchPosition(notchPosition);
        })
      : null;
    notchResizeObserver?.observe(host);
    window.addEventListener('resize', handleViewportResize);
    applyThemePreference(themePreference);
    try {
      chrome.storage.sync.get(
        { [THEME_PREFERENCE_KEY]: '', [LEGACY_DARK_THEME_KEY]: false },
        (result) => {
          if (chrome.runtime.lastError) return;
          applyThemePreference(result?.[THEME_PREFERENCE_KEY], result?.[LEGACY_DARK_THEME_KEY]);
        }
      );
    } catch (_) {} // eslint-disable-line no-empty
    const site = shadow.querySelector('.notch-site');
    if (site)
      site.textContent = String(location.hostname || 'Current page')
        .replace(/^www\./i, '')
        .slice(0, 120);
    refreshProfileStatus();
    const addShadowListener = (selector, type, handler, options) =>
      shadow.querySelector(selector)?.addEventListener(type, handler, options);
    addShadowListener('.notch-rail', 'pointerdown', beginNotchDrag);
    const shell = shadow.querySelector('.notch-shell');
    shell?.addEventListener('pointerenter', () => {
      if (pinned) return;
      clearTimeout(hoverTimer);
      hoverTimer = window.setTimeout(() => {
        hoverTimer = null;
        if (!pinned && !dragState) setExpanded(true);
      }, 120);
    });
    shell?.addEventListener('pointerleave', () => {
      clearTimeout(hoverTimer);
      hoverTimer = null;
      if (!pinned && expanded) setExpanded(false);
    });
    addShadowListener('.notch-toggle', 'click', (event) => {
      if (dragClickSuppressed) {
        event.preventDefault();
        dragClickSuppressed = false;
        return;
      }
      pinned = !pinned;
      shell.dataset.pinned = String(pinned);
      setExpanded(pinned);
    });
    addShadowListener('.notch-close', 'click', () => setExpanded(false));
    for (const button of shadow.querySelectorAll('[data-notch-action]'))
      button.addEventListener('click', () => sendAction(button.dataset.notchAction));
    addShadowListener('.notch-dictation-action', 'click', startDictation);
    addShadowListener('.notch-act-toggle', 'click', () => setActEnabled(!actEnabled));
    addShadowListener('.notch-act-form', 'submit', submitActInstruction);
    document.addEventListener('selectionchange', updateSelectionState);
    document.addEventListener('click', handleDocumentClick, true);
    document.addEventListener('keydown', handleDocumentKeydown, true);
    updateSelectionState();
    void renderPinnedActions();
    void renderOriginProcedures();
  }
  function applyEnabled(enabled) {
    if (enabled) mount();
    else destroy();
  }
  chrome.storage.local.get([STORAGE_KEY, POSITION_STORAGE_KEY, PLACEMENT_STORAGE_KEY], (result) => {
    notchPosition = normalizeNotchPosition(result?.[POSITION_STORAGE_KEY]);
    notchPlacement = normalizeNotchPlacement(result?.[PLACEMENT_STORAGE_KEY]);
    applyEnabled(result?.[STORAGE_KEY] === true);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') {
      if (changes[THEME_PREFERENCE_KEY] || changes[LEGACY_DARK_THEME_KEY]) {
        const preference = changes[THEME_PREFERENCE_KEY]
          ? changes[THEME_PREFERENCE_KEY].newValue
          : changes[LEGACY_DARK_THEME_KEY]?.newValue;
        applyThemePreference(preference, changes[LEGACY_DARK_THEME_KEY]?.newValue);
      }
      return;
    }
    if (area !== 'local') return;
    if (changes[STORAGE_KEY]) applyEnabled(changes[STORAGE_KEY].newValue === true);
    if (changes[POSITION_STORAGE_KEY]) applyNotchPosition(changes[POSITION_STORAGE_KEY].newValue);
    if (changes[PLACEMENT_STORAGE_KEY])
      applyNotchPlacement(changes[PLACEMENT_STORAGE_KEY].newValue);
    if (changes.profiles || changes.lastSelectedProfileId) refreshProfileStatus();
    if (changes[PINNED_ACTIONS_KEY] || changes[INSTRUCTIONS_KEY]) void renderPinnedActions();
    if (changes.customSkills) void renderOriginProcedures();
  });
  chrome.runtime.onMessage.addListener((request) => {
    if (request?.action === 'notchPreferenceChanged') applyEnabled(request.enabled === true);
  });
})();
