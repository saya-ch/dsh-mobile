# DeepSeek Harness Android App

[简体中文](README.zh-CN.md) · [Back to the project](../../README.en.md)

DeepSeek Harness is the display name of this community-maintained Android WebView app. It opens the plugin's authenticated HTTPS page rather than bundling another DSH frontend. The app and mobile browsers receive the same DSH features and computer-side mobile customizations.

The current stable app is **0.8.15** (build 108). The plugin and the app update separately, and **a plugin update usually does not require reinstalling the app**. See the [0.8.15 changes](#0815-update).

This APK supports Android 10 or later. iPhone and iPad use the [Safari Home Screen web app and optional Web Push](../../docs/WEB_PUSH.en.md), not this Android package; no native iOS app is distributed.

## Install and pair

1. Install and enable the plugin using the [project quick start](../../README.en.md#quick-start). Complete LAN setup from the command line or the computer's **Mobile Access** panel.
2. Install from [GitHub Releases](https://github.com/saya-ch/dsh-mobile/releases/tag/android-v0.8.15). **The compatibility build is fine for normal use**; you only need the full `-iroh.apk` when the computer side has the iroh channel enabled. Either build installs over the old one and keeps your pairings — **do not uninstall the old app or clear its data**, that loses them.
3. On the computer, generate a pairing key/link under **Mobile Access → Local network**, or configure a remote provider and generate a pairing QR code in its panel. In the app, choose the matching connection mode and scan or paste the link.
4. Name the computer. The app stores each LAN or remote pairing as its own record. The phone does not need a cpolar, Cloudflare or Tailscale app.

For LAN, the app also offers a scan and manual `https://IP:port` entry. Discovery cannot bypass firewall rules, campus-network isolation or missing routes; use a reachable address or a remote channel when necessary. Browser pairing has its own [connection instructions](../../README.en.md).

## Devices and settings

The **Paired computers** list shows names, connection types, addresses, reachability and recent connections. Tap a row to connect; long-press or use **More** to rename, check, reorder or delete its local record. New records append to the list; **Move up / Move to top** changes presentation, not the startup choice. **Add computer** accepts a fresh pairing link; pairing the same installation in the same mode retains its custom name.

| Location | Setting or action |
| --- | --- |
| Device list → Settings → Startup behavior | **Open DSH directly** (default) selects the last-used eligible pairing, even when several computers are saved. **Show device list** asks you to choose at each launch. |
| Device list → Settings → Interface language | **Follow system** (default), Italiano, English, 简体中文, 日本語, 한국어, Español, Français or Deutsch. The screen rebuilds and returns to Settings. The choice covers the whole App: both screens, the always-on notification and the notification-channel names that Android shows in system settings. Language names are written in their own language. |
| Device list → Settings → Appearance | **Follow system** (default), **Light** or **Dark**. The screen repaints immediately and returns to the settings page; an explicit choice keeps the same palette when the system switches at night. |
| Device list → Settings → App icon | The default is the DSH whale-girl mascot holding a phone; the Whale girl A, B, C and D poses plus six whale-mark colors are also selectable. Switching only changes the launcher entry — package identity and paired data stay untouched. |
| Device list → Settings → Automatic same-computer connection | App 0.6.7+ with plugin 0.6.16+: keep **Manual** (default), choose **Detect and ask**, or enable **Automatic switch and notify**. Pair LAN and remote independently; [switching rules](#automatic-same-computer-connection) explain draft handling. |
| Device list → Settings → Picture-in-picture | App 0.8.1+: **On** keeps the current DSH page in a floating window when you leave the app; only a screen that really shows a DSH page floats, never the device list or the settings pages. Since App 0.8.2 the window holds a proportionally shrunken copy of the whole page, so a fixed-size widget keeps its share instead of filling it. **Off** restores the ordinary move to the background. |
| DSH page → Settings → General → Switch computer | Return to the paired-computer list. Holding the top-left drawer toggle provides another entry. These actions belong inside the app's webpage, not the device-list settings. |
| <a id="062-update"></a>DSH page → Settings → General → Page zoom | App 0.6.2+ with plugin 0.6.3+: 80–125%, reset to 100%. Saved app-wide without reloading the conversation. |
| DSH page → Settings → General → Mobile font size | Default 16px, range 12–32px; saved for the current address. Supported themes also expose code size and body/code font choices. Editable inputs retain a 16px minimum; terminal fonts remain DSH-owned. |
| DSH page → Settings → General → Mobile page modules → Manage | Choose optional frontend modules for this paired device. This neither uninstalls computer plugins nor revokes their authorization; [module rules](../../docs/CLIENT_MODULES.en.md) describe dependencies and applying changes. |
| DSH page → Settings → General → Task notifications | Request Android notification access or open the app's system notification settings. See [notification limits](#notifications-and-extensions). |

Page zoom changes the whole page and is separate from per-address text preferences. App-only actions are shown only when the native bridge supports them. Native screens use the App's interface language, which follows the Android system language by default and can also be chosen in Settings (Simplified Chinese, English, Italian, Japanese, Korean, Spanish, French or German); webpage copy follows DSH's selected locale. DSH does not currently expose Italian.

Deleting a local record removes its saved token and pinned CA, not the computer's authorization or every short-lived WebView cookie. Use **Mobile Access** on the computer to revoke access immediately. A full Android clear-app-data reset removes all pairings and web data and is not a normal reconnection step.


## 0.8.15 update

The full build now carries optional iroh relay URLs from pairing descriptors into saved device bindings and the native transport (up to 8 `https://` domain names, competing with n0 relays in the same pool), reports iroh failures by actual cause, hardens timeouts/downloads/recovery/device caching, checks iroh status on resume, summarizes pasted pairing info, surfaces `device-limit`, and drops experimental iroh wording across all eight locales. Both builds also capture same-origin `blob:` `<a download>` links in the WebView through the existing `files.save` bridge (reported by @leonchang35 in [#571](https://github.com/saya-ch/dsh-mobile/issues/571)). Update in place to keep existing pairings.

## 0.8.14 update

Task-progress polling and background streams now reuse one short native Session instead of renewing on every request. Deleting a local pairing, clearing site data or a revoked/expired device clears its cached Session, and a late renewal cannot repopulate it. Background event-stream connections are closed when opening fails, and a fresh binding gets its own immediate 401 retry. After upgrading, the existing task-island notification's first swipe still dismisses it even though its old delete fingerprint includes `step`/`tool`. Update in place to keep existing pairings.

## 0.8.13 update

The task-island notification no longer posts again when only a task's `step` or `tool` changes. Those fields are not rendered in the notification, but were part of its content identity and rotated the delete token on every progress event. Same-turn step/tool progress now leaves the record and its delete token in place, so a locked screen is not woken by unchanged ongoing content; real task, count, connection, language and theme changes still update. Update in place to keep existing pairings.

## 0.8.12 update

This release fixes a background ANR in task-progress notifications introduced with 0.8.11. A device-preference change could run inside a SharedPreferences commit and wait for the task-progress store lock while a background worker held that lock and waited for the same preferences. The preference callback is now deferred to the main queue, progress is published only after the store lock is released, and publishes keep the order the store accepted. Update in place to keep existing pairings.

## 0.8.11 update

This release fixes a launch crash in both Android 0.8.10 APKs. AndroidX Startup opens WorkManager's Room database before the app's own code runs, and the minified 0.8.10 builds had dropped the database's no-argument constructor. The constructor is kept now, and both release artifacts are checked for it. Update in place to keep existing pairings.

## 0.8.10 update

Follow running tasks in the ongoing notification or add a task widget from the home screen. Tap a task to open its conversation on the paired computer. Android and the device manufacturer decide whether the notification also appears as a Live Update. Interactive HTML previews can now open same-origin Blob documents in the embedded frame.

## 0.8.9 update

At the root, Back now sends the App's task to the background so you can return to the same live WebView. Android may still reclaim it. A configuration change no longer sends you back to a Session from an earlier notification tap. Anonymous crash reports also redact more local paths and request URLs.

## 0.8.6 update

The App reports an anonymous crash to the same Sentry project as the plugin and the Windows client. Only an error's stack leaves the device: screenshots, view hierarchy, interaction recording, the device block, the server name and the installation id are switched off or removed before sending. The paths inside an error are reduced to file names. On Android the debug metadata block is retained with only each image's `code_file`/`debug_file` reduced to its file name, while Windows drops its block entirely, so an ANR cannot carry the mapped path of every native frame, and no performance trace is sampled. The release also carries a mapping UUID, so the obfuscated names CI receives can be read back.

Reporting can be turned off by calling `CrashReporting.setEnabled(context, false)`; a change takes effect on the next launch. There is no settings entry for it yet. The full statement is in [SECURITY.md](../../SECURITY.md).

## 0.8.5 update

The interface language is now a setting. The app used to follow the Android system language and nothing else; Settings now offers Follow system plus the eight shipped languages (Italiano, English, 简体中文, 日本語, 한국어, Español, Français, Deutsch), each named in its own words. It is saved the way the theme is: the page rebuilds and returns to Settings.

The choice covers the whole app, not just the main screen. The scanner has its own hint and zoom labels, and the background service reads its strings from a context no activity wrapper reaches — so the always-on connection notification, the task-completion notification and the channel names Android shows in system settings all stayed in the system language. They follow the choice now.

Eight locales ship alongside the plugin: Simplified Chinese, Italian, Japanese, Korean, Spanish, French and German each carry every string and plural the source language does.

A real-device pass found and fixed one display defect: on the Japanese settings page a longer title was clipped at the card edge with no ellipsis while the value column was squeezed to two characters. Titles now wrap to two lines with an ellipsis, which also covers the longer Latin locales.

## 0.8.4 update

Downloads now keep their real filename and extension. DSH serves files from `/api/file?path=…`, so the last segment of the address is the endpoint name rather than the file, and the previous naming could only fall back to `file.bin`. The name now resolves in three steps: a usable `Content-Disposition` from the response, the decoded `path` on that route, and only then the address itself; a generic `application/octet-stream` no longer replaces an APK's extension in the save dialog. `inline` responses keep their filename too, because the download callback has already been entered by then. Thanks @LzBsA for [#471](https://github.com/saya-ch/dsh-mobile/pull/471).

## 0.8.3 update

**Check for updates** can now finish the upgrade inside the App: tapping Update downloads the matching build (full and compatibility builds are picked from what is installed, so they cannot be crossed), and only a build that passes verification is handed to the system installer. Android 8+ asks once for "install unknown apps"; the dialog sends you to Settings and the download resumes when you return — except on some vendor builds such as ColorOS, where it does not (see [acceptance and known limits](#acceptance-and-known-limits)). A failed verification deletes the file and offers a retry; a failed download reports why (network / too large / cancelled) and can be retried or replaced by the browser download.

Tapping the preview header filename now opens a **Copy Path / Share File** menu where the device supports it. **Share File** hands off the current original bytes (Web Share on supported browsers, the `files.share` native bridge in the App); clients without the capability keep one-tap path copy.

## 0.8.2 update

- The floating window now shows a small copy of the whole page. 0.8.1 refitted the layout into the window, so a widget with a fixed size, like a status overlay plugin, kept its pixel size and filled it. The full-screen layout width is kept and the page is scaled down instead.

## 0.8.1 update

- Add **Settings → Picture-in-picture**: leaving the app keeps the current DSH page in a floating window, so status plugins stay visible. Only a live DSH page floats; the device list and the setup screens never do. Turning it off restores the previous behaviour of a plain background switch.

## 0.8.0 update

- Rebuild the App's own screens on one visual system: a diagonal colour wash over a faint drifting grid, glass cards, tonal primary actions with their own pressed state, one bottom-sheet family for every menu and prompt, and page transitions that follow the screen depth. Light and dark palettes are tuned together, and the light wash stays under 8% so body text keeps its contrast.
- Add **Settings → Appearance**: follow the system (default), light or dark. The choice is resolved before the first view is painted and returns to the settings page after the rebuild.
- Fix the pairing and connection defects the review found: an exhausted one-time key returns to the page it came from with its guidance shown inline (the Iroh page included), the post-pairing name sheet survives a background round trip, a returning page keeps its back direction, and the drifting backdrop no longer keeps a left page alive.
- Restore the clear-data entry on its own settings card, and repair the light-mode separators, the night wash, the icon tiles and the icon summary captions.

Both APKs keep the same package identity and the established signer.

## 0.7.6 update

A new default app icon: the DSH whale-girl mascot holding a phone. **Device list → Settings → App icon** also offers the Whale girl A, B, C and D poses next to the six whale-mark colors; switching only changes the launcher alias, so the package identity, paired data and background service stay untouched, and a launcher may take a moment to redraw.

The Tailscale pairing failure now names the same-tailnet case: when a `.ts.net` address stays unreachable, the message explains that a phone on the same tailnet cannot pair through the Funnel entry (closed to tailnet-internal traffic by design) and points at turning Tailscale off, using mobile data, or pairing over the LAN address; a phone outside the tailnet keeps the existing VPN/proxy/DNS guidance.

Both APKs keep the established signer and upgrade in place with existing pairings preserved.

## 0.7.5 update

Show the plugin's own text in a background completion reminder: when the announced event carries the bounded title and body introduced in plugin 0.8.8, the lock-screen record uses the Session display name and the turn's first line, and falls back to the localized fixed strings when the event carries neither, so an older plugin behaves exactly as before. Each field is trimmed to a single line, stripped of control characters and bounded before use, and the text is never written to the log.

Make the App the only delivery decision-maker for that record and stop reporting a delivery it could not perform: the service posts once per Session and turn — the same tag and the fixed notification id replace rather than add — and records the bounded stage `notify:blocked` instead of claiming success when notifications are disabled or the task channel is blocked. `notification.background.get` now also reports `canPost` (the OS-level permission and channel answer, not just stream health), which the page needs before it yields delivery to the App.

Report a notification the page owns when the plugin yields: with plugin 0.8.8 the page stays silent only while `enabled`, `connected` and `canPost` are all true, so a revoked permission, a blocked channel, a reconnecting service or an older plugin keeps the page's own reminder instead of leaving the turn silent.

Tell an untrusted source network apart from an expired pairing code: when the gateway answers HTTP 403 `{"error":"source_network_untrusted"}` (plugin 0.8.9 or later), the pairing dialog explains that the phone's network is outside the computer's trusted ranges and points at "Additional source networks", instead of claiming the one-time code expired. A plugin that still answers a bare `forbidden` keeps the previous message, so mixed versions behave exactly as before.

Add a native Check for updates entry to the device-list settings: it reads the published App descriptor straight from GitHub — not through the paired gateway — compares the build number, reports that the App is current, or offers the matching Android release page after an explicit confirmation. Nothing is downloaded or installed automatically, and a failed request only shows a retryable message.

Both APK variants retain the established signer and existing pairings; the notification text needs plugin 0.8.8 or later and the pairing message needs plugin 0.8.9 or later.

## 0.7.4 update

Cache the revision-addressed mobile page payload on the device, independently of the WebView's HTTP cache: a revalidated boot batch can revalidate with `If-None-Match` and serve the stored body after a 304, and a revision-named plugin combo bundle is addressed by its ordered module list and revision. A body is stored only after its size and SHA-256 match, and a cache miss or any integrity, epoch or ownership failure falls back to the ordinary request; documents, API responses, credentials and non-revisioned assets never qualify, and clearing site data or removing the paired device clears the store. The persistent background-reminder notification now reports the real phase — connecting, connected or not connected — and publishes `connected`, `lastEventAt` and a bounded `lastError` stage through `notification.background.get` and a `DshMobileBg` logcat line, background-service completion notifications carry their own `dsh-task-bg-` tag, the service rebinds to the newly active paired computer instead of retrying the previous Origin, and the opt-in is withdrawn when the active record cannot serve it, including an iroh pairing. A tapped task notification now opens the notified Session inside the live page through the page's in-place hook, falling back to route navigation when the page is not ready or cannot handle the route. Both APK variants retain the established signer and existing pairings; the page-side halves need plugin 0.8.7 or later.

## 0.7.3 update

Open the matching conversation after a task-notification tap by carrying a bounded same-origin `dsh-session` route through the native notification, and add an explicit, opt-in `dataSync` foreground service that keeps the current paired-computer event stream alive for completion alerts after Android suspends the page. The service shows a persistent notification, refuses iroh pairings, does not replay events across disconnection, and remains subject to Android foreground-service time limits and battery policy. Both APK variants retain the established signer and existing pairings; the background stream needs plugin 0.8.6 or later.

## 0.7.2 update

Accept the paired gateway's `wss:` certificate callback only when its host and port match the saved HTTPS origin and its certificate passes the pinned CA, validity, signature and SAN checks. Ordinary HTTPS navigation and download rules remain unchanged; third-party WebSocket paths still require computer-side approval. This is an App change and cannot be installed by updating npm. Both APK variants retain the established signer and existing pairings.

## 0.7.1 update

Update AndroidX WebKit to 1.18.0 and the build toolchain to AGP 9.4.1 / Gradle 9.8.2, retaining Android API 36 and the existing pairing format. Both APK variants keep the established signer and upgrade in place. Plugin 0.8.0's iPhone/iPad Web Push is a computer-side feature, not a reason to update the Android app.

## 0.7.0 update

App 0.7.0/build 85 adds optional iroh pairing and native transport in the full APK, working with plugin 0.7.0 or later. The compatibility APK retains existing HTTPS channels without native libraries, including on 32-bit devices. Legacy updates download compatibility by default; choose the full APK explicitly when using iroh. Both retain the device list, HTTPS pairings and established signer. Records from the standalone App do not migrate automatically.

iroh is off by default. Select **iroh** in the computer's **Mobile access** connection list, install the verified component, then enable it and generate a dedicated pairing QR code. Direct/relayed connectivity depends on both networks; mobile browsers cannot use this transport directly. See the [iroh guide](../../docs/IROH.en.md).

## 0.6.8 update

App 0.6.8/build 84 keeps the first page download under the existing overall connection deadline instead of interrupting it with a shorter page timer and automatically starting over. A genuine first-load failure keeps explicit retry; recovery for an already running page, TLS verification and cancellation remain available. Upgrade the App to receive this native fix; a plugin-only update cannot provide it.

## 0.6.7 update

App 0.6.7/build 83 adds optional same-computer LAN/remote switching when used with plugin 0.6.16 or later. Manual remains the default. Pair both entries independently, then choose a switching mode in device-list Settings. Eligible same-Session plain-text drafts can follow an automatic switch; this is not full-page state migration. See the [switching rules](#automatic-same-computer-connection).

Foreground recovery uses DSH's public reconnect operation. App 0.6.7 also advertises `auth.renew` for one native renewal attempt during a continuous disconnection. Page-requested renewal uses the existing cancellation and connection deadline, retains a compact **Stop reconnecting** action over an already displayed document and does not deliberately hide its keyboard. Session Cookie writes wait for platform callbacks and are serialized by host across Activity replacement. Recovery neither automatically replays operations nor refreshes the current page; Back at the root still exits the app. Existing official pairings and the release signer are retained.

Plugin 0.6.16 adds **Gallery → Take photo → File** to the dedicated mobile attachment menu when image attachments are supported. Gallery requests images through the standard picker, without a capture request; cancellation keeps the draft unchanged and old results cannot attach to another composer or document. App 0.6.4+ already supports this picker path, so the shortcut alone does not require another APK. **File** remains the general attachment entry; the picker shown depends on Android and the available providers. Browser pairing and reconnect pages also remember the supported DSH display language for the gateway hostname; native Android screens still follow the system language.

## 0.6.6 update

Android 0.6.6/build 82 prevents repeated automatic recovery while renewal or Cookie installation is already pending. Background restore work for the same credential waits for the previous worker to exit instead of overlapping it.

Cancellation and the connection deadline withdraw queued work and late results so an older recovery cannot replace a newer action. Existing pairings, package identity and the pairing protocol are unchanged; no data reset or re-pairing is required for this update. Network availability and recovery of an unsaved webpage still depend on the connection and WebView state.

## 0.6.5 update

Android 0.6.5/build 81 adds an immediate **Cancel connection** action during startup, saved-computer connection, LAN scanning and pairing. Cancellation returns to the device list or editable form without deleting existing pairings. **Stop reconnecting** retains a usable DSH page; a blank or failed document returns to the list.

The initial wait uses the whale-girl background, a centered loading indicator and a cancellation button, without a separate modal dialog. A trusted page's first visible commit reveals its own loading progress immediately. A small, nonblocking Cancel button remains until usable page controls appear; the app does not wait for every image or require a particular layout class.

One overall budget covers each connection, including queued work, native authentication, retries and initial page loading: **30 seconds for LAN, 60 seconds for remote access**. Retries do not restart it. Manual failures settle visibly, a cached unreachable status still permits retry, and failure never silently selects another computer.

Cancellation withdraws queued retries and late navigation results and requests native network disconnection. It cannot roll back a pairing already accepted on the computer; generate a new QR code if its one-time code was consumed. These native controls require App 0.6.5 or later; updating npm alone does not install them.

## Automatic same-computer connection

App 0.6.7 with plugin 0.6.16 or later offers three modes under Device list → Settings → Automatic same-computer connection: **Manual**, **Detect and ask**, and **Automatic switch and notify**. Manual remains the default. Pair LAN and remote independently. Only matching authenticated `installationId` values from successful native pair/renew/probe responses group endpoints. Older plugins/records without this value remain separate until authenticated refresh or renewal learns it; no re-pair/reset is needed. Discovery, names and matching addresses never authorize grouping. Every endpoint retains its own token, `instanceId` pin and CA.

Enabled modes prefer that same computer’s eligible LAN pairing on cold startup. When Wi-Fi is lost while using LAN, foreground detection probes the trusted remote candidate immediately instead of waiting for LAN renewal to time out. Foreground network callbacks and 30-second checks still use debounce, rate limiting and a switch cooldown. A transient LAN renewal failure may try only its trusted same-computer remote pairing; revocation, expiry, TLS and identity errors do not trigger fallback. Background callbacks and stale navigation results cannot switch pages. No sends or other writes are replayed.

**Limited plain-text migration, without DSH core changes.** When a page is already open, Detect and ask requires confirmation before replacing it. Automatic switch and notify can transfer one observed session's plain-text draft (including an empty draft, at most 256 KiB UTF-8) using the plugin's public session-scoped input facade. It keeps the source WebView alive while independently authenticating the target, opens that same session through the public UI navigation API, and imports only into an empty or identical target draft. The target import and final source revision must still match immediately before adoption; changed/conflicting text, stale callbacks, navigation or failed authentication cannot authorize adoption. A successful switch shows a brief notice; the old page is discarded only after adoption. Same-Origin recovery retains its existing preservation path.

This is **not full cross-Origin state migration**. Attachments, structured references, command mode, queues, observed submission/media/IME activity, multiple observed composers, and unknown or missing protocol state are not eligible for this automatic plain-text path. An ineligible source requires confirmation before switching. Target readiness or migration failure retains the source rather than silently discarding it. Cancel/defer keeps the page. Unobserved hidden drafts, detached/in-flight work, scroll and open panels are not transferred; these public APIs cannot prove their exhaustive safety. Save/copy that work before a confirmed reload.

Migration snapshots and leases are temporary in-memory state, not new cross-Origin storage. Writing the target uses DSH's normal draft persistence. Abort conditionally undoes only this import if its target revision is still unchanged; renderer loss or unavailable rollback cannot guarantee removal of a target draft already persisted by DSH. No send/upload is replayed. Device-test coverage and remaining network limits are listed under [acceptance and known limits](#acceptance-and-known-limits).

## Connections, recovery and trust

Device records, long-lived revocable tokens and pinned CAs are encrypted with Android Keystore. Existing LAN/remote slots migrate without re-pairing. Temporarily unreadable encrypted data is reported, not treated as an empty list or overwritten. An expired CA record remains available for deletion or re-pairing, while TLS continues to reject the expired certificate.

The app renews a short Web session only at the exact saved Origin. After a LAN address change, it can discover the same installation on the default port and renew under the existing pin. A rotated remote Origin cannot be discovered through its expired predecessor: scan the computer's current remote QR code to verify the new address. The old device token is never sent to that unverified address.

Discovery carries metadata only. DNS-SD/mDNS, UDP announcements and active port-3443 queries are supplemented by bounded HTTPS probes of visible private Wi-Fi/hotspot `/24` subnets. For other ports or routed subnets, enter the address manually. Discovery success is not pairing authorization.

LAN and self-signed FRP pairings fetch the CA without device credentials, verify its validity and fingerprint against the pairing key, and pin it privately for the exact Origin. Other TLS errors are rejected; no CA is installed in Android's system trust store. A leaf renewed under the same CA does not require re-pairing, but a changed or expired CA does.

Ordinary remote entries use publicly trusted HTTPS. The [managed FRP](../../docs/SELF_HOSTED_FRP.en.md) public-CA path supports App 0.3.3+; [existing-frps self-signed ingress](../../docs/ATTACH_EXISTING_FRPS.en.md) requires App 0.4.6+. Normal browsers do not automatically trust that private CA. Certificate lifetimes do not guarantee unattended availability.

Temporary network failures are not revocation. An online computer-side revocation marks the row **Removed on computer** and prevents later probes from restoring it. A device revoked while offline may instead receive the generic **Pairing expired** result; re-pair with a fresh code. The app does not reveal whether an unknown token belonged to a removed device.

Automatic recovery tries to retain an already mounted DSH document after renewal. Renderer loss or a failed boot may require reopening, so unsaved state cannot always be recovered. Supported rotation, window and keyboard changes retain the WebView; system theme/font/language changes, process termination and renderer failure may recreate it.

## Files, camera and input

### Standard attachments

App 0.6.4+ uses the system Photo Picker on Android 13+ for supported image filters. It preserves the webpage's MIME and multiple-selection settings within system limits. Other filters, capture requests, older Android or an unavailable picker use Documents. No storage permission is added and no manufacturer's gallery is guaranteed.

Standard file callbacks belong to the current WebView, Origin and document. With navigation-listener support, pending requests are withdrawn before document replacement and new selection waits for navigation to finish. Older WebViews use available callbacks; if selection stops opening after changing pages, update WebView or return to the device list and reopen the computer, without clearing data.

DSH keeps its file action in **Add**; Mobile adds **Take photo** and **Gallery** when the active attachment owner accepts images. Only the dedicated Mobile page puts **Gallery → Take photo → File** first; all other official actions retain their upstream order, and stock/desktop menu ordering is unchanged. **Gallery** opens an image-only standard file selector without requesting camera capture, using the system picker described above in the App and the browser's file picker elsewhere. It does not require a new Bridge capability or App build. **Take photo** explicitly requests camera permission and returns a full-resolution JPEG. Both use DSH's existing draft attachment intake; cancelling selection adds nothing, and a result belonging to a previous conversation or disposed page is ignored. For troubleshooting, select one small JPEG/PNG and inspect the unsent draft preview. Files awaiting submission need not already exist as computer-side image objects; no model request is necessary to check selection.

### Keyboard and page space

System Back first dismisses supported webpage layers, then handles same-origin WebView history and setup navigation. Model submenus return to their parent before closing. Starting with 0.8.9, Back at the root moves the App's task to the background. Reopening it can preserve the page, scroll position and draft while Android keeps the Activity and WebView alive. If the App opened inside another task or Android refuses the move, Back exits the Activity. No extra native toolbar is shown above the WebView.

The native soft-keyboard adapter uses plain Enter for a line break only with a visible inset-backed keyboard, no reported hardware keyboard, and a focused active-session composer. The plugin's separate touch-browser rule also uses Enter for draft line breaks, including external keyboards on touch-primary browsers. Menus, composition and modified shortcuts remain DSH-owned; non-touch desktop behavior is unchanged. Use Send for multiline messages or Shift+Enter where DSH's normal keyboard policy applies.

System bars, cutouts and keyboard occupancy are reserved once. A WebView that supports `HTTP_CACHE_MANAGER` and `MULTI_PROFILE` receives a minimum 64 MiB HTTP-cache quota for reusable versioned DSH resources; older engines retain their default quota. A Chromium-below-100 reminder is advisory, not a promise that every DSH API is supported on that engine.

A successful App connection does not establish that its engine can execute the page. The DSH 0.2.1-rc.2 frontend contains syntax Chromium 92 cannot parse. If system WebView cannot be updated, use a browser confirmed to work without clearing pairings. See the [old-engine notes](../../README.en.md#app-or-mobile-browser) for the plugin's startup feedback and support limits.

### Voice

DSH records audio through `getUserMedia` and sends it to the configured computer-side speech provider, not browser SpeechRecognition or the extension bridge. Android asks for microphone permission and accepts audio-only capture from the paired HTTPS Origin. Provider components, models and network access must work; granting recording permission does not verify transcription. Same-origin frontend plugins share that page permission.

## Notifications and extensions

Task reminders use Host completion events and pending-input cards. While the page is alive it sends notifications through the native bridge; **Settings → General → Task notifications** can explicitly enable **background reminders**, a foreground service that can be turned off in Settings and keeps the active paired-computer connection alive after Android suspends the page. The service remains subject to foreground-service time limits, battery policy and connectivity, displays a persistent notification, does not yet support iroh pairings, and does not replay events across disconnection. A tap may carry a bounded same-origin `dsh-session` route, which opens the matching conversation after a cold or warm start; any other target falls back to the app root. Cloudflare Quick Tunnels do not support the event stream; see [channel limits](../../docs/CLOUDFLARE_TUNNEL.en.md#quick-tunnel-feature-limits).

While an App session is running, including after Home moves it into the background, native HTTPS task-progress events and a 15-second snapshot fallback redraw the island and widgets without depending on the WebView. Ending the last Activity stops that session; the opted-in service then keeps its ordinary connection-status notification and completion alerts, while WorkManager refreshes widgets on its best-effort 15-minute schedule. Tapping widget refresh requests a one-shot read. Unrestricted battery use does not establish a healthy stream or current progress. Settings → General reports connected, not connected, or a bounded failure stage, also recorded in `DshMobileBg` logcat. Check that phase and whether new snapshots reach the App before attributing stale content to battery policy. Android foreground-service limits, OEM process suspension and network failure can still interrupt delivery. iOS uses Web Push instead.

In the current unreleased source, App Settings → Task island is a separate default-on switch. Launching the App immediately renders cached counts or 0 active / 0 completed. During the running App session, including Settings, PiP and Home, native HTTPS events update immediately and a direct snapshot read refreshes the island and widgets every 15 seconds. Home keeps the island and automatic updates; manual widget refresh does not withdraw it. Ending the final Activity stops this high-frequency feed and removes the island; widgets then use the best-effort 15-minute WorkManager schedule, and a widget refresh alone cannot start an island session. The opted-in background reminder service decorates its record as an island during the App session, then keeps its ordinary connection-status notification and independent completion alerts after that session ends. Swiping the island away suppresses identical content across polling, reconnects and navigation until a real root-task content change; explicitly enabling the switch also restores it. Turning it off leaves background reminders and pairings intact. No extra permanent service is started for the app-session stream, so Android may still reclaim the process. Native live progress does not yet support iroh. Compact text uses ▶active and ✓unread completed (capped at 9+); the full notification names both counts. Only unread successful root tasks count as completed; failures, cancellations and children are excluded. Tapping the summary opens the App, and entering the App marks completed successful root tasks read. Receipts persist per computer, root session, turn and start identity, so repeated snapshots stay read and new turns or retries become unread. Counts still cover the Host’s retained snapshot window, not lifetime history. Expanded notifications preview four root tasks, and widgets show 1, 3 or 6 recent tasks for 4×1, 4×2 or 4×4. These changes are not yet part of the stable APK.

The system controls the island outline and animation. No public Android or Xiaomi API was found for an outer RGB ring, a completion RGB breathing outline, or displaying both together. Dynamic-icon templates do not establish outline control. See the [island policy and visual limits](../../docs/XIAOMI_SUBMISSION.md#background-refresh-and-visual-limits); the current App does not implement these RGB effects.

The authenticated page may use the `dshMobile` bridge for `files.pick`, `files.share`, `camera.capture`, `share`, clipboard read/write, task notifications/settings, background reminders (`notification.background.get`/`set`), computer switching and page scaling. `files.share` stages a viewer file in bounded 192 KiB chunks up to 8 MiB per file and hands it off through the Android chooser. The separate extension `files.pick` returns one file, follows its requested MIME types and limits bridge-returned file bytes to 8 MiB. This is not the standard DSH attachment selector's limit.

Bridge file/camera operations are serialized with a five-minute deadline. Cancellation, document/session changes or WebView teardown reject stale results and clean up owned resources. Browser media selection waits for an actual result, explicit cancellation, abort or deadline; returning focus is not itself cancellation. Unsupported capabilities return `unsupported`.

Computer-side `host.mjs` extensions are trusted Node.js code, separate from this native bridge; the bridge cannot edit or upload their source. Computer-managed frontend assets and extension activation are documented in the [project guide](../../README.en.md), and optional Worker execution in the [Worker guide](../../docs/EXTENSION_WORKERS.en.md).

## Security properties

| Control | Android behavior |
| --- | --- |
| Transport | HTTPS only; Manifest cleartext traffic is disabled. |
| Trust | Exact-Origin platform trust or a privately pinned pairing CA. User-installed system CAs are not broadly trusted. |
| Navigation | Same-origin main frames remain inside; explicit external HTTPS links open in the system browser. |
| Permissions | Camera for explicit scanning/capture, microphone for DSH recording, notifications through a foreground permission/settings action, and an explicitly enabled `dataSync` foreground service for background reminders; standard file selection needs no storage permission. |
| Bridge | WebMessage listener validates exact top-level Origin and main frame; no `addJavascriptInterface` or arbitrary Android API. |
| Limits | Inbound message 1 MiB, clipboard 256 KiB, binary bridge result 8 MiB, reply 12 MiB. |
| Credentials | Bridge replies do not automatically include stored pairing credentials; there is no direct bridge API for reading the credential store or private keys. Clipboard contents and selected files may contain sensitive data: use only trusted extensions. |
| Downloads | Foreground GET from the exact Origin only; authentication-control paths are excluded. |
| Storage | Keystore-encrypted pairings and sandboxed web data; cloud backup and device transfer are disabled. Signing/TLS private keys must stay outside the repository. |

**Crash reporting.** The App sends an anonymous error report to Sentry: the error's stack plus a few diagnostic fields (version, platform, error type). Screenshots, view hierarchy, user-interaction recording, the device block and the breadcrumb trail are switched off, and the persistent anonymous installation id, the identity and the server name are removed before sending; the query string, fragment and a credential written in the request's URL's authority are stripped by reducing the request URL to its endpoint (scheme, host and path), and the local paths inside an error — including the frames of an ANR thread dump — are reduced to file names. The reduction reaches the paths this client recognises: the app's own install directory, shared storage, a home directory and a drive or UNC root. A native library under the App's own install directory is reduced to its file name, while a system library path — one under `/system`, `/apex`, `/vendor` or `/product` — is left as it stands, because it names no account. The request's endpoint survives: it is what says which call failed. The R8 mapping's UUID is kept, because it identifies a build rather than a person and is what makes a release stack readable. Nothing is collected before a failure, and no performance trace is sampled. Reporting can be turned off with `CrashReporting.setEnabled(context, false)`, which persists across launches; there is no settings entry for it yet. The full statement is in `SECURITY.md` at the repository root.

## Build

Use Android Studio or Android SDK 36 and JDK 17. The current build uses Android Gradle Plugin (AGP) 9.5.3 and the included Gradle 9.9.3 Wrapper.

```powershell
Set-Location apps/mobile/android
./gradlew.bat :app:lintDebug :app:testDebugUnitTest :app:assembleDebug -x :app:lintAnalyzeDebugUnitTest -x :app:lintAnalyzeDebugAndroidTest
```

The Debug APK is `app/build/outputs/apk/debug/app-debug.apk`. Official releases use the established signing key stored only in repository Secrets. A local unsigned Release build or a Debug install is not official-signer evidence.

Every build ships the iroh transport by default. It requires Rust 1.99.1 with the `aarch64-linux-android` and `x86_64-linux-android` targets plus an explicitly selected NDK:

```powershell
Set-Location apps/mobile/android
./gradlew.bat :app:assembleDebug -PirohNdk=C:/Android/Sdk/ndk/25.2.9519653 -x :app:lintAnalyzeDebugUnitTest -x :app:lintAnalyzeDebugAndroidTest
```

Pass `-PirohNative=false` for a fast toolchain-free lane that builds the original HTTPS shell without iroh transport; `IrohNative` reports itself unavailable. Using iroh requires the full build. The transport libraries are generated under `app/build/generated/iroh/jniLibs/` and never committed. A native-enabled build does not change the package identity or the established signer; the independent alpha signer from the standalone iroh app is not used here.

Native builds also include the JVM TLS verifier matching `native/Cargo.lock`, from the revision-pinned official Maven archive. Preserve its JNI/Proguard rules: compiling and packaging the `.so` alone is insufficient. The APK verifier checks the retained JVM classes and native entry names in both Debug and minified Release builds.

Current-source Debug builds use package `io.github.sayach.dshmobile.debug` with a `-debug.<number>` version suffix, currently `0.8.15-debug.9`. They install beside the official App with separate storage and pairings. They do not upgrade or migrate an older unsuffixed Debug installation; preserve that app and its data rather than uninstalling or clearing it to switch packages. Release builds keep `io.github.sayach.dshmobile` and the established signer.

The debug build number is the checked-in `debugBuildNumber = 9` in [app/build.gradle.kts](android/app/build.gradle.kts). Increment it for each subsequent Debug build (`10` produces `0.8.15-debug.10`); rebuilding without changing this value keeps the same number. This counter does not change the release version or `versionCode`.

The verified stable release is [Android 0.8.15](https://github.com/saya-ch/dsh-mobile/releases/tag/android-v0.8.15), build 108. The compatibility and full APKs each have a matching `.sha256` asset. Both public downloads retain the established release signer and package `io.github.sayach.dshmobile`. Earlier release history belongs in [CHANGELOG](../../CHANGELOG.md).

## Acceptance and known limits

- Both public 0.8.15 APKs match their SHA-256 files and the established V2 signing certificate (`f46bbee7…`). The compatibility APK (`dd64923f…`, 3,254,468 bytes) contains no JNI libraries. The full APK (`08bdb6e5…`, 31,484,159 bytes) contains the arm64-v8a and x86_64 iroh libraries. Both APKs passed CI signature and release DEX verification. No on-device launch or instrumentation run was performed on the published 0.8.15 release APKs; the changes are covered by JVM/Rust unit tests and the signed release build.

- Both public 0.8.14 APKs match their SHA-256 files and the established signing certificate (`f46bbee7…`). The compatibility APK (`9c8ce267…`, 3,230,064 bytes) contains no JNI libraries. The full APK (`4459286a…`, 31,360,323 bytes) contains the arm64-v8a and x86_64 iroh libraries. Both APKs passed the release DEX guard. No on-device launch or instrumentation run was performed for this release. The task-island legacy-dismissal, Session cache lifecycle and background stream fixes have JVM regression tests plus the signed release build as evidence.

- Both public App 0.8.8 APKs passed the release job's signature and size checks. Both were downloaded
  again after publication and their SHA-256 matched the published checksums (compatibility
  `6effa1c8…`, 2,777,176 B, no `lib/` entries and therefore no JNI libraries; full
  `647b4848…`, 30,907,931 B). The v2 signing certificate was compared against the published 0.8.7
  package and is the same (`f46bbee7…`), so an existing installation upgrades over it. The interface
  language was not re-checked on a device for this build, and no device was available to exercise the
  new save-a-page-file path.

- Both public App 0.8.5 APKs were downloaded and re-verified after publication: compatibility 2,121,185 B with no native libraries, full 30,241,760 B carrying only the arm64-v8a and x86_64 iroh transport libraries, both signed by `f46bbee7dbe47d18f49f…`, `versionCode 98` / `0.8.5`, each matching its `.sha256`.
- The interface language was checked on a device: the debug build (`0.8.5-debug`, 98) on Android 16 (API 36, arm64-v8a, 1080×2412), with the preference written to `dsh_mobile.xml` and a cold start — the device list, the settings page and the choice sheet all rendered in Japanese, with no crash. That pass is also how the settings-row clipping was found; after the fix every title and value reads in full on the same device. Not verified: `adb` tap coordinates do not land correctly on this model, so no language was switched by tapping the UI, and the scanner and notification copy were not checked on the device (the first needs a camera runtime permission `adb` cannot grant).
- The in-app update path was verified end to end by an outside contributor (tonbiattack) on two devices: an OPPO CPH2699 and a Pixel 10a, both moving from `0.7.6` by installing the `0.8.4` compatibility build over the existing install — no uninstall, no data cleared, its SHA-256 checked against the release asset first — then using Settings → Check for updates, which found `0.8.5`, downloaded it, verified it and handed it to the system installer. `dumpsys package` reported `installerPackageName=com.google.android.packageinstaller` with `originatingPackageName=io.github.sayach.dshmobile`, confirming the install came from the app. The signing certificate stayed the same across `0.7.6 → 0.8.4 → 0.8.5`, and both devices kept their pairings and opened the DSH page normally. The same pass found that on ColorOS the download did not resume after returning from the "Install unknown apps" screen and needed another Check-for-updates tap (Pixel was fine): the pending update lived only in an instance field, so an activity reclaimed while the user was away lost it, and `onResume` cleared it before checking the permission. Fixed in source — saved to `savedInstanceState` and kept until the permission is actually in place — to ship with the next App version. Not covered: only the compatibility build was tested; the iroh build and update reminders were not.
- Both public App 0.8.4 APKs were downloaded and re-verified after publication: compatibility 2,005,773 B with no native libraries, full 30,128,200 B carrying only the arm64-v8a/x86_64 iroh transport, both signed by `f46bbee7dbe47d18f49f95f940e1d368f0b79bd8ad9d15d488337fba51e92e87` at `versionCode 97` / `versionName 0.8.4` with matching `.sha256` assets. The tagged tree passed `npm run verify`, `lintDebug` (0 errors) and the Android unit tests described above.
- The filename fix was verified on a device: the same build (`0.8.4-debug`, 97) was installed on Android 16, launched and paired, then asked to download `/api/file?path=…app-debug.apk`; the save dialog prefilled `app-debug` and the system added `.apk`, where the earlier behaviour produced `file.bin`. The phone was on cellular data and reached the gateway through an `adb reverse` tunnel for the pairing.
- Both public App 0.8.2 APKs were downloaded and re-verified after publication: compatibility 1,975,765 B with no native libraries, full 30,105,416 B carrying only the arm64-v8a/x86_64 iroh transport, both signed by `f46bbee7dbe47d18f49f95f940e1d368f0b79bd8ad9d15d488337fba51e92e87` at `versionCode 95` / `versionName 0.8.2` with matching `.sha256` assets. The picture-in-picture scaling was measured in Chromium with mobile viewport emulation at the 324 px width the device reports before release: a fixed-size widget's share of the window falls from 0.37 to 0.11, which is a page scaled by 0.3. The upgrade was not repeated on a device for this build.
- Both public App 0.8.1 APKs were downloaded and re-verified after publication: compatibility 1,975,321 B with no native libraries, full 30,104,972 B carrying only the arm64-v8a/x86_64 iroh transport, both signed by `f46bbee7dbe47d18f49f95f940e1d368f0b79bd8ad9d15d488337fba51e92e87` at `versionCode 94` / `versionName 0.8.1` with matching `.sha256` assets. The compatibility APK was then installed over App 0.8.0 on a PJW110 running Android 16 without uninstalling: the four stored pairings survived, **Settings → Picture-in-picture** appeared and persisted, and leaving the app entered picture-in-picture, where the task reported `mode=pinned` and the floating window rendered the live DSH page. The background-notification opt-in was then exercised on that device: with the switch on, installing the same build over itself (a package replacement, the same event an upgrade raises) and reconnecting brought the foreground notification service back without anyone touching the setting, so the opt-in survived. A 0.8.0-to-0.8.2 comparison run was not made.
- Both public App 0.8.0 APKs were downloaded and re-verified after publication: compatibility 1,970,961 B with no native libraries, full 30,103,008 B carrying only the arm64-v8a/x86_64 iroh transport, both signed by `f46bbee7dbe47d18f49f95f940e1d368f0b79bd8ad9d15d488337fba51e92e87` at `versionCode 93`/`versionName 0.8.0` with matching `.sha256` assets. The tagged tree passed `npm run verify`, `lintDebug` (0 errors) and 575 Android unit tests. Device acceptance covered the light/dark switch, the settings page, the add-computer sheet and the multi-line iroh descriptor field; the pairing-failure, name-sheet-pause, cancellation and TalkBack paths remain source-test evidence only.
- Both public App 0.7.6 APKs passed checksum, manifest, established-signer and size checks; the compatibility APK contains no native libraries and the full APK carries only the two iroh transport ABIs. This version adds no device regression: the launcher rendering of the new icons and the Tailscale message are covered only by Android unit tests and the CI release build.
- Both public App 0.7.5 APKs passed checksum, manifest, established-signer and size checks; the compatibility APK contains no native libraries and the full APK carries only the two iroh transport ABIs. The final CI-built APK was not reinstalled on a phone because the device disconnected during the release; the same 0.7.5/90 code had already been accepted from a local release-signed build earlier that day (in-place upgrade, three pairings retained, native Check for updates exercised).

- Both public App 0.7.4 APKs passed checksum, manifest, established-signer and size checks; the compatibility APK contains no native libraries and the full APK carries only the two iroh transport ABIs. There is no new physical-device or public-network run for 0.7.4: the device cache, background-reminder status and in-place notification tap paths are covered by the Android unit tests and CI release builds only, and the Debug-device evidence below belongs to 0.7.3.

- A current-source Debug build (0.7.3/build 88) paired over a cloudflared remote origin received a real completed-turn notification while the app was backgrounded and the screen locked, and tapping it opened the `dsh-session` route to the matching conversation; disabling the opt-in stopped the service and removed the notification. This was the Debug signer on one test device over a public tunnel; it does not establish the published APK, iroh, or every network and OEM behavior.

- Both public App 0.7.1 APKs passed checksum, manifest, established-signer, notice and alignment checks. The full APK additionally passed ABI and retained JVM TLS/JNI entry checks; compatibility contains no native libraries. There is no new physical-device or public-relay run for 0.7.1. Earlier arm64 development traffic remains historical evidence, not proof that a current connection uses the relay.

- A current-source Debug build was installed beside the official App on TB710FU (Android API 36) and paired to an isolated DSH 0.2.2-rc.1 gateway with a pinned local CA. The DSH page opened, system Back returned to the launcher, the task-notification permission flow opened, and enabling then disabling background reminders started and stopped a `dataSync` foreground service with its persistent notification. This was an isolated Debug package, not the official signer, and did not deliver a real task-completion event through a model run.

- App 0.6.8's public APK passed identity, checksum and established-signer verification. A matching-signer Debug upgrade opened DSH and retained the saved device; controlled slow-link fault injection was interrupted before pairing and is not counted as passed.

- App 0.6.7 Debug builds were checked on PJW110, Android 16 and WebView 153 with isolated DSH 0.2.1-rc.2 over USB-reversed pinned HTTPS. Actual automatic staged adoption retained a same-Session Unicode draft and kept target native zoom/renewal working without another page load. Confirmation cancellation, held-target Back cancellation and late responses, native renewal cancellation, keyboard Back and picker cancellation also passed; QA pairings and mappings were removed afterward. This was not a real Wi-Fi/cellular transition or an installation of the formally signed APK.
- Connection-control development builds used Debug metadata 0.6.4/build 80 on PJW110, Android 16 and Google WebView 153.0.8010.36. Against an isolated DSH 0.2.0-rc.2/plugin 0.6.10 instance over USB and pinned HTTPS, checks covered pairing/startup/saved-connection cancellation, Back, failed manual connections and return from a failed page after stopping native recovery. Held module responses also verified early webpage display, touch-through outside compact cancellation, cancellation and later completion. Pairings were retained and owned QA records removed.
- Debug builds of App 0.6.4 retained one WebView across document replacement/reload, rejected an old selection, and received controlled PNG bytes with a decoded DSH draft preview. A held navigation and HTTP 204 also checked selector availability. Earlier checks covered model-menu Back, rotation with draft/reference/image retention, known revocation, re-pairing, icon choices and list ordering. None required a model prompt.
- These observations do not establish final official-signer APK device acceptance, every public provider, remote 60-second timing, every outage/recovery sequence, HyperOS/older WebViews or every screen/gesture configuration. Self-signed FRP still lacks a recorded real-VPS-plus-phone end-to-end check. Permission grants alone do not establish voice transcription, and process-death restoration is not guaranteed.

Apache-2.0 licensed. See [LICENSE](../../LICENSE).
