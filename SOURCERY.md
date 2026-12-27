# Sourcery review rules

Repository-specific rules for the Sourcery code review service. They apply to the
diff Sourcery is reviewing.

Each rule below is stated as something checkable in the diff. Sourcery strips
instructions about branching, opening or merging a pull request, and publishing a
release, so those are deliberately absent. The maintainer process lives in
`AGENTS.md`; where the two differ, `AGENTS.md` governs. `REVIEW.md` carries the same
conventions for Qodo, which does not read this file; keep the two in step.

## Paths not to report on

Do not raise findings about changes under:

- `assets/**`
- `packages/funnel-*/**`
- `CHANGELOG.md`
- `**/*.md`

These paths are either generated, published as release artifacts, or documentation whose
formatting and prose are not review findings. The backend path filters already exclude
them; this section states the same boundary so a change of review scope does not widen
it silently.

## 1. Localization

Three dictionary sets, three different shapes. Identify which one the diff touches
before deciding that something is missing.

- **Plugin control copy** — `src/client-messages.ts`.
  `MobileControlLocale = 'it' | 'en' | 'zh' | 'ja' | 'ko' | 'es' | 'fr' | 'de'`.
  `MessageKey = keyof typeof messagesEn` and every locale table is
  `MessageTable = Record<MessageKey, string>` with a `satisfies MessageTable`
  assertion, so the compiler already guarantees key parity. **Do not report a missing
  key here.** Report instead:
  - a translated value that is still the English text, or
  - a `%1$s`-style position or format token that does not match the English source.
- **Android App** — `apps/mobile/android/app/src/main/res/values/strings.xml` is the
  default set; `values-de`, `values-es`, `values-fr`, `values-it`, `values-ja`,
  `values-ko` and `values-zh-rCN` are the satellites. Eight sets in total. A new or
  changed string must appear in all eight.
- **Windows client** — `apps/windows/DshMobile.Win/Resources/Strings.resx` is the
  neutral set and holds **Chinese**; there is deliberately **no** `Strings.zh.resx`.
  The satellites are `Strings.en`, `Strings.de`, `Strings.es`, `Strings.fr`,
  `Strings.it`, `Strings.ja` and `Strings.ko`. Eight sets in total. The absent
  Chinese satellite is expected, not a missing translation.

**Exception** — `packages/mobile-skill/locale/` holds only `en.json` and `zh.json`,
and only `meta` keys. Two languages by design. **Do not report this directory as six
missing translations.**

Gate behavior, so a review does not propose checks that already exist:

- `npm run check:mobile-release` runs `npm run check:android-strings` and then
  `scripts/check-mobile-release.mjs`.
- `check:android-strings` (`scripts/check-android-string-escapes.mjs`) already scans
  every `values*/strings.xml` for a bare apostrophe; a bare `'` must carry a backslash
  before it or be written as the `&apos;` entity. A change that adds or modifies a
  locale string must keep this check passing. **Do not propose adding another scan for
  unescaped apostrophes — that check exists.**
- `check-mobile-release.mjs` verifies that every non-default locale defines the same
  resource set and the same format tokens as the default locale, and that plural
  resources are complete (`values-de`, `values-es`, `values-fr`, `values-it` need
  `one` and `other`; `values-ja`, `values-ko`, `values-zh-rCN` need `other`).

**The real gap** — `npm run check:mobile-skill` verifies the version statements, the
release targets and the documentation links in `packages/mobile-skill`. It does **not**
compare the key sets of `packages/mobile-skill/locale/en.json` and
`packages/mobile-skill/locale/zh.json`: that is the one real gap. Flag a diff that
adds, removes or renames a key in either file; when it does, compare the final key
sets of the two files. A change to a translated value alone does not require the other
language file to change.

## 2. Bilingual counterpart links

This section is written for both services, but today only the Qodo side enforces it:
the Sourcery backend's path filters keep `**/*.md` out of the reviewed diff, so a
Markdown change does not reach this agent. The rules are stated here anyway, as a
statement of intent and so that they apply as soon as Markdown files are reviewed.

A link pointing at the other language of the same document must be an absolute site
route: `/en/changelog/`, `/guide/`, `/en/docs/trusted-networks/`. Never the relative
`.md` form.

The relative form resolves against the repository rather than the site, so on the
published site it renders as a link to the source file and the reader leaves the site;
`npm run check:docs` in turn resolves a relative target inside the repository. The two
interpretations disagree, and the site's own language switch uses the route form. The
rule comes from the Documentation section of
[collaboration-and-releases.md](.agent/skills/dsh-mobile-maintenance/references/collaboration-and-releases.md).

The relative form stays correct for links that are not counterparts: other documents,
assets, scripts and source files.

Flag a diff that rewrites a counterpart link from the route form into the relative
`.md` form, and flag a newly added counterpart link written in the relative form.

## 3. Independent version tracks

The plugin `v*` track (`package.json`), the Android `android-v*` track
(`apps/mobile/release.json`) and the Windows `windows-v*` track are independent. A
single change must never advance more than one of them. The Windows client's version
changes only in `apps/windows/DshMobile.Win/DshMobile.Win.csproj`. The HarmonyOS
client has no release track. `npm run check:version` and `npm run check:mobile-release`
check the version alignment.

Flag a diff that advances two tracks at once.

## 4. DSH upstream is read-only

DSH source and installed frontend artifacts are read-only. Inspect them to diagnose a
failure; never rewrite them to implement a Mobile fix. Use the documented plugin
extension points, or keep an isolated upstream reproduction when the owning behavior
cannot be repaired here.

Flag any diff that patches upstream source or a built frontend artifact.

## 5. Rust workspace and relay semantics

The Rust workspace root is `native/` (`native/Cargo.toml`), not the repository root.
Cargo commands run **from the repository root** with an explicit
`--manifest-path native/Cargo.toml` — the supported flow recorded in
`native/iroh-host/README.md` — and running them from inside `native/` is equally
valid. **Do not report either invocation as a violation.**

The workspace members are `iroh-host`, `iroh-core` and `iroh-android-transport`.

Two distinct pins — do not conflate them:

- Rust crate versions are fixed by `native/Cargo.lock` (`iroh`, `iroh-base`, `iroh-dns`
  and `iroh-relay` are all `1.3.0`). A change to `Cargo.toml` or the lockfile is a
  separate matter from the pins below.
- The published sidecar artifacts the plugin downloads are pinned by
  `npm run check:iroh-pins` (`scripts/check-iroh-component-pins.mjs`), which compares
  the byte counts and SHA-256 values in `src/iroh-component.ts` and the target table in
  `src/iroh-manifest.ts` against the published tarball. It does not look at Rust crate
  versions. **A diff that touches the bundled sidecar version or its byte/SHA-256
  fingerprints in `src/iroh-component.ts` must keep `npm run check:iroh-pins` passing,
  and that check must be run for such a diff** — the fingerprints describe bytes that
  are already published.

Relay semantics are two-stage, so neither stage may be stated as an absolute rule:

- The current sidecar is `0.1.0-alpha.3` (`IROH_VERSION` in
  `src/iroh-component.ts`). The selected relay and n0 sit in the same pool and race by
  measured round-trip time: there is no priority and no fallback between them.
- `0.1.0-alpha.4` (source ready, needs a later sidecar): in `mode: 'official'` with a
  sidecar at `0.1.0-alpha.4` or newer, the plugin additionally passes
  `--relay-fallback-n0`. The official relay then hole-punches only, and a connection
  through it that has not upgraded to a direct path within 10 seconds migrates
  seamlessly back to n0 (`Wire::RelayMigrate`). **`custom` mode keeps the same-pool
  race and does not fall back to n0 automatically.**

A review must therefore not reject new code for mentioning an n0 fallback — it exists
for the official relay from `0.1.0-alpha.4` — and must not assert that a fallback exists
today, because the current sidecar has none.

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
