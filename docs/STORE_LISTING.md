# Chrome Web Store Listing - Prompt Paul

Source of truth for the public Chrome Web Store listing. Update this file whenever the store listing changes. The "What's new" entry is written by hand in user language and kept aligned with the latest release section in `CHANGELOG.md`; `release:prepare` does not overwrite it.

## Product name

Prompt Paul - AI Insights at the click of a mouse

## Summary (max 132 characters)

Context-aware AI in the browser. Short feedback loops for selected text, without ceremony.

## What's new (version 6.4.0)

- Act now works alongside you: allowed low and medium-risk page actions run without an approval card by default, while high-risk actions and sensitive account/payment pages still confirm (Approve similar actions this run covers repeats of the approved high-risk control on the same non-sensitive site). Turn on **Strict mode** in Options to ask before every page action. Click **Errand** to run the next typed task in a background tab without taking over the tab you are working in.
- Saved memory lets you ask Paul to remember a small fact or preference, then edit or delete it under Options -> Data & Privacy. Recent work context remembers the pages you were just using (titles and clean addresses only, never page text) so Paul can answer questions like "the page I opened earlier". A hands-free voice loop speaks replies with Chrome's built-in voices and listens again.
- The optional hands-free voice loop uses Web Speech synthesis with Chrome's built-in text-to-speech (`tts`) fallback; no external speech service is added.
- Cleaner right-click menus: the decorative emoji are gone, so Prompt Paul's actions match Chrome's native menu style.
- Markdown answers stay readable while they stream. Code blocks keep their highlighting, and the instruction box no longer locks up during rendering.
- Fewer false "response already in progress" warnings. After a browser restart or a recovered Act run, your next message sends normally without reloading the side panel.
- Retry and Edit now reuse the response they belong to, so the original selection, attachment, and context stay correct.
- Act is steadier on modern web apps: menus, tabs, and toggles are recognized more reliably, repeated actions are avoided, and an interrupted task resumes only when you choose Resume.
- Options feedback is visible again, each section guards its own unsaved changes, and **Connected** now means a real connection check passed.
- The Top Notch can dock to any screen edge and rests as a slim pill until you hover or click it.
- Removed the unfinished precise-input experiment. Prompt Paul does not request the debugger permission.

## Description

**Prompt Paul - Context-aware AI in the browser**

Short feedback loops for selected text, without ceremony.

Prompt Paul keeps AI assistance close to the page you are already working on. Select text, load page context, right-click media, or open the side panel and start a focused conversation.

Bring your own model endpoint, including OpenAI-compatible cloud providers, routing services, or local setups. API profiles use an endpoint, API key, and model; Codex uses ChatGPT sign-in; Hermes uses a gateway URL and optional key.

### What it does

**Selected text actions**
Analyze, explain, proofread, summarize, or run a custom instruction against selected text from the context menu or side panel.

**Page-aware chat**
Load the current page into the side panel, ask follow-up questions, and keep the page context attached to the conversation.

**Encrypted sync across browsers**
Optionally move profiles, API keys, instructions, skills, tools, saved memory, pinned prompts, and preferences to other browsers signed into the same browser vendor account. Sync is off by default, requires a passphrase, and encrypts values on your device with AES-256-GCM (PBKDF2-SHA256, 600k iterations) before they reach your browser's sync storage; there is no Prompt Paul server or OAuth. Device-bound state such as browser permissions, notch position, analytics consent choices, recent-work history, and sign-in sessions stays local.

**Experimental current-page actions (Act)**
Act can inspect and interact with page controls through a bounded workflow. It is off by default, runs allowed low and medium-risk actions autonomously on non-sensitive pages, and has a **Strict mode** switch that asks before every action. High-risk actions (send, delete, purchase, publish, account/security changes) and every mutation on sensitive origins ask; choosing **Approve similar actions this run** on a high-risk control allows repeats of that same control on the same non-sensitive site for the rest of the run. **Errand** runs the next typed task in a dedicated background tab while you keep working. While a task is running, **Change task** beside **Stop** stops it immediately and opens the instruction for editing; sending continues on the same page with the remaining budgets.

**Media-aware prompts**
Work with images, video, and audio when your provider and model support them. Codex connections in this release support text and images; video and audio require a compatible API profile. Right-click media, ask, and get a response. YouTube workflows can include transcript context and visual moments when available.

**A clearer composer**
The composer keeps your working context visible:

- Selected text, media, and page content appear in a context tray
- Context can be detached without clearing the conversation
- Quick actions appear when they are relevant
- Responses include Stop, Retry, Edit, and Continue controls

**Custom instructions**
Save repeatable workflows for emails, meeting notes, captions, research summaries, code explanations, product descriptions, and support replies.

**Tools and Agent Skills**
Use configured custom HTTP tools and OpenClaw-compatible Agent Skills with API-key or Codex connections. Hermes runs use tools owned by the gateway.

**Optional web search**
Enable web search grounding for API-key or Codex connections when current or verifiable information would improve the answer. Responses that use search include a Sources section. The selected model must support function calling.

### Privacy

Prompt Paul stores your configuration locally in Chrome (and, when you enable Sync Across Browsers, also mirrors supported data as ciphertext encrypted on your device through your browser's sync storage) and only sends selected text, page content, media, or instructions when you explicitly ask it to process them.

When you enable Act and submit a task, the selected provider receives a bounded outline of the inspected page, including non-sensitive field values (up to 160 characters per field and 8,000 per snapshot). Password, OTP, payment, credential, hidden and file values remain masked or excluded. Field values are not stored in activity journals or recovery checkpoints.

API keys stay in Chrome storage. Optional encrypted sync stores supported Prompt Paul data, including API keys, in your browser's own sync storage only after you enable it with a passphrase; values are encrypted on your device with AES-256-GCM, no Prompt Paul server or OAuth is involved, data reaches only browsers signed into the same browser vendor account, and the passphrase is never stored. Analytics is opt-in and disabled by default; if enabled, it sends coarse event labels (including feature labels such as notch, Hermes, and sync) and a rotating pseudonymous instance ID, not page content, prompts, keys, credentials, or sync data. Consent choices stay per browser profile and are not synced, and opting out clears the stored pseudonymous ID. An additional, independent opt-in Anonymous ACT outcome toggle (also default off) sends one bounded outcome/reason event per finished ACT run with step and duration buckets; it never sends page URLs, titles, instructions, inputs, prompts, responses, or reasoning.

Saved memory entries are stored on your computer and, when Sync Across Browsers is enabled, travel in the encrypted sync payload; the 24-hour recent-work list stays local. Both can be edited, paused, or cleared in Options -> Data & Privacy. Page text is never stored in recent work, and sensitive, private, incognito, internal, and store pages are excluded. Hands-free voice uses the browser's Web Speech recognition and Chrome's built-in Web Speech synthesis (`speechSynthesis`, with `chrome.tts` fallback); Prompt Paul does not store recordings. Act task notifications are local Chrome notifications that show only a bounded status and site hostname, never page content, typed values, or credentials.

No ceremony. Just a short loop from context to answer.
