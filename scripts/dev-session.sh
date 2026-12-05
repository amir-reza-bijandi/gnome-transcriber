#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
if [[ -z ${WAYLAND_DISPLAY:-} ]]; then
  echo "Run this launcher from a terminal in your Wayland desktop." >&2
  exit 1
fi

case "${1:-}" in
  --setup) pnpm --dir "$root" run build ;;
  "") bash "$root/scripts/install.sh" --stage-only ;;
  *) echo "Usage: $0 [--setup]" >&2; exit 2 ;;
esac
session_dir=$(mktemp -d)
trap 'rm -rf -- "$session_dir"' EXIT
mkdir -p "$session_dir/data/gnome-shell/extensions" "$session_dir/config"
ln -s "$root/dist/transcriber@arb" "$session_dir/data/gnome-shell/extensions/transcriber@arb"
session_home=$HOME
session_path="$root/helper/target/release:$PATH"
if [[ ${1:-} == --setup ]]; then
  session_home="$session_dir/home"
  session_path=/usr/bin:/bin
  mkdir -p "$session_home"
  echo "Fresh setup session. In another terminal, run the command copied from Preferences"
  printf 'with its final | bash replaced by | env HOME=%q bash\n' "$session_home"
else
  models="${XDG_DATA_HOME:-$HOME/.local/share}/transcriber/models"
  if [[ -d $models ]]; then
    mkdir -p "$session_dir/data/transcriber"
    ln -s "$models" "$session_dir/data/transcriber/models"
  fi
fi

env HOME="$session_home" PATH="$session_path" XDG_CONFIG_HOME="$session_dir/config" XDG_DATA_HOME="$session_dir/data" \
  dbus-run-session -- bash -eu -c '
    gsettings set org.gnome.desktop.interface color-scheme prefer-dark
    gsettings set org.gnome.shell enabled-extensions "$1"
    exec gnome-shell --devkit --wayland
  ' bash "['transcriber@arb']"
