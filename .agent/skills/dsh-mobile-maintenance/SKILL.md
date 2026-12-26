---
name: dsh-mobile-maintenance
description: Maintain the standalone DSH Mobile plugin, Android App and portable Windows client through code changes, upstream compatibility, PR and issue review, packed installation, ADB regression, desktop UI review, and release preparation on their independent tracks. Use source and runtime evidence; this is not a DSH core development workflow.
---

# DSH Mobile maintenance

Deliver a scoped, tested change that preserves existing users, contributor history and the separation between DSH, the plugin, and the Android App. The repository root contains `package.json`, `cordis.patch.yml`, `src/`, `apps/mobile/` and `apps/windows/`; resolve paths from that root, not from a previous maintainer's computer.

## Establish the real starting point

Read Git status, current branch and relevant diffs before changing files. Determine what the user requested: inspection, implementation, integration, local testing, preparation or publication. Keep unrelated work intact. Separate a user-requested local repair from an external reply, merge, issue closure, push or release.

For runtime/device claims, identify both the checked-out source and the relevant running artifact: DSH version/channel, loaded plugin path/version, active profile/process owner, or Android package/versionCode/signer/WebView as needed. Collect the facts that distinguish the actual failure; a repository-only edit does not require surveying every live device or profile. A build, npm install, open webpage or QR code alone does not identify the loaded plugin. Read current remote metadata when the task concerns new PRs, issues or upstream releases.

Use [CONTRIBUTING.md](../../../CONTRIBUTING.md) for commands and [package.json](../../../package.json), workflows and the relevant source/tests for current facts. Do not turn a past version, local path, temporary workaround or old test result into a permanent requirement.

## Choose the relevant maintenance route

| Task | Read next |
| --- | --- |
| DSH upgrade, hot reload or HMR, startup failure, an upstream behavior change or client discovery | [Compatibility and upstream](references/compatibility-and-upstream.md) |
| Installation, packaging, bundled binaries, components or the deploy and attach tiers | [Packaging and components](references/packaging-and-components.md) |
| Reconnection, remote providers, upstream auth, or a configuration change that did not take effect | [Runtime and connectivity](references/runtime-and-connectivity.md) |
| Mobile layout, viewport band, drawer, composer, theme, typography, older WebViews or page extension Workers | [Mobile presentation](references/mobile-presentation.md) |
| Android build, ADB, device debugging, palette or another native surface | [Android App and device work](references/android-and-adb.md) |
| Windows client layout, desktop UI review, its settings or packaging | [Windows desktop client](references/windows-client.md) |
| Test isolation, asynchronous races, fixture teardown or flaky checks | [Test and fixture reliability](references/testing-and-fixtures.md) |
| Reading a check result, integrating a behind branch, a dependency lock, a workflow edit or a shorter version matrix | [Continuous integration](references/continuous-integration.md) |
| PR/issue integration, documentation, versioning, publication, or several writers on one tree | [Collaboration and releases](references/collaboration-and-releases.md) |
| Public bilingual site entry, `/en/` paths or the CDN-driven docs catalog (`docs/SITE_INDEX.json`) | [Public bilingual site and docs catalog](references/collaboration-and-releases.md#public-bilingual-site-and-docs-catalog) |
| Deleting stale worktrees or other on-disk cleanup | [Local workspace hygiene](references/local-workspace.md) |

Read multiple references only when the change crosses those systems. Prefer existing repository scripts and test fixtures to rebuilding an alternative maintenance toolchain.

This skill has no required external-skill dependency; its references and repository guides provide the maintenance instructions. Relevant skills supplied by an Agent's environment may assist UI, test-reliability or skill-authoring work, but their absence does not block ordinary maintenance. Work in DSH core follows that repository's own instructions and available skills, not an implicit prerequisite for plugin-only changes.

## Cross-layer decisions

- Treat DSH source and installed frontend artifacts as read-only, as required by `AGENTS.md`. Inspect actual upstream consumers when necessary; use documented plugin extension points, not private implementation patches or rewritten bundles. When the defect belongs upstream and no safe public seam can repair it, preserve a reproduction and state that limit instead of presenting a plugin workaround as a fix.
- Reuse DSH's existing uploads, command handling, menus, theme tokens and capability seams before adding another implementation. Mobile-only controls belong to the authenticated web page or App that owns them; they should not alter the desktop unintentionally.
- Treat paired devices and local extension hosts as trusted operators, not a sandbox. Preserve exact-Origin, authentication, CSRF, certificate and revocation checks. Hiding a frontend module is not revoking authorization or disabling a Host plugin.
- Optional frontend modules can be excluded as whole modules, subject to required/dependency checks. This is not arbitrary per-widget hiding or a promise to adapt every third-party plugin combination.
- Trace behavior to its actual consumer. Saved preferences, CSS variables and visible controls do not prove a feature affects a canvas, editor or native API. Withdraw a nonworking control rather than claiming support or introducing a speculative service patch.
- The plugin, the Android App and the Windows client are separate products sharing one page. Shared web UI reaches the client through the same authenticated page, but the client's version, settings store and desktop design values are its own: Android dp values, the App version and the plugin version do not define its presentation, and advancing one track never requires advancing another.
- Keep product text locale-owned: every user-visible string lives in a per-language dictionary, and all eight (it, en, zh, ja, ko, es, fr, de) must be updated together. A language that exists in one dictionary but not another falls back silently to English, so the gate — not the reviewer — has to be the thing that notices; `check-mobile-release` now compares every Android `values-*` against the default locale for exactly that reason. The Android app and the Windows client each own a separate interface-language setting (follow system, or one of the eight) with its own gate — `InterfaceLanguageCoverageTest` and `LocalizationTests` — while plugin copy follows the DSH locale first and falls back to the browser language (`selectMobileControlLocale` in `src/client.ts`). Developer instructions do not need to become user-facing UI.

## Match evidence to the claim

Select checks for the changed behavior, including rejection and teardown paths. Source tests, packed installation, mounted browser behavior, physical Android behavior, packed Windows client behavior, public-route traffic and final CI are different evidence. Report which were executed and which remain unverified.

A stated technical reason is a claim too. Confirm library behavior in the consumed version's actual source or by measurement before writing it into code, a comment or a review: recollection of how an attribute is coerced can invent a defect and can equally bless a value that one supported major silently drops.

Use actual npm tarballs for published loading paths and the real DSH loader/client registry. Verify final `lib/` output after changing client source. Use allocated ports and owned temporary profiles/processes; await disposal before removing their directories. Keep real profiles, credentials and conversations out of fixtures.

For UI, measure visibility, hit targets, overflow, focus and state retention. A selector assertion or synthetic stylesheet alone is insufficient. For long-running operations, inspect cancellation and late results; a timeout does not stop synchronous code or roll back completed effects.

Hand off with the outcome, affected client/Host/App, relevant checks, limitations and publication state. Do not claim no bugs, full device coverage, cross-platform CI, voice recognition, certificate renewal or public-route readiness without the corresponding evidence. A device check is usually reachable even when the phone and the gateway are on different networks — [loopback forwarding](references/android-and-adb.md#android-and-adb) closes that gap — so "the device could not reach it" is a reason to say the check was not made, not a reason to imply it passed.

## Keep this skill useful

When a demonstrated failure teaches a reusable lesson, [update the relevant reference](references/collaboration-and-releases.md#maintain-the-guidance) with the symptom, owning implementation and evidence that distinguishes it from similar failures. When architecture changes, replace or remove the obsolete guidance in the same task. Prefer a link to an existing guide over copying its commands or policy.

Keep version numbers, open issue lists, candidate hashes, temporary paths and ongoing tasks in release metadata, the changelog or local test evidence. They are not skill content. Do not add hardcoded maintainer machines, credentials, universal plugin whitelists, fixed task templates or an approval checklist for ordinary local edits. Preserve the user's explicit choices; publication authorization is owned by [Collaboration and releases](references/collaboration-and-releases.md).

Review substantial skill changes with a realistic task and an independent Agent when available. Check the Agent's decisions and evidence, not whether it repeats this document's wording. Maintaining this skill does not create a scheduled monitor or grant permission to publish.
