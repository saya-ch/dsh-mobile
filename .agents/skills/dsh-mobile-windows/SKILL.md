---
name: dsh-mobile-windows
description: >-
  Maintain the DSH Mobile Windows x64 WPF and WebView2 client. Investigate startup failures,
  clipped desktop controls, DPI scaling, desktop settings lost after restart, tray icons,
  portable packages and installers. Verify the running client or prepare a Windows release.
  Standalone WPF client only (not the DSH web desktop Mobile Access panel). Use mobile UI
  for shared page rendering and connectivity for gateway failures.
  用于 Windows x64 WPF/WebView2 独立客户端开发、DPI 布局、设置持久化、托盘图标与打包发布（不含 DSH 网页端管理面板）。
---

# Windows desktop client

**Keep this skill current.** Follow the [shared update rules](../dsh-mobile-maintenance/SKILL.md#keep-this-skill-useful) when an authorized change affects this guidance.

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once per task. Select the relevant section of the [Windows client guide](../dsh-mobile-maintenance/references/windows-client.md).

- For desktop layout or theme changes, use the [shared UI measurements](../dsh-mobile-maintenance/SKILL.md#match-evidence-to-the-claim) and [review desktop layout at the logical size](../dsh-mobile-maintenance/references/windows-client.md#review-desktop-layout-at-the-logical-size). The client is [its own surface, not Android](../dsh-mobile-maintenance/references/windows-client.md#desktop-is-its-own-surface-not-android-at-a-larger-size). Record screenshot dimensions, display scale and actual WPF width in DIPs.
- For preferences lost on restart, check [settings ownership](../dsh-mobile-maintenance/references/windows-client.md#one-writer-owns-datasettingsjson). Concurrent editors of the client's hot files need [one writer at a time](../dsh-mobile-maintenance/references/windows-client.md#hot-files-one-writer-at-a-time), and the picker artwork needs [per-size icon files](../dsh-mobile-maintenance/references/windows-client.md#icons-ship-per-size-artwork). Change one setting and verify the others survive a restart.
- For late watcher renewal, notifications after switching computers, or startup choosing the wrong saved computer, check [watcher lifetime and startup ownership](../dsh-mobile-maintenance/references/windows-client.md#watchers-own-one-connection-lifetime). Keep real dispatcher tests separate from WebView2 runtime claims.
- For packaging and runtime claims, follow [build evidence and the release track](../dsh-mobile-maintenance/references/windows-client.md#build-evidence-and-the-release-track). Launch the packed client to verify WebView2 behavior. Report build, unit tests, packed execution and each tested connection channel separately.

For release work, check [independent versions](../dsh-mobile-maintenance/references/collaboration-and-releases.md#independent-versions) against the Windows project. Preparation requires separate [publication authorization](../dsh-mobile-maintenance/references/collaboration-and-releases.md#prepare-then-publish-only-when-authorized) before pushing a release tag.

For related tasks, use [mobile page UI](../dsh-mobile-android-ui/SKILL.md), [plugin loading](../dsh-mobile-plugin/SKILL.md), [connectivity](../dsh-mobile-connectivity/SKILL.md), [testing and CI](../dsh-mobile-testing-ci/SKILL.md) or [collaboration and releases](../dsh-mobile-collaboration-release/SKILL.md).
