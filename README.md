# Gnome Transcriber

On-device speech-to-text dictation extension for GNOME Shell 50 (Wayland), powered by [tinyasr](https://github.com/dkaraush/tinyasr) and [tinylid](https://github.com/dkaraush/tinylid), with optional LLM post-processing.

## Features

- **On-device speech recognition**: Runs locally in a native Rust helper (`transcriber-helper`) using `tinyasr`, Silero VAD, and `tinylid` so the GNOME Shell compositor thread stays responsive.
- **Multi-language support**: Download and manage 12 official `tinyasr` language packs and the optional [English + Persian (Shenava Rizeh v1.6)](https://huggingface.co/Reza2kn/Shenava-Rizeh-v1.6) pack directly from Preferences, with pinned-pack or automatic language detection (`tinylid`).
- **Floating OSD pill & live preview**: Native GNOME Shell overlay pill with live streaming transcription preview (up to 6 configurable lines, RTL/LTR aware) and customizable voice-activity visualizers.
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

After installing the extension, run this command in a terminal to build the helper with Rust and Cargo and install it in `~/.local/bin`. You can also copy the command from General in Transcriber Preferences.

```bash
curl -fsSL https://raw.githubusercontent.com/amir-reza-bijandi/gnome-transcriber/cb7664e6b18febf8aae8305b987502c88b6dfb16/scripts/install-helper.sh | bash
```

Re-enable Transcriber, then select a language pack and recording shortcut in Preferences.

### From source

```bash
git clone https://github.com/amir-reza-bijandi/gnome-transcriber.git
cd gnome-transcriber
pnpm install
pnpm run install-ext
```

The installer places the native helper in `~/.local/bin/transcriber-helper`, separately from the extension.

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

The launcher stages the build in `dist/` and uses temporary desktop settings. If your Transcriber model directory exists, the test desktop shares it, including model downloads and deletions.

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
