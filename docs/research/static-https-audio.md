# HTTPS download and audio decoding in a static musl binary

Research for ticket #4. Facts and trade-offs only; nothing here is a decision. Observed on 2026-12-23.

## Short answer

- **HTTPS without a C compiler works.** `ureq` or `reqwest` with rustls and the `graviola` crypto provider built for both musl targets. So did `ureq` with `rustls-rustcrypto`, which calls itself not for production. The default TLS backend of both clients (`aws-lc-rs`), `ring`, OpenSSL and libcurl all failed for lack of a musl C compiler.
- **`graviola` has a CPU floor.** It panics without AES and SHA-2 extensions on ARM64 (so a Raspberry Pi 4 is excluded) or without AVX2 and ADX on x86-64.
- **Audio decoding without C works** for WAV, FLAC, MP3, AAC-LC, Ogg Vorbis and WebM Vorbis with `symphonia` 0.6.1; ALAC and ADPCM need two more cargo features.
- **Opus is the gap.** Symphonia has no Opus decoder. It needs `libopus` (C, CMake) or one of several very young pure-Rust decoders. Two of those built and decoded Opus on x86-64.
- **HE-AAC is a second gap**: Symphonia decodes only the AAC-LC core, at half the sample rate.
- **Size:** pure-Rust HTTPS added 2.5 to 4.7 MB on x86-64, decoding plus resampling 2.7 to 3.8 MB, over a 0.45 MB baseline.
- **ARM64 binaries were only built, never run**: no emulator is installed.

## Build constraints and method

The current [release script](https://github.com/amir-reza-bijandi/gnome-transcriber/blob/23cca4a87b1b27558b79ea787032ce84695cf1c9/scripts/build-helper-release.sh) sets `rust-lld` as the linker for both musl targets, strips symbols, builds with `cargo build --release`, and configures no C compiler.

Each candidate was a throwaway crate built the same way with rustc and cargo 1.96.0. The host has `gcc` and `clang` but no `x86_64-linux-musl-gcc` or `aarch64-linux-musl-gcc`. Sizes are stripped release binaries with default profile settings (no LTO, no `opt-level="z"`). The baseline reads a file and writes it back: 451,520 bytes (x86-64), 408,072 bytes (ARM64). The table gives bytes added over that baseline.

## HTTPS

### Build results

Versions: [`ureq` 3.6.0](https://docs.rs/crate/ureq/3.6.0), [`reqwest` 0.13.5](https://docs.rs/crate/reqwest/0.13.5) (blocking), [`rustls` 0.23.49](https://docs.rs/crate/rustls/0.23.49), [`rustls-graviola` / `graviola` 0.4.6](https://docs.rs/crate/graviola/0.4.6), [`rustls-rustcrypto` 0.1.0-pre.0](https://docs.rs/crate/rustls-rustcrypto/0.1.0-pre.0), `ring` 0.17.14, `aws-lc-sys` 0.48.0, `openssl-sys` 0.9.119, [`curl` 0.4.51](https://docs.rs/crate/curl/0.4.51).

| Option (cargo features) | C code | x86-64 musl | ARM64 musl | Added x86-64 | Added ARM64 |
| --- | --- | --- | --- | --- | --- |
| ureq + graviola + bundled roots (`rustls-no-provider`, `rustls-webpki-roots`) | none | pass | pass | +3,728,392 | +3,161,376 |
| ureq + graviola + system roots (`rustls-no-provider`, `platform-verifier`) | none | pass | pass | +3,766,056 | +3,190,816 |
| ureq + rustls-rustcrypto + bundled roots | none | pass | pass | +2,583,144 | +2,161,760 |
| reqwest + graviola (`blocking`, `rustls-no-provider`, `system-proxy`) | none | pass | pass | +4,736,296 | +4,092,336 |
| ureq default (`rustls`, `gzip`; aws-lc-rs) | yes | **fail** (1) | **fail** (1) | | |
| reqwest default (`blocking`, `default-tls`, `system-proxy`; aws-lc-rs) | yes | **fail** (1) | **fail** (1) | | |
| ureq + ring | yes | **fail** (2) | **fail** (2) | | |
| ureq + `native-tls` (system OpenSSL) | yes | **fail** (3) | **fail** (3) | | |
| ureq + `native-tls`, `vendored` | yes, plus Perl | **fail** (4) | **fail** (4) | | |
| curl crate (`static-curl`, `rustls`) | yes | **fail** (1) | **fail** (5) | | |

1. `aws-lc-sys`: `failed to find tool "<arch>-linux-musl-gcc": No such file or directory`.
2. `ring` build script: `error occurred in cc-rs: failed to find tool "<arch>-linux-musl-gcc"`.
3. `openssl-sys`: `Could not find openssl via pkg-config` (pkg-config is not set up for cross builds).
4. `openssl-src`: `'perl' reported failure with exit status: 2`, after the same missing-compiler error.
5. `libz-sys`: `Could not find zlib include paths via pkg-config`, then missing `aarch64-linux-musl-gcc`.

Since 3.6.0, `ureq` defaults to aws-lc-rs ([changelog](https://docs.rs/crate/ureq/3.6.0/source/CHANGELOG.md)), so pure Rust needs `default-features = false` and an explicit provider through an API `ureq` marks unversioned ([source](https://docs.rs/crate/ureq/3.6.0/source/src/tls/mod.rs)).

### What a C compiler would change

Repeated with `CC_<target>=/usr/bin/clang` (clang 22.1.8) and no musl sysroot:

| Option | x86-64 | ARM64 | Added x86-64 / ARM64 |
| --- | --- | --- | --- |
| ureq + ring | pass (ran a download and resume) | pass | +2,221,488 / +1,860,936 |
| ureq default (aws-lc-rs) | fail: `undefined symbol: __isoc23_strtol` (host glibc headers) | fail: `'gnu/stubs-32.h' file not found` | |

So `ring` needs only a clang that can target both architectures, although the x86-64 build then reads host glibc headers. `aws-lc-rs`, OpenSSL and libcurl need a real musl toolchain or sysroot per target (a musl cross GCC, `zig cc`, or a build container; none of these were tested).

### Runtime checks (x86-64)

Test: a 2,566,310-byte [GitHub release asset](https://github.com/BurntSushi/ripgrep/releases/download/14.1.1/ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz), which answers 302 and redirects to another host. The result was compared byte for byte; it was then truncated to 1,000,000 bytes and resumed with a `Range` header.

All five passing builds (four in the first table plus clang `ring`) followed the redirect, got `206` on resume, and produced an identical file. With `HTTPS_PROXY` pointing at a closed port each failed with "connection refused", so the variable is honoured. `NO_PROXY` exclusion was also checked on the `ureq` builds. No real proxy server was tried.

### Certificate roots

- **Bundled** (`webpki-roots` 1.0.12): works on a system with no CA store; roots only change when the binary is rebuilt; corporate or private CAs are not seen. The data is [CDLA-Permissive-2.0](https://docs.rs/crate/webpki-roots/1.0.12).
- **System** (`rustls-platform-verifier` 0.7.1): on Linux it loads roots through [`rustls-native-certs`](https://docs.rs/crate/rustls-native-certs/0.8.5/source/src/lib.rs), which honours `SSL_CERT_FILE` and `SSL_CERT_DIR`. It pulls in no `webpki-roots`. With both variables pointing at nothing, `ureq` and `reqwest` failed with `No CA certificates were loaded from the system`. `reqwest` uses this verifier by default.

### Proxies and resume

- `ureq` reads `ALL_PROXY`, `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` by default ([source](https://docs.rs/crate/ureq/3.6.0/source/src/proxy.rs#234), [config default](https://docs.rs/crate/ureq/3.6.0/source/src/config.rs#1073)). SOCKS needs the `socks-proxy` feature.
- `reqwest` has `system-proxy` in its default features and `socks` as an option ([manifest](https://docs.rs/crate/reqwest/0.13.5/source/Cargo.toml.orig)).
- Neither was found to offer file resume as a feature. The test program did it by hand: send `Range`, append on `206`, truncate on `200`. A real downloader also has to handle an already-complete file (`416`) and a file that changed on the server (checksum or `If-Range`); neither case was tested.

### CPU floor of graviola

The [README](https://docs.rs/crate/graviola/0.4.6/source/README.md) requires `aes`, `sha2`, `pmull`, `neon` on ARM64 and says this excludes Raspberry Pi 4 and earlier; on x86-64 it requires `aes`, `ssse3`, `avx`, `avx2`, `adx`, `bmi2`, `pclmulqdq` (roughly 2013 and later). The check is an `assert!`, so an unsupported CPU gets a panic, not a fallback ([x86-64](https://docs.rs/crate/graviola/0.4.6/source/src/low/x86_64/cpu.rs#228), [ARM64](https://docs.rs/crate/graviola/0.4.6/source/src/low/aarch64/cpu.rs#206)). Current speech model CPU requirements were not checked against this.

### Shelling out to `curl`

Needs no TLS code in the binary. The command-line tool gives redirects (`-L`), resume (`-C -`), proxy variables, system certificates and `--proto '=https'` ([manual](https://curl.se/docs/manpage.html)). A run with `curl -C -` on the same truncated file returned `206` and an identical result (curl 8.18.0). Costs: `curl` becomes a runtime dependency (the current install script already uses it), progress and errors come back as text and exit codes, and behaviour varies with the installed version.

### Not tested

`minreq` 3.0.0, `attohttpc` 0.32.0, `isahc` 2.0.2, plain `hyper`.

## Audio decoding

### Build results

[`symphonia` 0.6.1](https://docs.rs/crate/symphonia/0.6.1) with `default-features = false` and `wav pcm flac mp3 aac isomp4 ogg vorbis mkv`; [`rubato` 5.1.1](https://docs.rs/crate/rubato/5.1.1) (default features) for resampling.

| Option | C code | x86-64 musl | ARM64 musl | Added x86-64 | Added ARM64 |
| --- | --- | --- | --- | --- | --- |
| symphonia | none | pass | pass | +1,697,408 | +1,530,952 |
| symphonia + `alac`, `adpcm` | none | pass | pass | +1,737,664 | +1,564,520 |
| symphonia + rubato | none | pass | pass | +2,731,392 | +1,998,376 |
| ... + [`symphonia-opus` 0.1.3](https://docs.rs/crate/symphonia-opus/0.1.3) | none | pass | pass | +3,027,392 | +2,235,112 |
| ... + [`symphonia-adapter-opus-rs` 0.1.1](https://docs.rs/crate/symphonia-adapter-opus-rs/0.1.1) (`ruopus` 0.1.2) | none | pass | pass | +3,822,528 | +2,538,856 |
| ... + [`symphonia-adapter-libopus` 0.3.0](https://docs.rs/crate/symphonia-adapter-libopus/0.3.0) (`opusic-sys` 0.7.9, `bundled`) | C + CMake | **fail** | **fail** | | |
| same, with `CC`/`CXX` = clang, no sysroot | C + CMake | pass | **fail** | +2,933,032 | |

The `libopus` failures: `failed to find tool "<arch>-linux-musl-gcc"` (and `-g++`); with clang on ARM64, `'gnu/stubs-32.h' file not found`.

### Decode results by format (x86-64, run)

A 3-second stereo 44.1 kHz sweep was encoded with ffmpeg 8.1.4, decoded, downmixed to mono, resampled to 16 kHz where the build had `rubato`, and compared with ffmpeg's decode of the same file.

| Input | Result | Note |
| --- | --- | --- |
| WAV (16, 24, float32) | decodes | |
| WAV (MS ADPCM) | needs `adpcm` feature | decodes with it |
| FLAC | decodes | |
| MP3 | decodes | encoder delay trimmed |
| AAC-LC, ADTS `.aac` | decodes | |
| AAC-LC, `.m4a` | decodes | 1,024 priming samples at the start are **not** trimmed |
| ALAC `.m4a` | needs `alac` feature | decodes with it |
| AAC-LC in MP4 with video | decodes | audio track is picked |
| HE-AAC ([FATE `al_sbr_cm_48_2.mp4`](https://fate-suite.ffmpeg.org/aac/al_sbr_cm_48_2.mp4)) | **half rate** | 24 kHz core only, same duration; SBR is lost |
| HE-AAC v2 ([FATE `al_sbr_ps_06_new.mp4`](https://fate-suite.ffmpeg.org/aac/al_sbr_ps_06_new.mp4)) | **fails** | `Unsupported("common (mp4a): program config element")` |
| Ogg Vorbis, WebM Vorbis | decodes | |
| Ogg Opus, WebM Opus, Opus in MP4 | **fails without an Opus decoder** | `unsupported audio codec`; decodes with each of the three adapters |
| WebM Opus with video | decodes with an adapter | |
| WebM written to a pipe (no sizes) | all audio decodes, then an error | `next_packet` returns `UnexpectedEof` instead of the normal end, so the caller must treat that as end of file |

The sweep compared at 88 dB signal-to-noise or better against ffmpeg for lossless and main lossy formats at native rate. After resampling, FLAC matched ffmpeg's resampler to 66 dB once a 0.18-sample offset was compensated.

Opus adapters compared:

| | `symphonia-opus` | `...-opus-rs` | `...-libopus` |
| --- | --- | --- | --- |
| Full-band Opus vs ffmpeg | 111 dB | 111 dB | 111 dB |
| Low-bitrate voice (SILK) | 18 dB | 18 dB | 18 dB |
| Ogg pre-skip | **not trimmed** (312 extra samples at 48 kHz) | trimmed | trimmed |

All three scored the same on the voice file, which suggests the gap is in the reference decoder or resampler, not in one adapter. One sweep per mode is not a conformance test; the RFC 8251 test vectors were not run.

### Opus and HE-AAC: what closing the gaps would need

| Route | Needs | State |
| --- | --- | --- |
| `libopus` adapter | musl C/C++ toolchain per target, CMake | reference codec; adapter repo pushed 2026-11 |
| `symphonia-opus` | nothing | first release 2026-11-12; packages [Symphonia PR #398](https://github.com/pdeljanov/Symphonia/pull/398), not merged into 0.6.1; documents an [MP4 output-gain caveat](https://docs.rs/crate/symphonia-opus/0.1.3/source/README.md) |
| `symphonia-adapter-opus-rs` | nothing | first release 2026-08; few downloads; pins `ruopus` 0.1 while 0.2.0 exists |
| Standalone pure-Rust decoders ([`opus-decoder`](https://crates.io/crates/opus-decoder), [`rusty-opus`](https://crates.io/crates/rusty-opus), [`opus-pure`](https://crates.io/crates/opus-pure), [`unsafe-libopus`](https://crates.io/crates/unsafe-libopus)) | own adapter code | not tested; `unsafe-libopus` last pushed 2024-11 |
| HE-AAC: [`symphonia-adapter-fdk-aac`](https://crates.io/crates/symphonia-adapter-fdk-aac) | C toolchain | not tested; the FSF says the [FDK AAC license is GPL-incompatible](https://www.gnu.org/licenses/license-list.html#fdk) |
| HE-AAC: [`rusty_aac`](https://crates.io/crates/rusty_aac) | own integration | pure Rust, claims HE-AAC v1/v2; first release 2026-07; not tested |

### Resamplers

`rubato` is pure Rust, built on both targets, and was updated in 2026-12. Not tested: `dasp` (last release 2020), `samplerate` (binds C libsamplerate, last release 2021). `tinyasr` input today is 16 kHz mono.

Also not tested: single-format crates `hound` (WAV), `claxon` (FLAC, last release 2020), `lewton` (Vorbis, 2021), `nanomp3`, `puremp3`, `minimp3` (C). `symphonia` covers all of these formats.

### Shelling out to `ffmpeg`

`ffmpeg -i FILE -f s16le -ac 1 -ar 16000 -` produces what the model consumes and was used here on Opus input. It covers every format above, including HE-AAC and video containers, adds nothing to the binary, and needs no C toolchain. Costs: a large runtime dependency the user must install, codec support that differs between distribution builds (not verified per distribution), and error handling through text and exit codes. FFmpeg is [LGPL 2.1+, or GPL 2+ with optional parts](https://github.com/FFmpeg/FFmpeg/blob/n8.0/LICENSE.md). Running it as a separate program does not link it into Micscribe.

A hybrid is also possible: decode in-process and call `ffmpeg` only for what Symphonia rejects. HE-AAC v1 would not be rejected; it decodes silently at half rate.

## License compatibility with GPL-3.0-or-later

Licenses of every crate in the tested dependency trees were listed with `cargo tree`.

| License | Where | GPL-3.0-or-later |
| --- | --- | --- |
| MIT, BSD-3-Clause, ISC, Zlib, 0BSD, Unicode-3.0 | most crates, `ruopus`, `libopus` bindings | permissive |
| Apache-2.0 (often `OR MIT`) | `rustls`, `ureq`, OpenSSL 3 | [compatible with GPLv3](https://www.gnu.org/licenses/license-list.html#apache2) |
| MPL-2.0 | `symphonia`, `symphonia-opus` | [compatible via section 3.3](https://www.gnu.org/licenses/license-list.html#MPL-2.0); no "Incompatible With Secondary Licenses" notice in their Rust sources |
| Apache-2.0 AND ISC | `ring` | compatible terms |
| CDLA-Permissive-2.0 | `webpki-roots` | [the text](https://cdla.dev/permissive-2-0/) only asks that the agreement travel with shared data; **the FSF list does not mention it**, so compatibility is not confirmed by a primary source |

This is not legal advice. Patent status of AAC and MP3 was not researched.

## Maintenance state

From the crates.io and GitHub APIs on 2026-12-23:

- Pushed within the last three weeks, not archived: `ureq`, `reqwest`, `rustls`, `rustls-platform-verifier`, `graviola`, `ring`, `aws-lc-rs`, `rustls-rustcrypto`, `rubato`, `Symphonia`.
- `graviola`: young and small (about 0.9 M downloads in 90 days against 300 M for `ring`), mainly [one author's repository](https://github.com/ctz/graviola).
- `rustls-rustcrypto`: its [README](https://github.com/RustCrypto/rustls-rustcrypto/blob/69e771683955d7b32c96b11908e9a9b00f0d51fe/README.md) says "USE THIS AT YOUR OWN RISK! DO NOT USE THIS IN PRODUCTION".
- Pure-Rust Opus adapters: months or weeks old, single-digit stars for `symphonia-opus`.

## Open facts

- No ARM64 binary was run.
- Whether `graviola`'s CPU floor matters depends on which ARM64 and old x86-64 machines Micscribe must support, and on what the speech model itself requires.
- Real proxy servers, SOCKS, `416` handling and very large downloads were not tested.
- Real-world files (phone voice memos, browser `MediaRecorder` output, chained Ogg, damaged files) were not tested; inputs were generated or FATE samples.
- Pure-Rust Opus correctness beyond two sweeps is unverified.
- Decode speed and memory use were not measured.
- CDLA-Permissive-2.0 inside a GPL-3.0-or-later binary is unconfirmed.
- Release-profile tuning (LTO, `opt-level`) could change all sizes; not measured.
