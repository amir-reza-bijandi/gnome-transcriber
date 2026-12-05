#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
EXT_UUID="transcriber@arb"
DIST_DIR="${ROOT_DIR}/dist/${EXT_UUID}"
TARGET_BASE="${XDG_DATA_HOME:-${HOME}/.local/share}/gnome-shell/extensions"
TARGET_DIR="${TARGET_BASE}/${EXT_UUID}"

MODE="copy"

usage() {
  cat <<'EOF'
Usage: scripts/install.sh [--link | --stage-only | --help]

Builds the TypeScript GNOME Shell extension and Rust helper binary, compiles
GSettings schemas, stages the complete bundle into dist/transcriber@arb/, and
installs it into ${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/transcriber@arb.

Options:
  --link        Symlink dist/transcriber@arb/ into the GNOME Shell extensions directory
  --stage-only  Build and stage dist/transcriber@arb/ without installing to ~/.local/share
  -h, --help    Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --link)
      MODE="link"
      shift
      ;;
    --stage-only)
      MODE="stage-only"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

echo "==> Compiling GSettings schemas..."
glib-compile-schemas "${ROOT_DIR}/schemas/"

echo "==> Building TypeScript extension bundle..."
pnpm --dir "${ROOT_DIR}" run build

echo "==> Building Rust helper (release)..."
cargo build --release --manifest-path "${ROOT_DIR}/helper/Cargo.toml"

echo "==> Staging bundle into ${DIST_DIR}..."
install -Dm755 \
  "${ROOT_DIR}/helper/target/release/transcriber-helper" \
  "${DIST_DIR}/bin/transcriber-helper"
install -Dm644 \
  "${ROOT_DIR}/metadata.json" \
  "${DIST_DIR}/metadata.json"
install -Dm644 \
  "${ROOT_DIR}/stylesheet.css" \
  "${DIST_DIR}/stylesheet.css"
install -Dm644 \
  "${ROOT_DIR}/schemas/org.gnome.shell.extensions.transcriber.gschema.xml" \
  "${DIST_DIR}/schemas/org.gnome.shell.extensions.transcriber.gschema.xml"
install -Dm644 \
  "${ROOT_DIR}/schemas/gschemas.compiled" \
  "${DIST_DIR}/schemas/gschemas.compiled"
if [[ -d "${ROOT_DIR}/icons" ]]; then
  rm -rf "${DIST_DIR}/icons"
  cp -a "${ROOT_DIR}/icons" "${DIST_DIR}/icons"
fi

if [[ "${MODE}" == "stage-only" ]]; then
  echo "==> Staged complete extension bundle at ${DIST_DIR}"
  exit 0
fi

echo "==> Installing to ${TARGET_DIR} (mode: ${MODE})..."
mkdir -p "${TARGET_BASE}"
rm -rf "${TARGET_DIR}"

if [[ "${MODE}" == "link" ]]; then
  ln -s "${DIST_DIR}" "${TARGET_DIR}"
else
  cp -a "${DIST_DIR}" "${TARGET_DIR}"
fi

echo "==> Installed ${EXT_UUID} to ${TARGET_DIR}"
echo "Enable with: gnome-extensions enable ${EXT_UUID}"
echo "Note: On Wayland, log out and log back in if GNOME Shell has not yet discovered the extension."
