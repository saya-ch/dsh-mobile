---
name: dsh-mobile-android-ui
description: Debug DSH Mobile Android startup, builds, APK installs, ADB regressions, native controls, ANRs, cookie handling and WebView behavior. Also handle clipped session tabs, keyboard overlap, drawer gestures, page extension Workers and theme problems on the mobile web page. Route gateway failures to connectivity and Windows shell issues to the desktop skill.
---

# Android App and mobile web UI

**Keep this skill current.** When verified behavior, architecture or a durable requirement changes a maintenance decision, update the owning guidance alongside the authorized change. For a read-only review, report the finding. Link the source or test, replace superseded advice and keep one-off results out of the skill. See [maintenance guidance](../dsh-mobile-maintenance/references/collaboration-and-releases.md#maintain-the-guidance).

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once per task. Choose the reference for the affected surface.

- For APK builds, startup crashes, native palettes, permissions, notifications or device checks, read [Android and ADB](../dsh-mobile-maintenance/references/android-and-adb.md). Identify the device and installed build before testing. Preserve pairings and the established signer.
- For page extension Workers or the mobile page in a browser or WebView, read [mobile presentation](../dsh-mobile-maintenance/references/mobile-presentation.md). Reproduce at the reported viewport and measure the rendered controls. Check keyboard focus and scrolling through the interaction.
- When the keyboard covers the composer only in the App, consult both guides. Compare native window insets with the page viewport before choosing where to fix it.

Report browser and physical device observations separately. Follow [independent versions](../dsh-mobile-maintenance/references/collaboration-and-releases.md#independent-versions) for App release preparation.

For related tasks, use [plugin loading](../dsh-mobile-plugin/SKILL.md), [connectivity](../dsh-mobile-connectivity/SKILL.md), [testing and CI](../dsh-mobile-testing-ci/SKILL.md) or [collaboration and releases](../dsh-mobile-collaboration-release/SKILL.md).
