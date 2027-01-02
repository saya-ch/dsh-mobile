# Xiaomi submission and MiPush setup

What is already in the tree and what still needs the Xiaomi console.

## Signing

Xiaomi authorizes the exact package and signing certificate. Preserve the established
release signer described in the [Android App guide](../apps/mobile/README.md#build);
the official key is held in repository Secrets. A key generated for an earlier local
build is not that identity and must not be submitted as the official release signer.

Local Debug builds use `io.github.sayach.dshmobile.debug`, a Debug certificate and
separate app storage. Register that exact package/certificate only for its own test
configuration. Release builds keep `io.github.sayach.dshmobile` and the established
signer. Do not replace a signing key or clear installed app data to test an island.

## MiPush

Evaluated and dropped. The client SDK was vendored and the receiver compiled, but
the server-side sender needs AppID/AppKey/AppSecret plus a RegID reported by the
phone, and none of that exists yet. The integration was removed; re-adding it is
a deliberate later step.

## When an island is requested

While the App session is resident, DSH requests the task island whenever the
island switch is on and the current content has not been swiped away. Root task
states only feed the counts and the summary text: with no snapshot at all the
island still shows `▶0   ✓0`. Merely enabling Live Updates in Android settings or
receiving a task-completion alert does not create an App session.

| Native task state | Effect on the island |
| --- | --- |
| Root task `running` | Counted in the `▶` in-progress total |
| Root task `waiting` for approval/input | Counted in `▶`, also shown as `?` |
| Root task `completed` | A successful unread completion adds to `✓` |
| Root task `failed` / `cancelled` | Shown as `✕` / not counted as completed |
| Only a child/subagent is active | Not counted; the island keeps the last counts |
| No task-progress snapshot | `▶0   ✓0` while the App session runs |

To observe the actual path: install the current APK, connect to the paired DSH,
enable background reminders, and keep a root task running long enough for its
progress snapshot to reach the App. Return to the home screen before it finishes.
Allow for system foreground-notification deferral: the reference AVD took about
ten seconds to publish a newly started service record. A task that settles earlier
may produce only a completion alert. Check the task widget/progress state; the
`task-notify` event and the `task-progress` snapshot are different delivery paths.
While the background service runs, its one notification (ID 7100) carries the
Live Update; without the service, the standalone task record is ID 7101. While
an App session is resident (island enabled, not dismissed, and non-iroh), ID 7100
stays promoted as the resident zero-count island (`▶0   ✓0` when the cached snapshot has no active, completed, or failed tasks; retained completed tasks still count toward `✓` and failed tasks appear as `✕`). It falls back to the ordinary quiet service notification (`VISIBILITY_SECRET`)
only after the App session ends (or when the island is disabled, dismissed, an
iroh device is selected, or the cached snapshot belongs to a different device).

Compare notification permission, `hasPromotableCharacteristics()`,
`canPostPromotedNotifications()` and the posted `FLAG_PROMOTED_ONGOING` separately.
The [Android Live Updates guide](https://developer.android.google.cn/develop/ui/views/notifications/live-update)
requires a standard supported style, a title, ongoing state, a promotion request,
no custom views/group summary, and an eligible channel; OEMs can add conditions.
AOSP channel `IMPORTANCE_LOW` is above `IMPORTANCE_MIN` and is not by itself proof
of a promotion failure. The system UI decides where and whether to show its chip;
a Pixel status chip does not establish HyperOS Super Island rendering.

AgentMonitor is a useful reference for separating three things: its default
`ALWAYS` trigger can keep an idle connected session promoted; its real service
still requires `CONNECTED`, while its sample preview bypasses connection state;
and ordinary event alerts never request promotion. Its status notification uses
a silent DEFAULT channel, standard BigText style, ongoing/public state and short
critical text. It has no Xiaomi focus payload. DSH keeps the island tied to an
App session instead of an always-on connection indicator; copying the sample
preview or the `ALWAYS` default would change the trigger, not prove that an
actual task notification was promoted.

Keep critical capsule text separate from detailed notification content. Android may
show only the icon when a long label cannot fit. `TaskProgressLiveUpdate.criticalText()`
uses geometric glyph counts (`▶ / ? / ✕ / ✓`, capped at `9+`), not localized
running/waiting labels, and ignores `connected`; disconnected status is placed in
the expanded notification detail body instead.
The registered-service regression exercises the real LOW channel, verifies both
foreground-service and promoted flags, and verifies the resident zero-count island
after tasks settle. That proves the actual publisher on the reference AVD, not
live snapshot delivery or HyperOS UI.

## Background refresh and visual limits

The native background stream receives full task snapshots without a visible WebView.
The 15-minute WorkManager schedule is a fallback; opening the App or tapping widget
refresh enqueues a one-shot request. "Enabled" stores the opt-in, while "connected"
describes the current stream, and unrestricted battery settings do not imply either.
The service observes the shared validated snapshot for its entire lifetime, so a
polling result also redraws its owned notification instead of updating only the widget.
It unregisters the observer on teardown. After the App session ends, a running
service continues calling `progressStore.save(..., replay = ...)` on incoming
`task-progress` and `task-progress-snapshot` events to keep the cached state
current and drive completion alerts; only immediate widget UI redraw
(`TaskProgressWidgetUpdater.refreshAll`) is gated on `isAppRunning()`. A real
HTTPS stream fixture must verify background changes separately from the
disconnected promotion-policy fixture above.

The system draws the island outline and animation. The public Android and Xiaomi
contracts checked here expose no control for an outer RGB ring, a completion RGB
breathing outline, or their simultaneous composition. Android Live Updates require
an ongoing activity; settled results use ordinary notifications. Xiaomi template
designs advertise dynamic icons, but that does not establish an outer-ring API or
a complete public animation asset/playback contract. Do not invent animation fields
or imitate a native animation with frequent notification bitmap replacements. See
the [Android guide](https://developer.android.google.cn/develop/ui/views/notifications/live-update),
[Xiaomi template guide](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2131)
and [Xiaomi FAQ](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2146).

## Super Island

The client sends one ongoing task notification through two paths:

- Android Live Updates: the manifest declares `POST_PROMOTED_NOTIFICATIONS` (introduced in
  Android 16 QPR / API 36.1), and the notification requests promotion on API 36+ even
  before the user enables it, so the per-app control can appear.
- Early Android 16 requires colorization, while newer frameworks including Android 17
  reject it for promotion. `TaskProgressLiveUpdate` asks the running framework's
  `hasPromotableCharacteristics()` for the uncolorized and legacy colorized shapes,
  preferring the uncolorized one. If neither qualifies, it keeps an ordinary ongoing
  notification. Structural eligibility, app/channel permission and actual system
  promotion are separate observations; inspect all three when debugging.
- Xiaomi focus notifications: `XiaomiFocusNotification` queries protocol 3+ and
  `canShowFocus`, then adds the existing `miui.focus.param` / `param_v2` template and
  icon bundle. Permission decisions are cached for one minute. Main-thread callers
  reuse a fresh result without issuing or waiting for a provider call; stale or
  unknown results are denied until a worker refreshes them. Missing providers,
  missing result keys and exceptions fail closed, with a diagnostic reason.

The foreground service owns the ongoing record while it is running; widget polling
must not post another ongoing record beside it. When tasks settle, completion
records use device-scoped tags (`scopedTag(tag, deviceKey)`) with the shared task
notification ID, `setOnlyAlertOnce(true)`, `VISIBILITY_PRIVATE`, and
`setAutoCancel(true)` without a `deleteIntent`. When **Generic task reminders**
(`generic_text`) is enabled, titles and bodies fall back to generic localized
copy. Deduplication uses persisted per-device/per-turn completion records plus
`replay_history` (populated with `replay = true` from background SSE
`task-progress-snapshot`, foreground SSE `task-progress-snapshot`, and HTTP
polling `GET /mobile-access/tasks` in Android `0.8.20`), without disabling future
task notices. **iroh** devices are explicitly excluded from the island,
background reminder service, foreground sync, and widget polling.

Local focus payloads and Android Live Updates do not depend on MiPush. MiPush is a
separate server-push integration and remains absent from this tree.

For Xiaomi's proprietary focus-notification route, follow the current console's
requirements for the package, signing certificate, scenario review and test-device
whitelist. The official [integration guide](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2132)
requires `com.xiaomi.xms.APP_ID` authentication metadata and `com.xiaomi.xms.BUILD_TYPE_DEBUG`
to match the submitted signing certificate for this route, including production builds.
This repository has no issued App ID and does not invent one. The local client route
does not require MiPush. The [development guide](https://dev.mi.com/xiaomihyperos/documentation/detail?pId=2131)
defines the provider, protocol and `param_v2` fields, including `ticker` inside `param_v2`
and `islandTimeout` in seconds. Android Live Updates can also be supported by HyperOS
independently of this proprietary route. A provider decision or a successful
notify() call alone does not prove that HyperOS rendered an island.

For camera-side summary placement, the development guide links the official
template library: the `imageTextInfoLeft` component is the left A region and the
sibling `bigIslandArea.textInfo` component is the right B region. The task island
puts the in-progress count in A after its icon, and the question/error indicators
(when any) plus the unread-completion count in B, completed at the right edge.
A must carry an icon: the template has no text-only A component, and the collapsed
capsule falls back to A's icon and then to the App's desktop icon. Keep this split
separate from Android's single `shortCriticalText` string; neither API lets the
App promise a particular island width or prevent SystemUI's symmetric expansion.

An ordinary Android Studio image exercises Android's notification framework, not
Xiaomi's provider, authorization service or SystemUI. Final Xiaomi acceptance requires
a compatible HyperOS device or Xiaomi image and the corresponding package/signer
configuration. Local tests cover cache behavior, payload/icon consistency and
notification publication; they do not establish Xiaomi-side approval.
