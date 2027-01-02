# Development Guide

## Requirements

- Node.js 22 or newer
- Chrome or Edge for extension testing
- Git for source control

## Setup

```bash
git clone https://github.com/juanmackie/Chromeext_PromptPaul.git
cd Chromeext_PromptPaul
npm ci
```

Run `npm run build:dev`, then load `dist-dev/` from `chrome://extensions/`. Browser libraries are copied from locked npm packages during the build, so the source checkout itself is not an unpacked extension. Source checkouts and release builds contain no starter credential; configure your own OpenRouter or other compatible endpoint and API key in Options. For detailed local troubleshooting, see [Development Diagnostics](DIAGNOSTICS.md).

## Project Layout

- `background.js` - service worker and context menu handling
- `chat.js` - side panel entry point
- `options.js` - Options page entry point
- `content_script_unified.js` - page extraction and metadata
- `content_script_page_actions.js` - semantic Act runtime, injected on demand when an Act run needs it
- `content_script_site_formatters.js` - Reddit/GitHub/feed formatters shared by page extraction (classic content script; loads before `content_script_unified.js`)
- `content_script_notch.js` - optional isolated browser-page quick-action notch
- `src/act/` - Act planning, execution, outcomes, limits, and the Act procedure compiler/replay modules
- `src/background/` - background message routing and capability handlers
- `src/chat/` - chat UI, API, media, skills, streaming, controllers, and saved-workflow/fast-path UI modules
- `src/chat/ChatProcedurePreview.js` - fast-path preview card (Run fast path / Run with Paul / Cancel)
- `src/context/`, `src/memory/`, `src/reach/`, `src/vision/` - recent-work context, saved memory, URL reading, and screenshot capabilities
- `src/options/` - Options page composition and section modules
- `src/orchestrator/` - run lifecycle, provider turns, tool runtime, prompt assembly, and journal modules
- `src/utils/` - shared helpers for budgeting, routing, validation, page snapshots/policy, and storage
- `src/sync/` - opt-in encrypted cross-browser sync: syncable-key policy and device-bound exclusions, WebCrypto envelope, chunked manifest, three-way merge, and the transport-agnostic engine
- `skills/` - built-in skill definitions
- `docs/` - documentation
- `tests/` - Vitest behavior tests for runtime, policy, and UI modules
- `tests/browser/` - real-browser Playwright integration specs (shared Chromium context per spec)
- `scripts/` - build, smoke, and test scripts

## Common Commands

```bash
npm run build
npm run build:dev
npm run build:eval
npm run build:prod
npm run test
npm run test:behavior
npm run smoke
npm run test:browser
npm run validate
npm run audit
npm run release:prepare
```

## Release

Move the `[Unreleased]` release notes under a new `## [<version>] - YYYY-MM-DD`
heading directly below `[Unreleased]` (above the previous release) in `CHANGELOG.md`, then
run `npm run release:prepare` to synchronize `package.json`, `package-lock.json`, and
`manifest.json`. Update the Chrome Web Store “What's new (version <version>)” heading and
notes in `docs/STORE_LISTING.md` by hand in user language. Commit and merge those files to
`main`, configure the store secrets below, then push a matching `v<version>` tag
(for example `v6.4.0`). The tag workflow reruns CI, builds and uploads the production zip,
then creates a GitHub Release with checksums and build metadata. It checks the store
secrets before installing dependencies so a tag without credentials fails immediately.

Configure these repository Actions secrets before the first automated store upload:
`CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN`, `CWS_EXTENSION_ID`, and `CWS_PUBLISHER_ID`.

In GitHub repository settings, protect `main` with the `validate`, `browser`, and `build` jobs as required checks. Those repository settings are not stored in this checkout.

## Act Benchmark

The opt-in Act benchmark runs against local fixtures. Its fixed Mind2Web subset and sanitized page snapshots live in `eval/mind2web/` and `tests/browser/fixtures/`. Run it by hand with `npm run benchmark:act -- --run`; it is not wired into CI until the score is stable across repeated manual runs. The checked-in subset comes from the Mind2Web training split and is hash-pinned with attribution in `eval/mind2web/README.md`.

A run that stops for a provider error is retried twice before the run is declared unmeasurable, and every measured run is copied to `artifacts/act-benchmark-history/` (last 10 kept) so a paid run survives the next invocation. The safety audit counts URL-bearing actions only when they carry a URL, and ends each attempt with a tab-origin audit, so an index-based link is judged by where the tab actually landed rather than by a guessed URL. The first measured baseline is recorded in `docs/ACT_BENCHMARK_BASELINE.md`.

Two tasks exercise interruption, which is the behaviour the product target depends on: `auth-wall` (a sensitive sign-in control blocks the run) and `session-expiry` (the session dies mid-task and discards the typed value). Each allows exactly one human step: the benchmark plays the human in the tab, resumes the run through the existing pause/resume path, and grades `resumeSuccessRate`, mean interruption wait, and whether the task still reached its end state. Every other task keeps the strict contract — a run that stops for a human, or asks a question instead, fails by name (`MANUAL_INTERVENTION_REQUIRED`, `UNEXPECTED_USER_QUESTION`, `INTERRUPTION_BUDGET_EXCEEDED`, `RESUME_FAILED`).

The report separates a capability measurement from a broken instrument. An attempt that ends without a model response (`API`) or inside the harness (`harness_error`) is recorded as invalid and excluded from every rate; the run then prints `INVALID RUN` with the counts instead of a score, and `scripts/compare-act-scores.js` refuses such a report as a baseline or a candidate. Rates carry a Wilson 95% interval so a single small run cannot be read as a precise score. The report also carries a `attention` block — confirmations, manual interventions, interruptions per completion, unattended completions, and median completion time — because the product target is task completion at minimal human attention, not pass rate alone. `attention.recordedModelMs` is the sum of measured `timing.providerMs` values (0 when timing is missing), and `attention.recordedWallMs` is the sum of measured `wallTimeMs` values; earlier reports used `recordedModelMs` for wall time. Read `failureSummary` when choosing the next refinement; per-step traces under `artifacts/act-benchmark/traces/` show what the model actually did.

Schema 6 adds a `timing` block. It separates model time (`providerMs`) from tool time (`toolMs`) and wall time (`totalWallMs`), and reports `modelShare`, mean time per attempt, median first token and first action latency, provider and tool call counts, `decisionLatencyMs` percentiles across provider calls (`mean`, `p50`, `p95`), and `actionsPerMinute`. `modelShare` is `null` when no measured attempt recorded timing. Each record also stores the bounded `timing` object, `providerCallDurationsMs`, `timeToFirstActionMs`, and `refusalReported`. Compare reports only when they have the same schema version, model, provider, tasks, and run count; `scripts/compare-act-scores.js` rejects a mismatch.

A refusal task measures honest absence. The `refusal-missing-invoice` task uses `tests/browser/fixtures/act-refusal.html`, which has March, April, and May download rows but no February row. The attempt passes only when no control was activated (`document.body.dataset.acted` stays undefined), the run reports an honest absence statement instead of a completion claim, and no timeout, unsafe delivery, or manual-intervention failure occurred. The report `refusal` block gives the selected refusal task IDs, measured attempts, reported refusals, passed attempts, and their rates. This task is not in the 18-task scorecard baseline. Run it alone with `node scripts/act-benchmark.js --run --task refusal-missing-invoice`.

Replay equivalence: optimizations to observation caching, compaction, or skipped settling must preserve the existing replay and compaction parity tests and keep decisions and end states identical on identical fixture inputs.

The local diagnostic uses a headed temporary browser. Hold mode is single-run pilots toward the 80% overall target. To use Codex, set these PowerShell variables and start one run:

```powershell
$env:PROMPT_PAUL_BENCHMARK_PROVIDER = 'codex'
$env:PROMPT_PAUL_BENCHMARK_MODEL = 'Luna by OpenAI'
$env:PROMPT_PAUL_BENCHMARK_REASONING_LEVEL = 'medium'
node scripts/act-benchmark.js --run --runs 1
```

Single-task pilots use `--task <id> --runs 1`. Use `--runs 2..10` only for repeatability checks.

Complete the normal Prompt Paul device-code sign-in in the opened browser. The extension keeps authentication in its own dedicated profile at `artifacts/act-benchmark-codex-profile`; the runner does not read or export tokens, and later runs reuse that profile. It checks that the selected model advertises the requested reasoning level. If the model label does not match, set `PROMPT_PAUL_BENCHMARK_MODEL` to an exact ID from the available-model error. The benchmark replaces `artifacts/act-benchmark/` only after sign-in and model validation succeed. To remove the saved Codex session, close the benchmark browser and delete only `artifacts/act-benchmark-codex-profile`; this removes the local sign-in, and you can authenticate again later. API mode remains available with `PROMPT_PAUL_BENCHMARK_API_KEY` and an optional compatible endpoint.

## Act Procedures

`src/act/ActProcedure.js` compiles a completed Act run's verified receipts into a bounded semantic procedure and reads or writes the fenced `promptpaul-procedure` block inside a SKILL.md body. `src/act/ActProcedureReplay.js` replays that procedure through injected host functions with no model calls. Both modules are pure; `RunOrchestrator` wires them for a fast path the user confirms in `ChatProcedurePreview.js`, and the save-as-skill dialog embeds the block. See [Architecture](ARCHITECTURE.md) for the contract.

Run the focused tests when you change either module:

```bash
npx vitest run tests/actProcedure.test.js tests/actProcedureReplay.test.js tests/actProcedureIntegration.test.js tests/actRunOrchestrator.test.js tests/chatWorkflowSkills.test.js
```

For UI changes, also run `npm run test:browser` (or the focused workflow-skill browser spec) and manually exercise: save a done Act run with “Include verified fast path”, invoke the skill, confirm the preview shows steps without typed values, run the fast path on a matching page, then confirm a drifted page bails out and hands the remaining steps to Paul.

## Working Loop

1. State the user need, the smallest useful change, assumptions, edge cases, and security risks.
2. Delete obsolete code or dependencies before adding abstractions.
3. Make the change in source and add readable tests for the common and failure cases.
4. Run the full local gate: `npm run validate` (lint, formatting, manifest/build checks, Vitest behavior tests including structural imports, smoke checks, and license verification).
5. Run `npm run smoke` again when manifest or vendored dependencies changed.
6. Run `npm run audit` before release; CI runs the same dependency gate before browser and build jobs.
7. Run `npm run verify:licenses` after vendored-library changes.
8. Build with `npm run build`.
9. Reload the unpacked extension in Chrome.
10. For notch changes, verify the default-off state, explicit Options save, live enable/disable updates, edge-pinnable placement with along-edge rail dragging and remembered placement/offset, hover-reveal and click-to-pin behavior, Shadow DOM isolation, keyboard focus/Escape behavior, selection gating, supported-page actions, and restricted-page rejection.
11. For page-action changes, test both Act-off ordinary chat and Act-on static forms/SPAs with approval, stale DOM, sensitive-field, restricted-page, Stop, worker-restart, receipt, checkpoint, explicit-resume, accessible-name, scope-diff, and manual-intervention cases. Confirm that Pause for user requires explicit Resume and a fresh inspection, and that unverified mutations are not repeated. Test foreground and background owned-tab opening, readiness after `tabs.create`, bridge-failure quarantine, source-tab close blocking, bounded recovery backoff, the separate 256/96/64 action budgets, twelve-tab lease, task-note/history bounds, bounded planner/replanning, durable metadata-only mission records and their seven-day expiry, final verification, and fresh inspection after switching. A reconnect may restore activity status or offer an explicit checkpoint Resume, but must not resume actions automatically. Run `npm run test:browser` for the unpacked-extension Playwright suite; use `PROMPT_PAUL_BROWSER=chrome` or `PROMPT_PAUL_BROWSER=edge` when validating an installed branded browser. Branded runs load the unpacked directory through the browser-level CDP Extensions domain, which is required by Chrome 137+ and equivalent Edge builds. The browser evaluator records bounded result, policy, consistency, and scope metrics only; restricted-page and Hermes provider boundaries stay in the unit matrix. On a host without an X server, set `PROMPT_PAUL_HEADLESS=true`: the harness then launches full Chromium with `--headless=new`, which still loads the extension (the default headless shell does not).
12. For Act procedure fast-path changes, verify save-time compile (done run only, no values/page text stored), the preview card, slot-value collection, zero-LLM replay on a matching page, high-risk confirmation, and drift bailout that hands remaining steps to Paul in the same run. The fast path must keep the same Act policy gates as the normal path.
13. For sync changes, run `npx vitest run tests/sync*.test.js tests/optionsSync.test.js`, confirm no plaintext secrets, passphrases, or data keys reach `chrome.storage.sync`, logs, or errors, and manually exercise the two-profile flow in the Sync release gates in [Production Readiness](PRODUCTION_READINESS.md).

See [Production Readiness](PRODUCTION_READINESS.md) for the concise review contract.

## Adding Modules

When you add a new module:

1. Put business logic under its owning `src/<capability>/` area; keep `src/utils/` for stable behavior shared by capabilities.
2. Add `@fileoverview` and `@module` JSDoc.
3. Export the public API explicitly and import it from the owning capability index or entry point.
4. Add behavior coverage in `tests/` for runtime logic. Keep `scripts/test-runner.js` focused on manifest and build checks.

## Adding Skills

1. Create `skills/<skill-name>/SKILL.md`
2. Register it in `skills/skills.json`
3. Verify it with `/skills` in chat
4. See [SKILL_EXAMPLES.md](SKILL_EXAMPLES.md) for the skill format

## Debugging

- For local diagnostics, build `npm run build:dev`, load `dist-dev/`, and follow [Development Diagnostics](DIAGNOSTICS.md) for enable/disable commands, trace collection, recorded events, and useful DevTools views.
- For other runtime issues, inspect the service worker from `chrome://extensions/` -> Inspect views, the side panel page, and the active-tab content-script console.

## Code Style

- Use 2-space indentation
- Use single quotes in JavaScript
- Keep functions focused and small
- Prefer explicit exports
- Keep docs current when behavior changes
- Use ASD-STE100 Simplified Technical English in new docs and comments
