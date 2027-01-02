# Production Readiness

This checklist links the release gates. The root [AGENTS.md](../AGENTS.md) owns the detailed behavior and security invariants.

## Before a change

- State the user benefit and smallest useful behavior. Remove obsolete paths before adding dependencies or new layers.
- Check the owning source and test contracts before editing. Keep new capability logic in its owning `src/` area.
- Validate external input at its boundary and keep credentials out of logs, events, backups, and model payloads.

## Before closeout

- Add behavior tests for changed contracts. Run `npm run validate`; run `npm run test:browser` for browser behavior.
- Run `npm run audit` before release. Run `npm run build:prod` and confirm development diagnostics and the evaluation hook are excluded.
- For UI or browser changes, reload the extension in Chrome or Edge and exercise the affected flow.
- Review security-sensitive changes against the root contract. Update the architecture or workflow note when ownership or release gates change.
- Do not claim production readiness while a required browser check or human security review is pending. The Act security and license review is recorded in [ACT_SECURITY_LICENSE_REVIEW.md](ACT_SECURITY_LICENSE_REVIEW.md).

## Act release gates

- Keep Act default-off (the persisted permission starts off) and semantic/DOM-only. Low/medium-risk actions are autonomous on non-sensitive origins by default, with `pageActionsStrictMode` restoring confirm-everything; mutations need bounded receipts, high-risk actions and sensitive-origin mutations confirm (Approve similar actions this run may allow repeats of the same high-risk control on the same non-sensitive site for that run, never on sensitive origins or in strict mode), and unverified actions must not be retried blindly. Background errands must never focus or navigate the user's source tab. The canonical rules live in [src/act/AGENTS.md](../src/act/AGENTS.md).
- Act procedure compile/replay stays inside the live Act gates: exact HTTP(S) origin for every step, no sensitive-target matching, high-risk confirmation even after an upfront preview (the normal run-wide approval for that same high-risk control can cover later repeats on non-sensitive origins), and a bailout with the remaining steps instead of a blind replay of a possibly-landed mutation.
- Run the focused real-browser suite for frame routing, hidden-tab settlement, policy decisions, and lifecycle cleanup.
- For Act procedure UI changes, run the focused browser/manual smoke for save-as-skill fast-path toggle, the procedure preview card (Run fast path / Run with Paul / Cancel), slot collection, and the drift-bailout handoff. Keep browser proof separate from `npm run validate`.
- Run the opt-in Act benchmark by hand (`npm run benchmark:act -- --run`) before changing Act behavior. Restore CI scoring only after repeated manual runs give a stable score.
- Review persistent site-trust behavior before publishing. The release workflow publishes only when a `v*` tag is pushed.

## Sync release gates

- Keep sync opt-in and client-side encrypted: only `ppSync.v1.*` ciphertext in `chrome.storage.sync`; never log or return passphrases, DEKs, or plaintext values; no new permission, OAuth, or backend transport.
- `src/sync/SyncPolicy.js` owns `SYNCABLE_KEYS` and `EXCLUDED_LOCAL_KEYS`; device-bound state (browser permissions, notch geometry, analytics device id and consent choices, `recentWorkEntries`, Codex OAuth tokens, Hermes session pointers) stays local, and backups remain credential-free.
- Before release, manually verify in Chrome/Edge with signed-in browser sync: enable on one browser profile, enable with the same passphrase on a second signed-in profile, confirm profiles/API keys/skills/instructions/memory travel, edits and deletions propagate, wrong passphrase fails without mutation, disable and reset behave, and Options status shows last sync, KB used, and bounded errors.

## Current file ownership

`src/orchestrator/RunOrchestrator.js` composes the shared run lifecycle, turn execution, tool runtime, prompt assembly, metrics, and provider adapters. `src/act/ActExecution.js` composes page-action execution, policy, checkpoint, and recovery mixins on that host. `background.js`, `options.js`, and `chat.js` remain entry points that compose capability modules; continue extracting when a responsibility has a clear interface and tests.
