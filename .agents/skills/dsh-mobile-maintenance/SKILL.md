---
name: dsh-mobile-maintenance
description: >-
  Start here for code changes, reviews and independent releases of the standalone DSH Mobile
  plugin, Android App and portable Windows client. Check authorization, product boundaries,
  source and runtime evidence. Route compatibility, connectivity, UI, testing and CI tasks
  to specialists. Check workspace hygiene before cleanup. DSH core has its own workflow.
  用于 DSH Mobile 插件、Android App 与 Windows 客户端的维护、审查、排查、独立发版与工作区清理总入口。
---

# DSH Mobile maintenance

**Keep this skill current.** Apply the [shared update rules](#keep-this-skill-useful) to every maintenance task.

Deliver a scoped, tested change that preserves existing users, contributor history and the separation between DSH, the plugin, and the Android App. The repository root contains `package.json`, `cordis.patch.yml`, `src/`, `apps/mobile/`, `apps/windows/`, `apps/ios/` and `apps/harmony/`; resolve paths from that root, not from a previous maintainer's computer.

## Establish the real starting point

Read Git status, current branch and relevant diffs before changing files. Determine what the user requested: inspection, implementation, integration, local testing, preparation or publication. Keep unrelated work intact. Separate a user-requested local repair from an external reply, merge, issue closure, push or release.

For runtime/device claims, identify both the checked-out source and the relevant running artifact: DSH version/channel, loaded plugin path/version, active profile/process owner, or Android package/versionCode/signer/WebView as needed. Collect the facts that distinguish the actual failure; a repository-only edit does not require surveying every live device or profile. A build, npm install, open webpage or QR code alone does not identify the loaded plugin. Read current remote metadata when the task concerns new PRs, issues or upstream releases.

Use [CONTRIBUTING.md](../../../CONTRIBUTING.md) for commands, [REVIEW.md](../../../REVIEW.md) (and [SOURCERY.md](../../../SOURCERY.md)) for review criteria, and [package.json](../../../package.json), workflows and the relevant source/tests for current facts. Do not turn a past version, local path, temporary workaround or old test result into a permanent requirement.

## Choose the relevant maintenance route

Apply these routes to DSH Mobile and its integration with DSH. For DSH core work alone, follow the core repository. Read the shared rules once per task. Select the specialist for the observed problem, or go directly to the guide for a narrow question. Combine routes when evidence crosses systems, including within one product.

| Task | Specialist | Direct reference |
| --- | --- | --- |
| DSH upgrade, hot reload or HMR, plugin startup failure, an upstream behavior change or client discovery | [plugin](../dsh-mobile-plugin/SKILL.md) | [Compatibility and upstream](references/compatibility-and-upstream.md) |
| Plugin installation, npm packaging, bundled binaries, components or the deploy and attach tiers | [plugin](../dsh-mobile-plugin/SKILL.md) | [Packaging and components](references/packaging-and-components.md) |
| DSH desktop Mobile Access panel (`src/client.ts`), pairing forms or control actions | [plugin](../dsh-mobile-plugin/SKILL.md) / [connectivity](../dsh-mobile-connectivity/SKILL.md) | [Compatibility and upstream](references/compatibility-and-upstream.md), [Configuration stores](references/runtime-and-connectivity.md#configuration-stores-hold-their-file-in-memory) |
| Reconnection, remote providers, upstream auth, or a configuration change that did not take effect | [connectivity](../dsh-mobile-connectivity/SKILL.md) | [Runtime and connectivity](references/runtime-and-connectivity.md) |
| Web Push, iOS APNs (`src/mobile-push/`), two-stage iroh relays, error propagation or `dsh.dataDirs` | [connectivity](../dsh-mobile-connectivity/SKILL.md) | [Web Push, APNs and relays](references/runtime-and-connectivity.md#web-push-apns-and-two-stage-iroh-relays), [Errors and dataDirs](references/runtime-and-connectivity.md#error-propagation-child-process-encoding-and-data-directories) |
| Mobile layout, viewport band, drawer, composer, theme, typography, older WebViews, `/mobile` customization guide (`src/mobile-guide.ts`) or page extension Workers | [android-ui](../dsh-mobile-android-ui/SKILL.md) | [Mobile presentation](references/mobile-presentation.md) |
| Android startup, APK installation, build, ADB, device debugging, native palette or another native surface | [android-ui](../dsh-mobile-android-ui/SKILL.md) | [Android App and device work](references/android-and-adb.md), [palette and WebView lifecycle](references/android-and-adb.md#webview-lifecycle-file-chooser-palette-and-back) |
| Windows WPF client (`apps/windows/`) startup, installation, layout, desktop UI review, its settings or packaging | [windows](../dsh-mobile-windows/SKILL.md) | [Windows desktop client](references/windows-client.md) |
| Test isolation, asynchronous races, fixture teardown or flaky checks | [testing-ci](../dsh-mobile-testing-ci/SKILL.md) | [Test and fixture reliability](references/testing-and-fixtures.md) |
| Reading a check result, integrating a behind branch, a dependency lock, a workflow edit or a shorter version matrix | [testing-ci](../dsh-mobile-testing-ci/SKILL.md) | [Continuous integration](references/continuous-integration.md) |
| PR/issue integration, documentation, `REVIEW.md` / `SOURCERY.md` criteria, versioning, publication, or several writers on one tree | [collaboration-release](../dsh-mobile-collaboration-release/SKILL.md) | [Collaboration and releases](references/collaboration-and-releases.md), [Documentation](references/collaboration-and-releases.md#documentation) |
| Public bilingual site entry, `/en/` paths or the CDN-driven docs catalog (`docs/SITE_INDEX.json`) | [collaboration-release](../dsh-mobile-collaboration-release/SKILL.md) | [Public bilingual site and docs catalog](references/collaboration-and-releases.md#public-bilingual-site-and-docs-catalog) |
| The bundled access skill for the agent: a management route, channel field, pairing format, descriptor or diagnostic changes | [plugin](../dsh-mobile-plugin/SKILL.md) | [The bundled access skill is a live contract](references/packaging-and-components.md#the-bundled-access-skill-is-a-live-contract-not-documentation) |
| Deleting stale worktrees or other on-disk cleanup | Shared | [Remove a worktree safely](references/local-workspace.md#remove-a-worktree-safely), [recover from a junction-traversal delete](references/local-workspace.md#recover-from-a-junction-traversal-delete), [size accounting](references/local-workspace.md#size-accounting), [keep accurate](references/local-workspace.md#keep-this-reference-accurate) |

Note the distinction between the **DSH desktop Mobile Access panel** (`src/client.ts`, owned by [plugin](../dsh-mobile-plugin/SKILL.md) and [connectivity](../dsh-mobile-connectivity/SKILL.md)) and the **Windows WPF client** (`apps/windows/`, owned by [windows](../dsh-mobile-windows/SKILL.md)).

For source previews, start with the [HarmonyOS guide](../../../apps/harmony/README.md) (`npm run check:harmony-project`) or [iOS shell guide](../../../docs/IOS_SHELL.en.md) (`npm run check:ios-preview-entitlements`). Use the [CI route](../dsh-mobile-testing-ci/SKILL.md) for their build and test jobs.

Before removing a worktree, check its owner, active processes, uncommitted and untracked files, and unmerged commits. Follow the workspace guide for safe removal.

Start at the first failing layer. For a CI failure, identify the failed step before choosing its product guide. For startup and packaging, choose the product that owns the executable. The plugin route covers DSH loading and npm components. Native App startup and desktop installers belong to their client skills.

Read only the sections needed for the task. Combine references when a diagnosis or change spans systems, even within one product. For example, check both native insets and the page viewport for Android keyboard overlap. Prefer existing repository scripts and test fixtures to rebuilding an alternative maintenance toolchain.

This skill has no required external-skill dependency; its references and repository guides provide the maintenance instructions. Relevant skills supplied by an Agent's environment may assist UI, test-reliability or skill-authoring work, but their absence does not block ordinary maintenance. Work in DSH core follows that repository's own instructions and available skills, not an implicit prerequisite for plugin-only changes.

## Cross-layer decisions

- Treat DSH source and installed frontend artifacts as read-only, as required by `AGENTS.md`. Inspect actual upstream consumers when necessary; use documented plugin extension points, not private implementation patches or rewritten bundles. When the defect belongs upstream and no safe public seam can repair it, preserve a reproduction and state that limit instead of presenting a plugin workaround as a fix.
- Reuse DSH's existing uploads, command handling, menus, theme tokens and capability seams before adding another implementation. Mobile-only controls belong to the authenticated web page or App that owns them; they should not alter the desktop unintentionally.
- Treat paired devices and local extension hosts as trusted operators, not a sandbox. Preserve exact-Origin, authentication, CSRF, certificate and revocation checks. Hiding a frontend module is not revoking authorization or disabling a Host plugin.
- Optional frontend modules can be excluded as whole modules, subject to required/dependency checks. This is not arbitrary per-widget hiding or a promise to adapt every third-party plugin combination.
- Trace behavior to its actual consumer. Saved preferences, CSS variables and visible controls do not prove a feature affects a canvas, editor or native API. Withdraw a nonworking control rather than claiming support or introducing a speculative service patch.
- The plugin, the Android App and the Windows client are separate products sharing one page. Shared web UI reaches the client through the same authenticated page, but the client's version, settings store and desktop design values are its own: Android dp values, the App version and the plugin version do not define its presentation, and advancing one track never requires advancing another.
- Keep product text locale-owned across all eight shipped languages (`it`, `en`, `zh`, `ja`, `ko`, `es`, `fr`, `de`); see [REVIEW.md](../../../REVIEW.md#1-localization) for the exact dictionary shapes and gates. Plugin copy is split across `src/client-messages.ts` (type-checked `satisfies MessageTable`), `src/mobile-layout-messages.ts`, and `src/back-opens-drawer-settings.ts`, plus `dsh.dataDirs[0].label` in `package.json`. Android uses `values/strings.xml` + 7 satellites checked by `check:mobile-release` and `InterfaceLanguageCoverageTest`. Windows `apps/windows/DshMobile.Win/Resources/Strings.resx` is neutral **Chinese** (there is deliberately no `Strings.zh.resx`, so missing keys fall back to Chinese, not English), with 7 satellites (`Strings.en`..`Strings.ko`) and sampled-key checks in `LocalizationTests`. The bundled access skill (`packages/mobile-skill/locale/{en,zh}.json`) is a 2-language exception checked for recursive key-set parity by `npm run check:mobile-skill`. Preview shells keep their own localization: iOS uses `apps/ios/DSHMobilePreview/Localizable.xcstrings`, and HarmonyOS is validated by `npm run check:harmony-project`. Developer instructions do not need to become user-facing UI.
- When updating any bilingual user-facing documentation (`README.md` / `README.en.md`, `CHANGELOG.zh-CN.md` / `CHANGELOG.md`, `docs/` pairs, and client README pairs), always update **both Chinese and English versions together in the same change**, and point links to the same-language target when a bilingual pair exists (for example, `README.md` banner → `CHANGELOG.zh-CN.md`, `README.en.md` → `CHANGELOG.md`).

## Match evidence to the claim

Select checks for the changed behavior, including rejection and teardown paths. Source tests, packed installation, mounted browser behavior, physical Android behavior, packed Windows client behavior, public-route traffic and final CI are different evidence. Report which were executed and which remain unverified.

A stated technical reason is a claim too. Confirm library behavior in the consumed version's actual source or by measurement before writing it into code, a comment or a review: recollection of how an attribute is coerced can invent a defect and can equally bless a value that one supported major silently drops.

Use actual npm tarballs for published loading paths and the real DSH loader/client registry. Verify final `lib/` output after changing client source. Use allocated ports and owned temporary profiles/processes; await disposal before removing their directories. Keep real profiles, credentials and conversations out of fixtures.

For UI, measure visibility, hit targets, overflow, focus and state retention. A selector assertion or synthetic stylesheet alone is insufficient. For long-running operations, inspect cancellation and late results; a timeout does not stop synchronous code or roll back completed effects.

Hand off with the outcome, affected client/Host/App, relevant checks, limitations and publication state. Do not claim no bugs, full device coverage, cross-platform CI, voice recognition, certificate renewal or public-route readiness without the corresponding evidence. A device check is usually reachable even when the phone and the gateway are on different networks — [loopback forwarding](references/android-and-adb.md#device-debugging-and-loopback-adb) closes that gap — so "the device could not reach it" is a reason to say the check was not made, not a reason to imply it passed.

## Keep this skill useful

For a read-only review, report the finding. When verified behavior, architecture or a durable requirement changes a maintenance decision, update the owning guidance alongside the authorized change. Update the entry for routing changes and the owning reference for specialist decisions. Run `npm run check:docs` and `npm run check:maintenance-skill-routing` after a maintenance skill change, run `npm run check:mobile-skill` when `packages/mobile-skill/` or any contract fact it mirrors changes, and update `src/mobile-guide.ts` (verified by `tests/mobile-guide.test.ts`) when the `/mobile` customization or extension contract changes. Exercise matching and nonmatching cases for substantial routing or gate changes.

When a demonstrated failure teaches a reusable lesson, [update the relevant reference](references/collaboration-and-releases.md#maintain-the-guidance) with the symptom, owning implementation and evidence that distinguishes it from similar failures. When architecture changes, replace or remove the obsolete guidance in the same task. Prefer a link to an existing guide over copying its commands or policy.

Keep version numbers, open issue lists, candidate hashes, temporary paths and ongoing tasks in release metadata, the changelog or local test evidence. They are not skill content. Do not add hardcoded maintainer machines, credentials, universal plugin whitelists, fixed task templates or an approval checklist for ordinary local edits. Preserve the user's explicit choices; publication authorization is owned by [Collaboration and releases](references/collaboration-and-releases.md).

Review substantial skill changes with a realistic task and an independent Agent when available. Check the Agent's decisions and evidence, not whether it repeats this document's wording. Maintaining this skill does not create a scheduled monitor or grant permission to publish.
