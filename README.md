# Gnome Transcriber

On-device speech-to-text dictation extension for GNOME Shell 50 (Wayland), powered by [tinyasr](https://github.com/dkaraush/tinyasr) and [tinylid](https://github.com/dkaraush/tinylid), with optional LLM post-processing.

## Features

- **On-device speech recognition**: Runs locally in a native Rust helper (`transcriber-helper`) using `tinyasr`, Silero VAD, and `tinylid` so the GNOME Shell compositor thread stays responsive.
- **Multi-language support**: Download and manage 12 official `tinyasr` language packs and the optional [English + Persian (Shenava Rizeh v1.6)](https://huggingface.co/Reza2kn/Shenava-Rizeh-v1.6) pack directly from Preferences, with pinned-pack or automatic language detection (`tinylid`).
- **Floating OSD pill & live preview**: Native GNOME Shell overlay pill with live streaming transcription preview (up to 6 configurable lines, RTL/LTR aware, system or custom font, adjustable line height, adjustable width, optional single-line centering, selectable text animations) and customizable voice-activity visualizers.
- **Push-to-Talk & Toggle hotkeys**: Configurable global shortcuts for recording (choose a shortcut in Preferences), canceling (`Escape`), toggling LLM post-processing, and cycling prompt or provider presets.
- **Smart text output**: Direct Paste (with terminal-aware `Ctrl+Shift+V` and optional clipboard preservation), Clipboard Only, or Direct Type.
- **Optional LLM post-processing**: Clean up raw transcriptions via OpenAI, Gemini, Anthropic, or OpenAI-compatible endpoints with custom prompt/provider presets, GNOME Keyring (`libsecret`) API key storage, and raw-text fallback on error.
- **History & top panel indicator**: Persistent transcription history storing both raw and processed text, plus a configurable top bar status indicator and quick menu.

## Requirements

- GNOME Shell 50 (Wayland)
- PipeWire (`pw-record`) or PulseAudio (`parec`)
- To build from source:
  - Node.js & `pnpm`
  - Rust toolchain (`cargo`)
  - GLib tools (`glib-compile-schemas`)

## Installation

### From GNOME Extensions

After installing the extension, run this command in a terminal to install the prebuilt helper for x86-64 or ARM64 Linux in `~/.local/bin`. You can also copy the command from General in Transcriber Preferences.

```bash
curl -fsSL https://github.com/amir-reza-bijandi/gnome-transcriber/releases/download/helper-v0.1.0/install-helper.sh | bash
```

Return to Preferences and select a language pack and recording shortcut there. The installer verifies the binary before replacing an existing helper.

### From source

```bash
git clone https://github.com/amir-reza-bijandi/gnome-transcriber.git
cd gnome-transcriber
pnpm install
pnpm run install-ext
```

The source installer places the versioned helper in `~/.local/bin`, separately from the extension.

Then enable the extension:

```bash
gnome-extensions enable transcriber@arb
```

> On Wayland, log out and log back in if GNOME Shell has not yet discovered the newly installed extension.

Open **Transcriber** preferences (`gnome-extensions prefs transcriber@arb`) to download a language pack and configure shortcuts or optional LLM post-processing.

For local development, you can symlink the staged build instead of copying:

```bash
bash scripts/install.sh --link
```

## Development

Run `pnpm run dev:session` from a Wayland terminal to build Transcriber and open a nested GNOME Shell with the extension enabled. On Fedora, install `mutter-devkit` first. Test dictation in an editor inside the nested desktop. Press Ctrl+C in the launching terminal and rerun the command after editing Shell code.

To test the website installation experience from a checkout, run `pnpm install` and then `pnpm run dev:session --setup` from your Wayland desktop. This mode starts with a temporary home, empty models and settings, and omits the development helper from PATH. A system-wide helper in `/usr/bin` can still be discovered.

1. Enable Transcriber in the nested desktop if prompted. The setup notification and panel warning should offer Preferences.
2. Open General and copy the helper command. In a **second host terminal**, replace its final `| bash` with the exact temporary-home suffix printed by the launcher. The warning should switch to the language-pack step.
3. In Languages, download a pack and wait for the panel warning to clear. In General, set a recording shortcut or start recording from the panel. Dictate into an editor inside the nested desktop and check the transcript and History.
4. Stop the launcher with Ctrl+C. The setup session's helper and downloads are temporary.

In the default mode, the launcher stages the build in `dist/` and uses temporary desktop settings. If your Transcriber model directory exists, the test desktop shares it, including model downloads and deletions.

```bash
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm run test
pnpm run build
pnpm run schemas

cargo fmt --manifest-path helper/Cargo.toml --check
cargo clippy --manifest-path helper/Cargo.toml -- -D warnings
cargo test --manifest-path helper/Cargo.toml
```

## License

[GPL-3.0-or-later](LICENSE)

### Building helper release assets

On a Linux Rust development system with rustup and Python 3, run `bash scripts/build-helper-release.sh`. It stages static x86-64 and ARM64 binaries, their SHA-256 checksums, and the installer in `dist/helper-v<VERSION>/`. Publish those four files together under the matching GitHub release tag. Bump the Cargo package version whenever an extension update requires a different helper, update the lockfile and the command in this README, and publish the helper before distributing the extension. The build uses that version for both executable lookup and the installer URL in Preferences. Releases install side by side so an older extension can still run its matching helper. Only the 0.1.0 extension-side requirement accepts the unversioned executable from the original installer.
