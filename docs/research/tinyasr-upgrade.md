# What upgrading tinyasr changes

Compared: the pinned `tinyasr` [`074a327`](https://github.com/dkaraush/tinyasr/tree/074a32767c4e9a1088355399156372b38ee09354) and `tinylid` [`dc720ee`](https://github.com/dkaraush/tinylid/tree/dc720ee2289ff0cbf5959a888294be1b928ac072), current `main` [`b73ffea`](https://github.com/dkaraush/tinyasr/tree/b73ffea21edba35461d3d651cb6f12960325fe7a) (2026-12-23), and [crates.io `tinyasr` 0.1.0](https://crates.io/crates/tinyasr/0.1.0).

## Short answer

- **The upgrade is small for the helper.** A copy of `helper/` pointed at `main`, with `tinylid::` renamed to `tinyasr::lid::`, fails `cargo check --all-targets` with exactly two errors: `Transcription::new` no longer takes audio, and `Event::Replace` is not matched.
- **Old packs still load.** All 12 official packs of the pinned commit are byte-identical on `main`, and they and Shenava Rizeh v1.6 loaded and transcribed with `main`.
- **Use a git revision, not crates.io 0.1.0.** The published crate lacks context biasing, `load_file` and the push-based file API.
- **New for users:** paragraphs (needs an extra 700 KB model), custom vocabulary, bounded-audio-memory file transcription, 26 more packs, a larger language-ID model, and speech-only input for language ID.
- **Not fixed:** a live session's memory still grows during silence (about 3.7 MiB per minute, same as the pinned version).

## 1. Features since the pin

| Feature | What the user or client gets | Source |
| --- | --- | --- |
| Push-based file transcription | `Transcription::new(models, langs, beam)`, then `push`, `finish`, iterate; words arrive sentence by sentence and old audio is dropped. Upstream claims about 1.6-2.5 MiB of audio RAM (not measured here). | [file.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/file.rs#L56-L229), [commit f8b2a9b](https://github.com/dkaraush/tinyasr/commit/f8b2a9b) |
| Paragraphs and line breaks | Needs `tinypar.tpar` (`set_para`, `set_para_file`); only for text of 300 characters or more. Breaks are separate words `"\n"` or `"\n\n"` with `join = true`. | [lib.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/lib.rs#L158-L183), [tinypar.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/tinypar.rs#L25), [tinypar.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/tinypar.rs#L835-L850) |
| `Event::Replace` | Live only: at `finish`, with paragraphing on, replaces **all** committed words of the session with the reformatted text. | [session.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/session.rs#L215-L222) |
| Custom vocabulary | `set_context` (weighted free text, rare words extracted) and `set_context_phrases` (explicit hotwords) on `Session` and `Transcription`; default score 1.3. Applies to the full-context passes, not the greedy streaming text. At most 32 extracted phrases; an explicit phrase must encode to 2-12 tokens. Effect on accuracy not tested here. | [context.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/context.rs#L17-L110), [session.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/session.rs#L142-L165) |
| `Models::load_file` | Loads an uncompressed `.tzf` from disk one tensor at a time. Lower peak memory is the upstream claim (not measured). | [lib.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/lib.rs#L148-L156) |
| Language ID in the same crate | `tinyasr::lid`; new `from_file`, `set_vad` + `speech` (drops music and silence before detection), and explicit `set_threads` + `predict_parallel`. | [lid/mod.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/lid/mod.rs#L314-L490) |
| Larger language-ID model | 79 output codes (78 languages + `other`) instead of 60; Kurdish codes are `ku-Sorani` and `ku-Kurmanji`. | observed below, [lid/mod.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/lid/mod.rs#L995-L1001) |
| 26 new packs | See the pack table. | [models/](https://github.com/dkaraush/tinyasr/tree/b73ffea21edba35461d3d651cb6f12960325fe7a/models) |
| Speed and memory | Upstream claims: language ID 2.5x faster on arm64, transcription up to 1.6x faster, model load 1.3x faster, lower RAM. None measured here. | [commit f8b2a9b](https://github.com/dkaraush/tinyasr/commit/f8b2a9b) |
| Library version | `version()` returns 9 (was 7): adds Zapformer models and the `tinypar` format. | [lib.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/lib.rs#L73-L80), [pinned lib.rs](https://github.com/dkaraush/tinyasr/blob/074a32767c4e9a1088355399156372b38ee09354/src/lib.rs) |

Already present at the pin, so not gained by upgrading: live sessions with partial and commit events, word timestamps, language restriction (`langs`), `Eou` events (documented as diagnostics), `Vad`, beam width, `low_cpu`, `set_threads` ([pinned lib.rs](https://github.com/dkaraush/tinyasr/blob/074a32767c4e9a1088355399156372b38ee09354/src/lib.rs)), and `lid` probability restriction ([tinylid lib.rs](https://github.com/dkaraush/tinylid/blob/dc720ee2289ff0cbf5959a888294be1b928ac072/src/lib.rs)).

### crates.io 0.1.0

Published 2026-12-16 from commit `fd0f28d` with a dirty tree (`.cargo_vcs_info.json` inside the [crate archive](https://crates.io/api/v1/crates/tinyasr/0.1.0/download)). It already has `lid`, `set_para`, `Event::Replace` and reports version 9, but it has **no** `set_context*`, **no** `load_file`/`set_para_file`, and `Transcription::new` still takes the whole audio. It ships no models. There is no `tinylid` crate on crates.io, and the repository has no tags or releases.

## 2. Compatibility of old packs and Shenava (observed)

Method: a throwaway Rust program built once against `main` and once against the pinned crates, x86_64 Linux, one thread, default options, `langs` empty (all of the pack's languages). `main` used `Models::load` from bytes, as the helper does; `load_file` also loaded every pack. VAD: `silero_vad.onnx` from the repository (unchanged since the pin). Shenava: the local file whose SHA-256 equals the one in [`catalog.ts`](https://github.com/amir-reza-bijandi/gnome-transcriber/blob/23cca4a87b1b27558b79ea787032ce84695cf1c9/src/core/catalog.ts) (`df181fd7...`).

Samples:

- **jfk**: [`samples/jfk.wav`](https://github.com/ggml-org/whisper.cpp/blob/v1.7.4/samples/jfk.wav) from whisper.cpp, 11 s English.
- **FLEURS** [`google/fleurs`](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd) (CC BY 4.0), dev split. Persian: `fa_ir` clip `10049006222377318397.wav`, reference «بزرگترین مسابقه سال در ماه دسامبر در زمین‌های چوگان «لاس کانیتاس» اتفاق می‌افتد.». English: `en_us` validation row 0 (id 1548). Other languages: the first clip of each `dev.tar.gz`.

| Pack | Sample | Output on `main` | Pinned version |
| --- | --- | --- | --- |
| `en-fa` | jfk | And so my fellow Americans, ask not what your country can do for you, ask what you can do for your country. | punctuation differs |
| `en-fa` | fa | بزرگترین مسابقه سال در ماه دسامبر در زمینهای چوگان لاس کانیگاس اتفاق می‌افتد. | identical |
| Shenava v1.6 | jfk | And so my fellow Americans ask not what your country can do for you. Ask what you can do for your country. | identical |
| Shenava v1.6 | fa | بزرگترین مسابقه سال در ماه دسامبر در زمینهای چوگان لاس کانیگاس اتفاق می‌افتد | identical |
| `en-ru-uk` | jfk | And so my fellow Americans. Ask not what your country can do for you, ask what you can do for your country. | identical |
| `en-es-it-pt` | jfk | And so my fellow Americans. Ask not what your country can do for you. Ask what you can do for your country. | identical |
| `en-km` | jfk | And so my fellow Americans ask not what your country can do for you ask what you can do for your country. | identical |
| `uz` | jfk | (same words as `en-km`) | identical |
| `fr-de` | fr | Il y a de nombreuses répercussions sociales et politiques telles que l'utilisation du système métrique, au passage de l'absolutisme au républicanisme, le nationalisme et la conviction que le pays appartient au peuple et non à un seul dirigeant. | identical |
| `ar` | ar | قام البرتغاليون بتدميرها وإعادة بنائها تحت اسم كذا برانكا، فقط ليهجروها بعد زلزال 1755. | identical |
| `hi-mr-ur` | hi | मेजरकिन खाना भूमध्य सागर में समान क्षेत्रों की तरह रोटी, सब्जियों और मांस विशेष रूप से सूअर का मांस पर आधारित है और जैतून के तेल का उपयोग करता है। | identical |
| `id-ms` | id | Ini adalah CEP, kelima marteli dalam empat tahun. | identical |
| `pl-cs-sk` | pl | Szerokie bulwary, przeszklone fronty budynków i nowoczesne galerie handlowe współistnieją z tradycyjnymi dachami krytymi czerwonymi dachówkami, ... niż v tradicim Turci. (tail drifts into Slovak) | tail differs slightly, same drift |
| `tr-az` | tr | Teknoloji çözümü sanal bir tur sunarak getirir. Öğrenciler müzedeki yapıları inceleyebilir, ... | identical |
| `zh` | cmn | 报告警告称，没有人能保证目前在伊拉克采取的任何行动，能够阻止宗派战争、不断增长的暴力或走向混乱。 | identical |

A live `Session` (512-sample pushes) with `en-fa` and Shenava on jfk and Persian gave the same words on both versions.

Language ID (top probability on jfk / FLEURS English / Persian): old model on either library 0.94 `en` / 0.95 `en` / 0.94 `fa`; new model on either library 0.89 `en` / 0.90 `en` / 0.97 `fa`. So the old library also reads the new model (except that it reports `kmr` where `main` says `ku-Kurmanji`).

With paragraphing on, audio built from repeated clips produced `"\n\n"` breaks in both file output and the `Replace` event for English. Live and file paragraph positions differed. A repeated single Persian sentence produced no break.

## 3. Packs on `main`

Sizes are bytes of the `.tzf.gz` in the GitHub repository; language codes were read with `Models::langs()` from each loaded file.

| Pack | Language codes | Size | Status |
| --- | --- | --- | --- |
| `ar` | ar ar-EG ar-Levantine ar-Gulf ar-IQ ar-MA ar-DZ ar-TN ar-LY ar-SD ar-YE ar-MR | 31,288,207 | unchanged since pin |
| `en-es-it-pt` | en es it pt | 32,201,841 | unchanged since pin |
| `en-fa` | en fa | 30,111,631 | unchanged since pin |
| `en-km` | en km | 30,127,841 | unchanged since pin |
| `en-ru-uk` | en ru uk | 33,400,935 | unchanged since pin |
| `fr-de` | fr de | 32,274,593 | unchanged since pin |
| `hi-mr-ur` | hi hi-Deva mr mr-Deva ur | 31,845,599 | unchanged since pin |
| `id-ms` | id ms | 31,307,751 | unchanged since pin |
| `pl-cs-sk` | pl cs sk | 31,813,790 | unchanged since pin |
| `tr-az` | tr az | 31,313,514 | unchanged since pin |
| `uz` | en uz-Latn uz-Latin-Russian uz-Cyrl | 34,192,850 | unchanged since pin |
| `zh` | zh-Hans zh-Hant | 37,248,441 | unchanged since pin |
| `am` | am | 36,730,123 | new |
| `be` | be | 36,771,925 | new |
| `bg-sr-hr-bs-sl-mk` | bg sr sr_latn hr bs sl mk | 36,792,926 | new |
| `bn` | bn | 35,834,382 | new |
| `el` | el | 35,845,004 | new |
| `fa` | fa | 35,815,700 | new |
| `gu-bn-pa-si-or-as` | gu bn pa si or as | 38,290,793 | new |
| `he` | he | 37,799,563 | new |
| `hu-fi-et` | hu fi et | 37,774,766 | new |
| `ja` | ja ja-Hira ja-Kana | 38,764,152 | new |
| `ka-hy` | ka hy | 36,813,389 | new |
| `kk-ky` | kk ky | 37,766,871 | new |
| `ko` | ko | 37,771,646 | new |
| `ku` | ku-Kurmanji ku-Sorani | 36,787,172 | new |
| `lt-lv` | lt lv | 36,807,639 | new |
| `mn` | mn | 36,715,471 | new |
| `my` | my | 35,838,550 | new |
| `nl-sv-no-da-is-af` | nl sv no-Bokmål no-Nynorsk da is af | 38,278,216 | new |
| `ro-sq` | ro sq | 36,809,390 | new |
| `ta-te-kn-ml` | ta te kn ml | 38,749,394 | new |
| `tg` | tg | 36,742,404 | new |
| `th-lo` | th lo | 36,804,890 | new |
| `tk` | tk | 36,778,359 | new |
| `tt-ba` | tt ba | 37,754,690 | new |
| `vi` | vi | 36,794,081 | new |
| `yue` | yue | 39,728,127 | new |

Other files:

| File | Size (gz) | Status |
| --- | --- | --- |
| `silero_vad.onnx.gz` | 1,936,861 | unchanged |
| `tinylid.bin.gz` | 3,878,012 (was 3,873,157) | **changed** |
| `tinypar.tpar.gz` | 714,848 | new |

### Hugging Face

[`TelegramMessenger/TinyASR`](https://huggingface.co/TelegramMessenger/TinyASR/tree/7a22af6ecb5b28aab96afb92be6b528b079a4d7d) (linked from the README) has a `models/` folder with the same 41 file names, plus float32 checkpoints and training code. `en-fa.tzf.gz` there is byte-identical to GitHub. `tinylid.bin.gz` differs in compression only (identical after decompression). Several other files differ in compressed size by a few bytes, so **checksums of the `.gz` files are host-specific**; their decompressed content was not compared.

## 4. Required helper changes

| File | Item | Change |
| --- | --- | --- |
| [`helper/Cargo.toml`](https://github.com/amir-reza-bijandi/gnome-transcriber/blob/23cca4a87b1b27558b79ea787032ce84695cf1c9/helper/Cargo.toml) | `[dependencies]` | Set `tinyasr` `rev` to `b73ffea21edba35461d3d651cb6f12960325fe7a`; delete `tinylid` (its `threads` feature has no replacement). |
| [`helper/src/engine.rs`](https://github.com/amir-reza-bijandi/gnome-transcriber/blob/23cca4a87b1b27558b79ea787032ce84695cf1c9/helper/src/engine.rs) | `Engine` (field `lid_model`), `Engine::load_models` | `tinylid::Model` → `tinyasr::lid::Model`. |
| same | `Engine::load_models`, `Engine::detect_language` | `tinylid` with `threads` multithreaded by itself; `main` needs `lid.set_threads(n)` and `predict_parallel`, otherwise language ID runs on one thread. `Mode` → `tinyasr::lid::Mode`. |
| same | `Engine::transcribe`, single-language branch | **Compile error.** `Transcription::new(models, &lang_filter, DEFAULT_BEAM)`, then `push(&rec.pcm)`, `finish()`, iterate. |
| same | `RecorderState::push_audio` | **Compile error.** Add an `Event::Replace` arm (replace `committed_words`). |
| same | `RecorderState::into_recording`, `Engine::transcribe` multilingual loop | Compile as they are (`if let Commit`) but would silently drop `Replace` if `tinypar` is ever set. |

No change needed: `main.rs`, `protocol.rs`, `audio.rs`, `meter.rs`. `format_words` already renders paragraph breaks correctly because the break words are marked `join`. Optional: `ensure_pack_loaded` could use `Models::load_file`, but only for uncompressed files (`read_model_file` also accepts `.gz`). `TINYASR_COMMIT` in `catalog.ts` need not move for the packs to work; moving it changes only the language-ID file among the files the catalog downloads.

## 5. Long silence in a live session

Prompted by [`tinyasr-python`'s live plan](https://github.com/yshalsager/tinyasr-python/blob/f903d95da90bd9a68358fd4f6903384907f52e89/docs/live-transcription.md), which caps sessions at 5 minutes. `main` does **not** fix this. A session keeps every frame in `aud`/`vf` and trims only when words are committed (`freeze` calls `trim`), so silence is never dropped ([session.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/session.rs#L266-L285), [L452](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/session.rs#L452), [L529](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/session.rs#L529)).

Measured resident memory, `en-fa`, silence pushed in 1 s pieces (unpaced):

| Run | 0 s | 300 s | 600 s | 900 s | after closing speech + `finish` |
| --- | --- | --- | --- | --- | --- |
| `main`, silence from the start | 50 | 80 | 97 | 117 | 115 MiB |
| pinned, silence from the start | 52 | 81 | 100 | 118 | 124 MiB |
| `main`, speech then silence | 60 | 87 | 105 | 123 | 240 MiB |
| pinned, speech then silence | 63 | 89 | 107 | 125 | 242 MiB |

The slope matches raw 16 kHz `f32` audio (3.66 MiB per minute). Words after the silence still carried correct times. The helper separately keeps the whole recording in `RecorderState::pcm` at the same rate. Upstream file mode does drop leading silence ([file.rs](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/src/file.rs#L271-L285)). No upstream issue about live silence growth was found in the [issue list](https://github.com/dkaraush/tinyasr/issues?q=is%3Aissue).

## Open facts

- Upstream speed and memory claims were not measured.
- Accuracy of context biasing and paragraph placement, especially for Persian, is untested.
- Only one short clip per pack: this shows loading and basic decoding, not equal accuracy.
- The 26 new packs were loaded but not used to transcribe.
- Two open upstream reports affect live dictation and were not reproduced here: [a first word lost after a commit](https://github.com/dkaraush/tinyasr/issues/30) and [a word nobody said appended after trailing silence](https://github.com/dkaraush/tinyasr/issues/29) (`sl`/`hr`/`bs`, `id`/`ms`).
- With several languages allowed, the reported `lang()` can be wrong for the audio (English jfk was reported as `ru`, `km`, `uz-Cyrl` by those packs, and Polish as `sk`), although the text was English or mostly Polish. Do not treat it as language detection.
- `main` moves fast (44 commits since the pin, about three weeks); any pin should be rechecked when the work starts.
