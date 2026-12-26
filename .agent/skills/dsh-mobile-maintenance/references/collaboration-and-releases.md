# Collaboration and releases

## PR and issue work

Read the current issue/PR body, comments, changed files, exact head SHA and checks. A reported symptom can come from the plugin, DSH, the App, a remote provider or another frontend module. Reproduce or trace the concrete path before attributing it to user error or upstream version changes.

Before replying, merging or pushing, verify the active account in the tool that will perform the write and preserve the identity the user selected. CLI and connector sessions can use different accounts even for the same repository. Do not silently switch identities as a fallback; ask when the authorized identity is unavailable.

A request to inspect is review-only. When integration is authorized, preserve original author commits, normally by merging the tested head and appending focused maintainer corrections. Local integration does not mean the GitHub PR is merged. Recheck a moved remote head before final integration; avoid an unreviewed rewrite of published history.

A pull request whose work is accepted must end up **merged**, never closed. Closing an accepted PR discards its contribution record and reads to the author as rejection, whatever the commit history says. Merge the tested head — or, when a later head moves and cannot be merged directly, land it as a merge that retains the author's commits — and never substitute a close, an empty merge or a maintainer-only rewrite for that. Do not close a PR on the grounds that its content is already in the branch; if it truly is, merge it, or say why a merge is impossible and ask before doing anything else.

Author commits appearing in history or a PR showing merged do not establish that its entire proposal shipped. Verify the final tree and actual package, then distinguish retained, reworked and deferred functionality. Reconcile PR descriptions and release notes with those decisions instead of carrying forward claims from an earlier implementation.

Do not accept a draft replacement just because it has more features. Check available upstream seams, loss of existing fallbacks, input/Stop/Send reachability, desktop behavior, theme tokens and new responsibility for hardcoded third-party classes. A missing slot, inaccessible controls or unsupported runtime is a concrete reason to defer it. Larger proposals such as worker-isolated extension execution need their own lifecycle/resource/recovery design; a timeout is not synchronous isolation.

Issue replies must match actual evidence and publication state. A local fix is not a released fix; a simulated keyboard test is not device verification. Keep replies concise and thank useful reports/contributions. Do not reply, close issues or alter PR state without authority for those external actions. If closure is authorized, distinguish shipped fixes, superseded duplicates, upstream ownership, requests awaiting reproduction and unimplemented ideas.

Do not post issue or PR replies announcing unreleased fixes or candidate progress. Keep that work in local verification records and the draft PR description; after publication, reply only with shipped behavior and its actual verification. This does not authorize posting replies or closing issues by itself.

Credit code authors and issue reporters by actual participation in `CONTRIBUTORS.md`. GitHub's Contributors graph follows commits in default-branch history; it cannot be populated by falsely attributing code to every reporter. The [maintenance invariant](../SKILL.md) to preserve contributor history also applies when a PR is incorporated with later corrections rather than directly merged on GitHub.

## Documentation

`README.md` and `README.en.md` describe the current user experience and working download links. Keep the opening concise; full historical updates belong in `CHANGELOG.md`. The App manuals, provider guides, module-management guide, `SECURITY.md`, third-party notices and `CONTRIBUTING.md` each own their subject. Avoid copying the same changing fact into many files.

Check the implemented behavior before writing an instruction: does the entry exist, which App capability is required, does saving require restart or page reopening, and is this a native function or a community-plugin example? Captions should describe the image simply. Do not imply that phone and tablet are different Apps or that a compatible community sidebar is a native feature.

Maintain paired English/Chinese guides together and product dictionaries for their supported locales. Use actual relative asset paths and compare against current original screenshots. Remove obsolete QR examples when replaced; do not silently rewrite historical release evidence. Run the documentation check described in [CONTRIBUTING](../../../../CONTRIBUTING.md#local-setup-and-baseline), but also inspect facts and rendered structure: link validation does not prove prose, HTML grouping, captions or image layout.

Release links and version numbers in the documents are literal text, so a version bump makes them stale without breaking anything: the root README kept pointing at `windows-v0.1.0-alpha` after the client moved to 0.1.1-alpha, and another edit linked a `setup.exe` on a release published before the installer existed. Both render as ordinary links, both fail for the reader, and neither is caught by a link check that only resolves the target. Re-read the download area on every track's release rather than trusting the last edit: the tag and the asset name must both name the new version, and prose that quotes a version ("currently `0.1.1-alpha`") moves with it. [check-readme-release-links.mjs](../../../../scripts/check-readme-release-links.mjs) is part of `npm run verify` and fails a `releases/download/<tag>/…` or `releases/tag/<tag>` link whose tag is not a current track version or whose asset name lacks that version; run it with `--online` after publication to confirm each linked asset actually exists on the release. Offline it cannot tell whether a correctly named asset was uploaded, so the online pass is what proves the download works.

Replacing an image at the same URL is not enough to update what readers see. GitHub proxies third-party image hosts through camo, which keys its cache on the exact URL, so a refreshed capture kept the previously cached fetch and the table showed a broken image while the file, host and local bytes were all correct. Add or change a version query when a referenced asset's content changes, as the hero image already does. Keep one host for the same group of images: `raw.githubusercontent.com` is fetched directly by the reader's browser while jsDelivr goes through camo, so mixed hosts fail in different networks. Verify by rendering the markup through GitHub's markdown API and requesting the URL it returns, not by reading the file back from disk.

### Public bilingual site and docs catalog

The public project landing page is bilingual: Chinese at `https://dsh-mobile.saya.work/`, English at `https://dsh-mobile.saya.work/en/`. `https://dsh.saya.work/` is the auth-protected DSH Web console, not a public project link — never write it as an outward link. The main site's existing project page is `https://saya.work/works/dsh-mobile`.

Chinese paths are unprefixed (`/`, `/guide/`, `/docs/`, `/docs/<slug>/`); English paths carry the `/en/` prefix (`/en/`, `/en/guide/`, `/en/docs/`, `/en/docs/<slug>/`). `/guide/` renders `README.md` and `/en/guide/` renders `README.en.md`. Both `/docs/` and `/en/docs/` render the docs library index from [docs/SITE_INDEX.json](../../../../docs/SITE_INDEX.json), the repo-owned directory manifest.

The manifest holds `version`, `updated`, `site`, `repo`, `cdn` (`https://cdn.jsdelivr.net/gh/saya-ch/dsh-mobile@main/`), `categories` (each with `id`, `zh`, `en`, `zh_desc`, `en_desc`) and `docs` entries with `path`, `en_path` (or `null` when no English page exists), `url`, `zh`, `en`, `cat` and `order`. Titles are bilingual; the library index shows the opposite-language title as `<small>`. Category ids are not a fixed contract: define and group `categories` by actually reading each document's body into semantically mutually exclusive sections that follow the user's reading path — Getting Started & Overview → Connections & Remote Access → Clients & Platforms → Features & Integrations → Troubleshooting & Diagnostics → Project & Community. The current six ids (`start`, `connection`, `clients`, `features`, `ops`, `project`) are the present shape of that path, not a list to hardcode in guidance.

The site runtime determines `isEn = location.pathname.startsWith('/en/')` and `root = isEn ? '/en' : ''`, then fetches `docs/SITE_INDEX.json` through a four-step fallback chain:

1. `https://cdn.jsdelivr.net/gh/saya-ch/dsh-mobile@main/docs/SITE_INDEX.json`
2. `https://fastly.jsdelivr.net/gh/saya-ch/dsh-mobile@main/docs/SITE_INDEX.json`
3. `https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/docs/SITE_INDEX.json`
4. The built-in static `assets/site-index.json` shipped with the site

When `d.updated === cur.updated && d.docs.length === cur.docs.length`, the runtime skips re-rendering; on any fetch or parse failure it silently keeps the static catalog. Because `updated` plus the `docs` entry count gate the refresh, changing a manifest entry without bumping `updated` (or changing the count) leaves an already-loaded catalog unchanged, and CDN propagation can lag a commit on `main`.

When adding, removing or renaming repo docs, keep `docs/SITE_INDEX.json` in sync with the actual files on disk in the same change. Choose each entry's `cat` from the current `categories` by what the document actually covers, keeping category semantics mutually exclusive and progressing along the reading path above; keep `order` continuous within each category and disambiguate duplicate or near-duplicate titles so readers can tell them apart. Keep historical verification and archival records in the project/history category rather than mixing them into current user guides, and keep `url` values stable so already-indexed pages do not break. Set `en_path` only when the English file actually exists, and `null` otherwise. Maintain bilingual versions as needed by the document's purpose — user-facing guides, channel and client instructions keep Chinese/English pairs in sync (for example `docs/X.md` with `docs/X.en.md` and their `path`/`en_path`/`zh`/`en` fields); English-native design drafts, internal maintenance notes, string resources and platform patches can stay single-language. Do not force a translation where it adds no value. Advance `updated` whenever the manifest changes so the site's runtime refresh detects it: only the `docs/SITE_INDEX.json` directory entries then propagate through the CDN without a site redeploy. Body pages — each document page and the `/guide/` and `/en/guide/` pages that render the root READMEs — are site-side build artifacts, not dynamic: editing the prose of `docs/X.md` or `docs/X.en.md` (or of a root README), or adding a document that has just entered the manifest, goes live only after the maintainer-side static build runs again and its output is re-uploaded; merging to `main` alone publishes no body text, and a live body page can lag the repository until that rebuild happens. The site shell comes from a separate maintainer-side static-generation flow published by direct upload of the built directory to the Cloudflare Pages project `dsh-mobile`; this repository owns only the documents and the manifest, so no site-repository name, local path or build-tool filename belongs in this guidance or any public artifact, and maintainers change only `main`'s docs and `docs/SITE_INDEX.json` here. Keep manifest paths and titles accurate even when the root READMEs are out of scope for an edit; the site's own assets are not the place to repair a stale catalog.

## Independent versions

Four public tracks ship independently, and each is identified by its own tag:

| Track | Tag | Artifact |
| --- | --- | --- |
| plugin | `v<version>` | npm package and GitHub release |
| Android App | `android-v<version>` | signed APK (plus its compatibility build) and the release descriptor |
| Windows client | `windows-v<version>` | portable win-x64 zip and Inno Setup `setup.exe`, each with its own SHA-256, published as a prerelease; the post-publication check asserts exactly those four assets |
| optional Caddy component | fixed component tag | non-latest component distribution |

Do not advance one track because another changed: plugin web UI or gateway work does not require an App or client version, and a native App change does not move the client's `<Version>`. Native App changes require an App version and a monotonically increasing versionCode; the embedded component version belongs to the plugin artifact, not the App. The Windows client's version lives in [DshMobile.Win.csproj](../../../../apps/windows/DshMobile.Win/DshMobile.Win.csproj) and is independent of `package.json`, the Android version and the iroh component pin.

A tag names a release only when it agrees with the project's own version. [check-windows-release-version.mjs](../../../../scripts/check-windows-release-version.mjs) fails a `windows-v*` tag whose suffix differs from `<Version>`, so bump the project version, commit it, and tag that commit; a mistyped tag would otherwise publish a package whose metadata disagrees with its release name. Follow each track's version gate rather than reading a release name back as the version.

Read current values from `package.json`, `package-lock.json`, the Android build file, `apps/mobile/release.json` and the client project file. The descriptor names an already published and verified APK. Keep it and stable App links unchanged for an unpublished candidate. Promote new App metadata only after checking the downloaded APK's identity, versionCode, checksum and established signer.

The Windows release workflow is tag-triggered, derives the version from the tag and refuses to replace an existing release. A retry therefore needs a corrected version and a new tag rather than a re-run under the same name: check whether the earlier attempt published anything before creating another. Public availability is owned by the tag, release and its assets — a merged workflow, a bumped version or a green build publishes nothing, and a track with no release must not be described as a supported download.

Integrating a branch and reading its check results — a green run covers the merge snapshot it ran on, not the
merge with the base that exists when you integrate, and a dependency bump's green CI does not prove the tree can
install — belong to [Continuous integration](continuous-integration.md).

## Concurrent maintainer edits

More than one Agent can hold this working tree at once, and nothing on disk merges concurrent writes: a shell command, formatter, generator or second Agent replaces whole files or regions. The resulting failures look like product defects — a half-written page, a duplicated member, a missing method — and cost more rounds than the change itself.

Give each writer a disjoint file or region before work starts and record it in the task, prefer a targeted edit over a whole-file rewrite, and rebuild or run the affected check immediately after each change so a broken intermediate state is attributed to the write that caused it. Treat a large page and its code-behind, or a settings store, as single-writer; [the Windows client's hot files](windows-client.md#hot-files-one-writer-at-a-time) are the concrete case. The Agent integrating the work reviews the final diff and runs the checks: adjacency is not merge safety, and one writer's green run does not cover another's edits.

Staging is where this breaks. `git add -A` sweeps whatever another writer left in the tree, so one commit can carry a teammate's whole restructure under a message that describes only your change. The content may be correct and the suite may pass, and the history still misstates what happened — and the teammate, seeing their work already pushed, cannot finish or correct it. Name the files you changed and stage exactly those: `git add <path> <path>`. Before committing, read `git status --porcelain` and confirm every staged path is one you edited; `git show --stat HEAD` afterwards shows what actually shipped. If a commit already carries someone else's work, say so in the next commit's message rather than leaving the record wrong.

## Prepare, then publish only when authorized

The release workflows treat Sentry as optional. Check the job summary, actual release/deploy
records and upload results separately. Read access to the project can coexist with an HTTP 403
on artifact assembly. For missing Android mappings, the [release guide](../../../../CONTRIBUTING.md#verify-sentry-separately)
describes the DEX and mapping checks needed before a rebuilt file can be paired with a published UUID.

Follow the current procedure in `CONTRIBUTING.md` and the actual workflows rather than copying remembered commands or an old version number. Preparation leaves notes marked unreleased and retains public working downloads. Separate plugin `v<version>`, native `android-v<version>`, Windows `windows-v<version>` and optional-component releases; each tag's release carries only its own artifact, and a component distribution must not become the latest plugin/App release.

Choose checks based on the outgoing diff: source/type/behavior, real packed installation and upgrades, mounted browser consumers, relevant ADB paths and platform-specific component tests. Validate the final candidate in CI before publication; a contributor's green PR is not evidence for the maintainer's later corrections. Do not describe local Windows evidence as Linux/macOS CI.

Record the tested head and verify the merged tree before tagging. An identical tree links source evidence, but does not guarantee that a later independent CI run will pass. Read actual workflow dependencies; do not assume a concurrent CI run gates publication. If a new check fails while publication is running, stop dependent publication where still possible and reconcile its actual state. A cancellation request is not confirmed cancellation: inspect the response, terminal workflow state and public artifacts before reporting whether anything published. Keep the earlier passing candidate, later failure and publication outcomes separate.

Bump the version as late as the procedure allows. `check:release-tag` requires the README to link the release page before the tag exists, so `main` necessarily advertises a version the registry does not have yet; the announcement cannot follow the artifact. What is controllable is how long the gap lasts, and it is not a cosmetic choice: 0.9.1 carried the new version for 65 minutes while CI was being repaired, and a user inside that window reported "0.9.1 cannot be installed" — correctly, because it could not. Prepare content under an unreleased heading at the published version, and put the version bump, the changelog date and both README versions in the single commit that is tagged, immediately. Never push an unrelated change after the bump; if a check fails, revert the bump before fixing.

Before a real release, verify cleanly scoped changes, original contributor ancestry, metadata, package contents, changelog/date, signer continuity, applicable checks and exact tested commit. Never publish from a tree containing unrelated work or bump the App download pointer before its release exists.

After authorized publication, independently check npm metadata and dist-tag, downloaded npm artifact/integrity, GitHub non-draft release/tag/commit/assets, package byte equality/checksum and any new APK's manifest/signer. A successful workflow dispatch, green job or skipped upload is not proof that users can download/install the intended artifact. An existing version may not be overwritten; reconcile what actually published before any retry.

Compare published and candidate artifacts with a streaming hash (`Get-FileHash`, `sha256sum`, `cmp`), never by loading both into arrays and comparing element by element: a shell's array comparison builds an object per element, and doing it on a 28 MB package twice drove a machine's commit charge to 40 GB before the run was killed. Hash comparison answers the same question in constant memory.

Registry metadata can briefly lag a successful upload. Use bounded read-only propagation checks against the official version URL and retain initial failures; a temporary 404 or ETARGET is not permission to republish. Accept only complete downloaded files whose size, integrity and checksum match. EOF, TLS errors and partial files are failed observations, not usable artifacts. If an authorized existing proxy is needed, keep it command-local rather than changing global settings or disabling TLS verification.

Before preparing release notes, verify that the workflow-selected notes base is the previous stable plugin tag, not an App or component release; keep plugin and App notes separate, credit the actual contributions, and link the complete plugin-to-plugin changes.

Before continuing a partially published plugin release, compare the occupied npm version's integrity with the exact candidate tarball using [the reconciliation helper](../../../../scripts/check-npm-release-integrity.mjs). Only a matching artifact permits completion; network/metadata errors are not absence. Optional component publication follows the maintainer-authorized manual workflow. Do not invent a second-person approval requirement for this single-maintainer project. Retain exact tag/source, native test, size/hash, occupied-release and post-publication checks. Contributor real-world evidence can be accepted within its stated scope; do not relabel it as independent testing of another candidate or deployment.

Public npm/plugin releases, signed APKs, optional component binaries and source promotion can complete independently. Report partial success accurately and stop where new authority or a real unresolved failure is required; do not delete a release, unpublish, force-push or activate a component catalog merely to make the process appear complete.

For a post-publication test repair, inspect the real package contents before deciding whether another version is needed. An unpackaged fixture-only change does not require a new npm/APK release. Integrate it separately with its applicable checks, preserve the failed run, and do not claim the whole CI passed merely because the repaired cases passed. A separate unresolved failure still blocks that follow-up's integration. Keep that gate separate from public-artifact acceptance; call the public payload verified only after its own checks pass.

## Maintain the guidance

Update the skill when a demonstrated failure, changed architecture or durable user requirement would change another maintainer's decision. A resolved issue alone is not a reason to add a rule. Identify what a future Agent would otherwise misunderstand, and separate observed behavior from an unconfirmed explanation.

- Check the entrypoint and relevant references first. Strengthen the existing owner or replace obsolete guidance rather than append a competing rule.
- Put reusable decisions in the relevant reference; keep shared scope and routing in `SKILL.md`. Mechanically enforced behavior belongs in source/tests or a gate; current versions, open tasks, candidate hashes and one-off results belong in release or local evidence records.
- Describe the applicable condition, decision and observable acceptance, with links to the owning code/tests. Preserve the reason a tempting alternative fails, without copying the conversation or making a particular implementation the only permitted solution. One unsafe cache design does not forbid all API caching; slow optional probes do not make cached in-memory metadata require a new request.
- Validate changed links and instructions using the current repository checks. For a substantial or error-prone change, try a small realistic maintenance case without supplying the intended answer; include a case where the rule should not apply. Evaluate the resulting scope, decisions and evidence, not whether the Agent repeats the new wording.

Remove superseded workarounds and keep ordinary maintenance flexible. Fixed ordering is justified for fragile publication, signing, installation and teardown operations, not every small edit. Maintaining guidance does not authorize a push, release, account change or unrelated configuration edit.
