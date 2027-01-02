# Prompt Paul

Prompt Paul is a Chrome extension for AI help on selected text, page context, media, documents, public URLs, and the current page from a side panel, context menu, or optional browser-page notch.

## What It Does

- Process selected text, images, video, and audio from the browser when the configured provider and model support them
- Load page content into a side panel chat
- Attach `.txt` / `.md` / `.markdown` / `.csv` / `.json` documents as bounded text context (converted locally, never uploaded as raw files)
- Structured extraction for Reddit threads, GitHub repository/issue pages, and RSS/Atom feed URLs, plus YouTube transcripts
- Read bounded text from public HTTP(S) URLs in chat, and let vision-capable models request a bounded screenshot of the visible page when layout or visuals matter
- Composer-led chat: a visible context tray shows every attached context (selection, media, page, documents) with one-click detach, **Pin context** keeps up to three sources across later tasks in the same panel session (memory only), contextual quick actions sit above the input, and a citation list under the sent message shows what fit, was trimmed, or was omitted
- Inline recovery on every response: Stop, Retry, Edit, Continue, and Save as skill; Retry and Edit reuse the originating request and context
- Save custom instructions and quick actions, surfaced as compact pinned prompts in the Top Notch
- Support OpenClaw-compatible Agent Skills, and save any finished chat or Act workflow as a reusable skill with an optional verified Act fast path
- Use page-aware action cards for sites like YouTube, GitHub, Gmail, and docs
- Opt into guarded natural-language actions on the current page (inspect, click, fill, select, scroll, follow safe links); ordinary low/medium-risk actions run autonomously by default, and **Approve similar actions this run** also covers repeats of the approved high-risk control, with an optional Strict confirm-everything mode. A blue edge glow marks the controlled page, and running tasks offer **Change task** beside Stop.
- Run a background **errand** in a separate non-focused tab while you keep working, with the result reported back in the progress card
- Receive bounded action receipts and safe recovery when a page action is not verified
- Track Act runs with a toolbar status badge and local Chrome notifications for waits, parked or failed tasks, and finished errands or unattended runs; clicking a notification focuses the task tab and opens the side panel when supported
- Save small, bounded, user-editable **saved memory** facts and let chats use them as reference material
- Ask about pages you were just working on through a local **recent work** index (sanitized titles/URLs only, 24-hour expiry, sensitive and incognito pages excluded)
- Use a **hands-free voice loop** with built-in Chrome voices: speak an instruction, hear the answer read aloud, and listen again; the mic button also handles one-shot dictation
- Save a verified Act workflow as a skill fast path: preview its steps once, replay them with no model calls, or fall back to Paul when the page drifted
- Trim loaded content to stay within context limits
- Store settings locally with optional passphrase-encrypted **Sync Across Browsers** for supported data including API keys (AES-256-GCM, no OAuth or Prompt Paul server; device-bound state stays local), opt-in usage analytics, and a separate opt-in anonymous ACT outcome summary toggle (coarse labels and a rotating pseudonymous instance ID, never content, URLs, or prompt text)
- Open the chat from the toolbar icon, context menus, the Options page, or website deep links
- Use an optional browser-viewport edge notch for quick page, selection, chat, Act, dictation, and settings actions

## Install

### From source

```bash
git clone https://github.com/juanmackie/Chromeext_PromptPaul.git
cd Chromeext_PromptPaul
npm ci
npm run build:dev
```

1. Open Chrome and go to `chrome://extensions/`
2. Turn on Developer mode
3. Click Load unpacked
4. Select the generated `dist-dev/` directory

## Configure

1. Open the extension Options page
2. Follow the **Get Started** banner. API profiles use an OpenRouter-compatible endpoint, API key, and model. Source checkouts seed the `openrouter/free` model but require your own API key. See [OpenRouter's API keys](https://openrouter.ai/keys) and [free models](https://openrouter.ai/collections/free-models) to get started; free-model quality may vary. You can instead choose **Codex subscription (ChatGPT)** and use **Sign in with ChatGPT**, or choose **Hermes Agent gateway** and enter its gateway URL and optional key. For a remote gateway, confirm **I trust this remote Hermes network** before saving; see [Hermes Agent integration](docs/HERMES_INTEGRATION.md) and [troubleshooting](docs/HERMES_TROUBLESHOOTING.md). A successful Codex sign-in creates/selects a **Codex** profile, loads available models, and exposes the model-specific thinking level. Codex credentials stay background-owned and are not included in backups or encrypted sync. Options shows **Configured** until a real bounded connection check succeeds, then **Connected**. Replace the starter settings with your own connection details, then click **Open Chat** to start in the side panel.
3. Configure Web Search Grounding (optional):
   - Open **Web Search Grounding** in Options and choose a provider. **Exa** is the default and works without an API key (keyless free tier, rate limited); when Exa returns nothing, the query falls back to Parallel Search. An optional [Exa API key](https://dashboard.exa.ai/api-keys) lifts those keyless limits. For broader results, select **Brave Search API** and add a key from the [Brave Search API page](https://brave.com/search/api/) (pricing and quotas depend on Brave's current plan).
   - Enable the **Web** toggle in the side panel to allow grounding. When on, the model may search the web when current, verifiable, or time-sensitive information would improve the answer - search is a permission, not a mandate, so the model can still answer directly.
   - Web grounding is available for API-key and Codex connections. The selected endpoint/model must support function calling; otherwise grounding will be disabled for that request.
4. Optionally set a system prompt and create custom instructions
5. Choose **Light**, **Dark**, or **System** in Appearance. System follows your browser or operating system preference.
6. Optional: turn on **Strict mode** in Options — Act & Safety to ask before every page action. By default Act runs autonomously for permitted low/medium-risk actions; high-risk actions and every mutation on sensitive origins ask, and choosing **Approve similar actions this run** on a high-risk control allows repeats of that same control on the same non-sensitive site for the rest of the run. Hard blocks stay unchanged. Review, block and remove sites under **Act site policies** in Options; site changes save immediately and generally apply to new runs.
7. Optional: enable **Top Notch** in Options. The notch is off by default, appears only inside supported browser pages, can dock to any viewport edge, and is not an OS-wide overlay.
8. Optional: under **Data & Privacy**, configure voice input and **Test Microphone Access**, review or clear **Saved Memory** and **Recent Work Context**, set up encrypted **Sync Across Browsers** with a passphrase, opt into usage analytics, or opt in independently to **Share anonymous ACT run outcomes (beta)**. Voice input and hands-free voice use browser speech recognition and Chrome's built-in Web Speech synthesis (`speechSynthesis`, with `chrome.tts` fallback); Prompt Paul does not store recordings. On Linux, Chrome exposes only OS speech-dispatcher/espeak-type voices unless a better system voice is installed, not Google's cloud voices. Microphone permission is checked before listening; when Chrome reports it is still undecided, Prompt Paul opens a dedicated `request-mic.html` tab to request it because side panels cannot show microphone prompts.
9. Save section settings explicitly with their Save buttons. The Options page groups its cards into **Connection**, **Act & Safety**, **Prompts & Skills**, and **Data & Privacy** tabs, with URL hash deep links such as `#connection`. Act site-policy add/block/remove controls save their own changes immediately. Stored API keys stay masked; unsaved section changes trigger a close warning.

> **Privacy note:** When Web Search is enabled, a model-generated query may derive from your prompt, conversation, selected text, page content, or media context and is sent to the selected search provider: Exa (falling back to Parallel when Exa returns nothing) or Brave Search if you select Brave. The full conversation is not sent unless represented in that query. Any Exa or Brave key is stored locally, never included in LLM payloads, analytics, logs, or backups; when encrypted sync is enabled it also travels only inside the passphrase-encrypted sync payload.

## Use

### Browser-page Top Notch

- Open Options and enable **Top Notch**, then save the section.
- On supported web pages, open the Prompt Paul notch for **Open chat**, **Summarize**, **Explain**, **Dictate**, **Act**, **All actions**, or **Settings**. It rests as a slim pill that reveals details on hover and pins open on click, and it can dock to the top, right, bottom, or left edge of the viewport.
- Saved pinned prompts appear in a compact section, in the order you pinned them. Choose one to run it against the current selection, the current page on a new chat, or the active conversation; up to four are shown so the notch stays focused.
- **Dictate** listens for one instruction and sends it when speech ends, automatically attaching the bounded current page as context (rather than the current selection or prior conversation). **Act** reveals a small task field; submitting it enables bounded page actions persistently (the same `pageActionsEnabled` permission as the side-panel Act toggle, off until disabled) for that task.
- While an Act run is active, the page it controls keeps a blue edge glow that fades inward from the screen edges. The notch follows the saved Light/Dark/System theme preference, including live system-theme changes. Drag its rail along its edge to move it out of the way; its placement and offset are remembered. It uses an isolated Shadow DOM, blends into the chosen edge of the browser page, and does not change page layout.
- Page, selection, pinned-prompt, dictation, and Act task content is sent only after you choose the matching action. Content-script requests are bound to their sender tab and use the existing side-panel chat flow.

### Side panel Page Actions toggle

- Click **Act** to opt the next run into bounded page and owned-tab semantic actions. Act permission (`pageActionsEnabled`) persists in extension local storage across browser restarts until you turn it off; it is off by default and does not reset after a single run.
- Click the **errand** button in the side-panel action bar to arm the next typed task as a background errand. It opens a dedicated non-focused tab, runs Act there without navigating or focusing your current tab, leaves the tab open for review, and reports the outcome on the progress card as an errand result.
- While an Act run is live, the progress card shows **Stop** and **Change task**. **Change task** pauses and retires the running turn (pending approvals are invalidated and late responses ignored) and opens the composer prefilled with the original instruction. Editing makes no provider call and **Cancel** leaves the task stopped; explicit **Send** starts one successor run with the same permitted page, origin, scope, and remaining budgets, a fresh inspection, and any possibly-landed earlier action carried forward as uncertain (never replayed blindly). Only typed corrections are accepted.
- Act runs autonomously by default for allowed low/medium-risk actions, including ordinary navigation controls and public links. **Strict mode** in Options asks before every page action. High-risk actions (send, delete, purchase, publish, account/security changes) and every mutation on sensitive origins (mail, banking, accounts) always confirm; prohibited controls, site blocks, and private/internal destinations always apply.
- Prompt Paul inspects before its first non-Hermes model request. The bounded viewport outline includes nearby text, stable control IDs and safe field values, and bounded labelled sections from supported frames; actions route back to the owning frame. It supports keyboard, click/double-click, hover, text replacement/append, scalar fields, native/ARIA selection, nested scrolling, open shadow roots, and optional WebMCP page tools. Closed shadow roots and trusted-input-only controls are not supported in DOM mode yet.
- Page text is untrusted reference data. Passwords, OTPs, credentials, payment fields, security/account controls, destructive actions, unsafe links, JavaScript, and unsupported visual interactions are blocked or confirmation-gated. Optional WebMCP tools exposed by a page are listed first and every tool call requires explicit approval. Act can search bounded page text for exact filters, labels, and prices without scrolling. Valid HTTP(S) links can run through `page_click`, including `_blank` links (followed safely in the current target tab); `page_open_link` remains supported internally. Safe navigation across sites does not create a second permission prompt.
- Act uses a bounded owned-tab lease, readiness checks and separate observation/navigation/mutation budgets (256/96/64). Background tabs do not retarget the task; failed tabs can be re-probed after reload. The model may maintain a checklist (12 steps, 200 characters each, 5 revisions) through `page_update_plan`; completion needs new observed evidence. Notes do not advance steps, and planning never grants consent. Unfinished tasks keep a bounded, metadata-only mission record for up to seven days across panel and browser restarts; the mission inbox lists saved tasks with Resume and Discard, explicit Resume starts a fresh inspection and never automatically replays an uncertain mutation, and if the saved page is gone or its origin changed, Resume asks for an explicit destination. A second panel cannot resume the same mission concurrently.
- In strict mode, ordinary mutations require approval; **Approve similar actions this run** covers permitted low/medium-risk actions only. In autonomous mode (the default), allowed low/medium-risk actions proceed without a card while receipts, budgets, and verification still apply. Options can block a site before inspection, including redirected destinations. Policies and the strict-mode setting are included in backups; the Act permission itself is not.
- Enabling Act warns when the selected API model advertises no tools or its support is unknown. Change the model in Options if needed. This check makes no generation request and does not measure model quality.
- If the active page changes after a snapshot, Prompt Paul discards the stale snapshot, inspects the current page, and continues the request. It never acts on stale targets.
- Mutations report `not_delivered`, `delivered_unverified`, or `delivered_verified`; an unverified mutation is not repeated until the page is inspected again. Successful non-navigation mutations may include bounded selector-free scope/diff evidence. When all planner sub-goals resolve, Act performs one final fresh inspection before its summary.
- The final progress card separates response completion from task outcome (`done`, `blocked`, `failed`) and shows bounded runtime reasons such as declined, sign-in required, CAPTCHA, needs confirmation, loop, budget or blocked site. Answer claims are not completion evidence.
- For safe user-only work, Prompt Paul may show a **Manual step needed** card. Complete the step in the visible tab, then choose **Resume**. Resume clears the old snapshot and inspects the page again. Do not enter passwords, OTPs, recovery codes, or payment data in chat.

### Saved workflow skills and verified fast path

- From a finished chat or Act response, choose **Save as skill** in the recovery row. The inline dialog edits the skill name, description, and instruction prefilled from your request and the run's tool names; **Save** stores it for later, while **Save & run** stores it and starts it immediately. The permission preview lists the tools the workflow used and states that saving grants no approvals and carries no page content, selected text, documents, URLs, credentials, or session permission. Only instruction text and tool names are captured; saved skills remain editable in Options and follow the same normalized-name uniqueness rule as custom skills.
- After a done Act run, enable **Include verified fast path** when saving the skill to store a bounded procedure (origin, semantic steps, risk, and value slots; at most 16 steps and 12,000 serialized characters). Typed values, page text, selectors, coordinates, frame IDs, and snapshot IDs are not stored.
- Invoking a skill with a procedure shows one preview card with the steps and asks for slot values. **Run fast path** replays the verified steps with no model calls through normal Act policy, confirmation, and receipt checks; **Run with Paul** runs the normal skill.
- If the page drifts, a target is ambiguous, a policy blocks, a delivery is uncertain, or you stop/deny, the replay bails out at that step and hands the remaining steps to Paul in the same run. It does not retry a possibly-landed mutation blindly. Slot values are run input only and are not written to the skill, journal, or checkpoint.

### Side panel Web Search toggle

- Click the **Web** button in the sidebar to toggle web grounding on/off. Web is off by default and is a permission, not a mandate; the model may still answer directly.
- With Web on, the selected search provider handles the query: **Exa** by default with no API key (falling back to Parallel Search when Exa returns nothing; an optional Exa key lifts free-tier rate limits), or **Brave Search API** with a key if selected in Options. Each run allows one search attempt.
- When the model searches, sources appear as a first-party **Sources** section at the bottom of the answer. API-key and Codex endpoints must support function calling; Web grounding is not registered for Hermes runs.

### Voice input and hands-free loop

- Use the microphone button to dictate into the composer with browser Web Speech recognition when supported and microphone access is allowed. If Chrome reports microphone permission is still undecided (`prompt`), Prompt Paul opens a dedicated permission tab (`request-mic.html`) where you choose **Allow microphone**, because side panels cannot show that prompt. If permission is denied, voice input turns off; update Chrome's microphone permission and re-enable voice input and test microphone access under Options -> Data & Privacy.
- Toggle **Hands-free** in the side-panel action bar to run a listen → send → speak → listen loop: speak an instruction, have it sent through the normal chat path, hear the reply read aloud with the best available built-in voices (Google/network voices preferred via Web Speech synthesis, with `chrome.tts` fallback), then listen again. Replies are stripped of code blocks, Markdown, and URLs before speech.
- The hands-free toggle persists across restarts (`handsFreeVoiceEnabled`) and is included in encrypted sync when enabled; microphone permission state is stored locally, and Prompt Paul does not store recordings. Voice input and hands-free are optional and depend on browser support and microphone permission.

### URL reading and page screenshots

- Chat runs can automatically read up to two public HTTP(S) URLs written in a message before the first provider turn, and can call the read-only `read_url` tool for links in supplied content. Reads are public HTTP(S) only, bounded to five per run and 8 KB per page, reuse the browser session, and stay in the run transcript (never journaled). Act and Hermes runs do not use this tool; Hermes uses gateway-owned retrieval.
- With a vision-capable selected model, chat and Act runs can request a bounded screenshot of the visible page through `look_at_page` when the answer depends on layout, styling, or something only the rendered page shows. Each run allows at most two screenshots, re-encoded to a 140 KB base64 cap (1280 px wide then smaller); Act captures its active target tab and refuses sensitive account, banking, or payment origins and blocked/private destinations. Hermes never receives the screenshot tool.

### Saved memory and recent work

- **Saved memory** lives under Options -> Data & Privacy (up to 40 entries of 280 characters each) and can be turned off. Ask Paul to remember a fact or preference and the `remember` tool saves it only on explicit request—never automatically from chats or pages. Secrets, credentials, codes, sensitive numbers, URLs, and pasted dumps are refused, duplicates update the existing entry, and the cap refuses new writes instead of evicting. Relevant entries are sent with a chat request as bounded `Saved memory` reference material when saved memory is enabled; entries are editable, deletable, clearable, and included in full backups and, when encrypted sync is enabled, in the encrypted sync payload.
- **Recent Work Context** is on by default and records a bounded local list of up to 50 pages visited in normal browser windows for 24 hours: page title, sanitized address without query string or fragment, host, and visit time only—never page text. Sensitive account, private/local, incognito, browser-internal, and store pages are excluded. Chat runs can call the read-only `recent_work` tool when you refer to pages you opened earlier (up to three queries per run, eight results each); Act and Hermes runs are not offered it. Nothing is sent until you send a chat message and the model queries it. Pause tracking or clear the list under Options -> Data & Privacy; the list is excluded from backups and encrypted sync.

### Context menu

- Right-click selected text to process it with Prompt Paul
- Right-click images, video, or audio for media-aware analysis
- Choose a saved instruction or use a one-off prompt

### Side panel

- Load the current page into chat
- Ask questions about the page content
- **Quick actions and selected text:**
  - Select text on the page and use Explain, Proofread, Analyze, or custom prompts
  - Selected text displays as a visible chip in the input area
  - Remove the chip to run sidebar actions as conversation follow-ups instead
  - Sidebar action buttons enable when you have selected text or an active conversation
- **Context tray and pins:** selected text, page content, media, and documents appear as removable chips; **Pin context** keeps up to three sources across later tasks in the same panel session (memory only, cleared on reload). A citation list under each sent message reports each source's identity, included/original estimated tokens, truncation, and omission.
- **Optional action-bar toggles:** Act, Hands-free, and Errand sit in the side-panel action bar; Web toggles grounding. See the sections above for their behavior.
- Invoke skills with `/skills`, `/skill <name>`, or `/<skill-name>`

## Skills

Built-in skills:

- `humanizer`
- `weather-guide`

Custom skills can be added in Options or saved from a finished chat/Act response with **Save as skill**. See [docs/SKILL_EXAMPLES.md](docs/SKILL_EXAMPLES.md) for usage examples and the built-in skill format.

## Development

### Scripts

```bash
npm run build
npm run build:dev
npm run build:prod
npm run test
npm run test:behavior
npm run test:browser
npm run smoke
npm run validate
npm run audit
```

`npm run build:dev` creates the local-only `dist-dev/` diagnostics build. See
[docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md) for the enable, disable, and trace
collection workflow. Production builds are written to `dist/`. `npm run test` runs
manifest and build checks; `npm run test:behavior` runs the Vitest suite.
`npm run validate` runs lint, formatting, manifest/build and behavior tests, smoke checks, and
license verification; `npm run ci` adds the dependency audit and production browser
tests. See `package.json` for the full script list.

### Docs

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)
- [docs/PRODUCTION_READINESS.md](docs/PRODUCTION_READINESS.md)
- [docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md)
- [docs/SKILL_EXAMPLES.md](docs/SKILL_EXAMPLES.md)
- [docs/STORE_LISTING.md](docs/STORE_LISTING.md)

## API Compatibility

Prompt Paul works with OpenAI-compatible endpoints, including Mistral, OpenAI, compatible local or proxy-backed providers, and the official Anthropic API format when the configured endpoint is on Anthropic's API domain. It also supports a **Codex subscription (ChatGPT)** profile with device-code sign-in and an optional **Hermes Agent gateway** profile. Hermes owns its server tools and retrieval; Prompt Paul's custom HTTP tools, Web grounding, URL reading, recent-work context, and page-screenshot tools are not registered for Hermes runs.

## Privacy

- API keys, optional search keys (Exa or Brave), and settings stay in Chrome storage; when encrypted sync is enabled, supported data including those keys also travels as ciphertext in your browser's sync storage (see the next bullet). Codex subscription credentials stay background-owned. Provider keys, search keys, Codex credentials, recent-work entries, and the Act permission are excluded from backups; full backups can include supported settings, profiles, skills, tools, instructions, and saved memory.
- Optional **Sync Across Browsers** (off by default) mirrors supported data, including API keys, through your browser's own sync storage only after you enable it with a passphrase. Values are encrypted on-device with AES-256-GCM (PBKDF2-SHA256, 600k iterations) before they reach `chrome.storage.sync`; the passphrase is never stored or recoverable, so forgetting it requires resetting sync and re-entering keys, and sync reaches only browsers signed into the same browser vendor account (no OAuth, no Prompt Paul server). Device-bound state (browser permissions, notch position, analytics device id and consent choices, recent-work history, Codex tokens, Hermes session pointers) stays local.
- When **Act** is enabled, bounded DOM/page metadata is sent to the configured LLM endpoint for that run. Non-sensitive field values are limited to 160 characters per field and 8K total; sensitive values stay masked or omitted. Values remain in live model context, not journals or checkpoints. Page text is untrusted data. Act runs may use up to twelve tabs it owns, not arbitrary existing tabs; **Errand** uses a dedicated non-focused tab.
- Act task status stays local: the toolbar badge and Chrome notifications show only a bounded status and safe site hostname, never page content, typed values, prompts, responses, or credentials.
- Saved memory is a local, bounded store (40 entries, 280 characters each) under Options -> Data & Privacy and can be turned off. It requires an explicit user request before the assistant saves a fact, refuses secrets, credentials, codes, sensitive numbers, URLs, and pasted dumps, updates duplicates instead of adding them, and refuses new writes at the cap instead of evicting. Entries are editable, deletable, clearable, included in full backups, and sent only as bounded reference material with a chat request when enabled.
- Recent work context is on by default and records only page title, sanitized address (query and fragment removed), host, and visit time in local storage for 24 hours (up to 50 pages in normal browser windows). Page text is never stored; sensitive account, private/local, incognito, browser-internal, and store pages are excluded. Only chat runs can query it (up to three queries per run, eight results each); Act and Hermes runs are not offered the tool. Nothing is sent until you send a chat message and the model queries it. Pause tracking or clear the list under Options -> Data & Privacy; the list is excluded from backups and encrypted sync.
- Hands-free voice uses the browser's Web Speech recognition and Chrome's built-in Web Speech synthesis (`speechSynthesis`, with `chrome.tts` fallback); Prompt Paul does not store recordings and adds no third-party speech service. On Linux, Chrome only exposes OS speech-dispatcher/espeak-type voices unless a better system voice is installed, so Google's cloud voices are unavailable there. Microphone permission is checked before listening; when Chrome reports it is still undecided, Prompt Paul opens a dedicated `request-mic.html` tab to request it; voice input can be disabled in Options -> Data & Privacy.
- Chat requests can include bounded text read from public HTTP(S) URLs (two automatic URLs per message, five reads per run, 8 KB per page) and up to two model-requested screenshots of the visible page per run. Act screenshots are refused on sensitive origins and blocked/private destinations; Hermes runs are not offered URL reading or the screenshot tool.
- Context pins live only in panel session memory (at most three sources, 60,000 characters per source), never in storage, run records, journals, or backups; a reload starts clean.
- Action receipts expose only bounded status and postcondition evidence. The evaluation harness stores counts and sizes, not credentials, raw page history, or screenshots.
- Usage analytics are opt-in and disabled by default. When enabled, they send only coarse event labels such as instruction name, model name, provider, tool names, and feature labels (notch, Hermes, sync), plus a rotating pseudonymous instance ID regenerated every 30 days. Enabling encrypted sync records only the coarse `sync` feature label, never the passphrase, keys, sync data, or item counts. Consent choices stay per browser profile and are never synced; turning analytics off clears the stored pseudonymous ID. They never include page content, URLs, titles, saved memory, recent-work metadata, API keys, credentials, prompt text, or model responses.
- Anonymous ACT outcome telemetry is a separate, independent off-by-default toggle (**Share anonymous ACT run outcomes (beta)**). When enabled, each finished ACT run sends one bounded event with outcome (done/blocked/failed), reason code, coarse step and duration buckets, action budget counters, model name, and the rotating pseudonymous ID; it never sends page URLs, titles, instructions, inputs, prompts, responses, or reasoning.
- Browser-internal pages and the Chrome Web Store are blocked before extraction or page actions; private/internal destinations are blocked from public pages.
- Page content is only sent when you explicitly invoke processing; page actions are separately opt-in through **Act**
- Development diagnostics exist only in the local `dist-dev/` build, are disabled by default, expire after one hour, stay in session storage, and are never sent to analytics or external services

## Permissions

- The extension uses broad host permissions (`*://*/*`, `file:///*`) for page extraction, context menus, page actions, and URL reading, plus `https://cloud.umami.is/*` only for opt-in extension analytics.
- Content extraction, page-action inspection, and context-menu workflows rely on this all-pages scope.
- Restricted browser pages (for example `chrome://`, extension pages, and the Chrome Web Store) are detected and reported with user-friendly errors before extraction; private/internal destinations are blocked from public pages.
- The `notifications` permission is used only for local Act task status notifications; notification text and the toolbar badge show a bounded status and safe site hostname, never page content, typed values, prompts, or credentials.
- The `tts` permission is used only as the optional hands-free voice loop's built-in text-to-speech fallback. Microphone access uses Chrome's permission prompt or the dedicated `request-mic.html` permission tab; Prompt Paul does not store recordings.

## Contributing

Contributions are welcome. Please feel free to submit issues and pull requests.

## License

This project is licensed under the MIT License.

## Support

- **Feedback**: [Email feedback](mailto:juan.mackie@gmail.com)
- **Website**: [promptpaul.juanmackie.com](https://www.promptpaul.juanmackie.com/)
- **Coffee**: [Buy me a coffee](https://ko-fi.com/N4N3184MUV)

---

Made with care by Juan Mackie
