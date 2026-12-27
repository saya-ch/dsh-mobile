---
name: dsh-mobile-windows
description: Maintain the DSH Mobile Windows x64 WPF and WebView2 client. Investigate startup failures, clipped desktop controls, DPI scaling, desktop settings lost after restart, tray icons, portable packages and installers. Verify the running client or prepare a Windows release. Use mobile UI for shared page rendering and connectivity for gateway failures.
---

# Windows desktop client

**Keep this skill current.** When verified behavior, architecture or a durable requirement changes a maintenance decision, update the owning guidance alongside the authorized change. For a read-only review, report the finding. Link the source or test, replace superseded advice and keep one-off results out of the skill. See [maintenance guidance](../dsh-mobile-maintenance/references/collaboration-and-releases.md#maintain-the-guidance).

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once per task. Select the relevant section of the [Windows client guide](../dsh-mobile-maintenance/references/windows-client.md).

- For desktop layout or theme changes, use the [shared UI measurements](../dsh-mobile-maintenance/SKILL.md#match-evidence-to-the-claim) and [review the running window](../dsh-mobile-maintenance/references/windows-client.md#review-desktop-layout-at-the-logical-size). Record screenshot dimensions, display scale and actual WPF width in DIPs.
- For preferences lost on restart, check [settings ownership](../dsh-mobile-maintenance/references/windows-client.md). Change one setting and verify the others survive a restart.
- For packaging and runtime claims, follow [build and release evidence](../dsh-mobile-maintenance/references/windows-client.md#build-evidence-and-the-release-track). Launch the packed client to verify WebView2 behavior. Report build, unit tests, packed execution and each tested connection channel separately.

For release work, check [independent versions](../dsh-mobile-maintenance/references/collaboration-and-releases.md#independent-versions) against the Windows project. Preparation requires separate [publication authorization](../dsh-mobile-maintenance/references/collaboration-and-releases.md#prepare-then-publish-only-when-authorized) before pushing a release tag.

For related tasks, use [mobile page UI](../dsh-mobile-android-ui/SKILL.md), [plugin loading](../dsh-mobile-plugin/SKILL.md), [connectivity](../dsh-mobile-connectivity/SKILL.md), [testing and CI](../dsh-mobile-testing-ci/SKILL.md) or [collaboration and releases](../dsh-mobile-collaboration-release/SKILL.md).
