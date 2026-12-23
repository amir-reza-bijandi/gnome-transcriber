# What the candidate packaging channels require

Checked 2026-12-23. Claims cite official documentation or the channel's own source code. "Inference" marks a conclusion drawn from the sources rather than stated by them; "unverified" marks what was not checked. Nothing was published, registered or reserved.

## Short answer

| Channel | Hard blocker for Micscribe as described | Main conditions | How a new version reaches users |
| --- | --- | --- | --- |
| COPR | None found | Network is off during builds by default, so vendor the crates or turn it on; needs a spec file and a Fedora account | `dnf upgrade` after a rebuild; webhooks can rebuild on tags |
| AUR | None found | Must support x86_64; `-bin` suffix for prebuilt binaries, `-git` for VCS builds | Maintainer bumps `pkgver`; users update AUR packages themselves |
| crates.io | None with released `tinyasr` 0.1.0; yes if Micscribe needs code only on `tinyasr` Git main | No Git dependencies; `.crate` at most 10 MB; versions are permanent | User runs `cargo install` again |
| extensions.gnome.org | The extension must not ship the binary | External binaries "strongly discouraged"; no rule found on showing an install command or on downloading data | Each upload is reviewed, then GNOME Shell updates automatically |

For the minimum version requirement: the channels update independently, and extensions.gnome.org can update the extension before a user's Micscribe is updated (inference). The extension therefore has to check the version at run time and tell the user what to do.

## COPR

Sources: [Copr user documentation](https://docs.copr.fedorainfracloud.org/user_documentation.html), pinned source [`user_documentation.rst`](https://github.com/fedora-copr/copr/blob/27bbd394f11211463f2eca5a6f8ca4d368b15b4b/doc/user_documentation.rst?plain=1).

**Requirements**

- A Fedora (FAS) account, a project, and a source RPM or a spec file. Sources can be uploaded, fetched by URL, or built from Git with `rpkg`, `tito`, `.copr/Makefile` (`make srpm`) or a [custom script](https://docs.copr.fedorainfracloud.org/custom_source_method.html) ([build source types](https://github.com/fedora-copr/copr/blob/27bbd394f11211463f2eca5a6f8ca4d368b15b4b/doc/user_documentation.rst?plain=1#L97)).
- Content rules: licenses must be on Fedora's allowed list, plus the Fedora code of conduct and the law. Fedora Packaging Guidelines are recommended, **not** required ([What I can build in Copr](https://github.com/fedora-copr/copr/blob/27bbd394f11211463f2eca5a6f8ca4d368b15b4b/doc/user_documentation.rst?plain=1#L886-L930)). GPL-3.0-or-later is on the allowed list (unverified: not looked up on the list itself).
- Packages that download **proprietary** content at build time are not allowed, even if it is not shipped ([same section](https://github.com/fedora-copr/copr/blob/27bbd394f11211463f2eca5a6f8ca4d368b15b4b/doc/user_documentation.rst?plain=1#L923-L930)). The rule is about build time; no rule on run-time model downloads was found.
- `x86_64` and `aarch64` builders are both offered ([powerful builders](https://github.com/fedora-copr/copr/blob/27bbd394f11211463f2eca5a6f8ca4d368b15b4b/doc/user_documentation/powerful_builders.rst?plain=1#L23)).

**Online or vendored dependencies**

- Builds have no network unless enabled per project or per build; `copr-cli create --enable-net` defaults to `off` ([CLI source](https://github.com/fedora-copr/copr/blob/27bbd394f11211463f2eca5a6f8ca4d368b15b4b/cli/copr_cli/main.py#L1414-L1415)). With it on, Cargo can fetch crates during the build (inference).
- The source-generation step of the custom method has network access either way ([custom source method](https://docs.copr.fedorainfracloud.org/custom_source_method.html)), so it can create a vendor tarball.
- For reference only, since COPR does not require it: [Fedora's Rust guidelines](https://docs.fedoraproject.org/en-US/packaging-guidelines/Rust/) prefer packaged crates over bundled ones, allow vendor tarballs with `%cargo_prep -v vendor` and a `%cargo_vendor_manifest` license file, and allow a Git snapshot as an extra source when a crate is not on crates.io. `rust2rpm` generates the spec.

**Automatic rebuilds and versions**

- For an SCM package with auto-rebuild checked, a GitHub, GitLab, Bitbucket or custom webhook rebuilds on push; tag-triggered rebuilds expect tags named `PKGNAME-VERSION[-RELEASE]`, or the package name in the webhook URL ([Webhooks](https://github.com/fedora-copr/copr/blob/27bbd394f11211463f2eca5a6f8ca4d368b15b4b/doc/user_documentation.rst?plain=1#L295-L332)).
- Version and release come from the spec. Old builds are pruned: one build per package is kept indefinitely and the rest for 14 days; Pulp-backed projects keep the 5 newest successful builds instead ([retention](https://github.com/fedora-copr/copr/blob/27bbd394f11211463f2eca5a6f8ca4d368b15b4b/doc/user_documentation.rst?plain=1#L1034-L1090)). Old versions cannot be relied on to stay available.
- Each Fedora release and architecture is a separate build target (chroot) chosen by the project owner. Micscribe's edition 2024 needs Rust 1.85 or newer ([edition guide](https://doc.rust-lang.org/edition-guide/rust-2024/index.html)); older targets such as EPEL were not checked (unverified).

## AUR

Sources: [AUR submission guidelines](https://wiki.archlinux.org/title/AUR_submission_guidelines), [PKGBUILD](https://wiki.archlinux.org/title/PKGBUILD), [Arch package guidelines](https://wiki.archlinux.org/title/Arch_package_guidelines), and the Arch developer manual's [Rust](https://gitlab.archlinux.org/archlinux/developer-manual/-/blob/a01605158d986dc88fc1ba4ca9fdf8b4b9f75d0c/content/package-guidelines/rust.md) and [VCS](https://gitlab.archlinux.org/archlinux/developer-manual/-/blob/a01605158d986dc88fc1ba4ca9fdf8b4b9f75d0c/content/package-guidelines/vcs.md) guidelines.

**Requirements** ([submission guidelines](https://wiki.archlinux.org/title/AUR_submission_guidelines))

- An SSH key on an AUR account; a Git repository with `PKGBUILD`, a regenerated `.SRCINFO`, and pushes to `master`.
- Not a duplicate of an official or existing AUR package; useful to more than a few people.
- Packages that do not support `x86_64` are not allowed. `aarch64` may be listed in addition; official Arch is x86_64 only and ARM64 is Arch Linux ARM ([PKGBUILD `arch`](https://wiki.archlinux.org/title/PKGBUILD#arch)).
- A license for the package sources is asked for; 0BSD is encouraged. This covers the `PKGBUILD`, not Micscribe.

**Naming**

- `micscribe`: builds a released version from source, no suffix.
- `micscribe-bin`: prebuilt binaries when sources are available **must** use `-bin`.
- `micscribe-git`: VCS builds not tied to a release take `-git`; they declare `conflicts`/`provides` for the base package ([VCS guidelines](https://gitlab.archlinux.org/archlinux/developer-manual/-/blob/a01605158d986dc88fc1ba4ca9fdf8b4b9f75d0c/content/package-guidelines/vcs.md)).
- All three names returned no result from the AUR RPC on 2026-12-23 ([query](https://aur.archlinux.org/rpc/v5/info?arg%5B%5D=micscribe&arg%5B%5D=micscribe-bin&arg%5B%5D=micscribe-git)).

**Building Rust**

- `cargo fetch --locked` in `prepare()`, then `cargo build --frozen --release` in `build()`; the package is named after the binary and installed to `/usr/bin` ([Rust guidelines](https://gitlab.archlinux.org/archlinux/developer-manual/-/blob/a01605158d986dc88fc1ba4ca9fdf8b4b9f75d0c/content/package-guidelines/rust.md)). This needs a committed, current `Cargo.lock`. Git dependencies pinned in the lock file are fetched by the same step (inference).
- GPL-3.0-or-later is referenced by SPDX identifier; its text comes from the `licenses` package ([PKGBUILD `license`](https://wiki.archlinux.org/title/PKGBUILD#license)).
- Per-architecture sources and checksums (`source_x86_64`, `source_aarch64`, `sha256sums_…`) suit a `-bin` package ([PKGBUILD `source`](https://wiki.archlinux.org/title/PKGBUILD#source)). That needs release assets with stable URLs.

**Versions and updates**

- `pkgver` matches upstream and cannot contain a hyphen; replace it with an underscore. `pkgrel` counts packaging-only changes ([PKGBUILD `pkgver`](https://wiki.archlinux.org/title/PKGBUILD#pkgver)).
- The maintainer updates `pkgver` for each release. VCS packages derive it with `pkgver()` and get no commits for upstream changes alone.
- pacman does not update AUR packages; keeping them current is the user's job ([AUR FAQ](https://wiki.archlinux.org/title/Arch_User_Repository)).

## crates.io

Sources: [Cargo book: publishing](https://doc.rust-lang.org/cargo/reference/publishing.html), [specifying dependencies](https://doc.rust-lang.org/cargo/reference/specifying-dependencies.html), [`cargo install`](https://doc.rust-lang.org/cargo/commands/cargo-install.html), [crates.io policies](https://crates.io/policies).

**Git dependencies**

- A published package cannot depend on code outside crates.io (dev-dependencies excepted). A dependency may give both `git` and `version`: Git is used locally, the registry version once published ([multiple locations](https://doc.rust-lang.org/cargo/reference/specifying-dependencies.html#multiple-locations)). So code that exists only on `tinyasr` Git main cannot be used in a published Micscribe.
- Today's `helper/` has two Git dependencies, `tinyasr` and `tinylid`; `tinylid` is not on crates.io ([API: no such crate](https://crates.io/api/v1/crates/tinylid)).
- The published [`tinyasr` 0.1.0](https://crates.io/crates/tinyasr) already exports a `lid` module (checked in the [downloaded crate](https://static.crates.io/crates/tinyasr/tinyasr-0.1.0.crate), `src/lib.rs`), and its [README](https://github.com/dkaraush/tinyasr/blob/b73ffea21edba35461d3d651cb6f12960325fe7a/README.md) says language identification is part of the library. So moving to it can drop `tinylid` (inference; API equivalence not checked).
- Git main was 7 commits past the revision 0.1.0 records, including "supported context biasing" and a language detection speed-up, and `Cargo.toml` still says 0.1.0 ([compare](https://github.com/dkaraush/tinyasr/compare/fd0f28d69037f8910ae432377334c790bdc21016...b73ffea21edba35461d3d651cb6f12960325fe7a)). Custom vocabulary would depend on a new upstream release (inference).
- COPR and the AUR do not have this restriction.

**Included files and size**

- Files ignored by version control are left out; `include` or `exclude` narrows the set; `cargo package --list` shows it. The `.crate` limit is 10 MB ([packaging a crate](https://doc.rust-lang.org/cargo/reference/publishing.html#packaging-a-crate)). The 30–40 MB models cannot be in the crate, which matches downloading them at run time.
- `license` or `license-file`, `description`, `homepage`, `repository` and `readme` should be filled in; a verified email is needed ([publishing](https://doc.rust-lang.org/cargo/reference/publishing.html)).

**Names**

- First come, first served. Names are ASCII alphanumerics, `-` and `_`, start with a letter, at most 64 characters, and some are reserved ([manifest `name`](https://doc.rust-lang.org/cargo/reference/manifest.html#the-name-field), [validation code](https://github.com/rust-lang/crates.io/blob/895ffdd123e69d973963444ad74edf5a79e2f41a/crates/crates_io_validation/src/lib.rs#L108)). `-` and `_` and letter case do not distinguish names ([`canon_crate_name`](https://github.com/rust-lang/crates.io/blob/895ffdd123e69d973963444ad74edf5a79e2f41a/migrations/20150319224700_dumped_migration_93/up.sql)).
- There is **no reservation**. A crate that exists only to hold a name, without real functionality or development, is name squatting and may be removed; trading names is banned ([policies](https://crates.io/policies)).
- `micscribe` did not exist on crates.io on 2026-12-23 ([API](https://crates.io/api/v1/crates/micscribe)). If the library is published separately, it needs its own name and must be published before the program that depends on it (inference).

**Versions and updates**

- SemVer with three numeric parts ([manifest `version`](https://doc.rust-lang.org/cargo/reference/manifest.html#the-version-field)). A published version is permanent; `cargo yank` blocks new dependencies on it but deletes nothing ([publishing](https://doc.rust-lang.org/cargo/reference/publishing.html#cargo-yank)). Whole crates can be deleted only under narrow conditions ([policies](https://crates.io/policies#package-ownership)).
- `cargo install` compiles on the user's machine, so users need a Rust toolchain. It installs to `~/.cargo/bin` by default, uses the packaged `Cargo.lock`, and reinstalls only when run again ([`cargo install`](https://doc.rust-lang.org/cargo/commands/cargo-install.html)). Whether GNOME Shell's `PATH` includes `~/.cargo/bin` was not established; the extension may need to look there explicitly (inference).

## extensions.gnome.org

Sources: [review guidelines](https://gjs.guide/extensions/review-guidelines/review-guidelines.html) (pinned [source](https://gitlab.gnome.org/World/javascript/gjs-guide/-/blob/0102900bf44c26cdf496faa907771e18ad0b3801/docs/extensions/review-guidelines/review-guidelines.md)), [best practices](https://gjs.guide/extensions/review-guidelines/best-practices.html), [metadata anatomy](https://gjs.guide/extensions/overview/anatomy.html), and the [website source](https://gitlab.gnome.org/Infrastructure/extensions-web/-/tree/6eb6c127bccf02dfb61f3593bc4a8340de113d03).

### External binaries and scripts

The [Scripts and Binaries](https://gjs.guide/extensions/review-guidelines/review-guidelines.html#scripts-and-binaries) section says:

> Use of external scripts and binaries is strongly discouraged. In cases where this is unavoidable for the extension to serve it's purpose, the following rules must be adhered to:
>
> - Extensions **MUST NOT** include binary executables or libraries
> - Processes **MUST** be spawned carefully and exit cleanly
> - Scripts **MUST** be written in GJS, unless absolutely necessary
> - Scripts must be distributed under an OSI approved license

- Requiring a separately installed program is allowed, subject to a reviewer accepting that it is unavoidable (inference from the wording).
- The binary must not be in the submitted ZIP. The site's static analyzer reports this as an error ([rule `EGO_P_005`](https://gitlab.gnome.org/Infrastructure/extensions-web/-/blob/6eb6c127bccf02dfb61f3593bc4a8340de113d03/shexli/shexli/spec.py#L207)). The extension on `origin/main` looks for the helper inside its own directory, so that layout could not be submitted.

### Installing modules and showing an install command

> Extensions may install modules from well-known services such as `pip`, `npm` or `yarn` but **MUST** require explicit user action. For example, the extension preferences may include a page which describes the modules to be installed with a button.

- No guideline mentions `curl | bash`, copying a command to the clipboard, or installing a binary from a GitHub release. **Whether reviewers accept the current copy-a-command row could not be established.**
- The command is run by the user in a terminal, not by the extension, and the user acts explicitly (matching the clause above). A release download is not one of the "well-known services" named, and the script is Bash, not GJS; whether either matters to a reviewer is open.

### Downloads

- No rule was found on downloading data such as speech models at run time. The guidelines ban [telemetry](https://gjs.guide/extensions/review-guidelines/review-guidelines.html#do-not-use-telemetry-tools), and note under [Code of Conduct](https://gjs.guide/extensions/review-guidelines/review-guidelines.html#code-of-conduct) that extensions "may be used to download, access or operate on external content". With model downloads moving into Micscribe, the extension only drives them.

### Subprocesses

- The only binding rules found: processes must be spawned carefully and exit cleanly (above); privileged ones must use `pkexec` and must not be user-writable ([rule](https://gjs.guide/extensions/review-guidelines/review-guidelines.html#privileged-subprocess-must-not-be-user-writable)). Micscribe needs no privileges. Objects, signals and sources must be cleaned up in `disable()`, so the child process should be stopped there too (inference).
- [Best practices](https://gjs.guide/extensions/review-guidelines/best-practices.html#subprocesses-and-d-bus-communication) advise avoiding external shell commands, preferring D-Bus for external background processes, and say heavy work "should be offloaded to a separate app as a dependency and communicating via D-Bus". This is advice with "should", not a listed rule. The planned pipe protocol is not D-Bus.
- The analyzer flags synchronous subprocess calls in Shell code ([`spec.py`](https://gitlab.gnome.org/Infrastructure/extensions-web/-/blob/6eb6c127bccf02dfb61f3593bc4a8340de113d03/shexli/shexli/spec.py#L436)).

### Other rules that apply to this extension

- Clipboard access **must** be declared in the description, data must not be shared with third parties without user action, and there must be no default shortcuts for clipboard data ([rule](https://gjs.guide/extensions/review-guidelines/review-guidelines.html#clipboard-access-must-be-declared)). The analyzer marks `St.Clipboard` use for manual review.
- Submissions showing signs of being AI-generated (unnecessary code, inconsistent style, imaginary APIs, prompt-like comments) are rejected; the author should be able to explain the code ([rule](https://gjs.guide/extensions/review-guidelines/review-guidelines.html#extensions-must-not-be-ai-generated)).
- Extensions found fundamentally broken when tested are rejected ([rule](https://gjs.guide/extensions/review-guidelines/review-guidelines.html#extensions-must-be-functional)). How a reviewer treats one that does nothing until Micscribe is installed is unverified; a clear "missing" state is prudent (inference).
- JavaScript must be readable and unminified, including transpiled TypeScript. License must be GPL-2.0-or-later compatible; GPL-3.0-or-later is named as acceptable. Trademarked content needs permission.

### Names and UUIDs

- `name` "should not conflict with another extension if possible"; a fork must use a unique name ([metadata rules](https://gjs.guide/extensions/review-guidelines/review-guidelines.html#metadata-json-must-be-well-formed)).
- `uuid` is `extension-id@namespace`, using letters, numbers, `.`, `_`, `-`; the namespace must not be `gnome.org` and should be one you control, such as `username.github.io` ([anatomy](https://gjs.guide/extensions/overview/anatomy.html#uuid)). The site enforces the character set and a unique UUID ([`models.py`](https://gitlab.gnome.org/Infrastructure/extensions-web/-/blob/6eb6c127bccf02dfb61f3593bc4a8340de113d03/sweettooth/extensions/models.py#L44-L55)). Changing the UUID therefore creates a different extension (inference).
- `url` should point to a GitHub or GitLab repository.
- On 2026-12-23 the site had no extension with UUID `transcriber@arb`, and a search for "micscribe" showed no extension by that name. No UUID can be reserved without uploading (inference; no reservation feature was found).

### Versions

- `version` is set by the website as an increasing integer and should not be set by developers; `version-name` is the visible string (1–16 letters, digits, spaces, periods) ([anatomy](https://gjs.guide/extensions/overview/anatomy.html#version)). GNOME Shell may upgrade or downgrade installed extensions automatically.
- Every upload is submitted for review ([upload page source](https://gitlab.gnome.org/Infrastructure/extensions-web/-/blob/6eb6c127bccf02dfb61f3593bc4a8340de113d03/sweettooth/extensions/templates/extensions/upload.html#L13)), so the extension's release date is not fully under the author's control. A Micscribe release that a new extension version requires should be available in every channel first (inference).
- `shell-version` may list only stable releases and at most one development release.

## Open facts

- Whether extensions.gnome.org reviewers accept a displayed `curl | bash` command. Only a submission or a question in the extensions Matrix room would settle it.
- Whether distribution packages or `cargo install` change that judgement; the guidelines say nothing about either.
- When `tinyasr` will publish the newer Git main features to crates.io.
- Whether Micscribe actually builds in COPR and `makepkg` on x86_64 and ARM64; no build was run.
- Whether GNOME Shell's `PATH` covers `~/.cargo/bin` and `~/.local/bin` on the target distributions.
- Licenses of individual speech models were not reviewed. None of the channels would ship them under the described design.
