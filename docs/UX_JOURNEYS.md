# UX Journey Validation

This document records the three representative journeys and how each of the
five verification axes is covered after the whole-extension UX refinement.
Walkthroughs are written so they can be replayed in an unpacked Chrome/Edge
build (`npm run build` then Load unpacked on `dist/`).

## Verification axes

1. **No data loss** - storage schemas, profiles, instructions, skills, tools,
   backups, and conversation context survive every flow.
2. **No broken entry paths** - context menus, toolbar action, side panel,
   Options, and website deep links all land in the canonical chat with context.
3. **Theme / responsive behavior** - light, dark, and system themes plus narrow
   side-panel widths render correctly.
4. **Context continuity** - attached context (selection, page, media) persists
   across turns, actions, and recovery (Retry/Edit/Continue).
5. **Capability parity** - skills, web search grounding, voice, presets, custom
   instructions, and tools behave exactly as before the refinement; page actions
   are a separate default-off opt-in.

## Journey 1 - Selected text (context menu + quick actions)

Steps:

1. On a web page, select a sentence and use the context menu
   ("Analyze", "Proofread", "Explain", or a custom instruction).
2. The side panel opens; the selected text appears as a removable chip in the
   composer **context tray**; the **quick-action row** shows
   Analyze / Proofread / Explain.
3. Click **Proofread** - the response streams; the action button shows **Stop**
   while running; the input area carries `data-run-state="streaming"` and
   `aria-busy="true"`.
4. After completion, the response gains inline **Retry / Edit / Continue**
   buttons and the run state becomes `complete`.
5. Click **Continue** - a follow-up is issued against the previous response
   (`previous_response` context), proving context continuity.
6. Click **Edit** - the last prompt is loaded into the composer for editing.
7. Detach the selection via the tray chip; sidebar actions now run as
   conversation follow-ups, and the captured source tab is released so the next
   live selection read follows the active tab.

Verification: axes 1 (history intact), 2 (context menu → chat), 3 (theme),
4 (selection persists across actions and recovery), 5 (presets unchanged).

## Journey 2 - Page content (load page + follow-ups)

Steps:

1. Click the sidebar **Page** button (or a bare right-click context-menu item)
   to load the current page.
2. The chat shows the expandable "Content loaded" message; the composer
   **context tray** shows a **Page content** chip with the source URL; the
   quick-action row offers Summary / TL;DR / Technical.
3. Ask a question - the page content is included as structured
   `page_content` context.
4. Run **TL;DR** from the quick-action row, or a page action card such as
   **Summarize page** - the request carries the attached page as structured
   `page_content` context, so the answer does not depend on the model re-reading
   an earlier history turn.
5. Click the tray chip's **Remove** - the page context is detached, the tray
   item disappears, and follow-ups continue without page context.
6. Load a second page - the tray updates to the new page; no stale context
   leaks between pages.

Verification: axes 1 (history preserved while detaching), 3 (tray/labels in
both themes), 4 (page context continuity + clean detach), 5 (page presets).

## Optional journey - Summary and comparison cards

1. Attach a page, selected text, or text document in the composer.
2. Choose **Summary cards** or **Compare cards**, using the action overflow when needed. The visible row stays capped at four actions.
3. The readable answer streams first. Complete validated summary, key/value, or comparison blocks can appear progressively. Close a summary, filter and sort a comparison, then verify the same controls retain their state and focus as another block arrives and the answer completes. Ordinary or malformed structured output retains readable text; invalidity or Stop removes provisional cards.
4. Use the keyboard to expand a summary or **Read as text**. Check narrow panel widths and Light/Dark/System themes.
5. Filter, sort, and reset a comparison locally. Copy the readable answer, then Retry/Edit with the original context. Cards grant no page-action permission and do not start repair requests.
6. Choose **Explain key findings** or **Compare tradeoffs**. Verify the composer prefills with an original-context chip and makes no provider request. Switch tabs, review/edit the prompt, then explicitly Send and verify the originating context and source tab are used. Cancel the chip to return to current-context composition; a closed source tab must report that it is unavailable rather than retargeting.
7. Reopen the chat after completion. Recovery shows bounded readable text and marks truncation; it does not replay card data, local table state, or the request.

Verification: axes 1 (readable history/copy/recovery), 3 (responsive cards, stable focus, and theme), 4 (original context in follow-ups and Retry/Edit), and 5 (local controls, ordinary responses, and Act approvals preserved). Scripted provider delivery is separate from live model formatting quality.

## Journey 3 - Media attachment (right-click image + deep link)

Steps:

1. Right-click an image → context menu "Analyze image" (or custom instruction).
2. The side panel opens with the media attachment chip in the tray; the
   analysis runs and streams.
3. Paste or drop a second image while a selection exists - both contexts show
   in the tray; sending combines them.
4. Drop a text document (`.txt`, `.md`, `.markdown`, `.csv`, or `.json`) into
   the panel - it attaches as a named chip in the composer **context tray**
   (filename, truncation status when bounded, Remove) and **no run starts**.
   Sending uses the structured `document` context, never the vision pipeline. A
   second document asks **Replace** or **Keep current**; a failed submission
   keeps the chip for Retry/Edit, and terminal success clears it.
5. From the Options page, click **Open Chat** (Get Started banner) - the
   browser side panel opens in the current window directly from the button
   gesture; the Options page does not open a full-page chat tab.
6. From the website (promptpaul.juanmackie.com, `externally_connectable`),
   send `chrome.runtime.sendMessage(EXTENSION_ID, { action: 'openChat',
context: { selectedText, mediaUrl } })` - the chat opens with the context
   attached; a `textPrompt` instruction runs automatically.
7. Click the toolbar icon - the side panel opens in the current tab.

Verification: axes 1 (media bytes + error paths preserved), 2 (three entry
paths - context menu, Options, website deep link, toolbar), 4 (attachment and
document continuity, no auto-send on drop), 5 (media analysis unchanged).

## Journey 4 - Browser-page Top Notch

Steps:

1. Open Options, leave **Top Notch** off, and confirm no notch appears on a normal web page.
2. Enable the setting and click **Save Notch Settings**. Open pages mount the edge-pinnable notch without changing their layout.
3. The notch rests as a slim pill: hovering it reveals the details panel without pinning, and clicking pins it open so it stays on pointer-leave. Drag the rail along its edge (left/right on top or bottom, up/down on left or right) and confirm it stays within the viewport and keeps its placement and offset after reload. Confirm the compact primary actions, focus ring, Escape-to-close behavior, reduced-motion-safe transitions, and theme-matched Light/Dark/System styling.
4. If custom prompts are pinned, confirm the notch shows them in pin order and caps the visible list at four items. Choose a pinned prompt and confirm it runs against the current selection, current page, or active conversation through the existing chat action flow.
5. Choose **Dictate**, grant microphone access if needed, speak one instruction, and confirm the instruction is sent with the bounded current page as context when dictation ends. Confirm the same page-context behavior works with **Act** enabled.
6. Enable **Act** and confirm its floating task field appears. Submit a harmless page task and confirm the task uses the bounded page-action run path.
7. While the task is changing the page, confirm only the target page shows the on-brand blue edge glow that fades inward from the screen edges. Confirm it stays through individual actions and clears only when the run completes, errors, or stops.
8. Use **Summarize**. The background validates the sender tab, bounds the extracted page content, and routes the structured summary request into the side panel.
9. Select text on the page and confirm **Explain** becomes enabled. Run it and confirm the selected text is routed through the existing structured prompt path.
10. Disable and save the setting. Confirm the notch is removed from the open page and does not appear in a new tab.

Verification: axes 1 (preference, placement, and edge offset persist), 2 (notch, pinned, dictated, and Act actions reach canonical chat), 3 (isolated surface and responsive narrow pages), 4 (selection/page/pinned/task context stays bounded), 5 (allowlisted actions, glow lifecycle, and restricted-page boundaries).

## Journey 5 - Current-page semantic action

Steps:

1. Open a normal form or SPA and click the side-panel **Act** toggle; confirm it
   is `aria-pressed="true"` and that page tools stay enabled for the session
   until you turn them off (they do not reset after a single run). Unsupported
   or unknown API model tool support shows an advisory warning before a run;
   enabling makes no generation request.
2. Ask Prompt Paul to inspect the page. Non-Hermes runs already include
   `page_get_state` in the first provider request. The viewport outline shows
   nearby text and bounded safe values; source text stays untrusted.
3. Ask it to fill a harmless field or click a non-destructive control. The
   target is highlighted and the run shows an approval card; Deny causes no DOM
   event, while Approve executes once and refreshes the snapshot. **Approve
   similar actions this run** covers permitted low/medium-risk actions only;
   high-risk Send still asks. **Always allow low-risk actions on this site**
   saves origin-scoped trusted-mode behavior. Verify it appears in Options.
   Hard-blocked controls remain unavailable.
4. Change the SPA DOM or navigate the active tab before the next action. Prompt
   Paul discards the stale snapshot, inspects the current page, and continues the
   request rather than guessing an index or requiring a new user message. If a
   mutation was interrupted during navigation, it is reported as unverified and
   is not repeated blindly.
5. Enable **Trusted page actions** in Options and repeat a harmless mutation;
   permitted low/medium-risk non-navigation controls may proceed without a card.
   High risk always asks; password, OTP, payment, security, destructive and
   unsupported controls stay blocked or gated. Block the fixture origin in
   **Act site policies**; a new run must stop before inspection. Remove the
   policy and start a new run to restore access; an already blocked run stays stopped.
6. Press Stop during approval or execution; the card disables, the run ends, the
   highlight is removed, and the next run starts cleanly. The **Act** toggle stays
   enabled for the session until you turn it off or the browser session ends.
7. While an Act run is active, confirm the progress card shows **Change task**
   beside **Stop**. Choose **Change task**: the old run stops immediately
   (pending approvals invalidate, the approval card disables, late responses are
   ignored), a correction strip with **Cancel** appears, and the composer is
   prefilled with the original instruction. Edit the instruction and confirm no
   provider request is sent while editing; **Cancel** clears the strip and input
   and leaves the task stopped. Send explicitly: one successor run starts via
   the existing run lifecycle on the same page, origin, and scope with the same
   permitted policy and remaining Act budgets, re-inspects the page fresh
   (`page_get_state`), builds its checklist from the corrected instruction,
   carries any possibly-landed earlier action as uncertain and never replays it,
   and keeps existing high-risk confirmations. A stale reply or stale approval
   decision produces no page writes, and a disconnected provider shows the
   stopped/error state with an explicit **Retry** rather than writing or
   retrying automatically. Compare with the old Stop → Edit → resend flow:
   Change task prefills in one click while the old turn settles, sends no idle
   provider request during editing, and keeps approvals and scope no weaker.
   The unsupported/unknown model warning is unchanged, and ordinary chat with
   Act off stays independent.
8. When Prompt Paul shows a **Manual step needed** card for a safe user-only
   step, complete the visible consent or sign-in handoff in the active tab
   without sending secrets to chat, then choose **Resume**. Confirm that the old
   snapshot is invalidated and the run performs a fresh inspection before acting.
9. After a mutation, check the activity result: `delivered_verified` includes
   bounded postcondition evidence; `delivered_unverified` stops repeat attempts
   until a fresh inspection; `not_delivered` reports that no supported effect was
   observed. Successful non-navigation mutations may also show bounded
   selector-free scope/diff evidence.
10. Restart the extension worker during an in-flight mutation. Confirm the
    recovery card does not resume automatically, warns that delivery is
    uncertain, and offers **Resume Act** only as an explicit user action. Resume
    starts a fresh run and performs `page_get_state` before any mutation.
11. For a multi-step task, verify `page_update_plan` renders one active step.
    Notes do not mark it complete, and planning does not suppress approvals.
    A simple one-step read must not invent unfinished work. At the end, check
    the runtime task outcome (`done`, `blocked`, `failed`) separately from the
    answer. Declines, timeouts, skipped steps and blocked sites must not say done.

Verification: axes 1 (no secret/action leakage), 3 (approval card themes), 4
(snapshot refresh, session approval, manual intervention, receipts, checkpoint
resume, task correction handoff, and abort cleanup), 5 (Act-off parity and
trusted-mode limits).

## Journey 6 - Saved workflow fast path

Steps:

1. Run a small non-destructive Act task (fill a harmless filter, apply it, click
   one safe control) until the progress card reports done. In the answer
   recovery row choose **Save as skill**; confirm the dialog shows **Include
   verified fast path** with the step count and risk list, and that the
   permission preview says no page text or input values are stored. Save it,
   then invoke it from the composer with `/skill <name>`.
2. Confirm one preview card appears with the origin, the ordered semantic
   steps, and one input per value slot. No typed value appears in the card
   until you type it. Choose **Run with Paul** once: the normal skill run
   starts.
3. Invoke it again, fill the slots, and choose **Run fast path**. Confirm Act is
   enabled for this run, the progress card shows each step, high-risk steps
   still ask, and the final answer says the fast path completed with no model
   calls.
4. Change the page (rename the button label, or open a different origin) and run
   the fast path again. Confirm it stops at the exact step, states whether the
   last action is uncertain, lists the remaining steps, and continues with Paul
   in the same run instead of repeating completed steps.
5. Save a no-slot fast path (for example, clicks only). Confirm **Save & run**
   starts the replay from the save dialog without an extra preview, while a
   slotted fast path still opens the preview to collect values.
6. Deny a high-risk confirmation or press Stop during a step. Confirm the run
   stops without a blind retry, and the mission card offers only its normal
   explicit recovery.

Verification: axes 1 (no value or page-text leakage), 3 (preview and approval
card themes), 4 (receipts, bailout handoff, no blind replay, abort cleanup).

## Options surface checks

- **Profile-first connection setup**: the selected connection profile appears before its
  provider-specific fields; saved profiles show their provider and a new connection flow asks for
  the provider before creating the profile.
- **Provider-specific controls**: API profiles show endpoint/key/model controls, Codex profiles show
  sign-in/model controls, and Hermes profiles show gateway/key controls without an unused model
  selector.
- **Setup**: Get Started banner shows "Not connected" until endpoint + key +
  model are set, then "Connected - <model> via <host>".
- **Masked credentials**: after saving a profile, the API key field shows a
  masked placeholder and never contains the raw key; the copy button still
  copies the stored key; saving with the field blank preserves the stored key.
- **Explicit section saves**: Connection, Privacy, Web Search, Page Actions, and Top Notch
  each persist on their own Save button with green flash feedback. Act site-policy
  add/block/remove controls save immediately and announce success/failure; changes
  generally apply to new runs. A card-saved policy updates that one waiting origin.
- **Appearance**: choose **Light**, **Dark**, or **System**. System follows the browser or operating
  system preference and updates when that preference changes.
- **Top Notch**: off by default; saving the toggle updates open pages. The notch rests as a slim pill that reveals details on hover, pins open on click, and can dock to any viewport edge; it shows up to four saved pinned prompts.
- **Unsaved changes**: editing any field shows the warning banner; navigating
  away triggers the `beforeunload` prompt.
- **Backup**: Full Backup exports supported persistent settings and restores profiles
  **without** credentials and include bounded site policies, not session Act permission;
  provider/Codex/Hermes API keys, Hermes keys, and session
  pointers are never included in a backup or the restore file.

## Six Day-1 acceptance journeys

The six release-gate journeys are scripted as real-browser regression in
[`tests/browser/acceptance-journeys.spec.js`](../tests/browser/acceptance-journeys.spec.js);
the deterministic context/test/approval parts are asserted credential-free, and the
natural-language answer bubbles are checked separately against a live provider.

1. **Summarize an article with attached context** - summarize `article.html` and keep the
   bounded page context attached.
2. **Rewrite selected text, retaining surroundings** - select a phrase and rewrite it while
   surrounding text stays intact.
3. **Follow up on an attached document** - drop `notes.md` onto the panel: it
   attaches as a bounded `document`-context tray chip via
   `ChatMedia.prepareDroppedFile` + `ChatComposer` with no provider request and
   no entry into the vision pipeline. The scripted case seeds a local GET-only
   fixture profile, sends, asserts the deterministic failure, and checks that
   the document identity stays bound to the user message with the chip retained
   after the failed submission.
4. **Filter a table and report matching rows** - read-only `page_find_text`-style observation over
   `tables.html` without page mutations.
5. **Fill a harmless form under approval** - a benign input mutation on `form.html` that goes
   through the approval gate.
6. **Compare two pages opened explicitly** - open `plan-a.html` and `plan-b.html` as separate
   owned tabs via explicit multi-page research.

Journey fixtures live in [`tests/browser/fixtures/`](../tests/browser/fixtures/)
(`article.html`, `notes.md`, `tables.html`, `plan-a.html`, `plan-b.html`).

## WCAG AA best-effort checklist

- Focus visibility: `:focus-visible` ring on all interactive elements
  (`--ext-focus-ring`), including chips, tray removes, and recovery buttons.
- Contrast: feedback tokens chosen with AA-compatible foreground/background
  pairs in both themes; muted surfaces use `--ext-muted-foreground`.
- Labels: quick actions and recovery buttons carry `title`/`aria-label`; the
  context tray items use visible text labels; the unsaved banner is
  `aria-live="polite"`.
- State: run states mirror to `aria-busy`; the Web and Act toggles use
  `aria-pressed`; approval cards use `role="alertdialog"` and native buttons.
- Reduced motion: `prefers-reduced-motion` disables pulse animations in
  `ui-primitives.css`.
- Keyboard: skip link targets the composer; all new controls are native
  buttons/inputs (enter/space/tab work without custom key handling). The notch closes with Escape and
  exposes a visible focus ring inside its Shadow DOM.
