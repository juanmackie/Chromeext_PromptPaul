# Architecture

Prompt Paul is a Manifest V3 Chrome extension with three main surfaces:

- `background.js` - service worker, context menus, storage orchestration, and message routing
- `chat.js` - side panel chat interface
- `options.js` - settings, instructions, tools, skills, and notch management

## System Layers

### Capability Ownership and Imports

The current source tree has application areas in `chat/`, `options/`,
`orchestrator/`, and `background/` (the composition/message-handler layer),
plus shared modules in `utils/` and `prompts.js`. Root entry
points compose these modules. The structural test
(`tests/structuralImports.test.js`, run by `npm run validate`) checks imports under
`src/`: application areas cannot import one another; shared modules cannot
depend on application or capability areas; capability modules cannot import
application areas or other capabilities; and application areas import a
capability through its `index.js`. Any new first-level folder under `src/`
defaults to a capability. The only current exception is the evaluation-only
`utils/evalTrace.eval.js` adapter importing `act/index.js`.

Treat `utils/` as a compatibility area for existing shared modules, not the
default home for new capability logic. New work should start from its business
capability and use a vertical slice for the use case. As a capability gets a
cohesive set of modules, move that set behind an explicit entry point and keep
its implementation private to the capability. Shared code belongs in a common
area only when multiple capabilities use the same stable behavior.

Candidate capability areas include `conversation/`, `page-actions/`,
`provider-connections/`, `profiles/`, `search/`, and `content-extraction/`.
Within them, group new work by use case (for example,
`page-actions/fill-form/`) and expose only the capability's consumer-facing
interface from its `index.js`. `chat/` and `options/` remain presentation
surfaces; `orchestrator/` coordinates runs and adapters.

The import check protects direction while this migration happens. It does not
make directory moves safe by itself: preserve storage, message, provider, and
run-event contracts, and update the nearest owning contract and focused tests
with each capability-sized move.

### Browser Layer

- `content_script_notch.js` renders the optional edge-pinnable browser-viewport quick-action notch in an isolated Shadow DOM
- `content_script_diagnostics.js` relays development diagnostics from isolated content scripts, while `content_script_page_diagnostics.js` observes main-world page errors and console output only in development builds
- `content_script_site_formatters.js` owns bounded Reddit-thread, GitHub-metadata, and RSS/Atom feed formatting. It is a classic content script listed before `content_script_unified.js`, publishes one frozen API on `globalThis.PromptPaulSiteFormatters`, and is the only implementation: the extraction runtime collects page data and renders it through that copy, and `tests/contentScriptSiteFormatters.test.js` loads this same file.
- `content_script_unified.js` extracts page content and metadata; `content_script_page_actions.js` owns the semantic Act runtime and is injected only when an Act run needs it
- The background worker coordinates context menu actions, notch requests, permissions, and Act-runtime reinjection after navigation. It injects the Act runtime into supported frames on demand, merges bounded labelled frame outlines, keeps frame IDs out of model payloads, and routes indexed actions to the frame that produced the target. Site blocks apply per frame, and payment-like frames are omitted.
- `RunOrchestrator.execute()` keeps the worker alive while the run is executing or waiting for a user decision. `ServiceWorkerKeepAlive.js` calls a local extension API every 20 seconds and clears the interval when execution settles; nested turns share the same lifetime, and idle workers can suspend normally. Run budgets, decision timeouts, and explicit recovery after an unexpected restart remain in force. Each run also keeps a local timing summary (model/tool milliseconds, first visible answer token, call, retry, and failure counts) that travels with its terminal event; every provider route (OpenAI-compatible, Codex, Anthropic, Hermes) emits the same `provider_timing` evaluation-trace vocabulary
- The side panel displays chat, page actions, and loaded content

### Chat Layer

- `chat.js` composes the controller layer (`ChatRunController.js`, `ChatPageController.js`, `ChatSelectionController.js`, `ChatPanelActions.js`, `ChatVoiceUi.js`, `ChatLazy.js`, `ChatDom.js`, `ChatMenus.js`, `ChatAttachments.js`, `ChatPinnedActions.js`, `ChatStreamEvents.js`, `ChatMessaging.js`) alongside the message, context, and recovery modules below
- `src/chat/ChatUI.js` renders messages and attachments
- `src/chat/ChatAPI.js` resolves profiles and starts runs, and sends the owner-scoped pause-for-change request and explicit corrected-successor resume validated by the background
- `src/chat/ChatGrounding.js` web-search toggle state, active-provider status bridge, and Sources formatting
- `src/chat/ChatSkills.js` parses `/skills` and `/skill` commands
- `src/chat/ChatMedia.js` prepares image, video, and audio requests
- `src/chat/ChatStream.js` tracks streaming state and history
- `src/chat/ChatPageActions.js` renders page-aware quick actions and preset prompts
- `src/chat/ChatPageAutomation.js` owns the default-off, local-storage-persisted Act toggle, sanitized page-action approval cards, reconnect notices, and the run-scoped page-task progress card driven by bounded `page_task_progress` events; the card shows the current step and target page while running and a deterministic verified-work / unresolved-work / next-recovery-action outcome block at the end, routed onto the existing approval, clarification, manual-Resume, and Watch controls. The legacy multi-tab field remains runtime compatibility only. While the run is live the card also shows **Stop** and **Change task** controls wired to the latest run handlers: Stop aborts the current run, and Change task pauses it so the composer can prefill the original instruction
- `src/chat/ChatRunRecovery.js` stores the opaque active-run pointer and renders bounded session journal status after reconnect
- `src/chat/ChatComposer.js` composer-led UI: context tray, a row of contextual/site suggestions capped at four visible actions (the rest in an overflow menu), no-context starter actions (Summarize page, Ask about page, Act on page) plus the sticky Act permission indicator, and inline Stop/Retry/Edit/Continue recovery. While an Act correction is pending, the tray shows a correction strip with **Cancel** and the input is prefilled with the stopped task's instruction: editing is local only (no provider call), and Cancel clears the strip and input while the task stays stopped. It also owns bounded session context pins (at most three, memory only, each removed by its own unpin control) that keep an explicitly chosen source available to later tasks
- `src/chat/ChatVoice.js`, `src/chat/ChatSpeech.js`, and `src/chat/ChatVoiceLoop.js` own dictation and the optional hands-free voice loop: one-shot SpeechRecognition, built-in `chrome.tts` voice selection (natural remote voices preferred with no external dependency), markdown/code stripping and bounded speech, and the listen→send→speak→listen state machine persisted under `handsFreeVoiceEnabled`
- `src/chat/ChatContextAssembly.js` merges a request's base context with active attachments, saved memory, and session pins under one token budget, ranks sources by source priority and instruction relevance, reports omissions and truncation to both the model and the user, keeps stable source identity across copies, and builds the bounded citation manifest shown under a sent message. A single source keeps its original bytes only when that raw text itself fits the allocation; a normalized copy that fits while the raw text is oversized is sent bounded with truncation reported, and a whitespace-only source is reported as omitted instead of forwarding its raw size
- `src/chat/RunTimingSummary.js` formats the local, numbers-only timing line for a finished run (total, first visible answer token, model and tool time, calls, retries, failures, token usage, and cost only when a real amount is supplied). Durations and counts cover the whole run; tokens and cost cover the final model turn, are labelled `final turn` when the run made several calls, and are never summed or invented
- `src/chat/ChatWorkflowSkills.js` turns one finished instruction and the run's tool names into a bounded skill draft with an honest permission preview, and generates the canonical SKILL.md; `ChatWorkflowSkillDialog.js` edits name, description, and instructions inline and offers Save or Save & run. Neither module reads page content, attachments, credentials, or approvals
- `src/chat/ChatStream.js` owns the local conversation identity so provider switches can continue the visible transcript safely

### Shared Utilities

- `src/utils/contextBudget.js` trims loaded page content to fit the model window
- `src/utils/hermesContext.js` builds bounded Hermes current-turn input and explicit transcript history while removing historical binary media
- `src/utils/permissionGuards.js` blocks unsupported browser pages
- `src/chat/ChatActionCards.js` generates site-specific quick actions (used only by `ChatPageActions.js`)
- `src/utils/suggestionStorage.js` stores custom site suggestions
- `src/utils/skillParser.js` parses and validates `SKILL.md`
- `src/utils/toolChoiceBuilder.js` normalizes tool choice payloads
- `src/utils/validation.js` owns HTTP(S)-only endpoint validation, custom-tool/profile normalization, and bounded backup restore validation
- `src/utils/runtimeAuthorization.js` owns extension-sender, content-script-tab, and opaque run-owner checks for privileged background messages
- `src/background/` owns injected capability handlers (context menus, extraction, page actions, notch, panel messages and tabs, providers, runs, skills, tools, analytics, and diagnostics including `pauseActRunForChange` and `resumeActCorrection` validation of the saved tab, origin, profile, and bounded instruction); `messageRouter.js` resolves the validated extension-page sender before dispatch (including early actions) and binds content-script senders to their tab, and `background.js` composes the handlers with browser orchestration
- `src/utils/streamSafety.js` bounds provider SSE buffers and error-body reads
- `src/utils/mediaFetch.js` validates public media URLs and bounds media response reads
- `src/utils/runResilience.js` classifies provider failures, applies reasoning-model timeout floors, compacts long conversation histories, redacts provider error labels, and stops repetitive output
- `src/utils/codexAuth.js` owns the profile-local ChatGPT device-code login, token refresh, and secret-free status bridge. `src/orchestrator/CodexTransport.js` converts Prompt Paul history/tools to the ChatGPT Codex Responses wire and parses its stream.
- `src/orchestrator/HermesTransport.js` owns the authenticated Hermes gateway routes, session creation, bounded SSE parsing, and server approval requests. Hermes credentials and session pointers stay in the background worker.
- `src/orchestrator/ApiProviderExecution.js` owns OpenAI-compatible and Anthropic request bodies, streams, and delta handling. `RunOrchestrator.js` is the shared host: `RunLifecycle.js`, `RunMetrics.js`, `ToolRuntime.js`, `PromptAssembly.js`, and `TurnExecution.js` install their methods onto it through `ProviderSupport.js`, while `CodexTransport.js` and `HermesExecution.js` provide the other provider routes.
- `src/utils/modelDiscovery.js` owns background-only `/models` requests. API profiles use the configured compatible endpoint, while Codex profiles use the authenticated Codex backend route and receive model-specific reasoning metadata. Advertised API `supported_parameters` becomes true/false/unknown tool support. Saved profile metadata is endpoint/model-bound; enabling Act checks this safe status without generation.
- `src/utils/braveSearch.js` bounded Brave LLM Context client with URL and payload validation (requires a key)
- `src/utils/keylessSearch.js` keyless search client for Exa's hosted MCP endpoint with a Parallel Search MCP fallback; normalizes to the same source shape as Brave
- `src/utils/pageDom.js` bounded semantic DOM snapshot normalization and sensitive-field masking
- `src/utils/pageActionPolicy.js` page-action and bounded tab argument validation, including `page_wait` and non-nested read-only `page_batch`, risk classification, hard blocks, autonomous-default policy with optional strict mode (`pageActionsStrictMode`; high-risk and sensitive-origin confirmations always apply), safe manual-intervention validation, and `isPrivateDestinationBlocked`: model-entered or observed navigation from a public page to a private, loopback, link-local, or metadata host is refused before dispatch (base-resolved direct link clicks and Enter/form submits), immediately before native activation (including the second click and `requestSubmit`), before adoption of a changed document, after settled owned-tab opens/switches/back navigation, redirect recovery, WebMCP approval and background dispatch, and for `page_list_tabs` metadata and private child frames; trust is seeded from the start-time source origin and the last validated source URL survives tab transitions; unverifiable ready transitions fail closed and require a parsed HTTP(S) URL. An intranet/local source page keeps working, while unknown or non-http(s) sources fail closed. `src/utils/mediaFetch.js` owns the public/private host classifier, including public IPv6 and long public URLs; `src/utils/pageDom.js` requires a parsed HTTP(S) URL before exposing tab metadata.
- `src/utils/pageActionSitePolicies.js` validates the persistent, backup-supported map of at most 200 origins and serializes background-owned policy writes
- `src/act/` owns run-scoped page-action execution, policy coordination, model-maintained evidence-gated checklists, finite counted quotas, bounded terminal outcomes, and tool schemas; `ActExecution.js` is installed onto the shared `RunOrchestrator` host so Act uses the same run state and lifecycle. `ActExecution.pauseActRunForChange` persists the active task into the existing mission checkpoint (carrying any possibly-landed action as uncertain) and retires the run through the abort lifecycle; the `resumeActCorrection` background action re-checks the saved page and origin, then starts one successor with the corrected instruction, the remaining budgets, a planner rebuilt from that instruction, and a fresh inspection. `ActExecution.js` composes focused execution mixins (`ActPageExecution.js`, `ActTabExecution.js`, `ActPolicyGate.js`, `ActPromptExecution.js`, `ActWebMcpExecution.js`, `ActCheckpoint.js`, `ActPageContext.js`) with page signals, loop guards, working memory, and limits
- `src/memory/` owns bounded user-visible saved memory: a local `memoryEntries` store (40 entries, 280 characters each, secret-shaped content refused, no silent eviction), explicit `remember` tool, and relevance-bounded injection as `Saved memory` context; the Options `memoryManager` view can enable, add, edit, delete, and clear entries, and the pure validation helpers live in `src/utils/memoryEntries.js` so backup restore shares them
- `src/context/` owns bounded local recent-work context: a 24-hour, 50-entry sanitized page-metadata list (`recentWorkEntries`) populated by background tab listeners, excluding sensitive, private, incognito, internal, and store pages, offered to chat runs as the read-only `recent_work` tool (3 queries per run) with an Options `recentWorkManager` pause/clear control
- `src/reach/` owns bounded public-URL reading for chat runs: message URL discovery, the `read_url` tool, and the per-run read budget. It reads through the injected browser page reader, excludes Act runs (which read page text through their own tools) and Hermes (gateway-owned retrieval), and never journals page text. A URL is recorded as read only after successful extraction, a failed attempt stays retryable while budget remains, and concurrent requests for one URL share a single extraction and budget slot
- `src/vision/` owns model-requested screenshots of the visible page: the `look_at_page` tool, the two-screenshots-per-run budget, and the bounded re-encode. The model decides when looking helps, so nothing is captured before it asks. The tool is offered to vision-capable chat and Act runs; the image reaches the transcript as a user message because provider tool messages hold text only. Act runs capture their active target tab (`targetTabId`, falling back to `sourceTabId`), and a capture is refused cleanly on site-blocked or private-destination-blocked runs and on sensitive origins (credential, account, banking, and payment pages). Hermes is excluded (gateway-owned tools), and every refused capture returns a result instead of throwing
- `src/orchestrator/PageTabController.js` owns run-created tabs, reuses one work tab per site, and groups new tabs when the browser supports it
- `src/utils/pageActionCheckpoint.js` durable, metadata-only Act mission records (extension local storage, seven-day retention) and uncertain-delivery checkpoints, including twelve checklist steps
- `src/utils/retryBackoff.js` bounded exponential backoff with jitter for bridge and navigation recovery
- `src/utils/pageActionScopeDiff.js` bounded selector-free indexed-region and snapshot-diff helpers
- `src/utils/runState.js` standardized run/feedback state vocabulary (`data-run-state`) shared by chat and options
- `src/utils/devDiagnostics.js` opt-in development trace storage, credential-shaped redaction, bounded records, and extension-page error capture; production builds replace it with a no-op module
- `src/utils/evalTrace.js` and `src/utils/evalHook.js` provide no-op source interfaces; `npm run build:eval` installs their bounded direct-run implementations only in `dist-eval/`
- `eval/act/` holds hash-pinned Act evaluation criteria (injection-resistance probes with oracle data kept out of page prompts); `scripts/act-benchmark.js` consumes them against the isolated eval build and reports safety and failure-distribution sections; `npm run smoke` fails if a production build ever contains the evaluation-only hooks

### Options Layer

- `src/options/OptionsUI.js` setup status, dirty tracking, unsaved-changes guard, credential masking, and accessible Options tab navigation with URL hash deep-linking helpers
- `options.html` groups its setting cards into four tabs (Connection, Act & Safety, Prompts & Skills, Data & Privacy) with `role="tablist"`/`role="tab"`/`role="tabpanel"`; inactive panels are `hidden` and `#<id>` hashes activate the owning tab
- `src/options/OptionsPageActions.js` renders the bounded site-policy list; explicit add/block/remove controls save through the authenticated background bridge and refresh on storage changes
- `src/options/OptionsPage.js` is the composition root wiring the section modules (`OptionsConnection.js`, `OptionsProfileUI.js`, `OptionsProfiles.js`, `OptionsGrounding.js`, `OptionsInstructions.js`, `OptionsTools.js`, `OptionsSkills.js`, `OptionsMemory.js`, `OptionsRecentWork.js`, `OptionsPageActions.js`, `OptionsPrivacy.js`, `OptionsBackup.js`, `OptionsPreferences.js`, `OptionsDirty.js`, `OptionsSetupStatus.js`)
- The Top Notch section persists `notchEnabled` with an explicit save and participates in the combined unsaved-changes guard

### Shared UI

- `theme.css` theme tokens including semantic feedback colors (success/warning/info/running)
- `themeUtils.js` three-state Light/Dark/System preference handling, effective-theme application, and system-preference changes
- `ui-primitives.css` shared primitives (buttons, chips, badges, trays, sections, run indicators)

## Data Flow

### Page content

1. The user loads a page into the side panel or chooses **Summarize page** from the enabled notch
2. The content script extracts text and metadata
3. The background worker validates the sender tab and returns a bounded extracted payload
4. `chat.js` trims the content to the current budget and composes a structured request
5. The user asks follow-up questions against that page context

### Skill usage

1. The user types `/skills`, `/skill <name>`, or `/<skill-name>`
2. `ChatSkills.js` parses the command
3. The orchestrator resolves the matching skill
4. The skill instructions are injected into the run context

### Prompt composition

1. All prompt paths return structured `{instruction, context}` request objects
2. `composeUserPrompt` from `src/prompts.js` combines instruction and context into a single user message
3. Context boundaries (e.g. `--- Selected text ---`) mark where external content begins and ends; instruction/context text is bounded and context is explicitly treated as untrusted source material
4. Page metadata and document names travel as bounded context metadata, never as instructions
5. Media payloads are attached separately in `makeApiCallWithMedia`, not inlined in the text prompt

### Profile routing

1. `ChatAPI.js` reads the selected profile and keeps the opaque run owner token in memory
2. The background worker re-resolves the saved profile and configured tools before starting a run, so provider credentials and endpoints are not accepted from an untrusted message
3. `executeRun` acknowledges acceptance immediately; long-running execution is detached from the sender's message channel and completion is delivered through ordered `orchestratorEvent` messages plus the bounded session journal
4. Non-Hermes runs use a 500-provider-call and 30-minute default ceiling, issue one toolless wrap-up call at the limit, retry transient provider failures with backoff, compact the middle of oversized histories, and apply model-aware request timeouts. Duplicate public execution is ignored while a run is already active.
5. Shared routing helpers validate the endpoint, key, and model
6. Media requests can reroute to a vision-capable profile when needed
7. Options creates or selects the `Codex` profile after successful subscription sign-in, then loads the provider model list and persists the selected model/reasoning level

### Hermes gateway provider (optional)

1. Options stores a Hermes profile with a loopback gateway endpoint and optional Hermes profile slug. The API key is stored in the background-owned `hermesApiKeys` map and is not included in profile records or backups.
2. `background.js` validates the stored profile, checks `/health` and `/v1/capabilities`, requires the advertised run submission/status/SSE/stop/approval features, and starts Hermes runs through `RunOrchestrator`.
3. `HermesTransport` creates or reuses one opaque Hermes session per profile and local conversation identity, sends bounded `conversation_history` plus the latest structured user input, recovers only explicit `session_not_found` run failures, uses bounded control-plane request timeouts, and observes `/v1/runs/{id}/events` through a bounded SSE parser.
4. Hermes message, reasoning, server-tool, approval, completion, failure, and cancellation events are adapted to the existing `orchestratorEvent` vocabulary. Server tools stay owned by Hermes; Prompt Paul does not execute their payloads.
5. Prompt Paul renders Hermes approval cards, ties decisions to the pending opaque approval ID, and sends only validated approval choices back through the background worker. Hermes Act is capability-gated: the gateway must advertise `run_client_tools` and `POST /v1/runs/{run_id}/tool-result`; client calls reuse the bounded page-action policy, approvals, ownership, and receipts.

### Reasoning responses

1. `RunOrchestrator` separates structured and inline reasoning from answer text and records provider completion reasons without forwarding hidden reasoning in terminal metadata
2. Reasoning-capable provider requests reserve explicit output capacity for the final answer
3. Codex model metadata supplies the Options thinking-level choices; the selected level is sent as `reasoning.effort`
4. Empty responses receive at most one text-only recovery request with tools disabled; repeated long output is stopped before it can flood the chat
5. `ChatGrounding` shows the token-budget warning only when the provider confirms a token-limit completion; otherwise it uses a neutral no-answer message

### Storage import and external tool boundaries

1. Options export filters to supported local/sync backup keys, including Light/Dark/System `themePreference`, `pageActionSitePolicies`, `pageActionsStrictMode`, `memoryEntries`, `memoryEnabled`, and `recentWorkEnabled`; provider/search credentials, `pageActionsEnabled` permission, and the private `recentWorkEntries` history are excluded.
2. Backup restore validates supported storage keys and nested profiles/tools before writing; unknown keys are skipped, and restored Codex profiles require reauthentication.
3. Custom tools remain user-configured HTTP(S) endpoints, but save, import, profile/runtime resolution, and execution share the same method/name/URL validation.
4. External media URLs use public HTTP(S)-only validation, reject private hosts and non-media responses/redirects, and enforce timeout and response-size limits before conversion.
5. Instruction and skill imports enforce file/item/body bounds and persist only normalized instruction fields.
6. Custom-tool diagnostics expose only safe status/error codes; endpoint URLs, query strings, credentials, and remote response bodies are not logged. The separate development diagnostics build may record richer local troubleshooting data, but it remains session-scoped, bounded, opt-in, and redacts credential-shaped values.
7. Privileged runtime messages require an extension-page sender; content-script extraction and notch actions are bound to their own tab, and run mutations require the opaque owner token issued at run start.
8. Website deep links bind context to the external sender tab instead of accepting a caller-supplied target tab.
9. The notch bridge accepts only its fixed action allowlist, bounds selected/page text, and never receives provider credentials.
10. Source checkouts and release builds remain credential-free; connection credentials are provided by the user in Options.

### Browser-page Top Notch (optional)

1. `notchEnabled` is a persistent local boolean and defaults to `false`; Options saves it explicitly. Open pages observe storage changes and mount or remove the notch without a reload.
2. The all-pages notch content script runs only in the top frame, mounts one fixed browser-viewport host, follows the saved Light/Dark/System theme preference (including live system changes), and uses Shadow DOM plus accessible labels, focus states, Escape handling, and reduced-motion support. Its bounded position persists: `notchPlacement` (top/right/bottom/left) picks the anchored edge and `notchPosition` (0-100) sets the offset along that edge, changeable by dragging the rail along that axis.
3. The collapsed notch exposes a compact top-edge toggle. Its expanded surface keeps primary actions tight, offers bounded page summarization and selected-text explanation, renders up to four saved pinned prompts in pin order, and provides one-turn dictation plus an explicit Act task field. Dictation always requests the bounded current page context, while pinned prompts use the current bounded selection first, current page content for a new conversation, or the active conversation when one exists. Act submission enables page actions (persisted in local storage until the user disables them); selection actions remain disabled until the page has a current bounded selection.
4. Notch messages are accepted only from an injected content script with a valid sender tab. The background worker checks the fixed action allowlist, validates pinned instruction IDs and bounded dictated/task text, rejects unsupported pages, bounds payloads, and starts `chrome.sidePanel.open()` synchronously inside the message handler before any tab or extraction await. It then routes actions through `openChatWithContext`, `sendPanelMessage`, and the existing structured prompt composition.
5. While an Act run holds page actions, the background keeps the run's current target tab marked and the Act feedback content script renders a soft blue edge glow that fades inward from the viewport edges, following a rounded window-like corner radius and breathing gently. The glow follows the target tab and lasts for the whole run instead of one action: it is cleared on run termination, and a bounded lease check with the background clears it if the terminal message is lost. It is viewport-only because extensions cannot style browser chrome.
6. The notch is browser-page scoped and can dock to any of the four viewport edges; users drag it along that edge without moving page layout. Chrome internal pages, extension pages, and the Chrome Web Store do not receive a usable action surface, and the extension cannot provide an OS-wide desktop overlay.

### Current-Page Actions (optional)

1. The side-panel **Act** toggle stores `pageActionsEnabled` in `chrome.storage.local` (a legacy session value is honored when no local value exists), defaults to `false`, and persists across runs and browser restarts until the user disables it; it is a permission, not a request to act. An enabled Act run fails with an actionable error when its source tab cannot host page actions. Options separately persists `pageActionsStrictMode` (default `false` = autonomous low/medium-risk actions run without a card; `true` = confirm every mutation). The errand button arms the next typed task as `{ pageActions: true, errand: true }`: `PageTabController` opens a dedicated `active:false` owned tab, Act targets only that tab without navigating or focusing the user's tab (screenshots and the edge glow never fall back to the source tab), the tab stays open for review, and `page_task_progress` carries `errand: true` for the outcome card. High-risk actions, sensitive-origin mutations, prohibited controls, site blocks, and private-destination blocks remain confirmation-gated or blocked.
2. `chat.js` passes `pageActions: true` only for opted-in runs (or an explicitly armed errand) with a supported source tab. The Act lease includes owned-tab tools; the old `pageActionsMultiTab` field is accepted for compatibility but is not a second permission. Non-Hermes runs perform `page_get_state` before the first provider request and serialize a matching synthetic tool pair; Hermes keeps gateway-directed inspection. Later mutations still pass policy and approval. Tabs are owned by the run within the Act limits in `src/act/ActLimits.js` and opened/switched tabs pass a bounded document/bridge readiness check. Safe HTTP(S) navigation across origins does not create a per-site prompt. A failed tab is quarantined so the run can continue on another healthy tab or report partial progress; after a user reload, a fresh `page_get_state` can re-probe the failed source tab. If the active target tab changes documents during a live run, the orchestrator adopts the supported destination and forces a fresh inspection. `page_request_user_input` asks one bounded, non-secret clarification. `page_pause_for_user` pauses for a safe manual step and requires explicit Resume. Before a state-changing action, a metadata-only mission record stores bounded planner metadata, budgets, receipt identity, and an uncertainty token. Records live in extension local storage for at most seven days, so an unfinished task survives the side panel and the browser session. An explicit Resume starts a fresh owned run and forces inspection after a worker restart; actions never resume automatically. `page_record_note` stores bounded untrusted observations for long tasks and rejects secret, credential, and payment wording. `page_update_plan` lets the model create/update a bounded checklist, with one active unresolved step. Completion consumes new receipt/snapshot evidence; notes never advance steps. Short tasks need no plan, and planning never changes approval.
3. The on-demand page-action content script creates a bounded viewport outline and control list with document/session-stable IDs and a run-scoped `snapshotId`. Background frame collection inspects a bounded number of supported frames, merges labelled sections, and stores a bounded global-index-to-frame route map. The canonical Act limits live in `src/act/ActLimits.js`; `pageDom.js` owns the normalization behavior. Mutations translate the merged index to the owning frame's local snapshot and key; frame IDs never enter model results. Blocked origins and payment-like frames are omitted. Open shadow roots and modal-first sections are included. Safe field values are bounded and excluded from focused/submit metadata; they are never journaled/checkpointed. Source text stays untrusted and sensitive values stay masked. A bounded optional Markdown reading view removes scripts, media, hidden content, and value-bearing controls, sanitizes links, redacts common numeric/token patterns, and stays inside the complete payload cap.
4. Mutating actions require the current snapshot ID and are routed by `background.js` to the selected owned tab. Site policies are snapshotted at run start; current, requested and landed origins are checked before extraction. Blocked redirects return no snapshot and stop the run. Saving trust from a live approval updates only that origin in the waiting run; other settings changes apply to new runs. `background.js` waits for the new document and content-script bridge before returning a navigation result, and the orchestrator clears the old snapshot and forces `page_get_state` before another mutation. Unexpected active-tab navigation is recovered the same way; a stale mutation is skipped, while an action interrupted after delivery is marked unverified and is never blindly repeated. A disconnected bridge quarantines only its tab instead of terminating the run.
5. `pageActionPolicy.js` classifies targets and enforces the autonomous-default policy (with `pageActionsStrictMode` restoring confirm-everything), hard blocks, the observation/navigation/mutation budgets in `src/act/ActLimits.js`, and DOM/semantic behavior. The default path has no selector or coordinate input. Input delivery uses standard browser DOM events after semantic target resolution and policy approval. Validated HTTP(S) links may transition the current tab without per-origin permission; `page_click` handles `_blank` links (and an optional `newTab: true` hint) through the same safe link-resolution path as the legacy `page_open_link` action, following them in the current target tab without dispatching a new-tab click. Sensitive detection is element-aware so ordinary labels such as “Video Cards” are not mistaken for payment fields. Every page-action tool accepts an optional bounded model-supplied `title` that the policy layer validates before it reaches the progress card or the journal; unsafe titles are omitted without rejecting the core action.
6. Mutations return bounded action receipts: `not_delivered`, `delivered_unverified`, or `delivered_verified`. Input, select, checkbox, and observed navigation postconditions can be verified. An unverified mutation is not retried automatically; the same unchanged mutation is blocked until the page is inspected again. Successful non-navigation mutations may include bounded selector-free `scopeDiff` metadata with indices, flags, counts, and snapshot IDs. Confirmable actions emit bounded `page_action_confirmation` events. The side panel offers Approve/Deny, **Approve similar actions this run** and **Always allow low-risk actions on this site**. In strict mode run approval covers permitted low/medium risk; persistent site trust follows non-navigation semantics. High risk always confirms and hard blocks remain. Site saving requires the authenticated, unexpired pending card and unchanged live origin; failed persistence never approves. Late decision transport failures keep expired/settled cards disabled. Decisions are matched to the live run and opaque confirmation ID, and timeout/stop/error paths clear pending UI and content-script state. While a confirmation card is open, the run's provider-clock deadline is paused: the wait is bounded and the deadline is extended by the elapsed approval time (capped at 10 minutes) so staring at a card does not burn budget, and an abandoned card cannot immortalize a run. A denied or timed-out decision records a bounded `lastDeniedAction` marker that drives a distinct declined outcome on the progress card and a “do not repeat it” nudge in the next planner prompt.
7. The page-actions system-prompt block is directive: when the user's request is achievable on the current page, the model must inspect, act, re-inspect after each mutation, and summarize what it did. A run may use only its owned tabs and must switch before acting on another tab; background tabs do not retarget the active target. Safe HTTP(S) navigation crosses origins without a per-site prompt, while writes and risky controls remain gated. Opened tabs return only after readiness is verified, and a failed tab is skipped with a bounded recovery result. `page_record_note` keeps short untrusted facts while old snapshots are compacted before provider calls. Unexpected active-tab changes discard the stale snapshot and require `page_get_state`, after which the model continues the same request. `_blank` links are resolved safely through `page_click` (the legacy `page_open_link` action remains executable but is not advertised), with site, origin, and private-destination checks applied to the resolved destination. Explicit separate-page research uses owned tabs. The model can pause only for a safe user-only step; Resume clears the content-script session and forces a fresh `page_get_state`. `page_find_text` offers bounded read-only search for exact page text before scrolling; `page_wait` handles bounded asynchronous text/URL conditions, and `page_batch` combines 2–4 read-only observations in one tool turn. The model never fakes an action. An empty snapshot result tells the model the page has nothing actionable and to ask the user to open the target page. Scope/diff runtime output stays selector-free and bounded; richer region and byte-size measurements remain test-only. When all planner sub-goals resolve, one final fresh `page_get_state` is required before the final summary.
8. Act policy, receipt, sensitive-control, and cross-origin boundaries are verified directly in the behavior and real-browser suites. Live scope measurements use indexed semantic regions and snapshot diffs; they never accept model-supplied selectors or return raw values.
9. The orchestrator emits a bounded `page_task_progress` event (current action, target page, waiting state) alongside the journal, and the side panel renders a run-scoped page-task progress card from it. The current-step line prefers the bounded model-supplied `title` for the current action when present and falls back to the event-type label. On completion the card shows a deterministic outcome block (verified work, unresolved work, and a single best next recovery action; errand runs render “Errand result: done/blocked/failed”) picked from actual run/planner/receipt state and routed onto the existing approval, clarification, manual-Resume, and Watch controls — never a parallel recovery UI. Terminal/progress/journal events carry bounded `actOutcome {status, reason}` derived by `ActOutcome.js`, not answer prose. Failed/skipped requirements, denied/timed-out decisions, manual blocks, budgets, loops and blocked sites cannot report task success. Evaluation traces retain terminal outcomes after step-cap exhaustion; benchmark summaries use ACT\_\* codes and independently grade end state. A denied action renders as a distinct declined outcome line instead of a generic warning, and the next planner prompt includes a one-line “change approach, do not repeat” nudge. A generic Retry on an Act run whose final mutation was unverified or in-flight is gated through the checkpoint/fresh-inspection path instead of blindly replaying the mutation. An unfinished Act run keeps its mission record and the progress card offers one explicit Continue control; the mission inbox on panel startup lists saved tasks with Resume and Discard. The card's **Stop** aborts the live run directly, while **Change task** pauses it for an instruction edit (pending approvals invalidated, late responses ignored); an explicit Send starts one corrected successor through the same saved page/origin and remaining budgets with a fresh inspection, never replaying a possibly-landed earlier action, and Cancel leaves the task stopped.
10. `src/act/ActProcedure.js` compiles a completed Act run into a bounded semantic procedure and reads or writes its fenced `promptpaul-procedure` block in a SKILL.md body. It requires a `done` outcome, an exact HTTP(S) origin, and `delivered_verified` receipts; it keeps only allowed tools, roles, normalized accessible labels, risk classes, postcondition hints, and parameterized value slots. It never keeps values, page text, selectors, coordinates, frame or snapshot IDs, and it refuses a sensitive or secret-shaped target. `ActProcedureReplay.js` replays a validated procedure with zero model calls through injected `getState`, `executeAction`, optional `policyCheck`, `requestConfirmation`, and progress callbacks. It builds one upfront preview without slot values, matches targets by role and accessible name only (never a sensitive element, never a guess between matches), checks the live origin before each step, keeps policy and mandatory high-risk confirmation, and bails out with the remaining steps when a step is missing, ambiguous, blocked, declined, aborted, or delivered unverified. Both modules are exported from `src/act/index.js`. `RunOrchestrator` replays the block before the first provider turn when the user confirms the fast-path preview (`actProcedure` in the run config): each step is dispatched through the normal Act tool path with `confirmInExecutor` so the existing confirmation UI is not doubled, a fully verified replay terminates with zero model calls, and a bailout appends a bounded handoff note and continues the normal model turn. The save-as-skill dialog offers the compiled procedure only for a done terminal Act outcome; `ChatProcedurePreview.js` collects slot values (sensitive slots disable fast path) and `ChatWorkflowSkills.js` owns the preview/permission text. A procedure is never written to a mission checkpoint.

### Saved memory, recent work, and hands-free voice

1. Saved memory is stored locally under `memoryEntries` and injected into chat requests as a `Saved memory` context source built by `src/memory/MemoryContext.js`; selection ranks by instruction term overlap then recency within 6 entries / 900 characters. `RunOrchestrator` offers the `remember` tool only to non-Hermes runs while `memoryEnabled` is true, and the tool refuses secrets, dumps, and cap overflow instead of throwing.
2. Recent work is tracked by `createRecentWorkTracker` from `chrome.tabs.onActivated` and `onUpdated` only for active, complete, HTTP(S), non-incognito, non-sensitive pages; it stores no page text and strips query/fragment from URLs. `RunOrchestrator` offers the read-only `recent_work` tool only to non-Act, non-Hermes chat runs while `recentWorkEnabled` is true, bounded to 3 queries per run and 8 results per query.
3. Hands-free voice is toggled in the side panel (`#hands-free-toggle-button`) and persisted under `handsFreeVoiceEnabled`; `ChatVoiceLoop` listens with one-shot SpeechRecognition, submits through the normal chat send path, returns to listening only after the terminal run event, and speaks the assistant reply through `chrome.tts` with the best matching natural built-in voice. `src/prompts.js` labels the memory context type, and backup restore validates the new local keys through `src/utils/validation.js`.

### Web Search Grounding (optional)

1. The sidebar **Web** toggle sets a boolean `webSearchEnabled` in `chrome.storage.local`; the side panel asks the background worker only for configured/not-configured status and never reads `braveSearchApiKey`. The `searchProvider` preference (`'exa'` default | `'brave'`; a stored legacy `'duckduckgo'` migrates to `'exa'`) picks the active provider
2. `chat.js` reads the global preference at each `makeApiCall` / `makeApiCallWithMedia` entry and injects `webSearch: true` into `runConfig`
3. The background worker validates provider availability and injects a background-owned search executor (historical name `braveSearchExecutor`) that dispatches on `searchProvider`; the Exa leg runs keyless with an optional background-owned `exaSearchApiKey` that only lifts Exa free-tier rate limits, falls back to Parallel's keyless hosted Search MCP, and only the Brave path reads `braveSearchApiKey` from storage at search time
4. `RunOrchestrator._buildTools()` offers the reserved `web_search` tool alongside the normal toolset (or alone for `none` / a satisfied forced user tool) with automatic model selection while a search is available; grounding is permission, not a mandate
5. `executeTool()` claims the single search slot before network I/O. Parallel or hallucinated duplicate calls receive `WEB_SEARCH_ALREADY_USED` and cannot issue another search request
6. After an attempt, the grounding prompt switches to an already-completed phase and the immediate LLM continuation is text-only so the model consumes the existing result and produces the final answer
7. The extraction helper (`src/utils/webFetchGrounding.js`) deduplicates URLs, tries up to five ranked results to obtain three readable pages, caps each page at 8 KB and total at 24 KB UTF-8 bytes, enforces 15 s/page and 45 s overall timeouts, and propagates Stop immediately. Outcomes (`success | failed | empty | timeout | budget_exhausted`) are returned per URL alongside `sources` and `extractedPages`.
8. Empty normalized results become the safe `WEB_SEARCH_NO_RESULTS` outcome, while every provider leg failing stays `WEB_SEARCH_ERROR`. Nested tool outcomes are classified before rendering so failures are not shown as successful executions
9. `_finalizeTextResponse()` emits normalized `event.grounding.sources` when a search produced usable sources, and `chat.js` appends an escaped first-party `**Sources:**` section to rendered and copied output; conversation history keeps only the model's answer. The section lists the sources the answer cited, or every retrieved source under a `Retrieved sources (not cited in the answer)` label when it cites none
10. When grounding is off, no grounding field or Sources section is added; the normal LLM payload and UI behavior remain unchanged
11. Grounding requires an endpoint/model that supports function tools. Tool rejection is surfaced as an actionable error rather than retried indefinitely

## Build and Test

- `scripts/build.js` copies the production extension into `dist/` and the opt-in diagnostics extension into `dist-dev/`; production replaces the diagnostics module and content-script bridge with no-op variants
- `docs/DIAGNOSTICS.md` documents the development-only full-feature trace workflow
- `scripts/test-runner.js` checks module structure and key regression guards
- `npm run audit` runs the high-severity dependency gate used by CI and release builds
- `scripts/smoke-check.js` performs the cheapest end-to-end sanity check
- `npm run test:browser` runs the unpacked-extension specs in `tests/browser/` (sharing one Chromium context per spec file except where isolated launches are required) against a real headed Chromium-family browser and exercises the content-script bridge, hidden-tab settlement gate, selected-text actions, approval and checkpoint recovery, privileged-message rejection, interrupted connections, active-tab navigation recovery, and service-worker restart paths; set `PROMPT_PAUL_BROWSER=chrome|edge` to target an installed branded browser. Chrome 137+ and equivalent Edge builds use the browser-level CDP Extensions domain to load the unpacked directory. CI runs this suite under Xvfb.

## Notes

- The extension stays inside Chrome storage and the browser runtime
- Remote APIs are only called when the user sends a prompt or action
- Restricted pages are blocked early with a user-friendly message
