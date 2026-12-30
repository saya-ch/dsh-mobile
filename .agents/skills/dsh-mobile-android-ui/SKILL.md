---
name: dsh-mobile-android-ui
description: >-
  Debug DSH Mobile Android startup, builds, APK installs, ADB regressions, native controls,
  ANRs, cookie handling and WebView behavior. Also handle clipped session tabs, keyboard overlap,
  drawer gestures, page extension Workers and theme problems on the mobile web page. Route gateway
  failures to connectivity and Windows shell issues to the desktop skill.
  用于 Android 启动崩溃、APK 安装、ADB 调试、原生调色板、Cookie、WebView、移动网页布局与扩展 Worker。
---

# Android App and mobile web UI

**Keep this skill current.** Follow the [shared update rules](../dsh-mobile-maintenance/SKILL.md#keep-this-skill-useful) when an authorized change affects this guidance.

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once per task. Choose the reference for the affected surface.

## Android App and device debugging

- [Startup crashes and ProGuard R8](../dsh-mobile-maintenance/references/android-and-adb.md#startup-crashes-and-proguard-r8): AndroidX Startup failures, `WorkDatabase_Impl` keep rules and minified APK verification.
- [Background notifications and opt-in policy](../dsh-mobile-maintenance/references/android-and-adb.md#background-notifications-and-opt-in-policy): keeping user opt-in across temporary service stops and package replacements.
- [Device debugging and loopback ADB](../dsh-mobile-maintenance/references/android-and-adb.md#device-debugging-and-loopback-adb): device identity, `dsh1.`/`dsh2.` pairing, loopback relay, CDP inspection and foreground ownership checks.
- [Pairing, cookies and native recovery](../dsh-mobile-maintenance/references/android-and-adb.md#pairing-cookies-and-native-recovery): Keystore retention, `RestoreAttemptGate`, async `CookieManager.flush()` in `NativeSessionCookieInstaller`, cancellation and readiness stages.
- [WebView lifecycle, file chooser, palette and Back](../dsh-mobile-maintenance/references/android-and-adb.md#webview-lifecycle-file-chooser-palette-and-back): insets, staged WebView adoption, file chooser transitions, native palette (`attachBaseContext`/`onConfigurationChanged`) and claim-based Back dismissal.

## Mobile web presentation

- [Viewport bands, rightbar and layout ownership](../dsh-mobile-maintenance/references/mobile-presentation.md#viewport-bands-rightbar-and-layout-ownership): `data-dshm-wide`, `data-rightbar-docked`, `data-rightbar-fullscreen` and root-grid ownership.
- [Upstream DOM hooks, slots and scoping](../dsh-mobile-maintenance/references/mobile-presentation.md#upstream-dom-hooks-slots-and-scoping): direct-child selectors, session header predicates, plan-review cards and slot metric comparisons.
- [Session tabs, composer, typography and attachments](../dsh-mobile-maintenance/references/mobile-presentation.md#session-tabs-composer-typography-and-attachments): tab text budgets, old-engine boot feedback, local typography, Lexical Enter limits and file/draft attachments.
- [Android Back, media playback and client modules](../dsh-mobile-maintenance/references/mobile-presentation.md#android-back-media-playback-and-client-modules): Back-to-drawer opt-in (`src/back-opens-drawer.ts`), Blob/CSP media checks and client module exclusions.
- [Custom assets and page extension Workers](../dsh-mobile-maintenance/references/mobile-presentation.md#custom-assets-and-page-extension-workers): Gateway asset ownership, Worker memory/time budgets, notification digests and keeping `src/mobile-guide.ts` (the `/mobile` customization contract) aligned.

When the keyboard covers the composer only in the App, consult both references. Compare native window insets with the page viewport before choosing where to fix it.

Report browser and physical device observations separately. Follow [independent versions](../dsh-mobile-maintenance/references/collaboration-and-releases.md#independent-versions) for App release preparation.

For related tasks, use [plugin loading](../dsh-mobile-plugin/SKILL.md), [connectivity](../dsh-mobile-connectivity/SKILL.md), [testing and CI](../dsh-mobile-testing-ci/SKILL.md) or [collaboration and releases](../dsh-mobile-collaboration-release/SKILL.md).
