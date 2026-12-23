# Transcriber (`transcriber@arb`)

GNOME Shell 50 (Wayland) on-device dictation extension (`transcriber`, UUID `transcriber@arb`, author `arb`, license `GPL-3.0-or-later`). Pairs a TypeScript GJS ESM extension (`src/`) with a native Rust helper (`helper/`) linked to `dkaraush/tinyasr` and `dkaraush/tinylid`.

## Reference Docs

- **Design & UX contract**: read [docs/superpowers/specs/2026-12-04-transcriber-design.md](docs/superpowers/specs/2026-12-04-transcriber-design.md) when changing state transitions, provider thinking-level mappings, hotkey semantics, or UI behavior.
- **Implementation plan**: read [docs/superpowers/plans/2026-12-04-transcriber.md](docs/superpowers/plans/2026-12-04-transcriber.md) when picking up a planned task or verifying module boundaries.

## Verification & Git Workflow

Run checks before committing (`lefthook.yml` enforces them on `pre-commit` and `commit-msg`):

- TypeScript: `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`, `pnpm run test`, `pnpm run build`
- GSettings schema: `pnpm run schemas` (`glib-compile-schemas schemas/`)
- Rust helper (when `helper/Cargo.toml` exists): `cargo fmt --manifest-path helper/Cargo.toml --check`, `cargo clippy --manifest-path helper/Cargo.toml -- -D warnings`, `cargo test --manifest-path helper/Cargo.toml`
- Commits follow Conventional Commits (`commitlint.config.js`).
- **Atomic commits**: commit each logical change (fix, feature, or refactor) in its own separate commit once verified; keep unrelated changes from the same session in separate commits.

## Architecture Boundaries

- **Pure TypeScript vs. GJS runtime**: keep state machine, catalog, history store, paste policy, and post-processing request/response builders free of `gi://*` and `resource://*` imports so Vitest runs them directly under Node. Inject platform/HTTP adapters at the boundary.
- **Extension vs. Rust helper**: `src/` owns GNOME Shell UI, hotkeys, clipboard/virtual-keyboard output, `Soup` LLM requests, history, and model downloads. `helper/` owns PipeWire/PulseAudio capture (`pw-record`/`parec`), ~30 Hz RMS bar metering, `tinylid`, and `tinyasr` inference over NDJSON stdin/stdout. Keep audio capture and inference strictly inside `helper/` so the compositor thread stays responsive.
- **Data loss invariant**: persist every transcription attempt (including failures and raw text) to history before outputting, and honor `postprocess-fallback-raw` when LLM cleanup fails.

## GNOME Shell 50 GJS ESM Constraints

- Bundle `src/extension.ts` and `src/prefs.ts` as ESM with `gi://*` and `resource://*` marked external (`build.mjs`).
- Extension runtime (`extension.ts`) runs inside GNOME Shell (`St`, `Clutter`, `Meta`, `Shell`); preferences (`prefs.ts`) runs in a separate GTK4/Adwaita process (`Gtk`, `Adw`). Keep GTK4/Adw imports confined to `src/prefs.ts` (and its prefs submodules) and Shell/St/Clutter imports confined to `src/extension.ts` (and `src/ui/`, `src/platform/`).
- Push-to-Talk (`hold` mode) uses `Main.pushModal` to receive Wayland `KEY_RELEASE`; always pair it with a safety timeout (`max-recording-seconds`) and idempotent `Main.popModal` on stop/cancel/destroy, letting window focus settle (`paste-delay-ms`) before synthesizing paste.
- Store LLM API keys via `libsecret` when available, falling back to `postprocess-api-key-fallback` only when the keyring is unavailable.

## UI & Adwaita Design Rule

- **Stick to GNOME HIG / Libadwaita defaults** in Preferences (`src/prefs/`) and the Top Panel indicator menu (`src/ui/panelIndicator.ts`): use standard `Adw.PreferencesGroup`, `Adw.ActionRow`, `Adw.ComboRow`, `Adw.EntryRow`, `Adw.SwitchRow`, `Adw.SpinRow`, `Adw.Dialog`, and `.boxed-list`/`.card` containers cleanly without nesting extra boxes/frames or drifting into custom GTK4 styling.
- **Exception**: the floating OSD pill (`src/ui/pill.ts`, `stylesheet.css`) is a GNOME Shell overlay and may use custom Shell CSS.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues (`amir-reza-bijandi/gnome-transcriber`), managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root, created lazily. See `docs/agents/domain.md`.
