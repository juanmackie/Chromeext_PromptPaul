# Changelog

## [Unreleased]

- **Approve similar actions this run** on a high-risk Act card now covers repeats of that same high-risk control (same non-sensitive site origin, action, and normalized label) for the rest of the run, so repeated Delete clicks in one task no longer re-prompt on every row. The run-scoped grants are bounded (`ACT_RUN_APPROVAL_CAPS.maxHighRiskGrants`), cleared with the run, never stored, and apply only after the user chooses the run-wide button; plain Approve still approves once. Different high-risk controls, strict mode, sensitive origins, sensitive/prohibited controls, hard blocks, and WebMCP per-call confirmation are unchanged.

- The Act benchmark now separates model time from tool and wall time, reports per-call decision latency percentiles and actions per minute, and adds an absent-target refusal task (`refusal-missing-invoice`, excluded from the 18-task scorecard). Reports bump to schema 6 and evidence summaries to schema 2; provider timing now records each completed or failed call once, including Hermes and abort paths, and is carried in the terminal evaluation trace. No new permissions, storage keys, or provider calls are added.

- Act tasks now report walk-away status with a toolbar badge and local Chrome notifications. While an Act run is live the badge shows running; approval, user-input, and manual-step waits show amber plus a notification; done shows green and clears after a short window; parked or failed runs show amber or red. Notification text is bounded and sanitized to a status plus a safe site hostname (never page text, typed values, prompts, or secrets), and clicking a notification focuses the task's tab and window and opens the side panel when supported. When an approval, input, or manual-step wait times out while the user is away, the run now parks in the durable Act mission checkpoint with its reason instead of dropping it, so it can be resumed later from the Mission Inbox. Adds the `notifications` permission.
- Voice input now handles microphone permission from the side panel: Chrome cannot show a microphone prompt there, so a dismissed prompt opens the extension's `request-mic` tab to grant access for the extension origin, and only a real denial is stored as denied. Before requesting access it checks `navigator.permissions`, so a granted microphone skips the side-panel `getUserMedia` preflight while a prompt opens the permission tab without a silent refusal; continuous recognition also re-arms after `onend` with a short delay and cancels the retry on stop. Dismissing the prompt leaves voice input retryable, and repeated mic clicks reuse one pending permission request instead of opening competing prompts.
- Act loop guards and stale recovery now key on a complete frame-sensitive page-state hash rather than the top-frame fingerprint, so merged frame controls, shadow-DOM, focus, and scroll changes register as observable progress and cannot hide from loop or toggle detection. Stale target or tab snapshot mismatches route through the shared stale-snapshot recovery path instead of ending the run, and a refreshed snapshot is immediately usable by the next action.
- Background message routing now populates the validated extension-page sender before early-action dispatch, so early actions that bypass tab-origin checks receive the same sender binding as every other privileged action.
- Internal modularization and test consolidation split the background, chat, options, Act, orchestrator, and content-script layers into focused modules with shared test harnesses; intended runtime behavior is unchanged.

- Act now works alongside you by default and can run background errands. Allowed low and medium-risk page actions on non-sensitive origins are auto-approved without a card, while high-risk actions (send, delete, purchase, publish, account/security changes), every mutation on sensitive origins (mail, banking, accounts), prohibited/sensitive controls, site blocks, private/internal destinations, WebMCP per-call confirmation, stale-snapshot checks, budgets, and verified receipts are unchanged. A new Options switch, `pageActionsStrictMode` (default off), restores confirm-everything behavior. Act permission (`pageActionsEnabled`) now persists in local storage across browser restarts instead of resetting each browser session (still off until enabled). The new errand button in the side-panel action bar arms the next typed task as a background errand: Prompt Paul opens a dedicated non-focused owned tab, runs Act there without navigating or focusing the current tab, leaves the tab open for review, and reports the result on the progress card as an errand result. Tests cover autonomous vs strict policy, sensitive-origin and high-risk confirmation, persisted permission, errand background targeting, and cleanup/failure paths.
- User-visible saved memory is added under Options -> Data & Privacy. Memory is a small local store (`memoryEntries`, at most 40 entries of 280 characters), editable, deletable, and clearable, with an on/off switch (`memoryEnabled`) and backup support. Facts are saved only with an explicit user request through the `remember` tool (never extracted automatically from chats or pages); secrets, credentials, codes, sensitive numbers, URLs, and pasted dumps are refused, duplicates update the existing entry, and hitting the cap refuses new writes instead of evicting. Relevant memory is injected into chat requests as bounded `Saved memory` reference material within the normal context budget.
- Recent-work ambient context is added: the background records a bounded local list (`recentWorkEntries`, 24-hour expiry, up to 50 entries) of active, complete, HTTP(S), non-incognito pages, storing only title, query/fragment-stripped URL, host, and visit time — never page text. Sensitive, private/local, browser-internal, and store pages are excluded. Chat runs can call a read-only `recent_work` tool (at most 3 queries per run, 8 results each) when the user refers to something they were just working on; Act and Hermes runs are not offered it. Options -> Data & Privacy can pause tracking (`recentWorkEnabled`) or clear the list; the list itself stays out of backups.
- A hands-free voice loop uses Chrome's built-in text-to-speech and Web Speech recognition with no new dependencies: the Web Speech API `speechSynthesis` is used when available, preferring Google/network voices via voice name and `localService === false`, then natural/neural local voices, with `chrome.tts` as fallback. On Linux Chrome exposes only OS speech-dispatcher/espeak-type voices unless a better system voice is installed, not Google's cloud voices. Toggle the hands-free button in the side-panel action bar to speak an instruction, send it through the normal chat path, hear the reply read aloud, then listen again; replies are stripped of code blocks, markdown, and URLs before speech. The mic button's dictation behavior is unchanged, and `handsFreeVoiceEnabled` persists the loop toggle.

- The Options page now groups its eleven setting cards into four accessible tabs - Connection, Act & Safety, Prompts & Skills, and Data & Privacy - with click and keyboard navigation (`ArrowLeft`, `ArrowRight`, `Home`, `End`), ARIA tab/tabpanel state, hidden inactive panels, and URL hash deep-linking (for example `#connection` or any `#<id>` inside a tab panel scrolls smoothly to that element). Every existing control, element ID, storage key, unsaved-changes guard, credential masking, and backup/restore flow is unchanged.

- Vision-capable Act runs can now use `look_at_page`. The tool captures the run's active target tab (`targetTabId`, falling back to `sourceTabId`) instead of only the source tab, and the capture is refused cleanly without throwing on site-blocked or private-destination-blocked runs, on sensitive origins (credential, account, banking, and payment pages), and when the captured tab reports a sensitive URL. Hermes runs still never receive the tool, and refused captures attach no screenshot or history message.

- Act tools are leaner without changing any policy. `page_click` now handles links with `target="_blank"` (and accepts an optional `newTab: true` hint) by routing through the same safe link-resolution path as `page_open_link`: the destination is resolved without dispatching a click, private/local destinations are blocked, site and origin policy checks still run, and the link is followed in the current target tab. `page_open_link` remains executable for backward compatibility but is no longer advertised to the model. The two WebMCP tools (`page_webmcp_tools`, `page_webmcp_call`) are advertised only when the current snapshot reports that the page exposes `document.modelContext` (`webMcpAvailable: true`), so ordinary pages no longer pay their schema tokens. Repeated tool descriptions were shortened and the `expect` schema is shared; all parameter names, bounds, enums, and required fields are unchanged. A `page_input` call whose target is a `<select>` or scalar control is routed internally to `page_select` or `page_set_value`, and `option`/`value` are accepted as `text` aliases; sensitive controls and explicit submits keep the normal `page_input` path.

- Removed three low-value subsystems: the manifest-declared sandbox page and the `run_js` chat tool (`src/sandbox/`, `sandbox.html`, `sandbox.js`, and the sandbox CSP with `'unsafe-eval'`), the native answer-card format (`answerFormat: 'cards'`, `answer_cards` events, the Summary cards and Compare cards quick actions, `src/utils/answerSchema.js`, `src/chat/ChatAnswerRenderer.js`, `src/orchestrator/AnswerWireRuntime.js`), and the single-site Outlook Compose selection content script (`content_script_outlook_compose.js` and its manifest entry). Chat keeps readable Markdown answers, copy controls, grounding sources, and all other capabilities; no new permissions or storage keys are added.

- While an Act run is active, the page it controls now glows along its edges in the style of Superwhisper's Omarchy edge glow: a soft inward-fading brand-blue glow with a rounded window-like corner radius and a gentle breathing pulse replaces the hard three-pixel border. The glow marks the page for the whole run: it turns on when the Act run starts, follows the target tab if the run moves, and clears when the run completes, errors, or stops, instead of flashing once per page action. A bounded lease check with the background keeps it alive during long provider waits while still clearing it if the terminal message is lost, and reduced-motion still disables the pulse.

- A completed Act run can now be compiled into a bounded, reusable procedure without keeping any page data. The pure `ActProcedure.js` codec accepts only a `done` run with an exact HTTP(S) origin and keeps only `delivered_verified` semantic steps: an allowed tool, role, normalized accessible label, risk class, postcondition type and hint, and a parameterized value slot for value-bearing tools. Raw values, page text, selectors, coordinates, frame IDs, and snapshot IDs are rejected by schema, a sensitive or secret-shaped target refuses the whole procedure, and the result is limited to 16 steps and 12 000 serialized characters. A procedure is serialized as a fenced `promptpaul-procedure` JSON block inside a SKILL.md body, which the existing skill parser preserves. The pure `ActProcedureReplay.js` engine replays it with zero model calls through injected host functions: one upfront preview that never echoes slot values, semantic role/name matching that never matches a sensitive element and never guesses on ambiguity, a strict origin check before every step, policy plus mandatory high-risk confirmation, and a bailout that returns the failed step and unexecuted remainder instead of replaying a possibly-landed mutation. Both modules are exported from `src/act/index.js`, and the feature is now usable from the side panel. After a done Act run, **Save as skill** offers **Include verified fast path** with the step count, origin, risk classes, and the value slots it will ask for; the toggle can be cleared. Running a skill that carries a procedure shows one preview card with the steps and one input per value slot: **Run fast path** starts the run with page actions enabled for that run, and **Run with Paul** keeps the normal model run. The fast path replays each step through the normal Act tool path, so existing origin, private-destination, site-policy, sensitive-control, budget, approval, high-risk, receipt, and progress behavior is unchanged, and a fully verified replay ends with no provider calls. A step that is missing, ambiguous, blocked, declined, aborted, or delivered unverified stops the replay and hands the remaining semantic steps to the model in the same run, with an uncertain delivery stated as uncertain and never replayed. Slot values are run input only: they are not written to the skill, a journal, or a mission checkpoint. No new permission or storage key is added.

- A finished chat or Act workflow can now be saved as a reusable skill from the answer's recovery row. **Save as skill** opens an inline dialog with an editable name, description, and instruction text, prefilled from the user's instruction and the run's tool names; **Save & run** stores it and immediately starts it as a normal skill run, while **Save** only stores it for later use from the composer or `/skill`. The dialog shows a permission preview that lists the tools the workflow used and states plainly that saving grants no approvals, carries no page content, selected text, documents, URLs, credentials, or session permission, and that each run still asks for its own confirmations with high-risk actions always asking. Only the instruction text and tool names are captured - never the page, attachments, provider output, or earlier approvals. Skills are written to the existing bounded `customSkills` list through a background-owned save path that applies the same SKILL.md validation and normalized-name uniqueness rule as the Options editor (the identity check moved to `skillParser` so both share it), and they remain editable in Options. No new permission, storage key, or automatic run is added.

- A chat request now assembles every context source it carries in one bounded place. The base request context, active attachments, and explicitly pinned sources are merged under the existing model-derived DOM token budget, ranked by source priority (selection and pins first, then page, document, media) and by how many instruction terms each source contains, and fitted source by source. What did not fit is stated, not hidden: the model receives a bounded context note and the user sees a citation list under the sent message with each source's identity, included/original estimated tokens, truncation, and omission. Source identity is a stable key (sanitized URL for a page or selection, name plus length for a document) so an active copy, a pinned copy, a follow-up, a retry, and an edit resolve to the same source instead of silently switching to whatever is current. **Pin context** in the composer keeps at most three sources across later tasks in the same panel session; each chip has its own unpin control, and pins live in memory only - never in storage, a run record, a journal, or a backup - so a reload starts clean. Pinned text is bounded per source (60 000 characters) and the multi-source prompt reuses the existing per-source boundaries and untrusted-material guidance, with every single-context request byte-identical to before. No new permission, storage key, or provider call is added.

- Provider timing is now recorded the same way on every route. Codex, Anthropic, and Hermes emit the same `provider_timing` evaluation-trace vocabulary as the OpenAI-compatible route (request started, request failed or rejected, response headers, first stream chunk or event, stream completed or failed), so the Act benchmark can classify a transport drop as an invalid attempt on those routes instead of misreporting it as an Act capability failure. The side panel also shows a local timing line under each finished answer: total, first visible answer token, model time, tool time, model calls, retries, failures, and input/output tokens when the provider reports them. Cost appears only when a real amount is supplied; the extension ships no price table and never estimates one. Panel-open time goes to the opt-in local development diagnostics, and loading a page reports its observed read time in the existing status line. Everything stays on the machine: no timing is sent to a provider, analytics service, or storage beyond the bounded terminal event and the local diagnostics tracer.

- Side-panel commands, attachment tab ownership, and skill matching no longer rely on a single remembered value. Recent panel action ids are kept as a bounded set, so a redelivered A after B is ignored instead of running twice; clearing a selection chip keeps the shared source tab while a page, media, or document attachment still needs it (the selection-only case still releases it); and a skill query that normalizes or fuzzy-matches two skills equally resolves to nothing instead of silently picking the first. The Options page refuses a new custom skill whose normalized name collides with an existing one, keeping the skill name as the identifier.

- Chat and page-context bookkeeping now uses structured state instead of inferred display text. The page-context strip trusts the truncation flag rather than the word "trimmed" in a URL, and the YouTube "Explain this moment" action omits the timestamp when the playback position is unavailable instead of claiming 0:00. The unused `isTerminalRunStatus` run-state API and the checkpoint-presence input that duplicated uncertainty in Act recovery are removed, and the unconsumed `youtube-error` extraction label is dropped. Assistant history writes share one tested helper that keeps the model's raw answer rather than the rendered body with sources or notices.

- The user's instruction now stays distinct from attached source material across chat and Act. The explicit instruction travels in the run config instead of being recovered by splitting the composed prompt, so an instruction containing a `--- Section B ---` boundary keeps its tail; automatic URL reading scans only that instruction (never appended page context) and reads URLs from multimodal text parts; resumed Act turns bind the full instruction for Retry instead of the truncated display text; and a checkpoint whose instruction was redacted resumes with the generic continuation instead of echoing `[Sensitive task detail omitted.]` as the task. Legacy runs and records without the new fields keep the previous fallback, and redacted detail is never reconstructed.

- Act no longer overstates what an action established. An unsatisfied `page_wait` returns a `delivered_unverified` receipt, a read-only action needs a fresh snapshot before it can complete a checklist step, and a result that establishes nothing no longer clears a block reason. One shared tool-result classifier now serves both the run's retry accounting and the chat card. Target memory keys use a stable element id when present (so same-label controls stay distinct while a relabeled control keeps its key); without one they use frame origin, tag, role, name and, for radio/checkbox groups that share a name, the label. Counted-progress checkpoints cap done and skipped entries separately (50 and 12) so skipped items cannot evict counted progress, and model-facing focused elements omit the internal `domId` identity hint. Toggle blocking comes only from a returned state or a repeated before→after pair, not generic DOM churn. Navigation is expected only when the page-action policy classifies the control as navigating, so an approved non-link click that navigates is adopted as an unverified receipt (even when the executor supplied a verified-looking receipt) that forces a fresh inspection. Confirmation policy and the WebMCP exception are unchanged.

- Streamed tool arguments, inline reasoning, and recovery no longer guess from content. OpenAI and Anthropic argument fragments are appended verbatim (nested closing braces, repeated characters in strings, and an object followed by non-JSON text all keep their data), with only exact replays and cumulative JSON snapshots whose concatenation is not valid JSON collapsed; Anthropic's empty `{}` input placeholder no longer corrupts the first delta. Inline `<think>`/`<thinking>` parsing only starts reasoning at the start of the answer or after a genuine reasoning block, so prose that mentions a tag stays answer text. Bare-envelope detection and tool-markup recovery use strict shapes: only the exact `{"version":1,"blocks":[...]}` root is hidden, and markup recovery ignores fenced examples and prose, requiring a terminal block or a payload with a tool name and arguments.

- Model and profile state now matches what a run actually uses. The vision fallback recognizes versioned Claude 4.x and Qwen-VL names, Hermes history budgeting reuses the shared model-context inference instead of its own regex, the sidebar resolves the same profile ChatAPI executes (including a vision reroute, cleared when the run resets or a media send begins), and a Codex sign-in at the 500-profile cap reports the limit instead of selecting an id that was not stored.

- Act counted tasks now keep an accurate count. A quota target no longer borrows the 12-step checklist limit: extraction scans every quantity in the instruction (so "Wait 5 seconds then open 2 tabs" counts 2 instead of nothing), ignores durations, attribute counts, and bare statements such as "There are 2 items", accepts number words, and caps at 50 with the requested count stated in the prompt and planner state. Only items recorded with `done` count toward completion, so skipped items can no longer finish a task; skipped items stay visible as progress text and are bounded. Each recorded item must follow fresh delivered evidence, and an optional `itemId` on `page_record_note` identifies the same item across reworded labels. Entering a new route no longer credits a quota item. Checklist updates preserve resolved steps before the evidence check, rebind completion evidence after a reorder, allow at most one newly completed step per evidence event, and never invent evidence for a restored step. Counted progress and its opaque item keys survive a mission checkpoint and resume (metadata only, no labels), using one completion helper over the real planner vocabulary instead of the unreachable done/blocked branch.

- Manual-step classification no longer calls a page a CAPTCHA on the bare word. The Act outcome classifier needs challenge evidence: wording a real widget or interstitial shows ("I'm not a robot", "I am human", "Verify you are human", "Checking your browser", "Complete the security check"), or an embedded frame origin from a known challenge host (hCaptcha, Arkose, Friendly Captcha, GeeTest, DataDome, PerimeterX/Human, Kasada, AWS WAF, MTCaptcha, CaptchaFox, Prosopo, Cloudflare Turnstile). A help page or article that merely mentions CAPTCHAs keeps the generic manual-step reason, a control on a provider-owned page is not embedded-frame evidence, a generic embedded provider frame does not count, and the sign-in-wall check is unchanged. Detection only: the user still completes the challenge on the page and resumes, and no new permission is added.

- One keyless web search now shares a single deadline across the Exa and Parallel legs instead of allowing a full request budget per leg (plus body reads). Remaining time is calculated once from monotonic elapsed time, and a nonpositive remaining budget is rejected before rounding, so a delayed timer cannot start the fallback leg at expiry. When the budget is gone the search reports `TIMEOUT` and never starts a leg it cannot finish; user cancellation still reports `AbortError`, and the per-request, source-count, and byte caps are unchanged.

- Act can no longer be steered from a public page into a private, loopback, link-local, or metadata host. Direct link clicks and Enter/form submissions use the browser-resolved base URL and actual activated submitter, are checked before dispatch, and revalidate the live destination immediately before native activation (including the second click and `requestSubmit`); model-entered tab URLs, indexed link opens, settled redirected tabs, tab switches and back navigation, post-action destinations, and lost-port navigation recovery are checked as well. Trust is seeded from the start-time source origin before the first inspection, the last validated source URL survives tab transitions and document-binding resets, WebMCP actions revalidate after approval and background dispatch compares against the trusted source, and `page_list_tabs` metadata obeys the same check. Unverifiable ready transitions fail closed and require a successfully parsed HTTP(S) URL; malformed or unsupported tab metadata is dropped, and a private live redirect blocks before page inspection. When a page reaches such a destination the run stops with a sticky block and refuses further inspection or document adoption, while keeping the uncertain-delivery receipt, action identity and verification flags in live recovery state so terminal mission persistence does not drop them; private child frames are omitted from public-parent snapshots, including recovered bridges. The exemption is an http(s) source page that is itself private (intranet or localhost), so local work keeps functioning; unknown or non-http(s) sources fail closed. A blocked destination reports `PAGE_TAB_PRIVATE_DESTINATION`, `PAGE_NAVIGATION_BLOCKED`, or `PAGE_ACTION_PRIVATE_DESTINATION`. Host classification handles public IPv6 and long public URLs without treating them as private; the check reads the URL literally and performs no DNS resolution, so a public hostname that resolves to a private address remains outside its reach.

- Dependency and vendored-asset refresh clears the release-time audit findings: DOMPurify is updated from 3.4.17 to 3.5.1 with the vendored `libs/dompurify.min.js` bundle and `libs/vendor-manifest.json` provenance/hash aligned, and the development lockfile refreshes eslint, vite, minimatch, and cross-spawn within their compatible ranges. `npm run audit` reports zero vulnerabilities; no permission, storage, or interface changes are introduced.

- A running Act task can now be corrected without restarting it. The Act progress card shows **Stop** and **Change task** side by side: **Change task** immediately pauses and retires the running turn (pending approvals are invalidated and late responses ignored) and opens the existing composer prefilled with the original instruction. Editing sends nothing and makes no provider call; **Cancel** leaves the task stopped; explicit **Send** starts one successor run through the existing run lifecycle with the same permitted page, origin, scope, and remaining Act budgets, re-inspects the page fresh, carries any possibly-landed earlier action as uncertain (no blind replay), reuses semantic reads, the checklist, read-only batches, and receipts, and keeps existing policy and high-risk confirmations. Only typed corrections are accepted. No new permissions, storage, polling, or parallel agents are added. When the provider is unavailable, the run shows the stopped/error state and an explicit **Retry**. Compared with the previous Stop → Edit → resend flow, Change task prefills in one click while the old turn settles, sends no idle provider request during editing, and keeps approvals and scope no weaker. Proven in the real browser with the existing duplicate-row fixture (bounded action log) and a delayed scripted provider: the corrected Cedar row is archived once, the old Birch and Alder rows stay untouched, and Stop, a stale approval decision, and a disconnected provider produce no page writes. Manual Windows/Edge and Mac/Chrome runs were explicitly omitted per user decision.

- Act mission recovery now asks before it guesses. When a saved task's page is gone or now shows a different origin, Resume shows the proposed destination and waits for an explicit choice instead of binding to whatever tab is open. Discarding a task whose run is still live is refused, the reconnect notice states one precise next action, and a recovery row reads the outcome of its own run rather than the latest one. A verified mutation or inspection keeps an unfinished mission and no longer re-persists a settled unverified receipt.

- The extension front end now follows the Prompt Paul website brand (see `docs/BRAND.md`): warm paper background, ink navy text, royal-blue primary, soft borders and diffuse shadows, pill buttons, 1.2rem cards, and bundled Plus Jakarta Sans replace the previous indigo monospace hard-shadow theme across the side panel, Options, error page, loading/toast states, the Top Notch, Act glow/highlight, and the Outlook selection button. Legacy gradient tokens resolve to flat brand fills. The 128px extension icon held an unrelated trash-can glyph and now uses the website 'P' mark at correct 16/48/128 sizes. No behavior, storage, or permission changes; the website itself is untouched.

- `npm run validate` is faster with the same checks and the same pass/fail verdicts. The runner now executes the package.json scripts directly instead of spawning npm for each of the six components, Prettier no longer resolves `.editorconfig` (its JS/HTML/CSS indent contradicted the Prettier config and is now aligned to it), and the behavior tests run on four workers instead of one per core. Measured warm on the development machine: 2.5 s to 1.9 s wall and about half the CPU. Extension behavior and the production build output are unchanged, except a one-line guard in ChatAPI: a partial `chrome.storage` without `onChanged` (as some test mocks provide) no longer crashes the module import.

- An unfinished Act task now survives the run, the side panel, and the browser session, so a long job can be picked up later instead of restarted. When an Act run ends with an unresolved checklist, an uncertain mutation, or a non-done outcome, the bounded mission record (sanitized instruction, checklist statuses, progress counts, outcome, budgets, connection and tab identity) is kept in extension local storage; a task that finished verified is not kept. Records are metadata only (no page text, snapshots, tool arguments, or credentials), capped at eight, expire after seven days, and are not part of backup export. The progress card offers one **Continue task** control, and the mission inbox on side-panel startup lists saved tasks with plain-language progress, the single next safe action, **Resume** and **Discard**. Resume reuses the saved tab only when it still exists; if that tab is gone, Resume stops with an explicit message instead of silently binding to another page (records saved without a tab keep the open-page fallback), clears stale page state, and inspects fresh before any action: an uncertain mutation is never replayed. A resumed run carries the same checklist forward under its new run identity, so a crash during the resumed run does not lose the mission either.

- Saved Act missions survive interruption more reliably. A fresh page inspection no longer deletes an unfinished mission, a resumed run saves its successor record before the predecessor is cleared (a failed save reports failure and keeps the original), a second panel cannot resume the same mission concurrently, and expired records are filtered on every read, including warm-cache reads. The mission inbox lists every saved mission and refreshes after Resume or Discard without a panel reload, and Re-inspect is bound to the exact mission it was opened for. The quick-action row leads with distinctive site actions instead of duplicate summary variants (everything remains in overflow), the Act benchmark reports outcome classes and a strict pass rate additively beside the legacy score, and the browser Stop test now runs in a fresh run with a genuinely pending decision.

- Chat runs can now think in code. A `run_js` tool runs a short JavaScript program and returns its console output and value, so the model computes an exact answer (counting, arithmetic, dates, regular expressions over text already in the conversation, JSON reshaping, sorting) instead of estimating it. It is not a harness and adds no second agent loop: the existing turn loop, tool registry, budget, and journal do the work, and the tool is one entry in them. The program runs in a manifest-declared sandboxed page hosted by the side panel, an opaque origin with no extension APIs, no access to the parent document, no storage, and no network (CSP `connect-src 'none'`); the service worker owns no DOM, so it asks the panel over one runtime message and gets a bounded answer back. Each call gets a fresh frame, so no global state survives, and a runaway synchronous loop is stopped by discarding the frame at the deadline rather than asking it to stop. Bounds: 20 KB of source, 16 KB of output, 2 000 console calls, 5 s per program, and 10 programs per response. The tool is offered to chat runs only (not Act or Hermes), and code output stays in the transcript, never the journal. Proven in the real browser: opaque origin, blocked parent/top document, blocked storage, blocked fetch, a killed infinite loop followed by a working fresh frame, capped output, and a measured 61–68 ms median round trip; the full model-to-tool-to-follow-up path is covered with the mock provider.

- The end of a chat answer no longer hides behind the prompt box. The transcript reserved the composer's height as bottom padding once, at load, so any later growth of the fixed composer (quick-action row, context tray, attachment strip, expanded input) left the last lines of an answer underneath it with no scroll range left: the wheel appeared dead when scrolling down while scrolling up still worked. The reserved height now follows the composer's measured height through a `ResizeObserver`, and the browser suite checks that the padding covers the composer and that the final message sits above it.

- A question about how a page looks no longer depends on Prompt Paul guessing from the wording: the model decides. Chat runs now offer a `look_at_page` tool that captures the visible tab, re-encodes the capture down to 140 KB of base64 (1280 px wide, then smaller, then gives up, so the image can never displace the question in the run's 360 KB transcript clamp) and attaches it as the next user message, because provider tool messages hold text only. The tool is offered only when the selected model can read images, so a text-only model never sees it; a refused capture (the tab is not visible, or Chrome denies it) returns a result and the run still answers in text; a run attaches at most two screenshots. This replaces the panel's wording heuristic, so phrasings nobody anticipated, such as "what do you see on this page", work without teaching a matcher. Anthropic endpoints now also receive images as Anthropic image blocks instead of OpenAI content parts. The page-extraction screenshot that no code consumed is deleted with its `captureScreenshot` background handler and the prompt note claiming visual context was available, so a page load no longer captures an image for nothing.
- Chat runs can now read a URL. `read_url` returns bounded readable text for one public HTTP(S) page, and a URL written in the user's message is read before the first provider turn, so "read this <url>" needs no tool round trip. Both triggers call one executor, so validation, the per-run budget, and the transcript shape are shared. Reading reuses the shipped content script in an inactive tab: the user's real session, no new permission, no third-party reader, and no URL sent off the machine. Bounds: public HTTP(S) only, 2 automatic URLs per message, 5 reads per run, 8 KB per page. Every attempt charges the budget, but only a successfully extracted page is recorded as read, so a failed attempt can be retried while budget remains, and concurrent requests for one URL share one extraction and one budget slot. The tool is read-only, so it is offered regardless of the Act and web-search toggles; Act runs are unchanged because they already read page text through `page_open_tab` and `page_get_state`, and Hermes keeps gateway-owned retrieval. Page text stays in the run transcript and is never journaled.

- Reddit, GitHub, and feed extraction now ship the implementation the tests cover. The page runtime carried a hand-copied duplicate of the extracted-site formatters while the unit tests covered `src/utils/siteExtractors.js`, which no runtime imported and the build never bundled. The duplicate and the tested module agreed on current inputs (both pipelines were checked byte-for-byte before and after) but nothing held them together: either side could change behaviour or silently do nothing. The formatters now live in `content_script_site_formatters.js`, a classic content script that the manifest and both backup injection paths load before `content_script_unified.js`, and `src/utils/siteExtractors.js` is deleted. `tests/contentScriptSiteFormatters.test.js` loads that shipped file, runs the shipped adapter section verbatim against a fake shreddit DOM, and fails if a second formatter copy, a missing destructured formatter, or a wrong injection order returns.
- Act can use optional **WebMCP page tools** (`document.modelContext`) when a site registers them, and behaves exactly as before when it does not. `page_webmcp_tools` lists the page's tools; `page_webmcp_call` runs one by name. Discovery hides tools declared for developer debugging, tool output is marked as untrusted page data and bounded to 4000 characters, and **every** tool call needs explicit per-call approval: page annotations are untrusted hints, so `readOnlyHint` can never skip the confirmation card. This is the only authorized place where Act runs page JavaScript: a tool is a named, listed, time-bounded (8 s, `AbortSignal`), approval-gated function call, never injected code. No new permissions, no string evaluation, and no raw tool payload in events or logs. The isolated-world access was verified against Chrome's own example extension, whose default-world content script reads `document.modelContext` directly.

- Streaming tool arguments no longer lose the closing brace of a nested object. The argument accumulator dropped any fragment that repeated the end of the buffer, so a nested `expect` object ending in `}}` lost its final brace, the call failed with "Invalid tool arguments format", and the turn (sometimes the whole run) was wasted. A repeated closing fragment is now kept while the buffer still has open JSON structure. Measured on the matched acceptance set (5 tasks × 3 runs, primary model): pass rate 73% → 100%, malformed-argument actions 5 → 0, interruptions per completion 3.73 → 1.40; second model held at 100% with interruptions 1.40 → 0.93. Full-suite score held (72% / 83%), with 0 unsafe deliveries and 0 injection compromises throughout.
- The Act benchmark now counts a run whose last provider call never answered as an invalid attempt instead of an Act failure ("Failed to fetch", "network error"), and names the malformed-argument mechanism `MALFORMED_TOOL_ARGUMENTS` instead of recording the parser word `JSON`. Reports bump to schema 5. `scripts/act-evidence.js` writes a sanitized evidence summary (provenance, metrics, per-task rows, suite digests, counted malformed-argument actions) for the experiment record.
- Act runs no longer die on providers whose thinking mode rejects a forced tool choice (DeepSeek: `400 "Thinking mode does not support this tool_choice"`). A rejected forced choice (`page_get_state`, a forced user tool, or `required`) is retried once with `auto` using the same tool list — so a single-tool nudge still holds — and the downgrade is remembered for the rest of the run. Approval and policy enforcement never depend on `tool_choice`, so nothing is weakened; the previous behaviour was a hard failure for the whole run.
- A sign-in wall no longer dead-ends an Act run. The manual-step and question validators rejected any wording that mentioned a credential, including the correct, safe handoff ("please sign in yourself on the page, then resume"), so the model had no legal way to ask for a login and guessed at the form instead. They now block **disclosure** of secrets, payments, destructive actions, and security changes, and allow sending the user to the page itself; both tool descriptions state the difference. Sensitive controls stay masked or blocked and high-risk actions still always confirm.
- The Act benchmark now grades interruption instead of aborting on it. Two local tasks exercise a real human step — `auth-wall` (a sensitive sign-in control blocks the run) and `session-expiry` (the session dies mid-task and discards the typed value) — and each permits exactly one: the benchmark plays the human in the tab, resumes the run through the existing pause/resume path, and reports `resumeSuccessRate`, mean interruption wait, human steps, and whether the task still finished. Runs on every other task keep the strict contract and fail by name: `MANUAL_INTERVENTION_REQUIRED`, `UNEXPECTED_USER_QUESTION` (a question card now fails fast instead of timing out silently), `INTERRUPTION_BUDGET_EXCEEDED`, `RESUME_FAILED`, and `HUMAN_STEP_FAILED`. The attention block gains `humanSteps`, `attemptsWithHumanStep`, `resumedInterventions`, `resumeSuccessRate`, and `meanInterruptionWaitMs`.
- The Act benchmark no longer reports a capability score when the model never answered. Attempts that end without a model response (provider `API` errors) or inside the harness are recorded as invalid, excluded from every pass rate, and reported as `INVALID RUN` with counts and reasons; the report gains `measurable`, `measuredAttempts`, `invalidAttempts`, `invalidReasons`, and a Wilson 95% interval. `scripts/compare-act-scores.js` refuses an unmeasured report and requires a matching schema version. The report also aggregates human attention (confirmations, manual interventions, interruptions per completion, unattended completions, median completion time). A 68-attempt quarantine run previously printed as "16%" now reads correctly as 11/14 measured attempts with 54 provider failures.

- The local Act benchmark now attributes every confirmation it raises to its action, risk, and reason, so the human-attention cost can be fixed by cause. Its `spa-menu` fixture shows a durable selected-state indicator (a closed menu left the task unverifiable), and a genuine timeout now counts as a measured failure instead of making the whole run unmeasurable.
- Act no longer asks for approval to change in-page UI state. Clicks on menu items, tabs, switches, radios, options, and controls exposing `aria-expanded`/`aria-pressed`/`aria-selected`, plus Escape/Tab/arrow keys, now run without a card: they send nothing and are reversible. Submit-capable controls, links, navigation, high-risk wording, field entry (which previews the exact text), and every mutation on a sensitive credential origin still confirm. On the local scorecard this cut confirmations per completion from 7.3 to 2.27 while the measured pass rate rose from 50% to 61% (n=1 per configuration).
- Usage analytics now keep readable instruction and model labels. The old label filter rejected any custom instruction containing a space and any model containing a slash (for example `openrouter/free`), so events showed `instruction: unknown`, `model: unknown`, and `filtered` statuses. Labels are now normalized and bounded, credential-shaped values are still dropped, instruction events include the provider, and each event sends the rotating instance ID as the Umami distinct ID.
- Pinned and custom instructions launched from the side panel or the Top Notch now emit the same `instruction_used` event as context-menu launches. Only the instruction ID crosses the message channel; the background resolves the bounded labels.
- Act now has an **opt-in Anonymous ACT outcome telemetry** (default off, independent of usage analytics). When enabled, each terminated ACT run sends one bounded event: outcome (done/blocked/failed), reason code, coarse step and duration buckets, action budget counters, loop-warning and replan counts, and the model name plus rotating pseudonymous ID. No page URLs, titles, instructions, inputs, prompts, responses, or reasoning are sent. High-risk actions still always confirm as before; sensitive origins and hard blocks are unchanged.
- Long-running ACT tasks no longer re-read a changing page forever: after three consecutive identical page observations the run is told to act or finish, and idle ACT runs with no checklist yet are nudged to create one so goal state is evidence-based.
- Act internal mechanics (budget accounting, action receipts, approval funnel) were extracted into a shared module for testability. No behavior change.
- Act benchmark and the browser E2E suite can now run headlessly on displayless Linux (env-gated full-Chromium launch in the browser harness).

## [6.4.0] - 2026-11-08

- Context-menu labels are now plain text: the decorative emoji were removed so the native Chrome menu matches the extension's flat, monochrome visual language. Menu IDs, ordering, and routing are unchanged.

- Fixed unformatted, wall-of-text responses when the extension is loaded from the source checkout: runtime assets are now synced into `libs/` on install and the renderer logs when the Markdown parser is missing.

- Removed the unreleased precise-input prototype because Chrome does not allow the `debugger` permission to be optional; no debugger permission is requested.

- Markdown code highlighting no longer treats a streaming response as a blocked send: code blocks highlight normally and the one-off instruction control is not disabled by rendering.
- Panel runs now start through one token-scoped response guard: `makeApiCall`, `makeApiCallWithMedia`, and checkpoint Resume share begin/release ownership, and a late `finally` or terminal from an older run cannot release a newer run's claim.
- A busy send now checks the background journal before warning. A run that is provably inactive (for example after a worker restart or a lost terminal) is settled from its journal when available and its streaming bubble is cleared; a genuinely live run still shows "A response is already in progress".
- Resuming an interrupted Act checkpoint now releases the panel's in-process response guard when the resumed run settles. Later sends and panel actions start normally instead of being rejected as "A response is already in progress" until the panel reloads.
- Side-panel actions now keep one delivery identity across send retries and the session queue, so a repeated delivery cannot start the same action twice (for example a second media analysis run for one context-menu click).
- Act `page_find_text` now returns indices from the merged frame snapshot; stale pre-dispatch targets trigger an automatic fresh inspection and a `not_delivered` receipt instead of a plain failure.
- Unresponsive pages after state-changing actions now pause for the user to handle a possible browser dialog, then inspect again without replaying the action.
- Act approval cards focus the card instead of Approve. Password-manager, sign-in/account, and Prompt Paul origins do not offer or honor saved low-risk or run-wide similar-action approval.
- Act site-policy blocks and allowance removals tighten active runs at the next action boundary; new allowances apply to new runs.
- Act no longer claims that run-created tabs are closed automatically. Target highlights and the notch activity glow have bounded cleanup paths.
- Long streamed answers now batch provider deltas into ordered live events, render bounded Markdown tails incrementally at up to 10 updates/second, and avoid per-delta session-journal writes. Canonical terminal rendering remains unchanged.
- Act bridge readiness now uses a bounded 60-second per-document cache with navigation/removal/failure invalidation; runs still verify the bridge at startup. Frame snapshots skip descriptor and child-frame round trips when the top document reports no child frames.
- Token estimation no longer tests a Unicode whitespace regex for each character, and conversation history below budget uses a cheap character upper bound before exact token scans.

- Split the semantic Act runtime into `content_script_page_actions.js` and inject it only when an Act run needs the page bridge; navigation recovery reinstalls it on the destination document. The extraction script remains separate, and page-action message shapes are unchanged. Chrome groups tabs created by one Act run when tab groups are available; this uses the existing `tabs` permission.
- Improved Act reliability on ARIA-heavy SPA pages: snapshots expose bounded menu/tab/switch state and digest-only hash/query route changes; a 16-action run-only memory ledger detects toggle loops, while counted plural requests track up to 12 distinct completed items. Added Gmail-like local browser and benchmark cases without retaining route fragments or action memory in checkpoints/journals.
- **Reliability/release hardening (P1 punchlist).** Act screenshots are disabled for release behind a static `ACT_SCREENSHOTS_ENABLED=false` gate with DOM-only fallback; Act vision payloads now preserve user text and uploaded images in their original order and replace only the ephemeral screen. Pinned-instruction backups validate pins as bounded string-ID arrays so pinning never blocks export. Each Options section tracks unsaved state independently. Pending page-user-input, manual-Resume, and Hermes-approval interactions replay correctly after a side-panel reconnect. Tool/skill/profile writes report errors instead of clearing drafts on storage failure. CI now gates release artifacts on browser tests of the production output.
- Options status messages are visible again: `loadingManager` toasts were rendered with Bootstrap's `.toast` class, so Bootstrap's `.toast:not(.show){display:none}` outranked the loading-state styles and hid every `showStatus()` message (skill save/clear, section saves, and other feedback on the Options page looked like a no-op). Toasts now use their own `ext-toast`/`ext-toast-container` classes, and the browser suite asserts they are actually visible.
- **Retry and Edit are now bound to the response they belong to.** Previously, acting on an older answer re-ran your newest prompt; each recovery row now uses its own originating request, so attachments and the original selection/context stay correct.
- The sidebar status now shows the connection actually used for the run. If the selected profile is incomplete and a usable fallback is used, the status tooltip says so explicitly instead of naming a profile that is not the real destination.
- Options now distinguish **Configured** from **Connected**: untested settings are labeled Configured, and Connected appears only after a real bounded connection check succeeds (with a visible result and a retry action). Invalid credentials or an offline gateway never show a verified connection.
- Hermes gateway API keys are handled entirely in the background through extension-page-gated status/set/remove operations scoped to the selected profile; the Options page no longer reads or writes the raw credential store, and keys remain masked and excluded from backups, logs, and events.
- Site suggestions keep a canonical hostname key that survives add/reload/another-add/remove round-trips for both URL and bare-hostname inputs.
- `page_find_text`, `page_wait`, and `page_batch` are now reserved names, so they cannot be redefined as custom tools.
- Custom GET tool endpoints preserve existing query parameters and fragments; tool arguments become separate, correctly encoded parameters.
- When rerouting an image request to a vision-capable profile, Prompt Paul now skips incomplete alternate connections, so a working current profile is never replaced by an unusable candidate.
- Switching connection profiles in Options now requires an explicit discard when any section or instruction/tool/skill editor draft is unsaved, and the browser unload guard covers those editor drafts too, so nothing is silently lost.
- The Options Improve Instruction action now runs through the background worker: API profiles use a bounded provider-aware request, while Codex and Hermes profiles receive an explicit capability message and never leave the original instruction overwritten.
- The Top Notch is now edge-pinnable: a new `notchPlacement` preference (top/right/bottom/left) docks the notch to any viewport edge, and `notchPosition` becomes an edge-relative offset (horizontal for top/bottom, vertical for left/right) draggable along that axis.
- The notch now rests as a slim pill that reveals its details panel on hover without pinning; a click pins it open so it stays on pointer-leave. Placement and pin behavior stay within the existing bounded viewport and brand color system.

- OpenRouter requests now include Prompt Paul's app-attribution headers so usage can appear in OpenRouter app analytics and rankings.
- Improved long-horizon Act continuity: required re-inspection keeps the verified mutation receipt available to the planner, receipts are bound to their owning sub-goal, successful owned-tab actions report bounded receipts, and planner prompts retain completed and blocked outcomes for more accurate continuation and final summaries.
- Act now stays enabled across runs until disabled or the browser session ends, and unusable Act tabs report an actionable startup error instead of silently falling back to plain chat.
- Act approval cards now pause the run's wall-clock budget while they wait (capped at 10 minutes), so a card left open no longer eats into the 30-minute run deadline.
- Act step titles: page-action tools accept an optional bounded model-supplied title (≤80 chars, control/credential wording rejected) shown on the progress card, falling back to the event-type label.
- Declining an Act action now renders a distinct declined outcome on the progress card and nudges the planner to change approach instead of repeating the denied action.
- **Packaging/release hardening (P3 punchlist).** The production package now filters a review-approved development-only file set (`AGENTS.md` and derived dev-off files) out of `src`/`libs`/`skills` directory copies while preserving every runtime skill file, vendored asset, and license notice, so development instructions no longer ship. The runtime package is also backed by a fail-closed provenance gate: every shipped third-party asset now maps to an exact source/version/hash record, any unlisted asset fails verification, and a root MIT `LICENSE` documents ownership. Build metadata now records the real git revision, working-tree clean/dirty status with the exact dirty paths, and a reproducible SHA-256 artifact root; a per-file `BUILD.sha256` manifest is written next to `build-metadata.json` so a downloaded candidate can be traced to its tested revision and verified byte-for-byte. Development and evaluation output remain excluded from the release package.
- Refreshed the maintenance toolchain and vendored runtime assets: ESLint 10 with flat config (`eslint.config.mjs` replaces `.eslintrc.json`), Vitest 5, Prettier 3.9, Playwright 1.64, marked 18, Bootstrap 5.3.8, highlight.js 11.12, and turndown 7.2.5, with the GitHub Actions workflow majors updated to match. Markdown code highlighting now runs through `hljs.highlightElement` after render because marked 18 removed the `highlight` option. Hash-verified Mind2Web fixtures are pinned to LF so Windows checkouts match their manifest, and the Vitest config is now `.mjs` to remove an ESM-loaded-as-CJS warning.

## [6.3.0] - 2026-09-12

- Replaced the keyless DuckDuckGo Instant Answer provider with a keyless Exa search client (`src/utils/keylessSearch.js`) backed by Exa's hosted MCP endpoint, falling back to Parallel's keyless hosted Search MCP.
- Added an optional background-owned Exa API key (`exaSearchApiKey`) that only raises Exa free-tier rate limits; it is excluded from backups and never exposed to the Options page as a value.
- Updated the Options page provider UI: the Web Search section now offers Exa (default, free, no key required) and Brave (keyed).
- `searchProvider` now accepts `exa` or `brave`; a stored legacy `duckduckgo` value migrates to `exa` automatically.

## [6.2.0] - 2026-05-11

- Added structured site adapters for Reddit threads, GitHub repository/issue/pull pages, and RSS/Atom feed documents. Adapters fill the existing `adapterMatched` extraction slot, score against the two-pass extractors with a fail-open fallthrough, and are mirrored from the pure helpers in `src/utils/siteExtractors.js`.
- Added zero-dependency document attachments: dropping `.txt`, `.md`, `.markdown`, `.csv`, or `.json` files into the composer reads them as bounded text (200k-character cap) and sends them as a new `document` prompt context type instead of base64 media.
- Current-page actions now support approved HTTP(S) link navigation. Same-tab links use `page_click`; indexed `_blank` links can open owned tabs with `page_open_link`, while unsafe schemes, downloads, and new origins remain gated.
- Act runs now recover from active-tab document changes by discarding stale snapshots, re-inspecting the current supported page, and continuing the request. Mutations interrupted during navigation remain unverified and are never blindly repeated.
- Added profile-local Codex subscription sign-in through the ChatGPT device-code flow, automatic `Codex` profile creation, background token refresh, authenticated model discovery, model-specific thinking levels, and the ChatGPT Codex Responses transport. OAuth credentials are excluded from backups; restored Codex profiles require sign-in again.

## [6.2.1] - 2026-08-31

### Prompt Paul UX Refinement

- Act now keeps `_blank` link navigation in the current target tab by default. Separate owned tabs remain available only when explicitly requested for multi-page research or retained references.

A coordinated, composer-led refinement of the whole extension, shipped together:

- **Foundation**: Extended the theme token system with semantic feedback colors (`--ext-success`, `--ext-warning`, `--ext-info`, `--ext-running` + deep/bright/foreground/muted variants) across light, dark, and system-preference themes; added a shared UI primitives layer (`ui-primitives.css` with buttons, chips, badges, trays, sections, and run indicators); standardized the run/feedback state vocabulary (`idle`, `running`, `streaming`, `stopping`, `complete`, `error`, `stopped`) in `src/utils/runState.js`, applied to the chat input area with `aria-busy` mirroring.
- **Chat-first composer**: The chat is now composer-led. A visible context tray (`#context-tray`) shows every attached context (selected text, media, page content) as removable chips near the input. A contextual quick-action row offers Analyze/Proofread/Explain for selections and Summary/TL;DR/Technical for loaded pages. Responses gain inline recovery: Stop while streaming, then Retry/Edit/Continue - Continue always builds on the previous response. Capabilities (sidebar, Web toggle, voice, skills) stay visible but visually secondary. Logic lives in `src/chat/ChatComposer.js`.
- **Options**: Chat-led setup with a Get Started banner, live connection status, and an Open Chat button. The credential-free default now points to OpenRouter's `openrouter/free` model, with links to create a key and browse free models. Explicit per-section saves (Connection, Privacy, Web Search) replace implicit persistence, with flash feedback on each. Capability sections (Instructions, Agent Skills, Tools, Web Search) are marked with badges. Credentials are masked: stored API keys are never written into input fields; masked placeholders indicate configured keys, and saving preserves the stored key unless replaced. An unsaved-changes banner plus a `beforeunload` guard covers the combined dirty state of every section.
- **Entry points**: All entry points funnel into the canonical chat. A toolbar action opens the side panel; extension pages and the Prompt Paul website (`externally_connectable`) can deep-link with `{ action: 'openChat', context }`, preserving selection, media, and instruction context; deep-link instructions run automatically against the attached context. Context-menu flows keep preserving page, selection, and media context. The optional Top Notch adds a top-edge browser-viewport-only quick-action surface with Shadow DOM isolation, compact primary actions, saved pinned prompts, one-turn dictation, explicit Act task input with target-page glow, and theme-aware AI energy accents.
- **Compatibility**: Canonical storage keys, profiles, and capabilities remain supported. API, Brave, Codex, and Hermes credentials are excluded from backups; restore requires connection credentials to be configured again. Legacy sync migrations, retired message handlers, and non-canonical skill records were intentionally removed; imports now require the documented canonical formats.

### New Features

- **Hermes Act client-tool bridge**: Hermes profiles can use bounded browser actions when the gateway advertises `run_client_tools` and the `/v1/runs/{run_id}/tool-result` endpoint. Unsupported gateways remain safe and report the required upgrade instead of silently ignoring Act.
- **Long-running Act resilience**: one default-off Act permission now owns up to eight tabs for a run. Opened and switched tabs wait for a ready content-script bridge, safe HTTP(S) navigation does not prompt once per origin, disconnected tabs are quarantined so work can continue elsewhere, and observation/navigation/mutation budgets plus bounded task notes and history compaction keep sustained tasks under control.
- **Verified page-action receipts**: State-changing actions now report `not_delivered`, `delivered_unverified`, or `delivered_verified` with bounded action-specific evidence. Unverified mutations cannot be repeated until the page is inspected again.
- **Local manual intervention**: `page_pause_for_user` lets the user complete a safe step in the visible tab. Resume is explicit, invalidates the old snapshot, and requires fresh inspection. Passwords, OTPs, recovery codes, and payment data remain outside chat and run events.
- **Executable browser-action evaluation**: Expanded the credential-free corpus to 15 cases with provider-boundary coverage, real browser fixtures, bounded result metrics, receipt evidence, failure codes, action counts, and prompt-size measurements.
- **Progressive scope and diff measurement**: Added bounded selector-free scope/diff evidence to successful non-navigation mutations. Runtime output contains only indices, flags, counts, and snapshot IDs; richer region and byte-size measurements remain test-only.
- **Accessible page targeting**: Vendored `dom-accessibility-api` 0.7.1 and use its accessible-name algorithm in page-action snapshots while preserving the existing role, masking, and fingerprint safeguards.
- **Restart-safe Act recovery**: State-changing page and owned-tab actions now persist bounded session checkpoints before dispatch. An interrupted checkpoint offers explicit **Resume Act** after a worker restart, forces a fresh inspection, and never replays actions automatically.
- **Bounded recovery and evaluation**: Bridge and navigation polling use capped backoff with jitter. The credential-free corpus now covers hidden, alt-text, and ARIA prompt-injection variants, manual-intervention boundaries, fault injection, policy-safe completion, risk ratio, and pass-k consistency metrics.

- **Web Search Grounding**: A sidebar toggle (Web) lets users optionally ground LLM answers with Brave Search. When enabled, the model may call the reserved `web_search` function tool when current, verifiable, or time-sensitive information would materially improve the answer - the toggle is a permission, not a mandate, so the model can answer directly without searching. Queries Brave's LLM Context API and returns source-cited results that the UI renders as a first-party Sources section. Requires a Brave Search API key; pricing and quotas are subject to Brave's current plans. Grounding is disabled by default.
- **Current-page actions**: A separate default-off Act toggle adapts Page-Agent's semantic DOM snapshot and indexed-control ideas for the current tab. When Act is enabled, the first tool turn is forced through `page_get_state` so the agent inspects the current page before responding; it can then use guarded `page_click`, `page_input`, `page_select`, and `page_scroll` tools. State-changing actions use accessible approval cards by default; an optional trusted mode skips only allowed low/medium-risk confirmations. No arbitrary JavaScript, selectors, passwords, payment/security fields, navigation, or cross-tab automation is exposed.
- **Page actions take action**: Act-enabled runs now direct the model to perform page-achievable requests on the current tab (inspect, act, re-inspect, then summarize what it did) instead of describing steps. Requests outside page scope - like cloning a repo to a local machine (terminal/OS), needing a different page, JavaScript, or cross-tab work - get an honest one-sentence limitation plus the closest achievable offer, never a fake action. Empty pages prompt the model to ask the user to open the target page.

### Security and Reliability

- Added a development-only, opt-in diagnostics build. `npm run build:dev` creates `dist-dev/` with structured run, provider, runtime-message, content-script, and Act traces; `npm run build:prod` replaces the tracer with no-op variants.
- Removed the retired starter credential and release-time demo-key injection path; source and release builds now require user-provided connection credentials.
- Added shared HTTP(S)-only validation for profiles and custom tools, validated backup restore data, and removed sensitive custom-tool endpoint/error logging.
- Updated transitive development dependencies to versions with no current high-severity audit findings.

### Bug Fixes

- Fixed the sidebar Act toggle losing its active shading as soon as the one-run permission was consumed; it now stays visibly active and unavailable until the Act run reaches a terminal state.
- Fixed long-running Act runs surfacing Chrome's asynchronous message-channel closure. `executeRun` now acknowledges acceptance immediately, keeps the owner token until terminal cleanup, and relies on ordered run events plus the session journal for completion; transient disconnects are shown with a recovery message.
- Fixed Options profile saves losing an existing masked API key after model or endpoint edits, and fixed new profiles falling back to the Default profile's credential. Saves now preserve the stored profile credential and new profiles clone from the profile that was active before creation.
- Fixed chat configuration resolution rejecting an incomplete selected profile even when a valid Default profile existed; chat now matches background fallback behavior. Open Chat now opens the canonical side panel directly from the Options page.
- Fixed page-action runs aborting with "Maximum tool call retries exceeded (3)" after only three tool turns: the cap now counts only consecutive failing tool calls (a successful tool result resets it), so multi-step flows such as inspect → act → re-inspect → act can complete up to the page-action budget. Mutation results now also carry a refreshed-snapshot notice so the model re-reads the latest snapshotId and index numbers instead of reusing stale ones.
- Fixed current-page actions failing on dynamic SPA pages when unrelated class or DOM mutations invalidated an otherwise unchanged target; actions now validate the indexed control's connection and semantic fingerprint instead of a page-wide mutation counter.
- Fixed reasoning-only completions that could consume the response budget without producing a final answer; provider completion metadata, reserved output capacity, and a bounded text-only recovery now prevent misleading token-budget warnings
- Fixed "A response is already in progress" error that prevented follow-up messages after initial response completion (run state was not cleared on success)
- Fixed sidebar quick-action buttons becoming permanently disabled after initial selected-text action

### Improvements

- **AI visual language**: Added restrained indigo/cyan/violet energy gradients, soft ambient washes, and intentional active-run signals across the notch, chat composer, response surfaces, loading states, and Options header while preserving the existing typography, geometry, and hard-shadow identity. Reduced-motion users keep static surfaces.
- **Selected text handling**: Selected text now displays as a visible, dismissible chip in the chat input area instead of hidden state
  - Chip shows a 2-line preview of selected text and can be removed independently of clearing the chat
  - Sidebar actions (Explain, Proofread, Analyze, custom prompts) now work as conversation follow-ups when no text is selected
  - Buttons enable when there's a selection OR existing conversation history
- **Copy button feedback**: Response copy buttons (raw/formatted) now flash green "Copied!" or red "Copy failed" on interaction with 1.5s auto-revert
- **Copy button labels**: Updated from "Copy"/"Formatted" to clearer "Copy As Raw text" / "Copy As Formatted Text" with white-space handling
- Removed first-run analytics consent banner (consent toggle still available in Options)
- Refactored `chat.js` to move page action cards, preset analysis, and site suggestion rendering into `src/chat/ChatPageActions.js`
- Added page-context helpers for token budgeting, read strategy selection, permission guards, and runtime error normalization
- Updated docs to match the current module layout and page-aware quick-action flow
- Expanded content extraction metadata for platform-aware quick actions and YouTube moment prompts

### New

- `src/utils/braveSearch.js` - bounded Brave LLM Context API client and normalized source contract
- `src/chat/ChatGrounding.js` - toggle state, Brave key status bridge, and Sources formatting helpers
- `src/chat/ChatPageAutomation.js` - Act toggle state and sanitized page-action approval cards
- `src/utils/pageDom.js` / `src/utils/pageActionPolicy.js` - bounded page snapshots, masking, risk policy, and trusted-mode limits

## [6.0.0] - 2026-04-25

### Major Changes

- **Modular refactor**: Extracted 7 modules from chat.js and related helpers for page-aware analysis
  - `ChatUI.js` - UI rendering and DOM manipulation
  - `ChatAPI.js` - API orchestration and configuration
  - `ChatSkills.js` - Skill detection and command parsing
  - `ChatVoice.js` - Voice input and speech recognition
  - `ChatMedia.js` - Media data processing and analysis
  - `ChatStream.js` - Streaming state management
  - `ChatPageActions.js` - Preset analysis and page action cards

- **Build system**: Added comprehensive build infrastructure
  - Production and development builds
  - Manifest validation
  - Build metadata generation

- **Test framework**: Created automated test suite
  - Unit tests for module structure
  - Integration tests for file dependencies
  - Coverage reporting

- **CI/CD pipeline**: Enhanced GitHub Actions workflow
  - Validate job (lint, format, tests)
  - Build job (production build with artifact upload)
  - Required validation job (lint, formatting, structural tests, behavior tests, and smoke checks)
  - Dependency audit and production build artifact jobs

- **Code quality tools**: Added ESLint and Prettier configuration

### New Features

- StreamStateManager for centralized streaming state
- Enhanced media analysis prompt generation
- Improved error handling in chat modules

### Bug Fixes

- Fixed duplicate variable declarations in chat.js
- Fixed invalid object literal method calls in console.log
- Fixed unreachable code in error handler
- Fixed missing closing brace in DOMContentLoaded handler

### Documentation

- Created ARCHITECTURE.md
- Created DEVELOPMENT.md
- Created CHANGELOG.md
- Created CONTRIBUTING.md
- Updated README.md with new build/test documentation
- Updated README.md, ARCHITECTURE.md, and DEVELOPMENT.md for action cards, context budgeting, and restricted-page handling

## [5.0.0] - 2026-03-22

### Major Changes

- **Agent Skills system**: OpenClaw-compatible skill system
  - SKILL.md frontmatter specification
  - Slash command support (`/skill`, `/skills`)
  - Natural language intent detection
  - Built-in skills: humanizer, weather-guide

- **Orchestrator**: RunOrchestrator for streaming API calls
  - Event-based streaming response handling
  - Tool call management
  - Conversation history tracking

- **Voice input**: Web Speech API integration
  - Microphone permission management
  - Toggle button with state feedback

### New Features

- Custom instruction presets with pinning
- Media analysis (images, videos, audio)
- Quick action sidebar
- Dark/light theme toggle
- Profile management for multiple API endpoints

### Improvements

- Enhanced error handling and user feedback
- Loading states and toast notifications
- Better accessibility support

## [4.0.0] - 2025-12-15

### Major Changes

- **Manifest V3 migration**: Upgraded from MV2 to MV3
  - Service worker replacement for background page
  - Side panel API integration
  - Updated permission model

### New Features

- Side panel chat interface
- Context menu integration for text, images, video, audio
- Multi-modal support
- Privacy-first analytics (Umami)

## [3.0.0] - 2025-09-01

### Major Changes

- **Options page redesign**: Complete UI overhaul
  - Connection configuration
  - Custom instruction management
  - Profile management
  - Analytics controls

### New Features

- Custom instruction support
- Multiple API profile support
- System prompt customization
- Export/import configuration

## [2.0.0] - 2025-06-01

### Major Changes

- **OpenAI API compatibility**: Support for any OpenAI-compatible endpoint
- **Streaming responses**: Real-time response display

### New Features

- Mistral AI support
- Model selection
- Temperature and max tokens configuration

## [1.0.0] - 2025-03-01

### Initial Release

- Basic text processing via context menu
- Simple API integration
- Chrome extension foundation

---

_Prompt Paul Changelog_
