# Review conventions

The repository-specific criteria for judging a change, read by the Qodo code review
service alongside `.pr_agent.toml`. `SOURCERY.md` carries the same conventions for
Sourcery, which does not read this file; keep the two in step.

These are criteria, not a workflow. `AGENTS.md` owns the maintainer process and the
standing project policy; where the two differ, `AGENTS.md` governs. Process
instructions (branching, opening or merging a pull request, publishing a release) are
out of scope here and are deliberately not restated.

## 1. Localization

The user-visible copy lives in three dictionary sets with three different shapes. Know
which one a change touches before deciding whether something is missing.

- **Plugin control copy** — `src/client-messages.ts`.
  `MobileControlLocale = 'it' | 'en' | 'zh' | 'ja' | 'ko' | 'es' | 'fr' | 'de'`.
  The English dictionary defines `MessageKey = keyof typeof messagesEn`, and every
  locale table is typed `MessageTable = Record<MessageKey, string>` and asserted with
  `satisfies MessageTable`. The type system therefore already guarantees that a locale
  cannot omit a key: **do not report a "missing key" for this file** — the compiler
  rejects it before it can ship. The real risks are a translation that still reads as
  English, and a `%1$s`-style position or format token that does not match the English
  source.
- **Android App** — `apps/mobile/android/app/src/main/res/values/strings.xml` is the
  default set; `values-de`, `values-es`, `values-fr`, `values-it`, `values-ja`,
  `values-ko` and `values-zh-rCN` are the seven satellites. Eight sets in total.
- **Windows client** — `apps/windows/DshMobile.Win/Resources/Strings.resx` is the
  neutral set and it holds **Chinese**; there is deliberately **no** `Strings.zh.resx`.
  The seven satellites are `Strings.en`, `Strings.de`, `Strings.es`, `Strings.fr`,
  `Strings.it`, `Strings.ja` and `Strings.ko`. Eight sets in total, and the absent
  Chinese satellite file is expected — not a missing translation.

**Exception** — `packages/mobile-skill/locale/` holds only `en.json` and `zh.json`,
and only `meta` keys. Two languages by design. **Do not report this directory as six
missing translations.**

What the gates already cover:

- `npm run check:mobile-release` runs `npm run check:android-strings` first and then
  `scripts/check-mobile-release.mjs`.
- `check:android-strings` (`scripts/check-android-string-escapes.mjs`) already scans
  every `values*/strings.xml` for a bare apostrophe. A bare `'` must be written either
  with a backslash before it or as the `&apos;` entity. A change that adds or modifies
  a locale string must keep this check passing. **This check already exists — do not
  propose adding another scan for unescaped apostrophes.**
- `check-mobile-release.mjs` additionally verifies that every non-default locale
  defines the same resource set and the same format tokens as the default locale, and
  that plural resources are complete (`values-de`, `values-es`, `values-fr` and
  `values-it` need `one` and `other`; `values-ja`, `values-ko` and `values-zh-rCN` need
  `other`).

**What `check:mobile-skill` now covers** — `npm run check:mobile-skill` verifies the version statements, release targets, documentation links, and recursive key-set parity between `packages/mobile-skill/locale/en.json` and `packages/mobile-skill/locale/zh.json`. Reviewers still need to check translation quality, format tokens, and whether a changed value should be updated in the other language file.

## 2. Bilingual counterpart links

A link that points at the other language of the same document must be written as an
absolute site route: `/en/changelog/`, `/guide/`, `/en/docs/trusted-networks/`. Never
write the relative `.md` form (`CHANGELOG.md`) for a counterpart.

Why: the relative form resolves against the repository rather than the site, so on the
published site it renders as a link to the source file and the reader leaves the site,
while `npm run check:docs` resolves a relative target inside the repository. The two
interpretations disagree, and the site's own language switch uses the route form. The
rule comes from the Documentation section of
[collaboration-and-releases.md](.agents/skills/dsh-mobile-maintenance/references/collaboration-and-releases.md).

Use the relative form for links that are not counterparts: other documents, assets,
scripts and source files.

**Exception** — `README.md` and `README.en.md` retain relative counterpart links
(`README.en.md` / `README.md`) at their top banner because GitHub renders them at the
repository root where `/en/guide/` does not exist.

Flag a change that rewrites a counterpart link from the route form into the relative
`.md` form, and flag a newly added counterpart link written in the relative form.

## 3. Independent version tracks

The plugin `v*` track (`package.json`), the Android `android-v*` track
(`apps/mobile/release.json`) and the Windows `windows-v*` track are independent. One
change must never advance more than one of them. The Windows client's version changes
only in its own project file
(`apps/windows/DshMobile.Win/DshMobile.Win.csproj`). The HarmonyOS client has no
release track. `npm run check:version` and `npm run check:mobile-release` check the
version alignment.

Flag a change that advances two tracks at once.

## 4. DSH upstream is read-only

DSH source and installed frontend artifacts are read-only. Inspect them to diagnose a
failure; never rewrite them to implement a Mobile fix. Use the documented plugin
extension points, or keep an isolated upstream reproduction when the owning behavior
cannot be repaired here.

Flag any change that patches upstream source or a built frontend artifact.

## 5. Rust workspace and relay semantics

The Rust workspace root is `native/` (`native/Cargo.toml`), not the repository root.
Cargo commands run **from the repository root** with an explicit
`--manifest-path native/Cargo.toml` — the supported flow recorded in
`native/iroh-host/README.md` — and running them from inside `native/` is equally
valid. **Do not report either invocation as a violation.**

The workspace members are `iroh-host`, `iroh-core` and `iroh-android-transport`.

Two distinct pins — do not conflate them:

- Rust crate versions are fixed by `native/Cargo.lock` (`iroh`, `iroh-base`, `iroh-dns`
  and `iroh-relay` are all `1.3.0`). Changing `Cargo.toml` or the lockfile is a
  separate matter from the pins below.
- The published sidecar artifacts the plugin downloads are pinned by
  `npm run check:iroh-pins` (`scripts/check-iroh-component-pins.mjs`), which compares
  the byte counts and SHA-256 values in `src/iroh-component.ts` and the target table in
  `src/iroh-manifest.ts` against the published tarball. It does not look at Rust crate
  versions. **A change that touches the bundled sidecar version or its byte/SHA-256
  fingerprints in `src/iroh-component.ts` must keep `npm run check:iroh-pins` passing,
  and that check must be run for such a change** — the fingerprints describe bytes
  that are already published.

Relay semantics span three historical baselines, so no single stage may be stated as an absolute rule:

- **Previous published pin — `0.1.0-alpha.3`** (kept for upgrade and backward-compat review; `minSidecarVersion: 0.1.0-alpha.3` for non-default relays).
  The selected relay and n0 sit in the same pool and race by measured round-trip time:
  there is no priority and no fallback between them.
- **Skipped unpublished intermediate — `0.1.0-alpha.4`** (folded into `0.1.0-alpha.5`): in `mode: 'official'` with a sidecar
  at `0.1.0-alpha.4` or newer, the plugin additionally passes `--relay-fallback-n0` and
  sends in-place `network-change` stdin commands instead of restarting. The official
  relay then hole-punches only, and a connection through it that has not upgraded to a
  direct path within 10 seconds migrates back to n0 (`Wire::RelayMigrate`). **`custom`
  mode keeps the same-pool race and does not fall back to n0 automatically.**
- **Published pin — `0.1.0-alpha.5`** (`IROH_VERSION` in `src/iroh-component.ts`): adds strict `custom-only` and
  `relay-only` policies (`StrictRoutes` in `native/iroh-core/src/relay_policy.rs`,
  `--relay-policy`, and policy-specific ALPNs `dsh-mobile-iroh/1/custom-only` and
  `dsh-mobile-iroh/1/relay-only` that cannot downgrade to legacy ALPNs), opt-in
  `--relay-probes` diagnostics events, `ALPN_DRAIN` (`dsh-mobile-iroh/1-drain`) for
  migration draining (new streams use the migrated connection while existing
  old streams drain naturally), multi-relay failover with quarantine/backoff,
  `phone-sim` stdin `network-change`, `confirmRePair` / `409 iroh_relay_repair_required`
  for destructive strict-policy changes or node removals, backward-compatible
  `X-DSH-Mobile-Iroh-Relay: 1` + `X-DSH-Mobile-Iroh-Relay-Policy: 1` capability headers
  (with `X-DSH-Mobile-Iroh-Relay: 2` also accepted by the gateway), and keep-alive
  hardening across the plugin, Android and Windows.

`0.1.0-alpha.5` is the published pin. A review must therefore not reject source code
for retaining `0.1.0-alpha.3` upgrade/backward-compatibility handling or referencing
the `0.1.0-alpha.4` intermediate baseline, and must not assert that real-device Wi-Fi↔5G
verification, enterprise VPN packet captures, or live public Hong Kong relay fallback
are already verified.

## 6. Public repository hygiene

Public files in this repository must not carry the publishing details of the public
site: the hosting project's name, the hosting platform's generated hostname for it, a
deployment id, an account id, a path inside the hosting environment (a maintainer's
local working directory or a server path), or the hosting flow's own build-tool file
name. Those describe how the site is published, not this repository's source layout.

Naming this repository's own source files, scripts and configuration paths — a
lockfile, a check script, a source module, a resource directory — is correct and
required, because these are the repository's public contents and the review criteria
have to refer to them.

The public addresses this project publishes — the documentation site's public https://
address and its routes, and the operator-run relay address — are public content; a
change that adds or keeps such an address is correct and must not be flagged. The
authentication-protected web console address is not a public link and must not be
written as an outward link.

## 7. Documentation accuracy and bilingual parity

Flag:

- **Stale behavioral claims, version floors, or future wording** — statements, version
  floors, or `"unreleased"` / `"future"` wording that contradict the current tree or
  already-shipped code.
- **Brittle hardcoded source line numbers** — line-number citations in user-facing or
  bundled-skill documentation; prefer symbol, route, or config names.
- **Bilingual parity gaps** — diffs touching one language that omit safety/re-pairing
  warnings or quoting rules present in the paired language.
