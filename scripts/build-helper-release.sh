#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")/.."
version=$(cargo metadata --no-deps --format-version 1 --manifest-path helper/Cargo.toml |
  python3 -c 'import json, sys; print(json.load(sys.stdin)["packages"][0]["version"])')
tag="helper-v$version"
out="dist/$tag"
mkdir -p "$out"

host=$(rustc -vV | sed -n 's/^host: //p')
linker="$(rustc --print sysroot)/lib/rustlib/$host/bin/rust-lld"
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER="$linker"
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER="$linker"
export CARGO_PROFILE_RELEASE_STRIP=symbols
for arch in x86_64 aarch64; do
  target="$arch-unknown-linux-musl"
  rustup target add "$target"
  cargo build --locked --release --manifest-path helper/Cargo.toml --target "$target" --target-dir helper/target
  install -m755 "helper/target/$target/release/transcriber-helper" "$out/transcriber-helper-linux-$arch"
done

cd "$out"
sha256sum transcriber-helper-linux-{x86_64,aarch64} > SHA256SUMS
sed -e "s/@TAG@/$tag/g" \
  -e "s/@X86_64_SHA256@/$(sha256sum < transcriber-helper-linux-x86_64 | cut -d ' ' -f 1)/g" \
  -e "s/@AARCH64_SHA256@/$(sha256sum < transcriber-helper-linux-aarch64 | cut -d ' ' -f 1)/g" \
  ../../scripts/install-helper.sh.in > install-helper.sh
echo "Release assets staged in dist/$tag"
