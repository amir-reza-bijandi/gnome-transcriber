#!/usr/bin/env bash
set -euo pipefail

install_helper() {
  if ! command -v cargo >/dev/null; then
    echo "Install Rust and Cargo from https://rustup.rs or your distribution, then rerun this command." >&2
    return 1
  fi

  cargo install --locked --root "$HOME/.local" \
    --git https://github.com/amir-reza-bijandi/gnome-transcriber.git \
    --rev d0845e3bfc5aaa5c512eee8c3d76cb280b374c82 transcriber-helper
  echo "Helper installed. Re-enable Transcriber and open Preferences to select a language pack and recording shortcut."
}

install_helper
