# Changelog

Notable changes are recorded here. GitHub Releases provide the downloadable packages and generated commit notes.

## Unreleased

## Windows 0.1.12 - 2027-01-01

### Windows client (`windows-v*` track)

- Remove any stale non-reparse `.part` file left in the current version's update folder while holding `.update.lock` so a crashed previous download no longer blocks retries of the same version. Keep `DownloadAsync` strict (`FileMode.CreateNew`) and preserve unrelated files.
- Reject a reparse-point update temp root (`%TEMP%\dsh-mobile-updates`) in both `InstallAsync` and `CleanupStaleDownloads`.

## Android 0.8.20 - 2027-01-01

### Android App (`android-v*` track)

- Record retained completed tasks in `replay_history` when reconnect snapshots arrive via foreground SSE (`task-progress-snapshot`) or HTTP polling (`GET /mobile-access/tasks`) instead of only via the background SSE stream, preventing duplicate completion alerts after a cold start, store clear, or device switch.
- Clarify the Android 0.8.19 release notes: `TaskProgressLiveUpdate` and background task reminders coordinate completion alerts through the shared per-device/per-turn record and notification tag (`setOnlyAlertOnce(true)` and `VISIBILITY_PRIVATE`) rather than suppressing `DONE` delivery from `TaskProgressLiveUpdate`.

## Android 0.8.19 - 2027-01-01

### Android App (`android-v*` track)

- Serialize completion delivery and its receipt on the main thread. Recover completion reminders from a reconnect snapshot when a previous attempt was observed, and retain bounded history across ordinary background-reminder disable. Legacy `task-notify` events without attempt timestamps still cannot distinguish an unseen retry from a duplicate after cache eviction; real HyperOS/watch verification remains pending.
- Wake the latest deferred network probe when ordinary work releases the shared executor instead of leaving the last network event stalled.
- Coordinate completion delivery across `TaskProgressLiveUpdate` and background task reminders through the shared per-device/per-turn completion record and notification tag (`setOnlyAlertOnce(true)` and `VISIBILITY_PRIVATE`), preserving `DONE` recovery from reconnect snapshots when no `task-notify` replay arrives, and avoiding duplicate alerts on later polls or after disabling reminders. Add the **Generic task reminders** privacy option in Android Settings ([#629](https://github.com/saya-ch/dsh-mobile/issues/629), reported by `@pufpaf415-coder`).
- Add bounded in-place QUIC self-healing, react to `home_relay_status` changes, tear down dead carriers, handle `onLinkPropertiesChanged`, and fix `LatestProbeScheduler` cancellation/coalescing.

## Windows 0.1.11 - 2027-01-01

### Windows client (`windows-v*` track)

- Pin `dsh-mobile-iroh@0.1.0-alpha.5` (`win32-x64`), sync strict relay policies (`relayPolicy`: `custom-only` / `relay-only`) with `phone-sim`, add a 45 s `HeartbeatReadTimeout` in `BackgroundEventWatcher`, enable TCP keep-alive, support `phone-sim` stdin `network-change`, use non-destructive reconnect, and react to `NetworkAvailabilityChanged` with bounded recovery budgets and a direct resume probe.
- Check for updates quietly on startup and give manual checks priority. Offer in-place updates when both the installer and its checksum are available. Clean up interrupted downloads and failed verification attempts.

## 0.9.25 - 2027-01-01

### Mobile plugin

- **Published sidecar pin**: `dsh-mobile-iroh@0.1.0-alpha.5` is now published and pinned across all four platforms (`win32-x64`, `linux-x64`, `darwin-x64`, `darwin-arm64`), folding in the unpublished `0.1.0-alpha.4` intermediate (`--relay-fallback-n0`, in-place `network-change`). Older installed copies (`< 0.1.0-alpha.5`) surface **Update official component** in the panel.
- **Strict relay policies & migration**: add `custom-only` and `relay-only` policies (`StrictRoutes`, `--relay-policy`, and non-downgrading ALPNs `dsh-mobile-iroh/1/custom-only` and `dsh-mobile-iroh/1/relay-only`), `ALPN_DRAIN` (`dsh-mobile-iroh/1-drain`) stream draining during official n0 migration, opt-in `--relay-probes` diagnostics events (`relay-probes` / `providers.iroh.relayProbes`), multi-relay failover with quarantine/backoff, and fail-closed handling for corrupt `relay.json` (`invalid: true` until repaired via panel/API). Destructive strict-policy changes or node removals require `confirmRePair: true` (otherwise `409 iroh_relay_repair_required`).
- **Connection continuity & diagnostics**: handle socket errors after an HTTP CONNECT proxy hands off the tunnel, enable TCP keep-alive (`setKeepAlive(true, 20_000)`) on WebSocket client and upstream sockets in both compressed and uncompressed modes, ping clients on compressed WebSocket bridges and close unresponsive connections, and handle in-place `network-change` / OS interface watching / wake DNS reset in `iroh-host`.
- **Desktop settings**: Open **Mobile access** from Settings and choose whether to show its shortcut at the bottom of the sidebar. The shortcut is visible by default and stays available when the host lacks the settings section. The preference is local to the desktop origin. Thanks to [@leopold7](https://github.com/leopold7) for [#637](https://github.com/saya-ch/dsh-mobile/issues/637).
- **Backward compatibility**: keep `--relay-probes` and `--relay-recovery` opt-in, omit `relayPolicy` from `mixed` / `default` descriptors, and preserve `X-DSH-Mobile-Iroh-Relay: 1` compatibility while supporting `X-DSH-Mobile-Iroh-Relay-Policy: 1` (and `X-DSH-Mobile-Iroh-Relay: 2`).
- **Pending before GA**: real-device Wi-Fi↔5G verification, enterprise VPN packet-capture verification, and live public Hong Kong relay fallback verification remain pending.

## Windows 0.1.10 - 2026-12-30

### Windows client (`windows-v*` track)

- Bind background event renewal and queued UI notifications to the owning watcher lifetime and device (`WatcherSessionBinding`) so replaced sessions cannot process stale events or report cancellation as revocation, and order startup fallback by most recent pairing time without changing display order.
- Complete the update-check flow: paginate the GitHub Releases API via validated `Link: rel="next"` headers (`per_page=100`), skip prereleases by default on stable builds, enforce HTTPS/origin validation on asset and release page URLs, stream-bound `.sha256` downloads to 4096 bytes, report HTTP 429 and malformed payloads distinctly, clean up stale temp download folders, and run one silent startup check with a subtle Settings rail dot indicator (localized in all 8 languages).

## Android 0.8.18 - 2026-12-30

### Android App (`android-v*` track)

- Separate accepted task completion notifications from the coalesced live-island render queue (`TaskProgressLiveUpdateQueue`) so a newly started task cannot discard an earlier turn's pending completion alert. Revalidate active device credentials, attempt identity, corrected outcome, and read receipts before publishing, and deduplicate per computer and turn.
- Render status bar drawer backdrop shading accurately across drawer open/close/resize and theme transitions via `StatusBarBackdrop` and `drawerObserver`, keeping status bar icon contrast aligned with the visible surface.

## 0.9.24 - 2026-12-30

### Mobile plugin

- Settle inactive remote-provider cleanup inside the coordinator queue before launching irreversible iroh pairing, fence superseded managed-to-external origin switches before waiting on the outer queue, and retry transient Windows file handle contention on private temporary `open` calls (never replaying partial writes).
- Restrict managed TLS temporary key files before writing key material via `r+`, fail closed (`iroh_tls_ca_invalid`) when only one half of a persisted iroh CA pair exists, and distinguish pending push-runtime initialization from a settled missing Host during logout (failing closed with `push_unavailable` on timeout).
- Expand the `/mobile` agent customization guide (`src/mobile-guide.ts`) with exact live reload/auth boundaries, mobile DOM/hook guidance, extension/Worker constraints, and attachment verification contracts.

## Windows 0.1.9 - 2026-12-30

### Windows client (`windows-v*` track)

- Graduate the standalone Windows x64 client from alpha preview to its first stable non-prerelease publication (`windows-v0.1.9`) with portable zip, Inno Setup installer, and SHA-256 checksums, while keeping `--latest=false` so the plugin track remains the repository's latest release.

## Android 0.8.17 - 2026-12-30

### Android App (`android-v*` track)

- Relax external navigation and download blocking while keeping the WebView itself strictly same-origin. User-tapped `http://`, `https://`, `mailto:`, and `tel:` links open in the system browser or app; non-gesture navigations, redirects, and external links tapped inside subframes show a confirmation dialog displaying the destination instead of blocking outright.
- Support same-origin downloads with `#fragment`, same-origin `blob:` exports (via the native `files.save.*` bridge), and bounded `data:` URL downloads, while offering a confirmation dialog to open external file URLs in the system browser. Restricted gateway auth paths, path traversal, and dangerous schemes remain blocked.
- Skip LAN origin rediscovery when reconnecting to a loopback tunnel origin.

## 0.9.23 - 2026-12-30

### Mobile plugin

- Add DSH `0.4.0-rc.2` to the 10-version rolling support window (retiring `0.3.0-rc.3`). Avoid remounting General settings rows during Cordis plugin unload, tolerate `NOT_LIVE` alongside `INACTIVE_EFFECT` only on fallback remounts, and roll back staged grouped rows safely if late activation fails ([#620](https://github.com/saya-ch/dsh-mobile/issues/620), [#621](https://github.com/saya-ch/dsh-mobile/pull/621)).
- Treat Code Viewer as a dependency of Document Preview when both modules are installed so excluding only Code Viewer cannot break text preview; existing conflicting selections route to the explicit per-device recovery screen ([#622](https://github.com/saya-ch/dsh-mobile/pull/622)).
- Add an opt-in **Chat tab turn menu** in General settings (off by default) with folded-history awareness and scroll/edit-safe cancellation ([#617](https://github.com/saya-ch/dsh-mobile/issues/617), [#619](https://github.com/saya-ch/dsh-mobile/pull/619)).
- Suppress answered questions in Web Push and APNs when replies are in inbox admission, isolate failed projection snapshots from stale values, and run a bounded preflight recheck on session changes and removed intents before provider submission ([#623](https://github.com/saya-ch/dsh-mobile/pull/623), [#624](https://github.com/saya-ch/dsh-mobile/pull/624)).
- Decouple local admin route registration and LAN startup from APNs initialization, close published gateways immediately on startup failure, preserve Funnel terminal errors queued before close, and serialize remote controller initialization with close ([#616](https://github.com/saya-ch/dsh-mobile/pull/616)).

## 0.9.22 - 2026-12-28

### Mobile plugin

- Restore file preview and sharing on DSH 0.4. The viewer reads the Host's file argument format, resolves relative paths against the current Session directory and rejects malformed remote Host IDs. The older service key still works across supported Hosts. History scrolling now recognizes both Session history endpoints ([#608](https://github.com/saya-ch/dsh-mobile/issues/608), [#614](https://github.com/saya-ch/dsh-mobile/issues/614)).
- Provide a mobile folder chooser in the workspace picker and Edit workspace when DSH uses a native desktop picker. Each available entry works independently, including on older Hosts ([#612](https://github.com/saya-ch/dsh-mobile/pull/612)).
- In the Android App, enable **Back button opens session list** in General settings to open the drawer with Back on narrow screens. The option is off by default. After closing the drawer with Back, press Back again within 1.5 seconds to use Android's usual navigation. The switch appears only where Mobile controls the drawer ([#613](https://github.com/saya-ch/dsh-mobile/pull/613)).

## Windows 0.1.8-alpha - 2026-12-27

### Windows client (prerelease, `windows-v*` track)

- Retry transient iroh transport startup failures after `1.5s / 3s`. Retry eligible mid-session drops after `2s / 5s / 10s`. OS resume probes an active iroh session. Resume and network address changes can trigger reconnection for an interrupted session. User cancellation, revocation and terminal credential errors stop retries; the client remains an Alpha preview ([#590](https://github.com/saya-ch/dsh-mobile/pull/590)).
- Refresh stored iroh relay lists from authenticated native pairing, renewal and live session probes after resume without re-pairing, including a return to Default (iroh / n0). These client recovery and relay-sync changes work with the pinned `0.1.0-alpha.3` sidecar and do not require the future `0.1.0-alpha.4` migration features ([#590](https://github.com/saya-ch/dsh-mobile/pull/590)).

## Android 0.8.16 - 2026-12-27

### Android

- Update saved iroh relay lists from authenticated native pairing, renewal and successful probe responses, including an empty list for Default (iroh / n0), without requiring a new pairing ([#590](https://github.com/saya-ch/dsh-mobile/pull/590)).
- Flush WebView cookies in the background to reduce the risk of blocking input when pausing an Activity, finishing a page load or installing a session. Session installs for the same host wait for the write to finish. When clearing site data, a new navigation or a Back action cancels the old recovery redirect ([#601](https://github.com/saya-ch/dsh-mobile/pull/601)).

## 0.9.21 - 2026-12-27

### Plugin

- Move computer-wide **Mobile page modules → Manage** into **Mobile access → Settings**; the phone's per-device override remains under **Settings → General**. Clarify the optional relay's name as **DSH Mobile relay (Hong Kong)**, a best-effort service with no uptime SLA ([#588](https://github.com/saya-ch/dsh-mobile/pull/588)).
- Reduce unnecessary composer/drop checks, idle push snapshot copies, repeated gateway catalog parsing and action-result serialization. Reject image-picker results after the active session marker changes ([#589](https://github.com/saya-ch/dsh-mobile/pull/589)).
- Narrow live-shell class searches and avoid repeated main-view ownership, waiting-card and sidebar-row lookups where the result is already known ([#592](https://github.com/saya-ch/dsh-mobile/pull/592)).
- Harden bounded iroh recovery across consecutive sidecar exits and startup timeouts, stopping on cleanup or non-transient failures. Host sleep/wake or network-change notification cleanly restarts the pinned `0.1.0-alpha.3` component while preserving identity and pairings ([#590](https://github.com/saya-ch/dsh-mobile/pull/590)).
- Return canonical relay lists only in authenticated iroh native pairing, renewal and probe responses when an updated client requests them, allowing Android and Windows clients to refresh stored relays without re-pairing. An empty list selects Default (iroh / n0); older clients and gateways remain compatible ([#590](https://github.com/saya-ch/dsh-mobile/pull/590)).
- The plugin and Windows client use `0.1.0-alpha.3`. In-place network changes, cross-platform sleep detection, transport revocation reporting and migration from the Hong Kong relay to n0 require the future `0.1.0-alpha.4` host component. Migration also requires updated native clients.
- Declare a narrow, opt-in customization file scope for compatible third-party `dsh.dataDirs` v2 backup tools. Pairings, push keys and runtime state are not selected; arbitrary extension dependencies and custom paths are outside the default scope. Restored extension Hosts can execute automatically on startup or the next scan, so review imported code before copying files into the watched directory ([#602](https://github.com/saya-ch/dsh-mobile/pull/602)).
- Retry iroh sidecar installation on transient Windows EPERM or EBUSY errors when moving the verified version directory into place. Restore the previous directory if promotion fails and keep its backup if restoration also fails. Component logs now include up to five underlying error messages, each limited to 300 characters. ([#599](https://github.com/saya-ch/dsh-mobile/pull/599)).
- Preserve the original permission error when access to a TLS certificate or key is denied. Only a failed `listen` call receives port guidance ([#600](https://github.com/saya-ch/dsh-mobile/pull/600)).
- Distinguish FRP launch and version-check failures from a damaged install. Check execution permissions and system security logs. After a configuration check fails, the plugin checks FRP status in sequence with other component operations. The `frpc --version` command has a five-second timeout ([#600](https://github.com/saya-ch/dsh-mobile/pull/600)).

## Android 0.8.16 - 2026-12-27

### Android

- Update saved iroh relay lists from authenticated native pairing, renewal and successful probe responses, including an empty list for Default (iroh / n0), without requiring a new pairing ([#590](https://github.com/saya-ch/dsh-mobile/pull/590)).
- Flush WebView cookies in the background to reduce the risk of blocking input when pausing an Activity, finishing a page load or installing a session. Session installs for the same host wait for the write to finish. When clearing site data, a new navigation or a Back action cancels the old recovery redirect ([#601](https://github.com/saya-ch/dsh-mobile/pull/601)).

## Windows 0.1.7-alpha - 2026-12-26

### Windows client (prerelease, `windows-v*` track)

- Fix four UI issues reported in [#575](https://github.com/saya-ch/dsh-mobile/issues/575) ([#582](https://github.com/saya-ch/dsh-mobile/pull/582), thanks [@bvbhu](https://github.com/bvbhu)):
  - Add 10 DIP bottom spacing between the authorizing `ProgressPanel` and device cards (`Margin="0,16,0,10"`).
  - Show focus rings only for keyboard navigation modality via `InputModality` and `FocusCues.KeyboardCues` across custom templates (`App.xaml`), main-window controls (`MethodChoice`, `MethodTab`, `QuietAction`), and `RenameDialog`, avoiding lingering blue focus rings after mouse clicks.
  - Make `UpdateResultText` a read-only selectable `TextBox` (`SelectableMessage`) so failure messages containing the GitHub releases URL can be selected and copied.
  - Introduce `CardSurface` to separate `DropShadowEffect` onto a text-free background layer, keeping ClearType text crisp on device cards, Settings group cards, the `LangPicker` popup, `ToolTip`, and `RenameDialog`.
- Follow-up polish ([#587](https://github.com/saya-ch/dsh-mobile/pull/587)):
  - Bind `SelectableMessage` `CaretBrush` to `Foreground` and set `SelectionBrush` to `AccentBrush` for Dark/Light theme legibility.
  - Place sibling shadow `Border` elements behind opaque bordered content surfaces and set `RenderOptions.ClearTypeHint="Enabled"` on `LangPicker`'s `PART_Popup`, `ToolTip`, and `RenameDialog`.
  - Switch `SetUpdateText` to `SetResourceReference(Control.ForegroundProperty, ...)` for live theme switching, forward `UpdateResultText` mouse-wheel events to the parent container, and add an explicit themed `Copy` `ContextMenu` bound to `PlacementTarget`.
  - Make `_showKeyboardCues` `volatile`, exclude non-navigation keys (`Key.None`, `Key.Snapshot`, lock keys, volume/media keys, `Key.ImeProcessed`) from `IsNavigationKey`, and hook `PreviewTouchDown`, `PreviewStylusDown`, and one-time `ContextMenu` class handlers.
  - Keep `ButtonContrastTests` test windows hidden (`AllowsTransparency = true`, `Opacity = 0`, `ShowInTaskbar = false`) and add 13 `IsNavigationKey` exclusion test cases.

## 0.9.20 - 2026-12-25

### Plugin

- Move **iOS App push (APNs)** into a new **Settings** subpage beside **Diagnostics** and **Device** in the Mobile access dialog, and add a status pill badge to the `iroh` channel card (`P2P` → `Installed` → `Ready`).
- Group plugin-added rows under **Settings → General** into a dedicated **Mobile access** section on DSH hosts that support `settings.general.group` (falling back to flat rows on older hosts), removing duplicate row dividers.
- Fix **Reading mode** so the collapsed composer is a slim `40px` bar instead of the full multi-row composer, collapses only on upward scrolling away from the bottom (not downward), tracks scroller identity across DOM swaps, and expands cleanly on tap without activating newly revealed buttons.
- Fix the **Statistics bar** on mobile by preserving pinned `compact`-mode tooltips when tapped and hiding desktop width handles below `768px` so they cannot push activity pills off-screen.
- Pin the published `dsh-mobile-iroh@0.1.0-alpha.3` sidecar across all four targets (`win32-x64`, `linux-x64`, `darwin-x64`, `darwin-arm64`), enabling `--relay-url` and `--relay-recovery` support on the default component.
- Surface an explicit **Update official component** button (both in the iroh component section and inline under the Relay requirement note) whenever an older sidecar is detected—including previously downloaded version directories or older verified companion copies—and reconnect an already-enabled iroh channel automatically after an update succeeds.
- Avoid premature Agent Team completion alerts on Android, iOS (APNs) and Web Push. When DSH can report team activity, Mobile waits for teammates to finish and only announces the latest lead response. Android live progress also waits before marking the task complete. Thanks [@chintoleung](https://github.com/chintoleung) for [#581](https://github.com/saya-ch/dsh-mobile/pull/581).
- Retry a component download once when the response body ends before the pinned length, and name the received and expected sizes in the failure detail so an interrupted transfer is distinguishable from a wrong-length response.
- Add an optional iroh relay selector under **Mobile access → iroh → Relay**: Default (n0), Official relay (Hong Kong, `https://relay.saya.work/`), or a validated custom https relay list (up to 8, deduplicated, domain names only, and small enough to fit the pairing descriptor). Default remains n0 and off unless chosen. The selected relays join the candidate pool and compete with the n0 relays by latency. The panel reports direct vs relay path and relay hostname, and relay failures use distinguishable error codes. Pairing descriptors carry an optional `relay` field; legacy descriptors and clients remain compatible. The relay options need sidecar 0.1.0-alpha.3 or newer: if an older installed component below 0.1.0-alpha.3 is present, the panel disables them and the API answers `iroh_relay_sidecar_required`; Default (n0) is unaffected.
- Remove the experimental label and badge from the iroh channel across the panel, documentation and tests.
- Resolve the Windows PowerShell path when the environment exposes only uppercase `SYSTEMROOT`/`WINDIR` keys, such as in a worker thread.
- **Windows private state no longer spawns `icacls` for every read.** Each state write applies an explicit ACL
  to its temporary file before renaming (without modifying parent-directory inheritance) and promotes the verified
  cache entry onto the final path when the target's stable identity (`dev`/`ino`/`birthtimeMs`) matches. A private
  file's post-`icacls` identity is remembered only if it was not replaced or symlinked during the call, so unchanged
  reads skip `icacls`, while `restrictPrivateDirectory` keeps a change-time-checked cache for plugin-owned
  directories and still walks children on recursive passes. A refused or failed restriction is never cached and is
  retried.
- Share the durable device-authorization metadata read by controllers using the same store for up to one second.
  Pairing, revocation and reset invalidate the shared entry immediately, and expiry is always judged against the
  current clock.
- Local extension polling now compares a cheap metadata signature first, so an unchanged extension is not reread
  and rehashed on every poll. The poll slows down while no local extension is installed, and speeds up again once one
  is present.
- Bound the gateway's boot batch and measured-entry-size caches: an idle batch expires, the assembled bodies obey a
  total byte budget, and a changed upstream boot revision discards both caches. Only one representation is kept
  resident, so a gzip copy is no longer held for every batch.
- Bound the gateway's event streams for slow clients. A client whose queued bytes exceed the limit, or whose write
  does not drain in time, is dropped instead of growing an unbounded buffer.
- Skip re-reading and re-hashing unchanged custom assets during the gateway's legacy asset poll.
- Rotate the runtime log file at 5 MB while it is being written, and queue the lines written during a rotation.
- Poll the managed LAN address less often, back off further after consecutive failures and return to the base rate on
  success. The stale-setup and LAN-address warnings are emitted when the state changes, not on every poll.
- Keep a remote provider's child process handle until its termination has actually succeeded, so a failed stop is
  retried against the same process instead of losing it. A repeated Disable retries that retained child, and
  re-enabling stops it before persisting the switch so a failed stop remains retryable.
- Release the push delivery entry when its origin is unbound, so an inactive origin does not keep its registrations
  alive.
- Keep the iroh sidecar's stderr drained to prevent pipe stalls (with defensive stdout draining) for the child's lifetime, and report stream failures as an unexpected sidecar exit even while startup or pairing waits are pending. Reported by [@cuteeeeeeeee](https://github.com/cuteeeeeeeee) in [#568](https://github.com/saya-ch/dsh-mobile/issues/568).
- Record refused iroh cleanup failures as `iroh_cleanup_failed` in channel status when a startup or pairing wait ends the sidecar instead of leaving status at a plain exit, and reject a pairing wait ending on sidecar exit or stream error immediately without holding the provider coordinator queue during teardown ([#569](https://github.com/saya-ch/dsh-mobile/pull/569)).
- Expose transport-layer authorized iroh peer list and removal routes (`GET /api/mobile-access/remote/iroh/devices`, `POST /api/mobile-access/remote/iroh/devices/forget`), update `POST /api/mobile-access/remote/reset` to clear both `remote/devices.json` and sidecar `paired.json` while preserving `identity.key`, and surface the 32-peer limit (`device-limit`).
- Harden iroh lifecycle and relay monitoring with bounded automatic restarts after an unexpected post-`ready` crash, 90-day leaf TLS certificate auto-renewal (within 30 days of expiry without rotating the CA), and adaptive Fake-IP-aware relay probing (60 s steady state, 5 s during active outages). Sidecar `0.1.0-alpha.3` (needed for `--relay-url` / `--relay-recovery`) is now published and pinned here.
- Allow proxied GUI documents to read same-origin `blob:` URLs (`connect-src 'self' blob:`) while keeping gateway-owned documents strictly `'self'`, and capture same-origin `blob:` `<a download>` links in the Android App WebView through the existing `files.save` bridge. Reported by [@leonchang35](https://github.com/leonchang35) in [#571](https://github.com/saya-ch/dsh-mobile/issues/571).
- Reuse an existing host table scroll container (such as DSH's `.tableScroll` / `.md-table-wide` wrapper or any single-child horizontal scroller) instead of wrapping Markdown tables in a nested `data-dsh-mobile-table-scroll` element, keeping cell touch-swiping chained to the real scroller when coexisting with skins such as Claude Style. Reported by [@NekogamiJam](https://github.com/NekogamiJam) in [#577](https://github.com/saya-ch/dsh-mobile/issues/577).
- Add private routed access address support (RFC1918/CGNAT/ULA non-loopback aliases with exact-Origin protection). Thanks [@cui-2017](https://github.com/cui-2017) for [#573](https://github.com/saya-ch/dsh-mobile/pull/573).
- Add an experimental, source-only HarmonyOS API 20 HTTPS shell preview under `apps/harmony/` (no published package). Thanks [@RuyNol](https://github.com/RuyNol) for [#574](https://github.com/saya-ch/dsh-mobile/pull/574).

### Documentation

- Align iroh platform/client support matrices (explicitly listing unsupported clients and Android features excluded on iroh), note the optional HK relay's best-effort/no-SLA terms, update Clash/fake-ip examples from iroh 0.x `relay.iroh.network` to iroh 1.0 `*.relay.n0.iroh.link`, standardize binary size figures across ZH/EN docs, fix a garbled sentence in `apps/windows/README.md`, and document `%LOCALAPPDATA%\DshMobile\data` fallback in `apps/windows/README.en.md`.

## Windows 0.1.6-alpha - 2026-12-25

- Carry optional iroh relay URLs from pairing descriptors into saved devices and the `phone-sim` sidecar arguments; a saved relay against a sidecar that predates `--relay-url` fails with a clear "update the iroh component" error instead of an unknown-argument failure. A saved relay list is bounded like the other ends, and an inherited `DSH_IROH_RELAY_URL` no longer chooses a relay behind the user's back. (`phone-sim` does not expose `PeerPath` reporting or relay outage probing; sidecar `0.1.0-alpha.3` is now pinned in `SidecarProvisioner.cs` and `sidecar/manifest.json`.)
- Respect `DSH_HOME` when reusing the DSH Mobile plugin's installed iroh sidecar copy (falling back to `%USERPROFILE%\.dsh`).
- Allow same-origin `blob:https://` downloads and preserve the suggested filename from WebView2 instead of falling back to the raw object URL identifier. Reported by [@leonchang35](https://github.com/leonchang35) in [#571](https://github.com/saya-ch/dsh-mobile/issues/571).
- Show iroh sidecar download progress and add in-place reconnect; clear dead iroh sessions, retry interrupted downloads, and tighten diagnosis.
- Remove experimental iroh wording.

## Android 0.8.15 - 2026-12-25

- Carry optional iroh relay URLs through pairing descriptors and saved device bindings into the native transport; the descriptor relays join the candidate pool with the n0 relays. A descriptor relay list is bounded like the other ends: at most 8 https domain names, small enough to fit the descriptor.
- Report iroh failures by their actual cause instead of one generic code, with distinct messages for relay unreachable, invalid relay URL, pairing failed, timeout, port unavailable, no address, and unavailable.
- Harden iroh timeouts, downloads, recovery, error categorization, and device caching; check iroh status on resume and summarize pasted pairing info; surface `device-limit`, harden relay probing, and export `network_change` in native transport.
- Capture same-origin `blob:` `<a download>` links in the Android WebView through the existing `files.save` bridge. Reported by [@leonchang35](https://github.com/leonchang35) in [#571](https://github.com/saya-ch/dsh-mobile/issues/571).
- Drop experimental iroh wording across Android locales.
- Keep the existing Android package identity, established signer and stored pairings; upgrade in place.

## 0.9.19 - 2026-12-22

### Plugin

- Reduce jumps during iPhone and iPad swipes when Mobile fetches older messages. Pages already in memory are unaffected.
- Let DSH load earlier messages when it has its own automatic pager. If a fetched page remains stuck at “Load earlier”, a downward pull near the top can reveal it after scrolling settles. Older DSH versions keep their existing gesture controls.
- Report unreadable Windows firewall probes as unknown instead of missing ([#548](https://github.com/saya-ch/dsh-mobile/pull/548)).
- Keep diagnostics WebSocket path editing disabled until the saved paths have loaded, and bind remote-provider Save/Connect to the provider submitted when the action started ([#551](https://github.com/saya-ch/dsh-mobile/pull/551), [#552](https://github.com/saya-ch/dsh-mobile/pull/552)).
- Keep an explicitly disabled push state visible after a historical suspension and ignore late refresh results ([#553](https://github.com/saya-ch/dsh-mobile/pull/553)); release iroh child-process listeners after ready/pairing waits, cancel obsolete reading-mode scroll frames, start session-prefetch cooldown on dispatch, and abort component downloads before shutdown drains ([#554](https://github.com/saya-ch/dsh-mobile/pull/554)–[#557](https://github.com/saya-ch/dsh-mobile/pull/557)).
- Retry managed certificate rename contention on Windows while preserving the first error and cleaning up temporary files ([#562](https://github.com/saya-ch/dsh-mobile/pull/562)).
- Keep the customization authentication notice hidden while the native App renews the Session and refreshes assets, with a 70-second fallback ([#564](https://github.com/saya-ch/dsh-mobile/pull/564)).
- Balance gateway Session eviction under load by per-device fair share and least-recently-used order, reducing cross-device eviction when a busy device renews ([#561](https://github.com/saya-ch/dsh-mobile/issues/561), [#565](https://github.com/saya-ch/dsh-mobile/pull/565)).

## Android 0.8.14 - 2026-12-22

- Reuse the task-progress Session across 15-second polls and stream reconnects instead of renewing for every request. Clear cached sessions and locks when a pairing is deleted, site data is cleared, or a device is revoked or expires, and prevent an in-flight renewal from repopulating the cache ([#561](https://github.com/saya-ch/dsh-mobile/issues/561), [#565](https://github.com/saya-ch/dsh-mobile/pull/565)). Reported by [@owenzhao](https://github.com/owenzhao).
- Accept the previous task-island delete fingerprint after upgrade so the first swipe dismisses an existing notification. Disconnect failed background event-stream connections and reset the immediate 401 retry budget when the service rebinds ([#567](https://github.com/saya-ch/dsh-mobile/pull/567)).
- Keep the existing Android package identity, established signer and stored pairings; upgrade in place.

## Android 0.8.13 - 2026-12-21

- Stop the task-island notification from posting again when only `step` or `tool` changes. Those fields are not rendered in the notification, but were part of its content identity and rotated the delete token on every event. Same-turn step/tool progress now leaves the record and its delete token in place, so a locked screen is not woken by unchanged ongoing content; real task, count, connection, language and theme changes still update. Reported by @owenzhao in [#558](https://github.com/saya-ch/dsh-mobile/issues/558).

## Android 0.8.12 - 2026-12-18

- Fix a background ANR in Android 0.8.11. Device-preference change callbacks no longer re-enter the task-progress store lock, and the store publishes progress only after releasing that lock. This removes a lock-order deadlock between the main thread and WorkManager. Upgrade in place to retain existing pairings.

## Android 0.8.11 - 2026-12-18

- Fix a launch crash in both Android 0.8.10 APKs. Keep the Room constructor used by WorkManager during startup and check it in both release artifacts. Upgrade in place to retain existing pairings.

## Android 0.8.10 - 2026-12-18

- Follow running tasks in the ongoing notification, or add a task widget from the phone's home screen. Tapping a task opens its conversation on the paired computer.
- Android and the device manufacturer decide whether the notification also appears as a Live Update.
- Interactive HTML previews can now open same-origin Blob documents in the embedded frame.

## 0.9.18 - 2026-12-18

### Plugin

- Restore loopback authentication when a remote channel supplies only a public token URL. Thanks @liren2272-hue for [#542](https://github.com/saya-ch/dsh-mobile/pull/542).
- If the host supplies no usable login URL, the gateway now logs `target-unavailable` and retries on the next request. Hosts without a browser sign-in provider remain affected, as reported by @alicejwang1122 in [#540](https://github.com/saya-ch/dsh-mobile/issues/540).
- On Windows, retry temporary file replacement conflicts and still apply private-file ACLs when a scanner blocks the read-only attribute change. Use the resolved PowerShell path for elevated LAN setup.
- Report a local port conflict if another listener takes the gateway port while cpolar changes its public URL. The tunnel stops without disturbing the other listener. Related to [#493](https://github.com/saya-ch/dsh-mobile/issues/493).
- Treat a failed OS network-interface scan as temporarily unavailable. Managed LAN access can retry its saved interface when the OS can enumerate addresses again.
- Stop component downloads immediately when cancelled before a request or during retry backoff. Cloudflared also reports when a new download attempt starts.
- Keep a successful iroh/cloudflared install successful when its temporary staging directory cannot be cleaned: report the leftover as a warning instead of replacing the install result (or its original error). Retry transient Windows rename contention when saving private state, apply the Windows ACL even when the preliminary chmod is refused, and launch the elevated firewall helper through the resolved PowerShell path.
- Treat an EISDIR hard-link refusal as an installation-identity fallback to exclusive create, without turning a directory at the identity path into a misleading link error.
- Screen task-progress titles with the same sensitive-text rule as completion notifications, classify DSH's `max-tokens` and `forked` turn outcomes, and ignore a failing optional title projection.
- Share the host's `@deepseek-ai/schemastery` through an optional peer dependency and keep standalone CLI extension validation independent of host modules. Reported by @ymtao0908-lgtm in [#541](https://github.com/saya-ch/dsh-mobile/issues/541).
- **Live task progress reaches the phone from remote gateways.** Feed remote gateways live
  task-progress snapshots for their full lifetime, including startup before the controller
  exposes a ready gateway. Detach progress delivery before closing a gateway; keep
  task-completion alerts on the existing controller path.
- **Copy the Mobile pairing code on a phone that opened the pairing link in another browser.** A pairing window for the current LAN or HTTPS remote gateway now offers **Copy Mobile pairing code**, which copies only the 43-character one-time token from that origin's link. The QR and link flows are unchanged. If the input looks like a DSH Web sign-in code or an Android key, the pairing page says so instead of a generic format error. Thanks @chintoleung for [#529](https://github.com/saya-ch/dsh-mobile/pull/529).
- **A self-built iPhone preview shell.** The new `apps/ios` source preview is an unsigned, source-only iPhone wrapper for one enrolled gateway origin: the enrolled page is the only main frame it will host, external links are handed to the system after confirmation, and Forget Gateway clears the enrolled store. It is not an App Store or TestFlight deliverable and Apple's platform trust is the only certificate check; see the [preview guide](docs/IOS_SHELL.md). Thanks @chintoleung for [#530](https://github.com/saya-ch/dsh-mobile/pull/530).
- **Opt-in direct APNs notifications for the self-built iPhone preview.** A paired iPhone can receive notifications sent directly from its gateway to Apple, with no hosted relay or browser subscription. The operator supplies a `.p8` key through local-only Mobile Access controls; the gateway signs provider tokens locally, keeps APNs registrations separate from Web Push, and the enrolled main frame can request permission, enable, repair, test, change categories or disable. A matching tap opens only a validated relative path. Signing a physical device still needs a paid Apple Developer team. Thanks @chintoleung for [#531](https://github.com/saya-ch/dsh-mobile/pull/531).
- **The browser boot matrix covers the DSH 0.3.0 release candidates.** `0.3.0-rc.1` and `0.3.0-rc.2` now join the packed boot, live plugin graph and modern mobile layout lanes, and six earlier DSH versions were dropped after measuring that no check loses its last host version.

### Android

- Add live task notifications and home screen widgets, and improve sidebar access on short screens. Thanks @zlqd123 for [#537](https://github.com/saya-ch/dsh-mobile/pull/537).
- Allow same-origin `blob:` documents in subframes so DSH's interactive HTML preview (developer-tools view) loads in the App WebView; cross-origin, wrong-port, non-HTTPS and `blob:null` documents stay blocked. Reported by @gtdsj in [#539](https://github.com/saya-ch/dsh-mobile/issues/539).
- Keep unchanged task notifications in place instead of reposting them on periodic refreshes,
  including while locked. Compare the rendered record with the active system notification so
  real task, unread-count, connection, language and system-theme changes still update.
- Recover a surviving resident island and its native task stream after process state is lost,
  including a cold widget refresh. Require the same valid paired computer and existing ongoing
  system record; explicit session close, disable and dismissal still suppress restoration.
- Use a system-theme DeepSeek whale for notification and island icons, widen the active/completed
  count gap and keep the in-progress count after the App mark with question/error counts on the
  right. Give the recent-task window themed glass surfaces, state cards and time/tool details; a
  task tap opens its conversation on the source paired computer.
- Select the ongoing notification shape using the running framework's promotion predicate.
  Early Android 16 requires colorization; newer frameworks including Android 17 reject it.
  Retain the promotion opt-in and use an ordinary ongoing record when neither shape qualifies.
- Reuse fresh Xiaomi focus permission decisions on the main thread without provider calls;
  fail closed on unknown/expired decisions and report protocol, query and attachment failures.
  Put ticker fields inside the documented param_v2 envelope and remove unverified
  experimental promotion flags.
- Give the foreground service ownership of the ongoing notification so widget polling cannot
  recreate a second record. Completion replaces the per-turn record and respects dismissal.
- Observe validated task snapshots for the foreground service lifetime so polling and live
  events both redraw its island, without resuming the page or posting a duplicate ongoing record.
- Keep Live Update capsule text compact in all eight languages, with full task counts in the
  notification body and a separate disconnected state. Long text could hide every capsule label.
- Open the App from the task notification body, refresh the island and widgets every 15 seconds
  while an App session runs, and remove the native task-list window; entering the App marks
  completed tasks read.
- Add device tests for the registered foreground service, its real LOW channel, promotion and
  idle withdrawal, plus framework eligibility, completion lifecycle and Xiaomi payload coverage.

## 0.9.17 - 2026-12-14

### Plugin

- On the npm Web build of DSH `0.3.0-rc.1`, use the selected directory picker backend rather than the list of installed components. Phones retain an in-page folder picker when the computer uses a native dialog, and keep the upstream folder creation flow on browse hosts.
- On the same Web release candidate, restore connection diagnostics for the signed-in desktop owner. Keep the mobile composer controls, extra dock rows and font setting aligned when list entries have individual wrappers.
- Keep the schedule task detail header out of the page toolbar layout and retain legacy settings selectors for older hosts ([#496](https://github.com/saya-ch/dsh-mobile/issues/496)).
- During an outage, coalesce foreground reconnect requests for two seconds, including right after the App renews its connection. This avoids interrupting a fresh connection attempt and leaves transport backoff to DSH. Reported by @longqingzhao in [#500](https://github.com/saya-ch/dsh-mobile/issues/500).
- If another listener takes cpolar's reserved loopback port before the gateway binds, stop the owned child and retry once with a new port reservation. A second collision reports that the port is unavailable. This covers one failure mode from [#493](https://github.com/saya-ch/dsh-mobile/issues/493).
- Default an omitted first-run LAN switch to off without overriding a saved choice. Explain overlapping Mobile service registrations and keep the original owner intact.
- Keep device activity times consistent after a clock correction. Preserve damaged control files until a disabled preference is safely written, and allow a concurrent installation to finish writing its ID.
- Explain Cloudflared and FRP download errors in the control panel and distinguish FRP archive, extraction and executable verification failures.
- Release unused HTTP responses during update checks and error reporting. Reduce repeated port and firewall reports while keeping uncaught errors separate. When DSH cannot load the embedded question-card module, report whether its entry exists in the installed plugin.

## 0.9.16 - 2026-12-12

### Plugin

- **Session tabs no longer enlarge the font to compensate for zoom.** On iPhone, Safari could shrink each tab's box while
  leaving its enlarged text at 23.6px, reducing even “Chat” to “C…”. The row still gives DSH room
  to show plugin views. The tab list and More button now cancel the row's zoom together, keeping
  labels at 13px and letting longer names use the available space before shortening them.
  Reported by @EnochxynL in [#524](https://github.com/saya-ch/dsh-mobile/issues/524).

- **A revoked device's notification references are purged even when the push service is a class.** The
  gateway detached `invalidateDevices` from its service before calling it, so an implementation that reads
  its own delivery field failed and only logged a warning. The shipped facade never read that field, so no
  user-visible failure was observed; the call now stays bound to its service. Thanks @chintoleung for
  [#522](https://github.com/saya-ch/dsh-mobile/pull/522).

- **The dedicated Mobile layout recognizes the Session DSH actually reports.** The layout read the Session
  catalog's `current` field, which DSH replaced with a per-Session `retainedBy.mainView` reference count in
  `0.1.6-alpha.2`. Every version this repository tests therefore looked like "no Session is active": the
  `data-dsh-mobile-session` marker was absent, session prefetch (#291) never switched, reading mode (#194)
  never engaged and the tab title never showed a Session name. The main-view owner is now resolved once and
  shared by the marker, the active Session, the streaming flag and the title; a catalog that publishes no
  retention at all is older than the rename and keeps the legacy field. Thanks @chintoleung for
  [#523](https://github.com/saya-ch/dsh-mobile/pull/523).

## Android 0.8.9 - 2026-12-12

- **Back at the root moves the App's task to the background.** Reopening the App can now
  reuse the live WebView, scroll position and draft. Page controls, WebView history and setup
  navigation still take priority. Android can reclaim a background task. If this Activity is
  inside another app's task or the system refuses the move, Back still finishes the Activity.
  Suggested by @vrobec79-a11y in [#525](https://github.com/saya-ch/dsh-mobile/issues/525).

- **Anonymous crash reports redact more local paths and request URLs.** The App keeps the R8
  mapping identifier needed to decode stack traces while reducing recognized local paths in debug images to file
  names. The Sentry Android core dependency moves from 8.66.0 to 8.67.0.

- **A task notification no longer keeps pulling the App back to the Session it named.** The tap hands the
  Session route to `MainActivity` as an Intent extra, and the Activity re-read that extra on every
  `onCreate`. Rotation and keyboard changes never recreate it, but a system dark-mode switch, a font-size or
  display-size change and a system language change do, because `configChanges` does not list them: after any
  of those the App reloaded at the Session the notification had named, however far the user had moved on.
  A recreation no longer reads that extra; it restores the route it has not opened yet, and nothing once it
  has, while a new tap still arrives through `onNewIntent`. The restored route is validated again on the way
  out of the saved state, so a damaged or edited restore cannot point the App at another origin. The page
  still reloads on those configuration changes, as it already did; what changes is the address it lands on.

## 0.9.15 - 2026-12-10

### Plugin

- Fix blank conversations and the missing composer in the dedicated Mobile layout with
  `dsh-plugin-wallpaper-engine` 1.5.2. The right-sidebar fullscreen marker now appears only during fullscreen.
  Thanks @novscorhw for [#520](https://github.com/saya-ch/dsh-mobile/pull/520).

- **The fullscreen marker is now presence-based, not value-based.** `data-rightbar-fullscreen` is
  present only while the right sidebar is fullscreen; it no longer toggles between `"true"` and
  `"false"`. Skins matching `[data-rightbar-fullscreen="false"]` must migrate to
  `:not([data-rightbar-fullscreen])` or another presence selector.

- Update the `ws` runtime dependency from 8.22.0 to 8.23.1.

## 0.9.14 - 2026-12-08

### Plugin

- **A LAN gateway that cannot bind now says why, in words.** The two failures that happen there -- the address
  is not usable, or port 3443 is taken -- reached the panel as `Request failed: Error: listen_port_in_use`,
  because the response carries only the code and no handler resolved it to text. Both now have a sentence in all
  eight languages; the port one names 3443 so it matches what the person sees in `netstat`, and both point at the
  Mobile panel. `listen_port_in_use` was the most frequent failure in the error tracker, at 256 occurrences when
  this was written, so this was the common case rather than an edge.

  The address case does not assert a single cause: `EADDRNOTAVAIL` also covers an interface that is down, IPv6
  being disabled, and an address that was never assigned here -- not only one that changed.

- **A component whose binary exists but cannot be executed is reported, not thrown.** `spawn` throws
  synchronously in that case (Windows reports `UNKNOWN`), which happened before the `error` listener was attached
  in the funnel, cloudflared and cpolar controllers, so the failure escaped as an uncaught exception and the
  panel never learned why the channel did not start. All three now report their launch error instead. This is
  the same defect fixed in the update path in 0.9.13.

- **The archive-failure classification is now a function a test can call.** It lived inside a private extraction
  helper that every test bypassed, so restoring `throw error`, accepting only one tar exit code, or falling back
  to an open-only probe each left the suite green. It is now `classifyArchiveFailure`, and the new cases fail when
  any of those three is reverted. No behaviour change: the classification itself shipped in 0.9.13.

- **`web-push` is updated to 4.0.0.** Its default export was removed, so the import changed with it. The request
  it generates was compared against 3.6.7 for the same subscription, payload and options: the same header names,
  the same body length with the payload decrypting back identically, and the same VAPID JWT header, audience and
  subject (`exp` differs only by the clock).

## 0.9.13 - 2026-12-07

### Plugin

- **A component that the antivirus blocks now says so, instead of looking like a broken download.** Windows
  Defender classifies the official FRP release as `PUA:Win32/FRProxy` and refuses to read it. The installer
  verified the archive against its pin and then could not read the file it had just written, and the only
  symptom was `tar.exe: Error opening archive: Failed to open 'frp.zip'` — which reads like a corrupt archive
  or a broken `tar`, and is neither. The failure is now classified: `frp_archive_blocked` when the file is
  refused, `frp_archive_unreadable` when it can be read but is not an archive, with the tool's own message kept
  as the cause. The panel shows actionable text in all eight languages, and both self-hosted FRP guides gained a
  section on confirming the block and the two exclusions that let the install through.

  The probe reads four bytes rather than only opening the file, so an antivirus that permits `CreateFile` and
  refuses `ReadFile` is also caught. Only refusal codes count as a block: a missing file or a real I/O fault is
  not evidence of an antivirus decision, and reporting it as one would send someone to add an exclusion that
  cannot change anything.

- **An update that cannot start reports that, instead of throwing out of the flow.** `spawn cmd ENOENT` reached
  Sentry as an uncaught exception, from the plugin-update path. `spawn` can throw synchronously instead of
  emitting `error` on the child, and a throw there skipped the listener `childCompletion` installs, so the
  failure escaped the update flow as raw spawn text. Converting that alone was not enough, because an injected
  `start` can throw the same way at the call site; both now report `plugin_update_failed` with the underlying
  error.

- **A connection service that is momentarily invisible no longer loses the diagnostics or fails a cookie
  refresh.** `connection diagnostics failed: cannot get property "connection" without inject` came from reading
  `ctx.connection` as a plain property: Cordis's context proxy throws when the service is not currently visible,
  where `ctx.reflect.get(name)` returns `undefined`. Neither reader runs during activation — the diagnostics
  route is a request callback, and `upstreamAuthenticatedUrl` runs while resolving a cookie for a new upstream
  session — so a transient state was being treated as a failure. A throw from the first lost the whole
  diagnostics payload over one unreadable service; a throw from the second turned a cookie refresh into an
  error.

### Documentation

- The README acknowledges the sponsor of the project's self-hosted FRP test server.

## 0.9.12 - 2026-12-06

### Plugin

- **A named cloudflared tunnel can now register on a network that needs a proxy.** The connector was launched
  with `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` stripped from its environment, so a computer
  that reaches the Cloudflare edge only through a proxy could never establish the tunnel — while the same
  binary and the same token worked when run by hand from a shell that had them. Those variables are now
  inherited. A host without them behaves exactly as before, because there is nothing to inherit.

  Related, and the reason this was hard to explain: in named mode the agent read cloudflared's output only
  for the registration line and discarded everything else, so a connector that could not reach the edge
  failed with a bare timeout and left nothing in `dsh-mobile.log`. The tail of its output is now kept and
  reported when a start times out, which is what turns "the process is there but has no network connection"
  into an actual reason. Reported by @sgwyhwt in
  [#509](https://github.com/saya-ch/dsh-mobile/issues/509).

- **The session header can show more of the views a plugin registers.** The header decides how many views
  fit by estimating every one of them at 120px — about four and a half times a two-character Chinese label —
  so a narrow screen admitted far fewer views than it had room for, and a view registered through
  `conversation.view` was the first to be pushed into the overflow menu. The row now measures wider than it
  looks, which is the only way to change that count without changing the pixels: the tab row keeps its
  width and its 28px height, the labels keep their size, and the More button follows the last visible tab.

  This is a workaround, not a fix, and it says so in the code. The estimate lives in the host's
  `ui-conversation`; when the host measures real label widths instead, this must be removed, because left in
  place it would then over-report and the row would try to show more tabs than fit. It also rests on a
  Chromium behaviour rather than a guarantee — `clientWidth` reporting the unzoomed layout width under `zoom`
  — so on an engine that reported the visual width the workaround would simply have no effect, leaving the
  header as it was rather than breaking it.

  Contributed by @NekogamiJam in
  [#508](https://github.com/saya-ch/dsh-mobile/pull/508).

- **A damaged state file no longer stops the plugin from starting.** Every route, every channel and the
  settings panel start from the device store, and the endpoint that could reset it is served by the gateway
  whose startup reads that store — so a `devices.json` that was not valid JSON made the whole plugin fail to
  activate, and left no way to recover from inside it. Rather than refusing to start, a device state that
  reads but does not parse is now moved aside as `devices.json.corrupt-<random>` and kept for inspection,
  and the store starts with no devices paired. That is fail-closed, not fail-open: the file holds token
  digests, so an empty list matches no token and grants no access, and pairing again needs a fresh window
  opened from the desktop.

  Only a file that was read and then failed to parse is quarantined. A file that could not be read at all —
  an antivirus scan or a backup agent holding it for a moment — is reported as a read failure and left in
  place, because treating that as corruption would move a healthy state file aside and lose every pairing in
  it. The control file that decides whether the mobile runtime starts at all is quarantined the same way and
  falls back to **off**, not to the configured default: a file that existed once means the person made a
  decision, and a damaged file must not overturn it in either direction.

  The remote-channel choice and the origin upstream mode are handled the same way, falling back respectively
  to the configured default provider and to `external`: those files only record a choice, so recovering from
  one grants nothing by itself. The fallback is written back before it is returned, so loading twice — which
  activation does — cannot answer differently the second time, and the next start does not quarantine the
  same state again.

  Both cases now report through the plugin log as well as a Node warning, so the person can see why their
  phones have to pair again; the warning alone never reached `dsh-mobile.log`. If a damaged file cannot be
  moved aside the plugin still refuses to start rather than run on a state nobody can explain.

- **A state file is flushed to disk before the rename publishes it.** The stores write a temporary file and
  rename it, which makes the replacement atomic — a reader never sees a half-written file — but not durable.
  Without a flush the rename can reach the disk while the data is still cached, and an unclean shutdown then
  restores the rename over zero-filled clusters, which is how a `devices.json` of NUL bytes happened in the
  first place. Each save now flushes the temporary file and then the directory. This cannot be observed by a
  test on a filesystem that is not crashing, so it rests on that reasoning rather than on coverage.


## 0.9.11 - 2026-12-06

### Plugin

- **A settings row switch no longer leaves the page blank.** Tapping one of the row switches — prefetch the
  session you just left, the statistics-dock control button, reading mode — could leave the whole
  settings page white. It was not a crash: the DOM was intact, every slot still had its content, and the
  console was silent. The page had been scrolled somewhere it could not come back from. The row pairs a
  visually hidden checkbox with the visible On/Off pill, and the row was not positioned, so the checkbox
  took the settings panel as its containing block — upstream makes that panel `position:relative` plus
  `overflow:hidden` — and landed at its content offset, the last row at 2027px. That made the panel's
  scrollHeight 2028 against a height of 852, and activating the label moved focus to the checkbox, which
  scrolled the panel to its maximum; the panel is `overflow:hidden`, so neither the wheel nor a touch
  could undo it. How much of the page disappeared was only how far that row's checkbox sat: the prefetch
  row at the bottom blanked the page, the statistics row took the top of it with it. The row is now
  positioned, so the checkbox stays inside it and the panel never scrolls. The settings smoke activates
  every row switch and asserts the panel did not scroll, that it is not scrollable, and that no checkbox
  is positioned against the panel rather than its row.
- **The session header can hold more than two views.** The previous release gave the tab row a definite
  width so the upstream budget stopped measuring itself, which raised that budget from one view to two —
  exactly the number DSH ships by itself, leaving no room for a view a plugin registers through
  `conversation.view`. The same rule also fixed the row height, so the extra line was clipped and could
  not be scrolled to. The row now carries a minimum height, and its tab list stays on one line and
  scrolls, so a registered view remains reachable. The truncation itself is upstream: it budgets a fixed
  120px per tab, several times a short label, and slices the list at that count. That part still belongs
  to `ui-conversation`. Reported by @NekogamiJam in
  [#507](https://github.com/saya-ch/dsh-mobile/issues/507).
- **A hand-edited configuration file is no longer reported as corrupt.** `JSON.parse` rejects a UTF-8 BOM
  with `Unexpected token '\uFEFF'`, and these files are not only written by the plugin: the control
  panel lets a user paste a configuration, and every state file is documented as something a user may
  edit. On Windows an editor or PowerShell 5's `Set-Content` prepends one, so a hand-edited
  `control.json` failed as though it were damaged. All twenty-four JSON reads now go through a parser
  that strips one leading BOM and otherwise behaves exactly like `JSON.parse`: the existing type
  assertions and error handling are unchanged, and text that is genuinely not JSON still throws.

## 0.9.10 - 2026-12-05

### Plugin

- **Android Chrome can receive Web Push from an ordinary tab.** A paired page in stable Google Chrome on
  Android could not be notified once it was closed: Chromium exposes no page-level `window.pushManager`,
  its subscription path is a Service Worker, and the settings row therefore offered nothing to turn on.
  The page now offers an opt-in channel that needs no Home Screen installation, through a separate
  packaged Service Worker at `/mobile-access/push/worker/sw.js` with the scope
  `/mobile-access/push/worker/`. Prepare and Enable are two gestures: Prepare registers that worker and
  nothing else, and Enable asks for permission and subscribes inside the click itself, so no page load,
  reconnect or host restart can prompt. A subscription that no longer matches the saved settings offers
  Repair, and Disable stops the Host's sends while keeping the browser subscription, so a later Enable
  can reuse it. The interface is translated into all eight locales, and the guides describe the Chrome
  path beside the Apple one. Thanks @chintoleung for [#501](https://github.com/saya-ch/dsh-mobile/pull/501).
- **The new channel is deliberately narrow.** The worker handles `push` and `notificationclick` only: it
  has no `fetch` handler, opens no cache and never controls the app page, so it cannot intercept a
  request or store authenticated data. A tap opens only the same-origin root or the one opaque
  `?mobile-push=` reference the Host issued, and anything else falls back to the root. Nothing about the
  Apple path changes: an iOS Home Screen app keeps the page-level subscription it already has, and the
  App's native notification channel is untouched.
- **Only two push providers are reachable, and only one browser is eligible.** The sender admits Apple
  endpoints exactly as before and, for Chrome, exactly `https://fcm.googleapis.com` with
  `/fcm/send/<token>` or `/wp/<token>` — no other host, no staging path, no percent-encoded alias — so
  a Chrome registration cannot widen where the Host may connect. The browser branch is chosen from
  client hints (`platform === 'Android'` plus a `Google Chrome` brand), and every other client keeps the
  unsupported explanation, including the App's WebView, in-app browsers, other Chromium builds and
  desktop Chrome. Physical Android Chrome delivery and taps are not yet verified, so the guides state
  the path as a candidate rather than a confirmed channel.
- **A stalled push request can no longer wedge Settings.** The browser adapter passed each request
  straight through with no deadline, and the controller released its busy lock only when the promise
  settled, so one socket that never answered left the row on a disabled "working…" button with Disable
  hidden and the retry button — which renders only on failure — never reached; the page had to be
  reloaded. Every request now has a 15-second deadline and reports `request_timeout` with its own
  message in all eight languages, because the Host's answer is unknown rather than absent and the
  useful action is to re-read. Send test keeps a 120-second bound on purpose: the Host answers it only
  after a real delivery attempt, so a shorter deadline would report a notification that actually
  arrived as a failure. The iOS page channel and the Chrome worker channel share this adapter, so both
  were affected, which is wider than the report that described it as Chrome-specific.
  Reported by @chintoleung in [#503](https://github.com/saya-ch/dsh-mobile/issues/503).
- **A subscription the push service retired is repaired, not silently re-enrolled.** When FCM reports an
  endpoint retired (404/410) the Host deletes the registration and keeps no trace, so the next read
  returns generation 0, no fingerprint and default preferences — indistinguishable from a first-time
  enable. The page offered Enable, the gesture enrolled the same dead endpoint, and the row read Enabled
  until the next 404, with nothing delivered in between. The Host now records the subscription's
  fingerprint in `push-state.retired.json` before removing the registration, and answers a re-registration
  of that subscription with `409 push_subscription_retired`, which also stops a stale tab that read the
  config before the retirement. The row says Repair; Repair only removes the rejected subscription and
  the ordinary Enable tap then creates a fresh one. The version-1 snapshot keeps its exact shape, so an
  older plugin loads it unchanged and ignores the extra file.
  The record is best-effort by design: it is capped at four per device and 256 per scope, a missing file
  is silent, an unreadable one warns and push continues, and a record lost that way can let the old
  subscription be accepted again — a later eligible 404/410 retires it again. It is written only for FCM
  endpoints, so base Safari has no record and still re-enrols once, and the Repair row exists only on the
  Chrome worker channel. The Repair path itself is covered by tests against the real registry and
  delivery code but has not been exercised on a physical Android device.
  Reported by @chintoleung in [#502](https://github.com/saya-ch/dsh-mobile/issues/502).
- **A browser without web push explains itself.** The settings row used to disappear entirely when
  the browser had no push capability, which read as a missing feature; it now renders a read-only
  row saying so. Reported by @Byechun in [#498](https://github.com/saya-ch/dsh-mobile/issues/498).
- **The push category switches stay put while they save.** In the Chrome worker channel the switches
  rendered only in the enabled state, and each toggle moved the state to pending for the write, so the
  whole group unmounted and remounted and keyboard or screen-reader focus was dropped. The snapshot now
  carries a preferences-pending flag that only a preference write sets, and a settled Send test no
  longer republishes the server's defaults over preferences that were still in flight.
- **The statistics controls close the panel they opened.** Tapping hide while a statistics panel or
  the context meter was open used to record the preference and then wait for a close that never came,
  because the code asked the DOM which supplier owned the panel and DSH only writes that marker on its
  `<style>` elements. The dock went on covering the conversation until the panel was dismissed by
  hand. The control now closes the panel it owns, and a panel opened while the hide is already pending
  is closed too, once per anchor per request. If the panel still refuses to unmount, the wait is
  released rather than completed: the observer detaches and the dock stays visible, so the hide can be
  retried. Hiding anyway would leave the panel's body portal anchored to a `display:none` element,
  which is exactly the invariant this module states a failed close must keep. Releasing the watch also
  removes a cost the previous behaviour carried — the settle check ran only on a DOM mutation, so a
  close the panel ignored kept the observer on `body` for the rest of the session and ran two
  full-document scans on every change, one per token during a streaming reply.
- **An unrelated dialog no longer looks like an open statistics panel.** When a trigger exposed no
  anchor name, "is this popup open" fell back to "any dialog is connected", so a settings panel, a
  command menu or the statistics dialog another control opened made every statistics trigger read as
  open and the hide waited on a panel nobody had opened. A trigger's own `aria-expanded` is the
  authority when it names no anchor, and a trigger is only tracked when it does name one — the
  statistics trigger is matched by an attribute pattern that can also select unrelated buttons in the
  same dock, while the context ring is found by its position and needs no further proof.
- **The statistics layout no longer disappears on older DSH.** The dock rules keyed on
  `data-composer-stat`, which 0.2.1-alpha.2 and later put on each pill — but 0.1.7-alpha.2,
  0.1.7-rc.2 and 0.2.0-rc.2 put the plural `data-composer-stats` on the container instead. Those
  three versions lost the dock's wrapping, the pill ellipsis and the reordering; both shapes are now
  matched. The disclosure module had drifted the other way and kept the plural alone, so on a runtime
  that marks each pill it could not resolve its own dock and the control never found what it was
  meant to hide. Two modules in one plugin disagreeing about the dock's shape is how that happens;
  both now accept both forms as one `:is()` union, and the selector suite builds both shapes from the
  same node helpers so a singular-only regression fails instead of passing.
- **The branch action and the model picker are found by structure.** Both were matched by their
  localized label, so they only worked in Chinese and English while the other six supported
  languages silently lost the branch toast and the composer's model trigger. They are now anchored on
  the upstream icon, with the label kept as a fallback for the versions that render no icon marker.
  Reported by @NekogamiJam in
  [#496](https://github.com/saya-ch/dsh-mobile/issues/496).
- **The session header shows more than one tab on a narrow screen.** The tab row was forced to
  `max-content` with its width budget taken from its own content, so the row and the tab count
  shrank each other down to a single visible tab at 360–430px. The row now takes the width upstream
  gives it, and two tabs fit at those widths.
  Reported by @NekogamiJam in [#497](https://github.com/saya-ch/dsh-mobile/issues/497).
- **Three more rules were aimed at a target that had been renamed.** The context meter's legend rows
  were meant to stay readable label/value pairs, but every rule for them was unreachable: the panel is
  portalled to `document.body`, so the `[data-dsh-mobile-center]` ancestor excluded it even in Chinese,
  and the English label upstream actually writes is lowercase "of context used". Those rules now hang
  off the page marker and spell the label as upstream does, so generic mobile flex rules stop placing
  the rows side by side and breaking Chinese labels mid-word. The collapsed rail's mark also moved from
  the brand `<svg>` to a wrapper `<span>`, which the old `_railFish` rule missed entirely. The
  right-panel takeover is removed rather than re-pointed: upstream renders that panel as a grid track
  whose occupant draws and slides itself and already goes fullscreen below 768px, so the plugin's own
  drawer had been dead code since the class it keyed on was renamed, and re-pointing the rules would
  fight upstream's presentation. Part of
  [#496](https://github.com/saya-ch/dsh-mobile/issues/496).
- **Attaching to an frps that disables TCP multiplexing is now possible.** frpc multiplexes the control
  connection with yamux by default while an frps started with `transport.tcpMux = false` reads a bare
  stream, and the two framings are mutually exclusive, so every login attempt failed and the public
  entry point was never published — with no field anywhere to say otherwise, because the repository had
  no `tcpMux` reference at all. The FRP form now offers a three-state **TCP multiplexing** select
  (follow the frpc default, on, off), saved with the rest of the configuration because the runtime
  `frpc.toml` is regenerated from settings on every start. Left at its default the generated file is
  byte-for-byte what it was before. A downgrade is the one rough edge: settings.json rejects keys it does
  not know, so a configuration saved with this field is refused by an older plugin after a rollback and
  the FRP form has to be filled in again. Tolerating unknown keys is what would fix that, and it
  belongs to a plugin version that already stores them. The switch is hidden and forced to the default outside attach mode:
  deploy mode has this plugin write the frps template, which carries no `transport.tcpMux`, so choosing
  off there could only make the client speak plain TCP to a server expecting yamux. The attach
  runbook's own copy of the config carries the same line, so running it by hand gives the same result
  as the managed path.
- **A rejected frp login says so instead of timing out.** A failed login matched none of the existing
  client failure signatures, so it waited out the 45-second start timeout and reported
  `frp_start_timeout` — "the public entry point is not ready" — which sends the reader to DNS, Caddy
  and firewalls. `connect to server error:` is now recognised as `frp_login_failed`, with its own
  message in all eight languages that names the shared token and the tcpMux mismatch. That signature
  also fires on every reconnect after a successful start, so it is fatal only while the current
  generation has never been ready; afterwards the reconnect is left to frpc, which is what keeps a
  working tunnel alive across a network blip.
  Reported by @csjlengxiang in [#499](https://github.com/saya-ch/dsh-mobile/issues/499).
- **A skin can tell it is on the dedicated mobile layout.** Nothing documented the signal, so a
  decoration plugin had nothing to detect and overlaid the composer on a phone. `<html>` carries
  `dsh-native-mobile-active` while the dedicated layout is mounted and drops it on unmount, and the
  skin guide now states that lifetime, so a plugin can back off without guessing. The guide also
  records that `[data-composer-card]::before` belongs to the reading-collapsed mode (off by default),
  which draws the restore label for the collapsed editor; a skin that wants a similar effect is pointed
  at `::after` or a child element instead of becoming a second occupant of the same pseudo-element. The
  plugin does not adopt another project's marker such as `data-dsh-skin`, because impersonating it
  would assert a state that is not true.
  Reported by @longqingzhao in [#506](https://github.com/saya-ch/dsh-mobile/issues/506).
- **cpolar's request inspector stays on loopback.** It was started with `-inspect-addr=false`, which
  does not disable the inspector: cpolar fails to parse `false` as an address and falls back to a
  wildcard bind on a child process, exposing a viewer of every tunnelled request — headers and bodies
  included — to the local network with no authentication. It is now bound to `127.0.0.1:0`, which
  measurements confirm reaches loopback only.
- **A failed Windows cpolar extraction now says which step failed.** The three file-system operations
  in that stage all reported `cpolar_extract_file_failed` with a bare `ENOENT`, so the report could
  not distinguish an absent directory from an unwritten member or a failed promotion. Each names its
  own code, and a permission or descriptor failure keeps its original errno instead of being
  reported as a missing path.

## Android 0.8.8 - 2026-12-05

- **A page can save a file through the system picker.** A download a page started from a `blob:` URL was
  refused with "the file is not from the connected DSH", and the message was accurate in a way that
  misleads: the URL really is not the gateway's. The bytes come from the page's own origin, but the
  browser hands it an opaque URL, and the App's download path re-requests that URL with
  `HttpsURLConnection`, which has no `blob:` protocol. Widening the URL policy — the first attempt at
  this — cannot work, because the policy would admit the address and the transfer would then fail with
  `unknown protocol: blob`. The bytes now travel the channel the App already trusts: the authenticated
  page reads the file, splits it into 192 KiB chunks, and posts them over the existing exact-origin,
  main-frame WebMessage bridge (`files.save.begin`, `append`, `finish`, `cancel`, 8 MiB in total), and
  the App writes them into whatever document the user names in `ACTION_CREATE_DOCUMENT`. Authorisation
  is the bridge's, which is what it was designed for, instead of an inference from a URL string.
- **The staging rules are shared, not copied.** `ViewerSaveStore` delegates the file name, MIME type,
  chunk size, monotonic offset, entry and aggregate quota and the IO handling to the same
  `ViewerShareStore` the viewer's share path uses, so there is one set of rules rather than two. What it
  adds is the lifetime a picker needs: the destination picker returns into a new Activity with no
  in-memory transfer, so the staging record is persisted, kept out of the idle sweep while the picker is
  open, and validated on restore — record age, the directory being under this channel's own root, and
  exactly one safe leaf file inside it.
- **An older App shows no control it cannot honour.** The page side reads the advertised capabilities,
  so an App that does not report `files.save` produces no save row at all instead of a button whose only
  possible answer is `unsupported`.

## 0.9.9 - 2026-12-04

### Plugin

- **A stock page no longer inherits the session header's tab styling.** The session-tab rules
  matched on the CSS-Modules substring `_tabs` inside the header marker, and that marker sits on
  whichever header the shared centre column is showing — so opening the plugin manager on a phone
  shrank its 已安装/插件市场 pills to 28px and clipped their right edge. The tab rules now require
  the conversation's own header, which upstream identifies through its slot wrapper and header
  marker. Reported by @NekogamiJam in
  [#495](https://github.com/saya-ch/dsh-mobile/issues/495).
- **The plan-approval buttons sit side by side again.** The footer declared two equal columns and
  then spanned its first button across both, so 要求修改 took a whole row and 同意执行 wrapped under
  it — unlike the desktop layout. The footer renders exactly two actions, so the span is gone.
  Same report.
- **A busy port says how to find the process holding it.** `listen EADDRINUSE` is the most frequent
  unresolved event the plugin reports; the message named the likely cause but left the reader to
  work out how to check it, so it now names the `netstat`/`lsof` command.
- **A port the system refuses is explained for the platform that refused it.** `listen EACCES` on
  the LAN gateway used to answer "choose a port above 1023", advice that named something already
  true: the gateway listens on 3443. On Windows a high port needs no privileges at all — Hyper-V,
  WSL and Docker reserve ranges for their own NAT — so the message now names
  `netsh interface ipv4 show excludedportrange protocol=tcp`; macOS gets its own wording, because
  `net.ipv4.ip_unprivileged_port_start` is a Linux sysctl that does not exist there. One refused
  bind also stopped counting twice: wrapping the failure in a second `Error` carried the original
  as its `cause`, and the logger reports the cause separately, so each failure opened two Sentry
  issues.

- **The statistics-dock control is an opt-in, off by default.** A dedicated Mobile page at 768px and
  below can offer a composer-toolbar button that hides and restores the whole statistics dock,
  including its context entry and extension content. Hiding the dock is one reader's convenience
  rather than something every reader wants, so the button is registered only after **Settings →
  General → Statistics dock: control button** is turned on; with the setting off the page is
  unchanged and grows no control. The button changes presentation only — DSH keeps the composer
  mounted, retains the draft and keeps collecting statistics — and the choice is remembered per
  address and synchronised across tabs. When the dock actually hides, DSH-owned statistics dialogs,
  an open context meter and pinned statistics tooltips close through their own anchors; a
  third-party dock button is never activated. Wide pages and ordinary DSH pages show neither the
  button nor the setting.

- **Component installs are judged by silence, not by a total deadline.** Two thirds of the reported
  install failures were the plugin's own budget ending a transfer that was still delivering.
  Cloudflared is 55 MB in a 30-minute budget, which demands 30.8 KB/s; Caddy was 82.8 MB in ten
  minutes, which demands 138 KB/s, and it passed no idle deadline at all, so the total was its only
  verdict. A transfer that keeps delivering is now never failed for being slow, one that goes quiet
  for two minutes is, and the total remains only as a backstop. Caddy also names its failures now
  instead of reporting them as a generic server error, and the install log records the underlying
  cause, which `error.stack` never carries.
- **The pairing page is a real mobile page.** It is the first screen a phone shows after scanning,
  and it rendered as unstyled HTML — black text on white, a system font, a default input and a
  default button. It now follows the phone: 16px fields so Safari does not zoom on focus, a
  full-width button, safe-area padding, and a dark scheme that follows the system. The pairing code
  is explained inside the field rather than below it, the device name arrives prefilled from the
  request's user-agent, and a rejected code reads in the error colour instead of the colour of the
  help text.
- **Paired devices can be told apart.** The name is optional on the pairing screen and almost never
  filled, so every device was stored as "Mobile device" and the list showed one word plus an expiry
  — with two rows alike, revoking the right one meant guessing. The device's platform and browser,
  which the pairing request already carries, are recorded and used as the name when none is given,
  and the LAN panel row shows that description, the short id and when the device was paired.
  Devices paired before the field existed have no description; they stay distinguishable in that
  panel by the short id, though the remote device list, which renders only the description, still
  shows them alike until they are paired again.
- **The plugin icon matches the App.** The plugin icon and the three push icons carried the previous
  artwork; they now show the icon the App ships. The plugin icon keeps the silhouette it had in the
  list, taken from its own alpha channel rather than redrawn. The push icons are full-bleed at their
  own sizes, except 512, which is enlarged from 192 — the only size this artwork exists at — and is
  declared as an apple-touch-icon, so it cannot be dropped.


## 0.9.8 - 2026-12-03

### Plugin

- **A channel that cannot start now says why in the log.** The cpolar and cloudflared controllers
  caught the gateway's start failure and discarded it, so the panel showed only `gateway_start_failed`
  and a port already in use looked exactly like a rejected certificate or a bad configuration — one
  report could only find the real `EADDRINUSE` by instrumenting the build by hand. The status keeps its
  machine code; the reason now reaches `dsh-mobile.log`, and the connection diagnostic for that code
  points there. It is
  only called a port conflict when the failure carries `EADDRINUSE`, because the named-tunnel path
  already draws that line and a wrong guess sends the reader the wrong way.

- **A host that refuses the file access list no longer stops the plugin.** Protecting the stored
  pairing credentials, device tokens and keys means removing inherited Windows access with `icacls`,
  and a host that blocks the tool reported `PrivateFilePermissionError` — which failed the whole
  managed LAN setup. A plugin that will not start protects nothing, so the refusal is now recorded
  and the file is written with inherited access; the plugin runs, and the log says once that other
  accounts on that computer can read those files and that a local NTFS profile is the fix. A refused
  `whoami` degrades the same way, because it is the first tool that runs and the ACL step would never
  be reached. Only a refusal degrades: a timeout, a signal or an unexpected exit still fails, so a
  broken machine stays visible.

- **A Windows error message is readable, and a cancelled prompt is not reported as a fault.** The
  subprocess reader asked Node to decode every stream as UTF-8, so a console tool writing the OEM
  code page produced replacement characters and the original bytes were gone — a Chinese Windows
  report stored the firewall failure as `Start-Process : ���ڳ������´����޷����д�����`, which is
  `操作已被用户取消`. Streams are captured as bytes and decoded as UTF-8 when they are valid UTF-8,
  otherwise in the system code page. With the text readable, a declined elevation prompt that reports
  exit code 1 is recognised from its wording, so a decision is no longer counted as a failure.

- **The Windows firewall step does not depend on PATH to find PowerShell.** The elevated script was
  run by spawning `powershell.exe` by name, so a host started with an environment whose PATH lacks the
  system directory failed with a spawn `ENOENT` — reported as `Windows firewall operation failed
  (ENOENT)`, which is a missing binary rather than a PowerShell error. The binary is at a fixed place
  under `SystemRoot`, so it is resolved there and the bare name stays as the fallback.

- **The plugin loads where the filesystem refuses hard links.** The installation identity was
  published with `link`, which needs filesystem support; an Android host whose app storage is
  mounted without it reported `EACCES`, and because that call sits at the top of activation the
  plugin did not load at all for that device. Publishing now falls back to an exclusive create,
  which has the same create-if-absent semantics. A link failure that is not about link support is
  still fatal, so a genuine filesystem fault stays visible.

## Windows 0.1.5-alpha - 2026-12-02

- **The icon names describe their colours.** The client called the same six icons `Dark` and `Mono`
  where the App called them navy and grey, and its plain whale carried no colour where the App says
  blue. The App's reading is the accurate one: `whale_dark` is rgb(27, 42, 74) — navy, not dark — and
  `whale_mono` is rgb(60, 64, 67) — grey, not monochrome. All eight locales now name them the way the
  App already did. Reported by @tonbiattack in
  [discussion 474](https://github.com/saya-ch/dsh-mobile/discussions/474).


## Android 0.8.7 - 2026-12-02

- **The build moves to a newer Android Gradle plugin and Gradle.** The toolchain is two
  releases ahead of the one the previous App was built with. The release job builds and signs
  both the compatibility and the full package from this toolchain, so the published APKs
  come from it rather than from the previous one.
- **The App points at the panel label that exists.** The pairing hint for an untrusted phone
  network told users to add it under "source networks" in all eight languages, while the panel
  renamed those to "trusted networks" — so at the exact moment the hint matters, it sent people to
  a label that is no longer there.

## 0.9.7 - 2026-12-02

### Plugin

- **A slow download is no longer failed for being slow, but a stalled one is.** Component installs
  gave the whole transfer a fixed budget — 120 seconds for frp's 13 MB, which asks for 111 KB/s — so
  a working link below that speed failed with a bare `AbortError`. Transfers are now bounded by
  silence: the deadline re-arms on every chunk, and a stream that stops delivering for two minutes
  fails with the manager's own timeout code. A generous absolute cap remains against a stream that
  trickles forever. frp now names its timeout like the other three managers, instead of reporting a
  bare abort.

- **The Mobile Access wrapper no longer blocks window dragging on macOS.** DSH marks every
  body-level portal `no-drag`, and Electron composes drag regions from geometry, so the
  fixed full-viewport wrapper erased the title bar's drag region: the window could still be
  resized at its edges but not moved, and restarting did not help. The wrapper now stays out
  of the region model, while the open mask and panel keep their own `no-drag` box.
- **A control file saved with a byte-order mark still loads.** These files are small, documented and
  meant to be editable, and a Windows editor adds a BOM when a person saves one — `JSON.parse` rejects
  it, so the whole control store failed over an invisible character. One report arrived exactly that
  way (`Unexpected token '\ufeff'`, then the wrapped "not valid JSON"). The BOM is skipped before
  parsing; real malformed content still fails.

- **The extension-recovery copy has one source again.** It was a second hand-written table of ten
  keys per language that nothing in the product read — the panel goes through the main dictionary —
  and eight Japanese and Korean entries had drifted from the text the panel actually shows. A test
  compared the two in three languages, so the drift in the other five went unseen. The table is now
  projected from the dictionary, and that check covers all eight.
- **Removing managed Caddy asks what it will remove.** The button called `t('caddyPurge')`, its own
  label, as the confirmation text, and the key meant for the question — `caddyPurgeConfirm` — had
  never existed in any language, so the dialog showed the key name itself. Every other destructive
  action asks what goes and what stays; this one now does too.

- **An update that installs the wrong version says which one it got.** The version read-back
  mismatch reported a bare `plugin_update_failed` — the exact symptom the update issue was filed
  for. It now names the version the profile reports and the one that was installed. A failure to
  stop the update's process tree no longer discards the pnpm output collected before it.
- **A long failure detail keeps the part that identifies it.** The detail was truncated from the
  head to a fixed length, but PowerShell puts its error id on the last line — the one part that
  survives localisation. A shortened detail now keeps both ends.
- **Both READMEs state the App version they link to.** They pointed at `android-v0.8.6` and then
  said, in prose, that the app was on 0.8.5.

- **A refused elevation is no longer mistaken for a declined one.** `Start-Process` reports a
  declined prompt and an elevation refused by policy with the same error identity
  (`InvalidOperationException,Microsoft.PowerShell.Commands.StartProcessCommand`), and on a
  localised Windows both arrive in the system code page. Treating that identity as proof of a
  user decision hid real failures twice: the message said "declined", which the report filter
  drops, and the logger recorded only `error.stack`, which never contains `cause`. A cancellation
  exit code is still reported as nothing; an ambiguous failure now says so and stays visible.
- **A transfer that timed out is still reported.** `this operation was aborted` is
  `AbortSignal`'s default reason, so it also describes a download that hit its own deadline —
  filtering on it alone removed genuine `*_download_timeout` failures from reports. A message
  that names a timeout is now excluded from the cancellation filter.
- **A cancelled component install is distinguishable from a timed-out one.** The abort listener
  was kept in a variable, but `addEventListener` returns `void`, so the removal never ran and each
  install left a closure on the caller's signal. A signal aborted before the listener was attached
  also lost the cancellation entirely. All four managers now use a named handler, remove it in
  `finally`, and check `signal.aborted` before starting. cloudflared additionally gained the
  cancelled-versus-timeout distinction the other three already had.
- **A retried download no longer looks like a rewound progress bar.** The transfer retries once
  and the second attempt counts from zero; the snapshot now carries the attempt number, so a
  consumer can tell a restarted transfer from lost progress instead of being surprised by the bar
  jumping back.
- **An ambiguous elevation refusal and a genuine update failure keep their diagnostics.** The LAN
  setup failure is logged with its message as well as its stack, and `plugin_update_failed: <reason>`
  still answers 500 rather than falling into the 409 branch when the message gained a suffix.

- **The neutral channel badge renders on an older WebView too.** Its tint used `color-mix()`, which
  needs Chrome 111 / Safari 16.2; on an Android 10 device whose WebView has not been updated the whole
  declaration would be invalid and the badge would lose its background entirely. An `rgba()` fallback
  with the same tint now precedes it, so both old and new engines show the same neutral.

- **A plugin update says what it is doing, and why it failed.** Applying an update is one request that
  can run for two minutes; the card said "Updating…" and then nothing, which is indistinguishable from
  a hang. The backend now reports a stage (`installing`, then `verifying`) and the page polls it,
  driving an indeterminate bar — pnpm reports no byte counts, so a percentage would be invented.
- **An update failure keeps its reason.** Every failure was rewritten to the literal text
  `plugin_update_failed` with the real reason on `cause`, and the page renders `String(error)` — so a
  user whose update failed saw only that code. pnpm's own message, or the timeout, now follows it. The
  timeout path had the same problem one level down: it discarded the stderr collected over those two
  minutes and reported a bare `plugin update timed out`.
- **The "Advanced" badge is one neutral colour on both rows that use it.** It followed
  `--dsw-alias-bg-layer-1`, which a real DSH theme resolves to pure white, so FRP and the reverse proxy
  wore a badge indistinguishable from the panel behind it. It is now a tint of its own label colour,
  which reads as a badge against either surface.

- **A port that cannot be bound says which address and what to do.** `listen` reports `EADDRINUSE` and
  `EACCES` as bare errno names, which named neither the address that failed nor the setting that
  moves it. The gateway now says which address was taken and that the usual cause is a second DSH
  instance or one that did not exit, and for `EACCES` that a port above 1023 avoids the permission
  requirement. The errno code stays on the wrapped error, because the reverse proxy reads it to
  distinguish a taken port from an unreachable address.

- **A localised Windows failure is readable in a report.** PowerShell writes console output in the
  system code page while Node decodes it as UTF-8, so on a Simplified Chinese Windows an error arrived
  as `Start-Process : ���ڳ������´����޷��д�����` — unreadable, and impossible to match on. The
  launcher now sets `[Console]::OutputEncoding` to UTF-8 before it does anything else. On a host
  already running UTF-8 the assignment changes nothing, and it is guarded so a host without a console
  cannot fail the command over it.

- **A declined elevation prompt is recognised on a localised Windows too.** The first fix keyed on the
  cancellation exit code (-1 / 4294967295 / 1223). A second machine reports the same decision as exit
  code 1, with PowerShell's text in the system code page — it arrives as replacement characters and
  nothing in it can be matched. What survives localisation is the error id on the last line:
  `InvalidOperationException,Microsoft.PowerShell.Commands.StartProcessCommand` is what a declined
  prompt raises, while a genuine failure of that command reports a different exception type. Both
  shapes are now treated as the user's decision, and a test asserts that code 1 with any other detail
  still reaches the project.

- **Three dead style rules that were pulling the channel list apart.** The FRP row alone kept a 64px
  minimum height and a white card via `.provider.is-frp` — two classes beating the single-class base —
  and that white was then cancelled by a transparency rule, so two rules existed only to fight each
  other. A `.provider:hover` rule set a border colour that could never paint (the base is `border:0`)
  and a background that a later rule of equal specificity always overrode. The selected-row left bar
  was declared twice, identically. All four declarations are gone; the rows now share one base, one
  hover and one selected treatment.
- **A channel badge now means the same thing on every row.** Colour was fixed per channel while the
  text was dynamic: FRP and the reverse proxy both say "Ready" or "Advanced", yet FRP was always grey
  and the proxy always blue — the same word in two colours. iroh's `is-iroh` class had no rule at all,
  so "Experimental" looked like an ordinary badge. "Ready" is now one green, "Advanced" one neutral,
  and "Experimental" carries the warning tone.

- **A misspelled message key is now a build error.** The dictionary proved every locale carried the
  same 644 keys, but nothing proved a call site named one that exists: `t()` took a plain `string` and
  fell back to returning the key, so a typo rendered `wsPathsEmpty` in the interface and the build
  stayed green. The parameter is now the dictionary's own key union, and the three lookup tables that
  resolve codes to keys (remote errors, diagnostic actions and labels, FRP form fields) carry the same
  type. Tightening it found one real defect: the managed-Caddy remove button asked
  `window.confirm(t('caddyPurgeConfirm'))`, and that key has never existed — the dialog showed the key
  name instead of a sentence. It now uses the action's own wording.

- **A component install shows its progress instead of one frozen word.** Installing cloudflared is a
  single request that can run for five minutes over a thirty-megabyte transfer, and the page showed the
  same `Downloading…` for all of it. People read that as a hang and closed the panel, which aborted the
  install — three such aborts were reported from one afternoon. The download loop already knew how many
  bytes had arrived, so the page now polls that count and drives a real progress bar. The bar is
  indeterminate until the first byte count lands, because the request is already running by then.
- **Every remote channel answers the pointer the same way.** The three channels that carry a modifier
  class (`is-iroh`, `is-frp`, `is-origin`) and the LAN row were pinned to a transparent background by a
  rule with three classes — `:not(.is-selected)` counts toward specificity — that also came after the
  shared `:hover` rule. Hover was therefore computed and then discarded, so those rows did nothing while
  cpolar, cloudflared and Tailscale lit up. The rule now excludes `:hover`, which restores the same
  160ms transition the other rows already had.

- **A declined elevation prompt is named, and no longer reported as a crash.** Declining the Windows
  prompt that enabling the LAN raises produced `Windows firewall operation failed (4294967295)` — the
  unsigned form of -1, with no text at all, because the elevated process never starts and so writes
  nothing. The message now says the elevation was declined, and the reporter treats it as the user's
  decision. An interrupted component download and a cancelled call are excluded for the same reason:
  they record a closed panel, a slow network, or a caller that went away, not a defect. A firewall
  failure with any other exit code still reaches the project.

- **The trusted-network setting no longer has two names.** The section heading called it
  `Additional trusted networks` and the field label called it `Additional source networks`, in all eight
  locales, so one setting read as two. The label now uses the heading's name. Japanese also moves from
  `信頼済み` to `信頼できる`, which is how Japanese UI text normally renders "trusted" — the previous
  form was the literal rendering. Reported by @tonbiattack while reviewing the Japanese strings in
  [discussion 474](https://github.com/saya-ch/dsh-mobile/discussions/474).

## Android 0.8.6 - 2026-12-01

- In-app updates survive the trip to the permission screen. The pending update is written to
  `savedInstanceState`, so an activity reclaimed while the user is in Settings no longer loses it,
  and `onResume` checks the permission before clearing it instead of discarding an update whose
  grant has not propagated yet. Found on ColorOS by @tonbiattack while testing the update path on two
  devices in [discussion 474](https://github.com/saya-ch/dsh-mobile/discussions/474).
- Japanese wording pass, contributed by @tonbiattack in [#477](https://github.com/saya-ch/dsh-mobile/pull/477):
  the launcher-icon labels are `クジラガール A` through `D`, `ピクチャー イン ピクチャー` is spaced, and
  seven other strings read more naturally (`ペアリングする`, `インストーラーを起動しています`,
  `接続先の選択`, `この画面から開いたリンク`, and similar).
- **Anonymous crash reporting.** The App reports an error's stack to the same Sentry project as the
  plugin and the Windows client, tagged `environment: android` and released as
  `dsh-mobile-android@<version>` so the three tracks read the same way. Only the stack is sent:
  screenshots, view hierarchy, user-interaction recording, the device block, the server name and the
  persistent anonymous installation id are all switched off or removed before sending, no performance
  trace is sampled, the breadcrumb trail is dropped, and the local paths inside an error are reduced
  to file names. A URL in an error message is replaced outright, because the schemes Android quotes —
  a `content://` document, a `ws://` endpoint — carry a path and a token this client should not send.
  An ANR report would otherwise carry the mapped path of every native frame — the APK and its
  libraries under the install directory — so the debug metadata is cleared too, and the kernel build
  string and the installer that shipped the App go with it. The aggregate
  `io.sentry:sentry-android` artifact is not used, because it would add Session Replay — which records
  the screen — and native libraries the compatibility APK is documented as not containing. The SDK's
  automatic initialization is disabled in the manifest: its content provider otherwise starts before
  `Application.onCreate` with no DSN and crashes the process on every launch. Reporting can be turned
  off through `CrashReporting.setEnabled`; there is no settings entry yet, and a failed start is
  logged instead of failing silently.

## Windows 0.1.4-alpha - 2026-12-01

- Japanese wording pass, contributed by @tonbiattack in [#477](https://github.com/saya-ch/dsh-mobile/pull/477):
  the clearing actions now say `消去` instead of `クリア`, matching the App, and the "connect once first"
  dialog states the state before the reason.
- **Anonymous crash reporting.** The client reports an error's stack to the same Sentry project,
  tagged `environment: windows`. `CrashGuard` remains the single exit for unhandled failures, its
  own AppDomain and task handlers are disabled so a failure is not reported twice, and only the
  fatal path waits for delivery — the dispatcher path keeps running, so blocking there would freeze
  the window before its dialog appeared. Request bodies, cookies, headers, query strings and URL
  fragments, the machine name, identity, the device block and the local paths inside a stack are
  removed before sending, no failed request is captured, and no performance trace is sampled. The
  debug images are cleared too: their `code_file` is the DLL's path on the user's own machine and
  their `debug_file` is the builder's PDB path baked into the executable, and neither disappears
  when the package ships without symbols. The breadcrumb trail is dropped rather than filtered,
  since a breadcrumb is context rather than an error. Turn it off with
  `"CrashReportingEnabled": false` in `data/settings.json`, or `DSH_MOBILE_SENTRY_DISABLE=1`.

## 0.9.6 - 2026-12-01

### Plugin

- **A crash is reported again.** The reporter only installed its own uncaught-exception handler when
  no other existed, and DSH installs one before any plugin loads, so a plugin crash was never
  reported. The handler is now always installed — Node calls every listener, so the host's behaviour
  is unchanged and only the decision to exit stays with it. An unhandled rejection is reported too,
  with Node's fatal default restored when nothing else would have handled it.
- **A failure logged as text keeps its real stack.** The reporter wrapped it in `new Error(text)`,
  which replaced the stack with the reporter's own call chain and left the embedded one to be parsed
  a second time; the stack lines are now split out of the message. The `%s` placeholder the logger
  was given is expanded as well, so a title reads `component install failed: …` rather than
  `failed: %s`, and frames under `node:internal` are no longer marked as application code.
- **A caught failure is no longer counted as a crash.** A record that reached the logger was handled
  by the code that survived it; reporting it as unhandled inflated the crash-free rate with failures
  the App recovered from and hid the ones it did not.
- An error message no longer carries an account name or a pairing token: paths under a home or shared
  directory lose everything but the file name — including one whose account name or directory
  contains a space, a lower-case `users`, a `file://` URL or a UNC share — and a URL quoted in the
  message loses its query string.
- **Component installs on Windows no longer fail through a PATH-selected tar.** FRP and cloudflared
  unpacked with a bare `tar.exe`, and a GNU tar earlier on a user's PATH reads the absolute archive
  path as the remote host `C`, failing with `tar: Cannot connect to C: resolve failed`. Both resolve
  the system tar through `SystemRoot`, as the cpolar flow already did.

### Tests

- The gateway, FRP and Funnel fixtures no longer assume a host that can broadcast from loopback, bind
  `127.0.0.2`, or spell the temporary directory one particular way, so the baseline runs on macOS too.
  Contributed by @chintoleung in [#476](https://github.com/saya-ch/dsh-mobile/pull/476); the assertions
  keep their strength, including the pinned CA and the exact `ERR_TLS_CERT_ALTNAME_INVALID` check.

## 0.9.5 - 2026-12-01

### Plugin

- **Anonymous crash reporting, with the privacy boundary treated as the design constraint.** A
  failure on a user's phone or computer used to leave no trace. The plugin now posts an error's
  stack to a Sentry project — without a Sentry client library. The SDK would have added roughly
  60 MB to every install, most of it a bundler plugin and source maps a server runtime never
  executes, to provide four things this plugin needs: serialising an error, posting it, and two
  process-level handlers. Assembling the envelope directly costs no dependency, and it makes the
  boundary explicit: the reported fields are only the ones written in `src/sentry.ts`, so there is
  no request capture, breadcrumb, span, device context or automatic instrumentation to trust. Local
  paths inside a stack are reduced to file names, because they carry the operating system account
  name. Whether an uncaught exception still terminates the process is decided by the handlers that
  existed before this one, so the host keeps its crash behaviour. The Windows and Android clients
  apply the same rules through their platforms' SDKs; the Android App uses `sentry-android-core`
  rather than the aggregate artifact, since that one would add Session Replay. A test run never
  reports. Turn it off with `DSH_MOBILE_SENTRY_DSN=` (empty).
  - *Corrections to this entry, recorded rather than rewritten because it is published:* the clients'
    crash reporting named above had not shipped — it arrives with their next releases, and the
    `Unreleased` sections below carry it — and the handler described above was installed only when no
    other existed, so a plugin crash was not reported at all; the next plugin release fixes both.
- **The pairing QR code renders again.** It was built with `import * as QRCode from 'qrcode'`, but
  DSH loads plugins as a `vm.SourceTextModule`, where a CommonJS package exposes only its default
  export — and `qrcode` re-exports its implementation, so the named exports are invisible there.
  `QRCode.toString` was therefore `undefined`, the call threw into an empty `catch`, and the panel
  showed no code at all. It now uses a default import, and a failed render is logged instead of
  silently producing an empty string.

## 0.9.4 - 2026-11-30

### Plugin

- **The Mobile Access panel opens as a centered modal instead of a floating card.** It was a
  704px card anchored to the bottom-left corner; it now uses the same shape as the host's own
  settings dialog — a dimmed backdrop over the page, an 800px panel with the panel radius and
  prominent elevation, and a header without a divider. The backdrop follows the panel's
  visibility, and the existing Esc, outside-click and trigger-toggle closes plus the focus trap
  are unchanged. Contributed by @abworks-dev in [#480](https://github.com/saya-ch/dsh-mobile/pull/480).
  Narrow screens keep the previous usable width: the setup card switches its form to one column by
  container width, and the backend status label wraps rather than overflowing.
- Japanese wording pass, contributed by @tonbiattack in [#477](https://github.com/saya-ch/dsh-mobile/pull/477):
  the trailing "Advanced" label reads `詳細設定` rather than `詳細` in all four places it appears, and
  the loopback risk note says `OS による分離` instead of spelling out "operating system" in katakana.

## Android 0.8.5 - 2026-11-28

- **The interface language is a setting.** The App followed the system language and nothing else. It now offers Follow system plus the eight shipped languages in its own settings page, named in each language's own words, following the same save-rebuild-return pattern as the theme picker.

- **Choosing a language changes the whole app, not just the main screen.** The scanner had its own hint and labels, and the service read its strings from a context that no activity wrapper reaches — so its always-on notification, the task-completion notification and the channel names Android shows in system settings all stayed in the system language. Both now resolve through the stored choice.

- **Eight locales, from the same dictionary work as the plugin.** Simplified Chinese, Italian, Japanese, Korean, Spanish, French and German each carry every string and plural the English source does, and the launcher-icon label test now covers all eight instead of three.

- A real-device pass found and fixed one display defect: on the Japanese settings page a longer title was clipped at the card edge with no ellipsis while the value column was squeezed to two characters. Titles now wrap to two lines with an ellipsis, which also covers the longer Latin-locale titles.

## Windows 0.1.3-alpha - 2026-11-28

- **The interface language is a setting here too.** The client had no language choice; it now offers the same eight in Settings, written in each language's own words, and rebuilds the window into the chosen language without losing its position or size.

- **Computers reached through a tunnel stop reading "unreachable".** The reachability probe used the unauthenticated discovery payload, whose local listening port and public origin only agree on a LAN: over cpolar, cloudflared or FRP the tunnel terminates at the public port while the gateway listens on a private one, so the cross-check rejected a healthy tunnel every round. It now asks the computer directly with the stored device token, the way the App does, and compares only the instance id. That also separates states that used to collapse into one: a rejected credential reads as revoked rather than unreachable, and a record whose credential cannot be unsealed reads as expired instead of blaming the network.

- **The client can write its own data wherever it is installed.** It keeps pairings, settings and a log beside the executable and runs unelevated, so an install into a protected folder started every launch with a warning and then discarded whatever the user configured. The installer is per-user again, and the data folder is now probed rather than assumed: when the program folder refuses writes it falls back to the user's own local application data and carries the existing pairings and settings across. The footer names the folder that was actually chosen instead of promising the program folder.

- **The update failure message no longer repeats itself.** The template already supplied a full stop and the next step, and two of the messages substituted into it ended their own sentence and offered the same advice, so a rate-limited check read `请稍后重试。。可以稍后重试`. A trailing full stop is now stripped from every branch, including the one that passes an exception message through.

- **Filled buttons draw their label in the colour they intend.** An implicit `TextBlock` style set the foreground for every template, and a style setter outranks the inherited value, so the primary button, the segmented choice and the danger menu item all painted near-black text on their own fill. The colour now lives on each window root, where it still inherits everywhere but no longer wins over a template's explicit value.

## 0.9.3 - 2026-11-28

- **The gateway follows the WebServer origin it is actually bound to.** A managed setup could point at
  the configured origin rather than the bound one and drop management CIDRs in the process. Fixed by
  @LzBsA in [#475](https://github.com/saya-ch/dsh-mobile/pull/475).

- **The interface speaks eight languages instead of three.** Italian, English and Simplified Chinese were joined by Japanese, Korean, Spanish, French and German — in the mobile UI, the diagnostic copy, the pairing and reconnect pages and the directory picker. Nothing needed configuring: the page follows the DSH display language it already followed, so a user whose DSH is set to Japanese simply stops seeing English.

  The work exposed a gate that had stopped covering what it claimed. `check-mobile-release` compared only the Chinese and Italian Android resource files against the reference, so a language added without editing that list would drift silently — the check would pass while the App showed untranslated strings. It now discovers every `values-*` folder that carries a `strings.xml` and asserts the count, and a deliberately broken resource name fails it.

  It also turned up contradictions between languages that were already shipping. `tailscaleDescription` says in English that the runtime component is installed per platform through npm, while the Chinese says it is bundled and needs no installation; across the FRP setup steps the two versions take different positions on whether a domain is required and what "attach" downloads. Those sentences were written in different releases and disagree about the product, which is a documentation defect independent of this change. They are recorded here rather than silently smoothed over, and the untranslated passages keep the English meaning until someone decides which behaviour is real.

- **Web Push notifications follow the chosen language.** The push payload type still listed three locales, so the settings page had been translated into eight while a Japanese or German user received an English lock-screen notification with `lang: "en"`. The type, the seven notification categories, the document-language mapping and the three enrolment validators now cover all eight, and validation lives in one `isPushLocale` guard whose list the type is derived from — a typo or a dropped language used to compile and would have failed every enrolment in that language with a 400.

- **Numbers and dates in the diagnostics panel follow the interface language.** The `Intl` calls used a tag picked from Chinese, Italian and English only, so a German user read `1234.5` where their own locale writes `1.234,5`, and Japanese dates came out in US order.

- **The native settings rows that only spoke Chinese and Italian now speak eight.** Switching computers, task notifications and the background connection row all fell back to English for the five new languages while the rest of the same page was translated.

- **The release gate checks more than resource names.** It compared key names alone, so a format token changed from `%1$s` to `%1$d` — which renders the wrong value without raising anything — passed, as did a plural quantity that dropped `%d` for `%1$s`, which makes `getQuantityString` throw on the device. It now compares format tokens (including precision) and the per-language set of plural forms that each translation must provide. Both were verified by injecting the defect and watching the gate fail.

- **The Windows palette table in the design reference matches the code again.** Thirteen of the sixteen documented colour values had been superseded, so the table described a blue-grey desktop that no longer existed, and its "muted text must stay at or above 5:1" rule contradicted the 3.7:1 decoration colour that shipped.

## 0.9.2 - 2026-11-27

- **The narrow-layout threshold matches DSH's own.** DSH turns the sidebar into an overlay drawer below `SIDEBAR_DRAWER_BREAKPOINT = 768`, while the plugin took the shell over at 720, so between 720 and 768 both layouts claimed the page and neither behaved predictably. The plugin's overlay query, its short-viewport rules, the composer toolbar's touch targets and the sidebar scroll memory now use 768, and the folded-rail offset — which starts one pixel above the overlay band — moves to 769. **Portrait phones are unaffected. A landscape phone or a small tablet in that 48px band now gets the drawer instead of the plugin's overlay**, and the smoke probes that bracket the band edge moved with it. The plugin still owns regions DSH does not provide — the panel back bar, the right-side details drawer and the composer toolbar — so this aligns the thresholds without replacing the layout.

- **The bundled skill describes the configuration interface as it actually behaves.** A full read of the documentation against the source found places where following it would have misconfigured a channel. `POST /remote/frp/configure` replaces the whole record rather than merging it: a missing core field is rejected, and omitting `mode`/`entryTls` silently returns a saved attach or self-signed setup to the `deploy` and `public-ip-cert` defaults while answering 200 — merging belongs to `attach-plan` and `vps/deploy`. The iroh CA the phone pins is `<state>/iroh-tls/ca.pem`, beside `remote/` rather than inside it. `lan/trusted-networks` reports `restartRequired` after every successful write, so re-saving an identical list still answers true; only `lan/loopback-tunnel` compares. `GET /lan/control` carries `configured` and `restartRequired` only before the first restart. The `versions` diagnostic prints the minimum App version and compares nothing, because the computer cannot see the installed one. `<state>/logs/<channel>/` is a purge path, not a log destination — component output is parsed in memory and never persisted. Also: the component is named `dsh-mobile-access` and first shipped in 0.9.1, and the missing-component hint does not name a package.

- **The sidebar footer's Mobile access glyph carries the same weight as the icons beside it.** The phone filled 8 of the 16 grid units, so the 18px icon state drew 10.6px of ink while standing 17.4px tall — visibly narrower than its neighbours in the same row, whose glyphs fill 14 to 15 units. It now fills 11 units with a 1.25 stroke: 13.8 by 16.0px, inside the community UI conventions' section 15 ink box of [13.5, 17] for the icon state, and 12.3 by 14.3px inside [12, 15] for the 16px label state. Both seat forms change, since the glyph renders in each. Thanks @abworks-dev for [#472](https://github.com/saya-ch/dsh-mobile/pull/472).

- **The China mirror serves the current release instead of a hand-made build from 0.8.2.** The AtomGit mirror pushed git refs only, so every run reported success while its Releases page kept the one release made by hand on November 19 — two App versions behind and without the in-app upgrade 0.8.3 added — which the README's China entry made the first thing a domestic reader would find. Releases are now mirrored after publication, when their assets exist rather than when their tag is pushed: an asset is written to the signed object-store target with every `x-obs-*` header the response returned, then the release is re-read and its asset sizes compared, because AtomGit answers success to a write that never landed and ignores a re-upload of an existing name. A zero-byte placeholder is cleared so a retry can succeed, a size that still disagrees with GitHub stops the run rather than serving the older bytes, and an upload gets a 15-minute deadline of its own instead of `fetch`'s 300-second header limit. The five releases back to android-v0.8.2 were filled in, and a downloaded APK matches the GitHub checksum.

- **The shipped guides stop describing behaviour that never existed.** Every Markdown file was read against the source, the workflows and the published releases rather than against the check scripts, which validate only links and structure. The remote panel's generate button carries the same label as the LAN one, so the guides, both READMEs and the App manuals no longer send the reader to a "remote pairing QR" button that does not exist; the App has upgraded itself in-app since 0.8.3 rather than only opening the release page as of 0.7.5; the management API accepts non-loopback peers through `adminAllowedCidrs`; `docs/IROH.md` no longer pins itself to plugin 0.8.12 while describing macOS support and sidecar 0.1.0-alpha.2 from 0.9.0; and the 0.9.1 entry in this file no longer claims the sidebar looks unchanged when the untouched preference default is 16px. `CONTRIBUTORS.md` drops its unreleased section, whose entries have all shipped, and carries the credits 0.8.11 through 0.9.1 were missing.

## 0.9.1 - 2026-11-26

- **Funnel platform packages no longer have to republish with every plugin release.** The optional per-platform packages carry a compiled Go binary that changes far less often than the plugin, but a check required their version to equal the plugin's, so every release rebuilt and republished roughly 75 MB of unchanged binaries. The plugin resolves the package by name, never by version, so the pin now names each package's own version and the release workflow reads it from the tarball manifest instead of assuming it matches. Nothing changes for users; a release that does touch the Funnel host still bumps the packages it changes.

- **The sidebar follows the font-size setting.** DSH's own sidebar CSS sets a fixed 14px and every row inherits it, so "Mobile font size" only ever moved the composer and the history loader while the sidebar ignored it — the size control appeared dead there and only page scaling worked. The sidebar root now reads the same preference, so it follows the Mobile font size instead of staying at DSH's fixed 14px: with the setting untouched the sidebar renders at the Mobile default of 16px, and DSH's 14px survives only as the CSS fallback for a page where the variable is absent — a visible change from the previous fixed size. Thanks @zhiwill for the observation in [#466](https://github.com/saya-ch/dsh-mobile/issues/466).

- **The agent can now read how phone access works.** A separate optional component ships a bundled skill describing every channel — local network, Tailscale Funnel, cpolar, cloudflared, frp, an own reverse proxy and iroh — where each keeps its state, what it needs from the user, and what must never be done on the user's behalf. It is documentation only: it registers one entry in the session skill catalog, adds no capability, and has its own switch in the plugin manager, so turning it off leaves phone access untouched. Deployments without the skill service simply leave the row inactive.
- **The skill explains how to change configuration, not only where it lives.** The plugin keeps each settings file in memory and rereads it only when a management route writes it, so editing `<state>/remote/.../settings.json` directly leaves the panel and the running channel on the previous value — a trap the first version of the skill walked into by describing the files without saying so. It now documents the local management API instead: the base URL from `$DSH_WEB_URL`, the `Origin` header every route requires, the per-channel endpoints with their bodies, and the two token-reuse rules that differ between cloudflared and frp. Credentials are allowed through those routes, on the stated condition that the agent announces the credential's purpose to the user in the same turn and never echoes, stores or reuses it silently.
- **The bundled skill row shows a readable name.** A component inserted by file path has no package manifest for the loader to read a name from, so the plugin manager rendered the resolved URL — a `file:///…` line — as the title. The skill component is now referenced as a package subpath with its own locale, so the row reads "Mobile access skill". The question-card component keeps the file entry deliberately: the client-modules registry keys an entry by the package it resolves to, so a subpath would hide its own `dsh.client` and stop serving that bundle. Its row still shows the module path.

## 0.9.0 - 2026-11-26

- **Large uploads no longer time out while they are still arriving.** The gateway used one setting for two different limits: how long the upstream connection could sit idle, and how long the phone had to send the whole request. With the 30-second default, an upload could get `408 ERR_HTTP_REQUEST_TIMEOUT` even while data was still streaming. Request reception now has its own deadline (`requestReceiveTimeoutMs`, default 5 minutes, 1 second to 1 hour), while the upstream idle wait and the 10-second header budget are unchanged. Thanks @chintoleung for [#469](https://github.com/saya-ch/dsh-mobile/pull/469).
- **cpolar works on macOS.** The official component is now pinned for macOS x64 and arm64 as well, so the channel is no longer Windows and Linux only.
- **iroh works on macOS, and the component moves to 0.1.0-alpha.2.** The host sidecar is published for Windows x64, Linux x64, macOS x64 and macOS arm64. The plugin downloads and verifies the matching binary on demand. Anyone who installed the previous component has to install it again after upgrading: the new release ships different binaries, the old directory is not reused, and it is not removed automatically.
- **A missing Funnel helper now says what is actually wrong.** When this platform's optional package did not install, the panel used to blame a missing runtime component and offer a reconnect that could never help. It now says that the Funnel runtime package for this platform is missing, points out that a registry mirror which has not mirrored the new packages yet is the usual cause, and says to reinstall from the plugin manager after switching the install source to the official npm registry. It does not name the specific package: the status carries no package name, only the `component_missing` code.
- **Tailscale Funnel works on macOS, and the plugin no longer carries three binaries.** The Funnel helper used to ship inside the plugin tarball for Windows x64, Linux x64 and Linux arm64, which made the package 74.6 MB unpacked — and made macOS support impossible, because two more helpers would have added another 40 MB. Each target is now its own optional npm package (`dsh-mobile-funnel-<platform>-<arch>`) that npm selects by `os`/`cpu`, so an install carries exactly one helper; the plugin's unpacked size drops to 9.2 MB, and macOS x64/arm64 are supported for the first time. The helpers are built from the same `native/funnel-host` sources with the same Go toolchain flags, so the existing three are byte-identical to what shipped before. The plugin does not reproduce the binaries itself: it resolves its platform's package, whose binaries live in this repository under `packages/funnel-*`.


## Windows 0.1.2-alpha - 2026-11-25

- **Update in place.** "Check for updates" now finishes the job instead of only saying a newer version exists: it downloads that release's installer, shows progress with a cancel button, verifies the SHA-256 against the published checksum, starts the installer, and exits so the files can be replaced. A checksum that does not match deletes the download and never runs it. The installer is told to install into the directory the client is already running from, because letting it use the default path would leave `data\` — and every pairing — behind in the old folder.
- **Rounded app icons.** All ten icon choices now carry rounded corners, scaled per frame size so the shape reads at 16 px in the taskbar and does not swallow the artwork at 256 px.

Known gaps: the installer is unsigned, so SmartScreen warns on first run, and an update does not relaunch the client — the window says so and asks you to open it again.

## Windows 0.1.1-alpha - 2026-11-25

The client now ships in two forms from the same release: the portable zip it already had, and an installer exe.

- **Installer**: `dsh-mobile-windows-v0.1.1-alpha-win-x64-setup.exe` walks through a wizard, and the install path is yours to choose — the default is `%LocalAppData%\Programs\DshMobile`, and no administrator rights are needed at any point. It adds a Start Menu shortcut and an optional desktop one, registers itself for uninstalling from Settings › Apps, and **keeps `data\` on uninstall** so paired computers, settings and logs survive. The wizard speaks Chinese and English.
- **Portable zip unchanged**: unzip and run, no registry writes, and the whole folder can be carried on a stick. Both forms are the same build.
- The installer is unsigned: there is no code-signing certificate in this project, so Windows SmartScreen may show an "unknown publisher" prompt.

What it still does not do: no single-instance guard, and no acceptance run on real hardware. Reported issues should come with `data\client.log`.

## Windows 0.1.0-alpha - 2026-11-25

The portable Windows client is published for the first time, as a prerelease on its own `windows-v*` track. It is not part of the plugin or its npm package, and it has not been accepted on real Windows hardware yet.

- **Connect three ways**: LAN and remote pairing links, plus iroh through the official component. Pair once, then reconnect with one click; a changed remote address can be adopted from the computer's current link without dropping to an unpinned trust mode.
- **A device list that says what is going on**: reachability is polled in the background (two at a time, no more often than every 15s, paused while connecting) and shown as a colour plus text; rows show when a computer was last opened, can be renamed, reordered, and a delete can be undone within five seconds.
- **Settings**: start behaviour (list, or reconnect the last computer), theme (follow Windows, or pin light/dark), one of ten app icons shared with the phone, task notifications, and check-for-updates. All of it lives in one settings file with a single writer.
- **Pinned certificate, verified independently**: the pairing CA is checked over the client's own TLS handshake before an origin is handed to WebView2, which only reports certificate failures and cannot say which certificate a response used. A platform-trusted certificate would otherwise load the page without the CA ever being checked.
- **Survives its own environment**: a read-only folder is reported instead of throwing, a missing WebView2 runtime is named with a download link instead of surfacing as a generic timeout, unhandled exceptions are logged and reported once, the log rotates at 2 MB, and a dropped connection stays visible on the window bar.
- **Readable in both themes**: the context menu, tooltips and separators follow the theme; keyboard focus is visible on every control; the two pages share one header shape, one measure and a fixed header; the dark caption is set through DWM.

At the time of this release it had no installer, no single-instance guard, and no acceptance run on real hardware; the installer arrived in 0.1.1-alpha. Reported issues should come with `data\client.log`.

## 0.8.16 - 2026-11-24

- Make opening the sidebar feel immediate. The drawer transitioned its width, which reflows the whole sidebar subtree (a virtualized session list plus workspace rows) on every frame, and the scroll-position restore then read layout on those same frames. The width now snaps while the content slide and shadow carry the motion, and the restore waits for that animation to finish instead of competing with it.
- Restore file previews on WebViews that parse a custom scheme as an opaque path. On those engines `new URL('dsh-resource://file/...')` reports an empty hostname, so the client resource record was filed under protocol `undefined` and every preview reported the file service as unavailable ([#415](https://github.com/saya-ch/dsh-mobile/issues/415)). The compatibility layer now reports the authority as written for `dsh-resource:` addresses only, leaving every other scheme and every engine that already reports it untouched. Thanks @liren2272-hue for [#464](https://github.com/saya-ch/dsh-mobile/pull/464).
- Give the docked right panel a real grid column and a draggable width, so its divider lines up with the conversation and a wide window can trade space either way. The panel used to be an absolutely positioned overlay while the conversation reserved room for it with a margin: two independent calculations, so the divider sat inside the conversation and the panel covered it. The panel now occupies the third grid column, which means the conversation simply ends where the panel begins. The marker attributes are written as explicit `'true'`/`'false'` strings so the selectors that depend on them read the same value the layout resolver decided on. A dragged width is remembered across sessions.
- Return the wide layout's conversation column to the full main area and make the docked sidebar draggable. Version 0.8.10 capped the column at 720px and centred it, which on a 1904px window with the folded rail left about 560px of empty space on each side and made the page feel fixed; the sidebar was also stuck at 340px or 56px. The column now always takes its share, and the wide-band sidebar can be dragged between 220px and 520px, remembered across sessions.
- Use the host focus-ring token chain (`--dsw-focus-ring-color` with the previous token as fallback) for the sidebar footer trigger, matching the community UI conventions §40. Document the footer conventions and the migration skill in the plugin adaptation guide.

## 0.8.15 - 2026-11-24

- Keep the dedicated Mobile composer visible once the on-screen keyboard opens in Firefox for Android. The dedicated page and the pairing, reauthentication and module-recovery pages request a smaller layout viewport while the keyboard is open. Thanks @novscorhw for [#457](https://github.com/saya-ch/dsh-mobile/pull/457).
- Offer Copy Path or Share File when tapping the preview header filename on touch clients that support file sharing (Web Share up to 8 MiB on demand; Android `files.share` bridge shipped in App 0.8.3; unsupported clients keep one-tap path copy). Thanks @chintoleung for [#459](https://github.com/saya-ch/dsh-mobile/pull/459).
- Restore Mobile on DSH `0.2.3-alpha.2`. The launch URL is read from the public `webserver/entry-url` event, desktop management is admitted through the owner Peer WebServer attaches to the request, and the dedicated page follows DSH’s Remote plugin graph, so its layout and this device’s module exclusions survive the opening baseline, later changes and reconnects. Thanks @chintoleung for [#462](https://github.com/saya-ch/dsh-mobile/pull/462), which also reported the breakage in [#461](https://github.com/saya-ch/dsh-mobile/issues/461).
- Survive another plugin owning the page transport: the boot manifest is assigned before the transport guard runs, so a conflicting `window.__DSH_TRANSPORT__` (as set by dsh-lan-guard) still throws loudly instead of silently replacing it, but no longer suppresses `__DSH_BOOT__` into a blank failure page. This repository's `native/iroh-host` source also reports which rendezvous path discovery knew when a dial fails; that improvement is not in the published component yet, because the component is built from the separate `dsh-mobile-iroh` repository. Thanks @Anatoly2027 for the [complete reproduction](https://github.com/saya-ch/dsh-mobile/issues/460) that located the guard.

## Android 0.8.4 - 2026-11-26

- Downloads keep their real filename and extension. DSH serves files from `/api/file?path=…`, so the URL basename is the endpoint name rather than the file, and `URLUtil.guessFileName` could only fall back to `file.bin`. The documented name now resolves in three steps — a usable `Content-Disposition` filename, the decoded `path` query on that route only, then the URL — and a generic `application/octet-stream` no longer replaces an APK's extension in the save dialog. `inline` responses keep their filename too, since the download callback has already been entered by then. Thanks @LzBsA for [#471](https://github.com/saya-ch/dsh-mobile/pull/471).

## Android 0.8.3 - 2026-11-23

- Finish upgrades inside the App: tapping Update downloads the matching build, verifies it, and hands it to the system installer, with a retry or browser-download fallback. Android 8+ asks once for the "install unknown apps" permission; the flow sends you to Settings and resumes the download on return, except on some vendor builds such as ColorOS where it needs another check (made durable in Android 0.8.6). Thanks @LUgABeEEE for [#447](https://github.com/saya-ch/dsh-mobile/issues/447).
- Share the previewed file from the viewer filename menu via the `files.share` native bridge, with Copy Path kept where sharing is unsupported.
- Report nothing withdrawn when cancelling an unknown viewer transfer instead of claiming bytes were recalled that the receiver may already hold.

## 0.8.14 - 2026-11-21

- Seat the mobile access button in the sidebar footer under the same capacity contract as its neighbours ([#440](https://github.com/saya-ch/dsh-mobile/issues/440)): one 42px label form and one 36x36 icon form, chosen only from the occupant count and the row width, so the row can no longer show one labelled button beside bare icons or reflow as neighbours arrive. This replaces the previous 44x42 compact shared-row target: a row wide enough for labels now keeps them, and only a narrower one falls back to the icon. Thanks @abworks-dev for [#452](https://github.com/saya-ch/dsh-mobile/pull/452).
- Renew the native session once more when the first automatic attempt during a disconnect returns `transient`, instead of waiting for a manual retry ([#338](https://github.com/saya-ch/dsh-mobile/issues/338)). The retry stays bounded, single-flight and foreground-only, and does not widen to revoked, expired or auth-only failures. Thanks @NekogamiJam for [#451](https://github.com/saya-ch/dsh-mobile/pull/451).
- Render assistant text on Android WebViews below Chromium 120. The compatibility bundle now supplies
  `URL.canParse` and `URL.parse`, whose absence made the conversation node slot throw so every assistant
  reply rendered without its body. Thanks @Againstthewindtofly for [#450](https://github.com/saya-ch/dsh-mobile/issues/450), which named the missing API.

## 0.8.13 - 2026-11-18

- Recover mobile customization when the page and its transports become ready at different times. A manifest request rejected by a transient status (408/502/503/504) or a transport error is retried twice while keeping the ETag, and the customization is revalidated when the connection recovers while the page is visible, including a reconnect that arrives before the customization lane is ready. Terminal errors behave as before. Thanks @NekogamiJam for [#449](https://github.com/saya-ch/dsh-mobile/pull/449).
  The underlying iroh failure in [#338](https://github.com/saya-ch/dsh-mobile/issues/338) is not diagnosed by this change, and that issue stays open.
- Let the loopback tunnel use its own port. The mobile-access panel gains a **Tunnel port** field, so a tunnel visitor bound to a port other than the gateway listener port is accepted: the gateway takes the declared loopback authority at that port while its own listener stays unchanged. Only loopback names may differ; a public authority still has to use the listener port. Thanks @Astute9108 for [#444](https://github.com/saya-ch/dsh-mobile/issues/444), whose curl logs identified the real cause of the tunnel failure they reported.
- Complete the portable Windows client's user-facing behaviour: it finds computers on the local network and follows a changed remote address, while a computer with a pinned certificate accepts only a link that also requires certificate pinning, so an address update cannot downgrade it to platform trust. A completed task raises a desktop notification, a same-origin download is saved through a file dialog while other origins stay blocked, and the paired page may use the microphone while the camera and every other permission stay denied. A new `scripts/check-windows-sidecar-pin.mjs` gate keeps the pinned iroh sidecar identical in the plugin source, the client and its manifest. The client is still merged into main with **no published package and no complete acceptance on real Windows**, so it must not be presented as a shipped platform. Thanks @qzyqmzn for [#443](https://github.com/saya-ch/dsh-mobile/pull/443).
- Rewrite the user-facing documentation: the App manuals, [apps/windows/README.md](apps/windows/README.md) and the docs guides are rewritten to read as user guidance for the current behaviour, with the root READMEs left unchanged. Thanks @qzyqmzn for [#445](https://github.com/saya-ch/dsh-mobile/pull/445).

## Android 0.8.2 - 2026-11-17

- Picture-in-picture now shows a shrunken copy of the page instead of refitting the layout into the small window. 0.8.1 kept the page's own pixel sizes, so a widget with a fixed size, such as a status overlay plugin, kept its corner-worth of pixels and filled the floating window. The full-screen layout width is kept and the whole page is scaled down to the window.

## Android 0.8.1 - 2026-11-17

- Keep the background task notification opt-in across a package replacement: every service stop wrote `enabled=false`, including the temporary ones. A package replacement kills the process, the system's sticky restart lands while the app is in the background, Android 12+ refuses to start a foreground service from there, and the refusal erased the stored choice — so each App upgrade silently turned the switch off and the user had to turn it back on. Only an unrecoverable stop (device missing or revoked or expired, pairing expired, an iroh device) withdraws the opt-in now; a rejected start, a spent foreground budget and a reconnect keep it, `lastError` carries the reason, and the App retries on resume instead of waiting for the next launch. [#442](https://github.com/saya-ch/dsh-mobile/issues/442)
- Add **Settings → Picture-in-picture**: leaving the app can keep the current DSH page in a floating window, so a status plugin stays readable while the user works elsewhere. Only a live DSH page floats; the device list and every setup, pairing and settings screen stay a normal background switch, and the setting ships off. [#411](https://github.com/saya-ch/dsh-mobile/issues/411)

## 0.8.12 - 2026-11-17

- Add an opt-in **Loopback tunnel** seat under Mobile access → Local network: when the administrator runs a local tunnel themselves, such as an frp stcp visitor on the phone, the gateway also accepts the loopback names. The server certificate gains `127.0.0.1` and `::1` while the LAN address stays, and the pairing response offers a loopback link. It adds two exact names only — Origin, CSRF, trusted-network and credential checks are unchanged — and the tunnel must bind the same port number as the gateway. Off by default. [#444](https://github.com/saya-ch/dsh-mobile/issues/444)
- Keep a plugin that reverses the user message row from collapsing the bubble: a narrow-screen rule widened any message actions row holding a `_timeStart` or `_timeEnd` child, but DSH renders the user message's own clock (`data-clock="start"`) as a direct child of that row, so the rule widened the USER row rather than the assistant one. With `ds-bot` turning that row into a reversed flex line, the user bubble collapsed to a sliver. The rule is gone; DSH's own actions row already keeps both labels on one line down to a 320px viewport. [#441](https://github.com/saya-ch/dsh-mobile/issues/441)

## 0.8.11 - 2026-11-16

- Give the Funnel certificate fetch a realistic budget: the 0.8.10 warm-up that stopped reporting a ready address before the certificate existed used a 30-second timeout, but a cold ACME issuance can take around 40 seconds on a slow public route, so that build could report `funnel_certificate_failed` for a certificate that was simply still being issued. The default is now 180 seconds and can be widened further with `DSH_FUNNEL_CERTIFICATE_TIMEOUT_SECONDS` without a rebuild. Disabling the Funnel still aborts the fetch immediately instead of waiting out the budget. [#348](https://github.com/saya-ch/dsh-mobile/issues/348)

## 0.8.10 - 2026-11-15

- Stop reporting a ready Tailscale Funnel that cannot be reached: the sidecar binds the public listener and announces `serving` before any certificate exists, because tsnet resolves the HTTPS certificate lazily on the first handshake. A hostname whose certificate was never issued therefore showed a ready address in the panel while every public connection failed during the handshake, which is the reported `serving` state with no working 443. The sidecar now fetches the certificate once, under its own deadline, before announcing `serving`, and reports `funnel_certificate_failed` with its own action instead of a generic start failure; an authorization cause keeps the official HTTPS setup link. [#348](https://github.com/saya-ch/dsh-mobile/issues/348)
- Centre the conversation column on a wide window instead of letting it stretch with the viewport: a landscape tablet measured 1021px of line length for content that reads comfortably at about 700, so the column is capped at 720px and centred while the main area still keeps 900px beside it. The composer shares that slot, so it follows the column on the same axis instead of remaining a separately sized bar. A portrait tablet's 569px main area, a docked right panel and a landscape phone keep the previous full-width column, and a third-party panel is never capped because it owns its own layout. Thanks @LUgABeEEE for the measurements in [#347](https://github.com/saya-ch/dsh-mobile/issues/347).
- Prove the file-preview read path end to end: the packed-DSH browser lane now creates a real Workspace Session through the paired mobile page and reads one text file and one binary file over the Gateway's unary `POST /api/workspaceFiles/{stat,read,readBytes}` — including the CSRF bootstrap, the multipart binary response and a Host `workspace-file/not-found` error travelling back as an RPC failure instead of a gateway error. No smoke covered that channel before, so a change in the preview module's Remote contract could only have been found on a device. The check runs on the current DSH release candidates and stays off for older matrix entries; the compatibility gate also names the contract's three halves — the preview package's dependency edge, the `workspaceFiles` Remote and the `{ args }` unary call shape — so a rename fails before the runtime lane starts.

## Android 0.8.0 - 2026-11-15

- Choose the palette instead of only following the system: Settings → Appearance offers Follow system, Light and Dark, shows the current choice on the row, and returns to the same page after the Activity rebuilds. The choice is resolved in `attachBaseContext`, so the very first view is already painted in the requested palette instead of flashing the other one; following the system stays the default and keeps the previous behaviour.
- Rebuild the App's own screens on one visual system instead of platform defaults: a diagonal colour wash replaces the flat fill and the old full-screen artwork, the primary action is a raised three-stop gradient with a lit edge and its own pressed state, fields sit inset with a focus stroke, grouped lists use a fading hairline, and the cards carry a gradient edge. Light and dark palettes are tuned together; the light wash stays under 8% so body text keeps its contrast.
- Bring every menu and prompt onto one sheet: the device `⋯` menu, rename, delete confirmation, the clear-data confirmation, the post-pairing name prompt, launch behaviour, the App icon picker (with artwork) and the same-computer switch are drawn as bottom sheets instead of platform dialogs, and the remaining dialogs share one themed surface. Validation errors now appear under their field, and the rename rule is enforced in one place.
- Add page transitions: a deeper screen slides in from the right and a returning one from the left, skipped when the system reports animations off. The browser page keeps an instant swap so the WebView subtree never enters an offscreen layer.
- Unify the scale: radii (buttons 14, rows 16, cards and sheets 20, icon tiles 12), type (`27/20/17/15.5/15/14/13/12.5/11.5`) and spacing (`8/12/16`) are named tokens, and the screens that bypassed them now use them. Move the destructive reset onto its own settings card, where it keeps one confirmation, and remove dead code (the old settings menu, the old connection-choice page, the old card shell) and the colour tokens nothing referenced.
- Fix two defects found while auditing: the connection waiting layer was translucent after the wash replaced its opaque background, so content behind it showed through; and the primary button caption turned dark in the dark theme because it borrowed the accent-on token.
- Add contrast assertions for the pairs the screens actually paint: button captions on all three gradient stops, captions and body text on each wash stop, and inline error labels on the page background, in both themes.
- Keep a failed one-time key readable: the page it came from now shows the full guidance inline instead of a two-second toast that disappeared before the Tailscale or expiry explanation could be read, and a pairing form returns to the page that actually opened it, the Iroh page included: a key refused after scanning there shows its guidance on that page instead of silently falling back to Remote access.
- Fix three defects the review found: the post-pairing name sheet survived a background pause so the flow could no longer complete, the Iroh descriptor field is a multi-line box again instead of one masked line, and the settings summary names the icon with its own short caption instead of trimming another locale's sentence (Italian showed a stray bracket).
- Give light mode its separators back: grouped rows used a translucent white hairline that was invisible on the white card. Separators now use a theme-aware colour, start at the row title, and the icon tiles carry a hairline edge so they read in both palettes. The night wash was also brighter than the cards it sits behind, which inverted the layer order; it is softer now.
- Send a pairing key back to where it came from when the computer refuses it: a code that arrived by scanning or pasting a one-time link returns to its source page instead of leaving the user on a pairing form that can no longer succeed, while a key the user typed stays on the form with its error. The paired-device name prompt now saves the credential before dismissing its sheet, so a failed write cannot strand the flow with no sheet left to retry.
- Tie the drifting backdrop animations to their view's lifetime: the animators were infinite and never cancelled, so every page switch pinned the previous page and the Activity on the animation thread. They are now cancelled when the view detaches, when a page is replaced and when the Activity is destroyed.
- Keep one entry for clearing stored data: Settings carries a destructive row on its own card with a single confirmation, so the encrypted credential, cookies, cache and saved address can still be reset without reinstalling.

## Android 0.7.6 - 2026-11-14

- Give the App a new default icon — the whale-girl mascot holding a phone — and make the previous mascot artwork plus two more poses selectable in the existing App icon setting: classic, cheer and quiet, next to the six whale-mark colors. Switching still only flips a launcher alias, so the package identity, stored pairings and the background service are untouched; a launcher may take a moment to redraw the new entry.
- Name the same-tailnet case in the Tailscale pairing failure: when a `.ts.net` address stays unreachable, the message now explains that a phone on the same tailnet as the computer cannot pair through the Funnel entry — tailnet-internal traffic is closed there by design — and points at turning Tailscale off on the phone, switching to mobile data, or pairing over the LAN address instead. A phone outside the tailnet keeps the existing VPN, proxy and DNS guidance. Reported in [#340](https://github.com/saya-ch/dsh-mobile/issues/340).

## 0.8.9 - 2026-11-14

- Copy a file path by tapping it on touch devices: the preview header's path bar responds to a tap by copying the path the element shows — resolved through the titled ancestor, so taps landing on the nested directory/name spans still copy — and confirms with a bottom toast that stays visible at landscape-phone and tablet widths, where the older drawer toasts stay hidden. Delivered-file cards stay a pure open action, so opening a file never replaces the clipboard. The gate is the shared touch predicate, so desktop clicks never copy and the stock context menu is untouched; inside the changes-review pane the header keeps opening the file switcher. When the async clipboard API is missing (plain-HTTP tailnet origins) or rejects, a rendered off-screen textarea with `execCommand` provides the fallback, restoring focus, selection and scroll afterwards; a failed copy reports a localized failure toast instead of staying silent, and a language rebind never stacks listeners or toasts.
- Answer a peer outside every trusted source network with its own error instead of a generic `forbidden`: the external-request trust check now returns HTTP 403 `{"error":"source_network_untrusted"}` for an untrusted source address, while a foreign Host or Origin keeps the existing `forbidden`. A pairing client can then tell "this network is not trusted here" apart from "the one-time code expired" — two failures a phone on a routed campus or VPN network cannot currently distinguish, which sends users into regenerating a QR code that was never the problem. The App half that renders the distinct message shipped in Android 0.7.5. Thanks @fgql for the reproduction in [#422](https://github.com/saya-ch/dsh-mobile/issues/422).
- Keep stock fixed-position panels out of the drawer's clip: the mobile drawer no longer leaves a resting transform on its children, so a stock `position: fixed` surface — the Cordis plugin panel and other upstream overlays — stays anchored to the viewport instead of being clipped by the drawer (issue [#413](https://github.com/saya-ch/dsh-mobile/issues/413)).
- Add the portable Windows client source: a WPF/WebView2 shell that pairs through the same Mobile gateway, validates the pinned CA and supports the iroh sidecar path, documented in [apps/windows/README.md](apps/windows/README.md). It is merged into main but **not part of any release yet and not accepted on real Windows**, so it must not be presented as a shipped platform. Thanks @bvbhu for the implementation in [#403](https://github.com/saya-ch/dsh-mobile/pull/403).

## 0.8.8 - 2026-11-12

- Restore Web Push on DSH 0.2.2-rc.2, which removed the `roots`/`isOwnedBy` ownership walk the public push host required: when the registry no longer exposes it, ownership comes from the durable Session header instead — `origin: 'subagent'` plus its `parentSession` ancestry, bounded and stopping at a missing parent — while hosts that still expose the walk keep the previous path and the same root-targeting and child-suppression rules. The packed push lanes and the Web Push guides cover rc.2 again. Thanks @chintoleung for the report in [#407](https://github.com/saya-ch/dsh-mobile/issues/407) and the fix in [#408](https://github.com/saya-ch/dsh-mobile/pull/408).
- Carry a bounded title and body with task-completion events: the Session display title and the turn's first non-empty assistant line, each bounded by code point (80 and 200) and dropped as a pair when either half looks like a credential, so the App never receives one without the other. The page keeps its own notification unless the installed App reports `enabled`, `connected` and `canPost` at the same time, so an older App, a disconnected service or a blocked notification channel never swallows the alert; questions stay page-only. The App-side halves (announced text, one notification per Session and turn sharing a tag and id, service-owned delivery) shipped in Android 0.7.5. Thanks @owenzhao for the measurement and proposal in [#400](https://github.com/saya-ch/dsh-mobile/issues/400).
- Add an opt-in, off-by-default reading mode to the dedicated Mobile layout ([#194](https://github.com/saya-ch/dsh-mobile/issues/194)) — thanks [@rushpixy](https://github.com/rushpixy) for the report and [@lnuxe](https://github.com/lnuxe) for the implementation in [#384](https://github.com/saya-ch/dsh-mobile/pull/384): scrolling down a long conversation collapses the composer editor so the reading area is unobstructed, while the card keeps the upstream Send/Stop row. Tapping the card, focusing the composer, opening the software keyboard, or scrolling back up about 80px restores it, and it never collapses while a draft exists, a submission is in flight, or a reply is streaming. It samples the conversation scroller `[data-conversation-scroll]` rather than the document, and the Settings → General switch is shared between the settings and layout bundles through the persisted flag, so it applies without a reload.
- Stop arming a push wake timer while every concurrent send slot is busy: a completion callback re-kicks delivery as slots free, so a saturated queue no longer wakes the device for sends it cannot start. Thanks @chintoleung for [#402](https://github.com/saya-ch/dsh-mobile/pull/402).

## 0.8.7 - 2026-11-11

- Add an opt-in, off-by-default session prefetch for the dedicated Mobile layout. After a session switch settles, the page issues one bounded, read-only `session/projections` request for the session the user just left (the most likely switch-back target), so a follow-back hits DSH session-query's prepared-session cache warm instead of re-parsing the whole log. Guarded by a per-session cooldown and a bounded timeout; failures are silent and are not retried. It stays disabled until the new "Prefetch the session you just left" switch in Settings → General is turned on; the choice is persisted and applies without a reload. Thanks @eeeggplant for the measurement and proposal in [#291](https://github.com/saya-ch/dsh-mobile/issues/291), and @lnuxe for the implementation in [#383](https://github.com/saya-ch/dsh-mobile/pull/383).
- Close an active Gateway WebSocket with a normal close frame when its short Session expires instead of destroying the socket, so a mobile page can renew quietly instead of surfacing an abnormal close and "connection lost". Authentication-failure diagnostics now report `/plugins/*` and `/assets/*` as their own categories instead of folding them into the catch-all bucket, without logging module or bundle identifiers. Thanks @LUgABeEEE for the measurement and fix in [#350](https://github.com/saya-ch/dsh-mobile/pull/350).
- With Android 0.7.4 or later installed, the Settings → General background-reminder row reports whether the App's service is actually connected instead of leaving the row to a fixed label: it shows "Connected", "Not connected" or the bounded failure stage the service last recorded, so a reminder that never arrives can be separated from a pairing, renewal, stream or notification failure. An App older than 0.7.4 keeps the plain switch when it supports the background-reminder toggle at all; earlier Apps do not show this row. Thanks @owenzhao for the diagnosis in [#390](https://github.com/saya-ch/dsh-mobile/issues/390).
- With Android 0.7.4 or later installed, a tapped task notification opens the notified Session inside the live page instead of reloading the document. The dedicated Mobile page publishes `window.__dshMobileOpenSession`; it resolves only the built-in `dsh-session` route, asks DSH's workspace to open that Session and reports whether it did, so a warm tap keeps drafts and scroll position and the App falls back to its previous route navigation when the page is still booting, the Session is unknown or the stock layout is active. Thanks @owenzhao for [#394](https://github.com/saya-ch/dsh-mobile/issues/394).
- Document the Back-key, full-screen overlay and safe-area contract for third-party Mobile page plugins: an overlay mounted on `document.body` must claim the cancelable `dsh-mobile:native-back` event itself, because the Mobile layout only claims the details, sidebar and main panels, and a fixed full-screen surface must reserve the top safe area. The guide also records when an unclaimed event falls through to the App's own Back handling. Thanks @pakeh2866 for the report in [#389](https://github.com/saya-ch/dsh-mobile/issues/389) that prompted the contract; the third-party host's own change is not part of this repository.
- Declare a plugin icon so DSH shows the DSH Mobile picture in its plugin metadata instead of the default plugin glyph. The shipped `assets/brand/plugin-icon.png` is package-relative, within DSH's 256 KiB icon limit, and read without evaluating plugin code.
- The page-side halves of the background-reminder status and in-place notification navigation ship in this plugin release; their native halves are prepared as Android 0.7.4 below and released separately. Android 0.7.3 remains the published App until then.

## Android 0.7.5 - 2026-11-14

- Show the plugin's own text in a background completion reminder: when the announced event carries the bounded title and body introduced in plugin 0.8.8, the lock-screen record uses the Session display name and the turn's first line, and falls back to the localized fixed strings when the event carries neither, so an older plugin behaves exactly as before. Each field is trimmed to a single line, stripped of control characters and bounded before use, and the text is never written to the log. Thanks @owenzhao for the measurement, the required landing points and the proposal in [#400](https://github.com/saya-ch/dsh-mobile/issues/400).
- Make the App the only delivery decision-maker for that record and stop reporting a delivery it could not perform: the service posts once per Session and turn — the same tag and the fixed notification id replace rather than add — and records the bounded stage `notify:blocked` instead of claiming success when notifications are disabled or the task channel is blocked. `notification.background.get` now also reports `canPost` (the OS-level permission and channel answer, not just stream health), which the page needs before it yields delivery to the App.
- Report a notification the page owns when the plugin yields: with plugin 0.8.8 the page stays silent only while `enabled`, `connected` and `canPost` are all true, so a revoked permission, a blocked channel, a reconnecting service or an older plugin keeps the page's own reminder instead of leaving the turn silent.
- Tell an untrusted source network apart from an expired pairing code: when the gateway answers HTTP 403 `{"error":"source_network_untrusted"}` — plugin 0.8.9 or later — the pairing dialog explains that the phone's network is outside the computer's trusted ranges and points at "Additional source networks", instead of claiming the one-time code expired. A plugin that still answers a bare `forbidden` keeps the previous message, so mixed versions behave exactly as before. Thanks @fgql for the reproduction in [#422](https://github.com/saya-ch/dsh-mobile/issues/422).
- Add a native Check for updates entry to the device-list settings: it reads the published App descriptor straight from GitHub — not through the paired gateway, so it still works while the computer is offline — compares the build number, reports that the App is current, or offers the matching Android release page after an explicit confirmation. Nothing is downloaded or installed automatically, a failed request only shows a retryable message, and an older plugin does not affect the check.

## Android 0.7.4 - 2026-11-11

- Cache the revision-addressed mobile page payload on the device, independently of the WebView's own HTTP cache. For a revalidated boot batch the App sends `If-None-Match` and serves the stored body after a 304; a revision-named plugin combo bundle is addressed by its ordered module list and revision and needs no round-trip. A body is stored only after its size and SHA-256 match the fetched bytes, a cache miss or any integrity, epoch or ownership failure falls back to the ordinary request, documents, API responses, credentials and non-revisioned assets never qualify, and clearing site data or removing the paired device clears the store. Thanks @LUgABeEEE for the implementation and the LAN measurements in [#350](https://github.com/saya-ch/dsh-mobile/pull/350).
- Report the background reminder's real phase in its persistent notification — connecting, connected or not connected — and publish `connected`, `lastEventAt` and a bounded `lastError` stage through `notification.background.get`, so the page and a `DshMobileBg` logcat line can separate a credential-renewal, stream-open or notification-delivery failure without recording tokens or addresses.
- Give background-service completion notifications a `dsh-task-bg-` tag so their origin is identifiable while page notifications keep `dsh-task-done-`, rebind the service to the newly active paired computer instead of retrying the previous Origin, and withdraw the opt-in when the active record cannot serve it, including an iroh pairing.
- Open a warm notification tap in the live page instead of reloading it: the App invokes the page's in-place Session hook first and only falls back to route navigation when the page is not ready or cannot handle the route.
- Released independently of the plugin: plugin 0.8.7 carries the page-side halves and shipped while Android 0.7.3 was the current App, and this App release is published as `android-v0.7.4` with the established signer. The plugin release notes keep the App that was published when they shipped; the download links in this repository point at the verified 0.7.4 APKs.

## 0.8.6 - 2026-11-10

- Forward paired plugin `x-dsh-*` request headers through the mobile Gateway while continuing to strip internal `x-dsh-mobile-*` markers and the DSH account credential header. This restores third-party plugin write routes that validate their own request marker. Thanks @mekswhy for the reproduction in [#375](https://github.com/saya-ch/dsh-mobile/issues/375) and @lnuxe for [#376](https://github.com/saya-ch/dsh-mobile/pull/376).
- Send a bounded same-origin session route with Android task notifications and keep the full opaque Session ID instead of truncating it, so a tap can open the matching conversation. The page and Gateway half ships here; the native half is prepared as Android App 0.7.3 below and released separately. Thanks @owenzhao for the reproduction in [#371](https://github.com/saya-ch/dsh-mobile/issues/371), and @lnuxe for the implementation in [#374](https://github.com/saya-ch/dsh-mobile/pull/374).
- Add a background-only task event stream to the paired Gateway, so a native client can receive completion events after Android suspends the page instead of relying on the page stream. Credential renewal, pinned TLS, the persistent notification and the deliberate iroh rejection belong to the App half prepared below; the plugin alone does not deliver a background reminder.
- Keep the browser push subscription after an explicit web-push Disable so iOS can reuse it safely instead of creating an unusable replacement after a quick unsubscribe/subscribe cycle. Thanks @owenzhao for [#373](https://github.com/saya-ch/dsh-mobile/issues/373).
- Expose the trusted Host-plugin `mobilePush.notify` service for bounded, category-checked custom web-push title/body text and session targets while retaining opaque click references. Thanks @owenzhao for [#372](https://github.com/saya-ch/dsh-mobile/issues/372).
- Verify updated Windows firewall rules with a name query followed by property filtering, and retain the elevated child's failure text plus its numeric exit code in the plugin log. This removes the PowerShell parameter-set conflict that made managed LAN setup fail after creating only the TCP rule. Thanks @zustttt for the diagnosis in [#379](https://github.com/saya-ch/dsh-mobile/issues/379).
- Recover the longer iroh private-directory cause chain by following a generic `tls-prepare` failure with a bounded local-only host probe. This keeps the existing sidecar compatible while classifying the reported Windows ACL failure explicitly. Thanks @fgql for the follow-up reproduction in [#365](https://github.com/saya-ch/dsh-mobile/issues/365).
- Recognize the wrapper failure on any stderr line instead of requiring the whole buffer to equal it, so a preceding warning or an extra diagnostic no longer hides that cause chain. A failed managed-LAN firewall operation now keeps its own error when the scratch directory cannot be removed, and its detail omits the encoded command and local paths; the firewall diagnostics check the same rule profile as the managed setup before reporting a rule as ready.
- Plugin-only update. At the time of this plugin release, Android 0.7.2 was the published App; the Android 0.7.3 changes below were prepared here and have since shipped as android-v0.7.3.

## 0.8.5 - 2026-11-08

- Update an existing Windows managed-LAN firewall rule in place and verify its resulting scope instead of deleting the previous rules first. Administrator cancellation or a policy rejection now retains the prior rule and records a bounded error in the plugin log. Thanks @lyc0110 for the reproduction in [#364](https://github.com/saya-ch/dsh-mobile/issues/364).
- Preserve the bounded stderr explanation from the iroh identity probe. An insecure Windows profile ancestry is now surfaced as a specific error, logged by the plugin, and shown with actionable guidance instead of a generic endpoint failure. Private-directory checks remain strict. Thanks @fgql for the diagnosis in [#365](https://github.com/saya-ch/dsh-mobile/issues/365).
- On macOS, warn when Full Disk Access is missing after a remote channel becomes ready, with a direct System Settings action and a dismiss control. The notice is advisory and never blocks pairing or remote access. Thanks @LunarFeller for the implementation and macOS testing in [#354](https://github.com/saya-ch/dsh-mobile/issues/354) and [#355](https://github.com/saya-ch/dsh-mobile/pull/355).
- Treat a missing or zero-byte per-module size probe as unmeasured. Such modules keep their original `/plugins` rows instead of being packed into one oversized mobile boot batch when an intercepting proxy returns empty 200 responses. Thanks @chenForbear for the measurements in [#363](https://github.com/saya-ch/dsh-mobile/issues/363).
- Add a narrow stale-while-revalidate cache for the two parameterless catalog RPCs (`llm/listProviders` and `session/modelCatalog`). Eligible warm requests share one bounded upstream fill, each caller keeps its own RPC ID, and catalog-affecting mutations invalidate the generation; `catalogCache: false` restores the ordinary proxy path. The cache does not patch upstream client internals or restore labels before the catalog is ready. Thanks @chintoleung for [#367](https://github.com/saya-ch/dsh-mobile/pull/367).
- Resolve an in-app plugin update against the profile that loaded the running module when a Desktop host omits the current-profile service. The install-path fallback remains limited to profiles below `$DSH_HOME/profiles`, so a launcher that omits `--profile` can no longer silently update `web` instead of `desktop`. Thanks @Kizaemon for the detailed reproduction in [#368](https://github.com/saya-ch/dsh-mobile/issues/368).
- Accept RFC 6598 `100.64.0.0/10` addresses as managed-LAN candidates, including networks whose router or ISP exposes CGNAT-style addressing for the local Ethernet or Wi-Fi segment. The admin Host-header check continues to reject CGNAT to preserve its DNS-rebinding defence. Thanks @Kizaemon for the diagnosis in [#369](https://github.com/saya-ch/dsh-mobile/issues/369).
- Plugin-only update. Android 0.7.2 remains the published App; no native App change is included.

## Android 0.7.3 - 2026-11-10

- Make task notification navigation preserve the full bounded opaque Session ID and open the exact conversation after a cold or warm tap. Each notification identifies its tap target by its tag, so two notifications cannot overwrite one another's target even when their request codes collide. Only the built-in `dsh-session` route is accepted. Thanks @owenzhao for the report in [#371](https://github.com/saya-ch/dsh-mobile/issues/371) and @lnuxe for the original implementation in [#374](https://github.com/saya-ch/dsh-mobile/pull/374).
- Add an explicit, opt-in `dataSync` foreground service for completion alerts after Android suspends the WebView. It renews the paired credential, pins the configured CA, keeps a persistent notification, stops on device removal or revocation, and deliberately rejects iroh pairings until the native transport exposes the same authenticated identity. Notification permission remains a separate Android setting. Thanks @owenzhao for the background-delivery analysis in [#377](https://github.com/saya-ch/dsh-mobile/issues/377).
- A background-service start that the platform rejects no longer leaves the setting reported as enabled, and the service withdraws the opt-in when Android ends its foreground time budget instead of being killed as unresponsive.

## 0.8.4 - 2026-11-07

- Resolve query-only and relative upstream redirects against the URL that actually requested them. This fixes mobile `/api/file` image previews receiving the app document after a redirect, while external redirect targets remain unchanged. Thanks @owenzhao for the report in [#361](https://github.com/saya-ch/dsh-mobile/issues/361). Thanks @aaalzk for independently confirming it.
- Keep the conversation clear of the folded icon rail when the drawer is closed, without changing open-drawer, docked or stock DSH layouts. Thanks @LUgABeEEE for [#362](https://github.com/saya-ch/dsh-mobile/pull/362).
- Add browser access guidance for HarmonyOS and for using an existing virtual LAN such as StarVPN. Neither new environment is claimed as device- or end-to-end-tested.
- Plugin-only update. Android 0.7.2 remains the published App; this release contains no native App change or device-cache activation.

## 0.8.3 - 2026-11-05

- Move the current DSH 0.2.2 compatibility test lane to 0.2.2-rc.1. Preserve the dedicated Mobile layout by default, and route App Back on a foreground upstream drawer to DSH's own dismissal handler.
- Keep a landscape phone's drawer and panel return action even above the wide-window threshold; a tablet's keyboard does not change its layout band. Update sidebar scroll ownership after the new layout commits. Thanks @LUgABeEEE for [#346](https://github.com/saya-ch/dsh-mobile/pull/346).
- Align the Plugins panel heading with its content and restore compact built-in plugin cards while keeping their full-card tap area. Stack Web Push categories and actions in General settings without changing delivery or consent. Thanks @chintoleung for [#351](https://github.com/saya-ch/dsh-mobile/pull/351) and [#353](https://github.com/saya-ch/dsh-mobile/pull/353).
- Support the optional frpc username for shared servers. Clear a saved username without reentering the token when the frps address and control port are unchanged. Thanks @xaxka for [#344](https://github.com/saya-ch/dsh-mobile/pull/344).
- Update the optional managed cloudflared component from 2026.9.1 to 2026.10.7. Install the new component explicitly from the desktop panel; it is not fetched automatically. Existing tunnel settings are not deleted.
- Describe Funnel listener startup separately from verified public access. The bundled Funnel remains public-ingress-only; this change neither enables tailnet ingress nor fixes an unverified public-route failure.
- Add optional folder-permission guidance to the remote panel on macOS. It does not probe or request Full Disk Access, change system settings, or block pairing. Thanks @LunarFeller for [#354](https://github.com/saya-ch/dsh-mobile/issues/354).
- Render iroh pairing QR codes with a four-module quiet zone and keep the copy action available when a valid pairing descriptor has no QR image. Do not reuse the previous image after opening a new pairing window. This does not establish the cause of the transport failures in [#338](https://github.com/saya-ch/dsh-mobile/issues/338).
- Update the browser-bundled SHA-256 dependency, noble-hashes, to 2.4.0 and adapt its imports and UTF-8 input without changing native notification tags. [#334](https://github.com/saya-ch/dsh-mobile/pull/334)
- Plugin-only update. Android 0.7.2 remains the published App; this update does not introduce a native WebView cache.

## Android 0.7.2 - 2026-11-04

- Android: accept a pinned gateway's WebSocket certificate callback when the secure authority and verified leaf match the paired HTTPS origin. Host, port, CA, certificate validity, signature and SAN checks remain required. Cleartext, foreign authorities and URL credentials remain rejected. Thanks @LUgABeEEE for [#343](https://github.com/saya-ch/dsh-mobile/pull/343).

## 0.8.2 - 2026-11-04

- Move the current preview compatibility lane to DSH0.2.2-alpha.3, retaining the same packed settings, module recovery, picker, attachment, sidebar and compressed Workspace checks. Fresh alpha.2 installs have an independently reproduced upstream settings-write failure; upgrade to alpha.3. No DSH source patch, dependency override or ignored test failure is used.
- Let newer stock DSH own its responsive modal sidebar instead of adapting its hidden desktop column. Keep upstream focus, inert state and Escape dismissal; the dedicated Mobile layout and older stock fallback remain separate.

- Restore Android Back dismissal of current DSH settings dialogs whose empty backdrop omits `aria-hidden`. Retain older backdrop support and refuse interactive, labelled or editable sibling content rather than clicking arbitrary dialog actions. No Android App update is required.
- Correct the FRP attach-mode step heading and hide the SSH deployment fields. Switching modes preserves unsaved SSH values without saving or deploying. Thanks @LunarFeller for [#341](https://github.com/saya-ch/dsh-mobile/issues/341) and [#342](https://github.com/saya-ch/dsh-mobile/pull/342).
- Separate provider-reported readiness, system DNS and computer-egress observations. Distinguish tailnet, Fake-IP, private, mixed and unavailable DNS context; a failed Funnel-only private path no longer declares public ingress down. Preserve real TLS/HTTP failures and mark phone, authenticated pages, resources and WebSockets unverified. Cards and copied reports share localized scope and guidance. Thanks @z2140014118-stack for [#340](https://github.com/saya-ch/dsh-mobile/issues/340). This diagnostic change does not enable private tailnet ingress or silently use public DoH.
- Supply the authenticated request Peer to newer DSH index-injection collectors. This fixes the diagnostic API's reproduced 500 on DSH0.2.2-alpha.2 without creating a replacement Peer or bypassing authentication. An optional script-inspection failure is reported as unverified while other checks remain available.

- Separate inbound transport resets from HTTP parser rejections. Transport diagnostics carry no HTTP status; malformed methods and other fixed parser codes remain distinguishable without logging raw packets, URLs or credentials. Thanks @smlfx for the diagnostic report in [#338](https://github.com/saya-ch/dsh-mobile/issues/338); the reported iroh customization/scanning failure remains under investigation.
- Identify customization manifest request/body failures separately from extension resource failures while retaining explicit retry, cancellation and existing working customization.
- Refuse module selections computed against an older catalog, retain the draft for explicit rereading, and explain the measured gzip subtotal and unknown sizes before applying the minimal preset. Keep required Mobile modules and their dependencies; default loading is unchanged. Thanks @LUgABeEEE for [#328](https://github.com/saya-ch/dsh-mobile/pull/328).
- Protect the installed General settings provider during minimal loading, keeping its sidebar launcher available after reopening. Old exclusions of that now-required provider use the existing explicit device recovery without opening settings first. Loading all modules affects only the current device; restoring defaults instead inherits computer/profile exclusions. This addresses a reproduced settings-inaccessibility case related to [#324](https://github.com/saya-ch/dsh-mobile/issues/324) and the follow-up in [#337](https://github.com/saya-ch/dsh-mobile/issues/337), not every reported layout symptom.
- Update artifact-download actions, development maintenance dependencies and eventsource-parser; clarify skin module-selection limits and iroh failure diagnostics. Android0.7.2/build87 is released independently with its notes above; native startup caching is not restored.

## 0.8.1 - 2026-11-01

- Recognize the four-seat settings grid introduced in DSH 0.2.2-alpha.2. Preserve upstream navigation and grid placement while retaining Mobile's accessible close-button target; older two-column settings keep their existing mobile layout.
- Extend upstream compatibility checks to DSH 0.2.1-rc.5 and 0.2.2-alpha.2, including settings, directory selection, attachments, sidebar, compressed Workspace traffic and public push lifecycle checks. No Android App update is needed for this web-page adjustment.
- Give main-slot panels a coarse-pointer control-size floor, with a complete root opt-out and exclusions for switches, ranges and nested opted-out widgets. This changes control boxes, not invisible hit regions; fine-pointer geometry and scrolling are unchanged. Stop WebView font boosting from breaking plugin line boxes. Thanks @LUgABeEEE for [#319](https://github.com/saya-ch/dsh-mobile/pull/319).
- Add a bilingual **plugin mobile baseline** (L1/L2/L3 levels, number provenance, copy-paste stylesheet) as informative project guidance, not an official DSH standard. Thanks @LUgABeEEE for [#316](https://github.com/saya-ch/dsh-mobile/pull/316).
- Defer [#314](https://github.com/saya-ch/dsh-mobile/pull/314)'s native boot-batch cache pending request cancellation, durable-body consistency, clear-versus-download isolation and device benefit measurements. The candidate retains the published App's WebView-managed network/cache path and does not require an Android update.
- Local network: add **Change network** in the desktop LAN panel. Keep the existing CA paths, paired devices, enabled preference and additional trusted networks; update the interface and leaf certificate without rerunning first-time setup or firewall installation. Serialize changes with local control writes and shutdown, refresh addresses/QR data after success, and distinguish failed recovery from a restored configuration. [#317](https://github.com/saya-ch/dsh-mobile/issues/317)

## 0.8.0 - 2026-10-30

- **iPhone / iPad Web Push:** add opt-in notifications for capable Safari Home Screen web apps on trusted HTTPS, targeting iOS/iPadOS 18.4+. Choose Questions, Plans, Approvals, Responses, Goals and Failures in **DSH Settings → General → Web push notifications**, and send a test without submitting a model request. No native iOS app, service worker or notification SaaS account is required. Thanks @chintoleung for [#297](https://github.com/saya-ch/dsh-mobile/pull/297).
- Add a complete Safari pairing → Add to Home Screen → notification setup guide in Chinese and English. Explain separate Home Screen login state and generating a fresh pairing code without clearing existing data. Thanks @chintoleung for [#302](https://github.com/saya-ch/dsh-mobile/pull/302).
- Keep notification consent scoped to the paired device and exact Origin, with generic lock-screen text, encrypted Apple-only delivery, bounded retries, revocation checks and restart recovery. Notification taps never answer or approve a request. Delivery is best effort; this release accepts the contributor's iPhone testing, not independent maintainer Apple-device verification. See the [Web Push guide](docs/WEB_PUSH.en.md).
- Refuse to report browser logout as completed when optional push services are unavailable but this device still has enabled persistent notification consent; retain authentication for an explicit retry instead of silently leaving notifications enabled.
- Apply private-file permissions before writing push keys or subscriptions to a replacement file; permission failure removes the empty candidate and leaves the previous state intact.
- Remember the mobile sidebar's session-list position within the current page, with separate search positions. Sessions behind DSH's **More** control are not automatically expanded; reloading clears this position memory. Thanks @abworks-dev for [#307](https://github.com/saya-ch/dsh-mobile/pull/307).
- Style Mobile's injected Gallery and Take photo actions consistently at every viewport, including when DSH supplies no native button class. Thanks @LUgABeEEE for [#312](https://github.com/saya-ch/dsh-mobile/pull/312).
- Keep in-shell dialogs above the wide navigation rail through scoped layout changes, without maintaining a third-party plugin's private class names. Thanks @LUgABeEEE for [#309](https://github.com/saya-ch/dsh-mobile/pull/309).
- Enable compression on the live `/api/remote.mux` path by default; an explicit `websocketCompression.paths: []` opts out. Savings depend on the data and network. Thanks @LUgABeEEE for [#292](https://github.com/saya-ch/dsh-mobile/pull/292).
- Compress owned static assets with explicit encoding negotiation and `Vary`, keeping 304 responses bodyless. Request the compatibility bundle by its current content digest to avoid a stale shim after updates. API responses and authenticated HTML are not added to a new offline cache. Thanks @LUgABeEEE for [#310](https://github.com/saya-ch/dsh-mobile/pull/310) and [#311](https://github.com/saya-ch/dsh-mobile/pull/311).
- Upgrade React development tooling to 19 while retaining the host-provided React runtime, with no second copy bundled. Thanks Dependabot for [#140](https://github.com/saya-ch/dsh-mobile/pull/140).
- Restore the explicit contributor credit for @qzyqmzn's [#284](https://github.com/saya-ch/dsh-mobile/pull/284), which introduced the integrated iroh transport in 0.7.0.

## Android 0.7.1 - 2026-10-30

- Update the build toolchain to AGP 9.4.1 / Gradle 9.8.2 and WebKit integration to 1.18.0, retaining `core-ktx` 1.15.0 for compileSdk 36. Thanks Dependabot for [#304](https://github.com/saya-ch/dsh-mobile/pull/304).
- Keep the compatibility and full iroh APK variants, the established application ID and signer, and existing pairing data. This is App build 86; plugin 0.8.0's iOS Web Push does not require an Android update.

## 0.7.1 - 2026-10-29

- Reorganize **Mobile access** into a compact channel list and configuration pane, stacked on narrow screens. Device management has its own LAN/remote tabs beside Diagnostics; keyboard focus and Escape follow the open panel.
- Keep the three main actions in one row, including iroh link copying. Copy remains visible but disabled without valid pairing data; component-dependent actions stay hidden before installation.
- Improve cloudflared quick/named tunnel switching, expandable settings and tunnel notes. **Save and connect** saves and enables the selected provider in one queued operation; connection readiness remains visible separately. Protect pending edits from duplicate actions and stale reads, and keep incomplete named settings editable.
- Show the server-issued expiry for LAN and HTTPS remote pairing codes, remove expired QR codes, and reuse the displayed code when copying its link. Generating another code still invalidates the previous one. Thanks @jackfocus15-spec for [#285](https://github.com/saya-ch/dsh-mobile/issues/285).
- Keep the collapsed navigation rail clear of the conversation between the phone and wide-layout breakpoints, without taking 56 px away from phone content. A collapsed phone drawer no longer leaves a transparent strip intercepting conversation input. Thanks @wintekk for [#306](https://github.com/saya-ch/dsh-mobile/issues/306).
- Allow removal of the plugin-downloaded iroh component after remote access is turned off. The authenticated Host route also refuses removal while enabled; identities, pairings and external companion installations are retained.
- Display published APK sizes when available. This optional lookup runs independently of release status and package installation and is cancelled when the plugin stops.
- Add practical Android VPN/proxy troubleshooting for iroh, including per-app bypass and the limits of domain-only rules. Thanks @ZinChl for [#308](https://github.com/saya-ch/dsh-mobile/issues/308).

## 0.7.0 - 2026-10-28

- Distribute the iroh sidecar from this plugin. **Install official component** downloads the pinned `dsh-mobile-iroh 0.1.0-alpha.1` release per platform, verifies byte length and SHA-256, and promotes it into the plugin private directory with backup and rollback; a verified companion copy is reused without downloading during the transition, and switching the channel on alone never downloads. The panel names the download size, reports verification progress, and identifies the exact missing/invalid/offline failure instead of a generic not-ready message.
- Add the experimental iroh remote provider with its own endpoint-pinned gateway TLS identity (stable CA, 90-day DNS leaf with 30-day renewal headroom, no silent regeneration) and a five-minute one-time pairing window that binds the sidecar code to a one-time gateway token, redeemable through the ordinary pair endpoint over the iroh transport. Drain buffered sidecar startup events before minting, so a stale code is never offered.
- Vendor the iroh transport host Rust source (`native/iroh-host`, shared core `native/iroh-core`, MIT with preserved dsh-tether attribution) with per-platform build lanes for the host and both Android ABIs.
- Integrate Android's experimental iroh connection through a JNI-backed HTTPS CONNECT transport, pairing parsing, connection/status controllers and optional pairing-record fields. App 0.7.0's full APK includes arm64-v8a and x86_64; the compatibility APK retains existing HTTPS channels without native libraries. Thanks @qzyqmzn for [#284](https://github.com/saya-ch/dsh-mobile/pull/284), based on the independent dsh-mobile-iroh experiment.

- Retain iroh probe and sidecar ownership until cleanup succeeds; concurrent shutdown waits for admitted startup, and failed termination remains visible and retryable.
- Keep the shell chrome opaque under translucent skins. The navigation drawer, the right detail panel and the panel return bar composite their theme token over the CSS `Canvas` system colour, so a skin that makes those tokens translucent — or leaves them unresolvable — no longer lets conversation text show through the sidebar labels. Thanks @LUgABeEEE for [#286](https://github.com/saya-ch/dsh-mobile/pull/286).
- Isolate the dedicated mobile shell's stacking context so positioned, positive-z-index menus attached to `document.body` can appear above its drawer. Preserve the existing stock-adapter layer values; see the [overlay guidance](docs/MOBILE_PLUGIN_ADAPTATION.en.md#overlay-layering-and-portals) for limits and modal behavior. Thanks @LUgABeEEE for [#295](https://github.com/saya-ch/dsh-mobile/pull/295) and @eeeggplant for [#288](https://github.com/saya-ch/dsh-mobile/issues/288).
- Document using an existing cloudflared tunnel instead of a plugin-managed component. The own-reverse-proxy provider already accepts a public HTTPS origin in front of the plugin's authenticated backend, so a user who already runs a named tunnel can point it at that backend and keep owning DNS, the certificate and the tunnel Token; the plugin neither installs a second copy nor stores the Token. The [self-hosted origin guide](docs/SELF_HOSTED_ORIGIN.en.md#when-you-already-run-cloudflared-yourself) now covers the ingress snippet, the reload step and the two caveats (port 3444 overlap with the managed component, and never targeting 3080/3443). Thanks @yuyang0 for [#300](https://github.com/saya-ch/dsh-mobile/issues/300).
- Show a localized, dismissible notice when mobile customization cannot authenticate or load. A Gateway authentication rejection can request the existing native renewal owner even if transport appears connected; transient failure retains explicit **Retry loading**, and confirmed renewal refreshes read-only custom assets without reloading the page. Stop further renewal after an explicit credential rejection. Browser-only pages retain actionable guidance instead of silently hiding the failure. Thanks @eeeggplant for [#298](https://github.com/saya-ch/dsh-mobile/issues/298).
- Restore the conversation when leaving DSH's native detail-panel fullscreen view. Preserve the active panel and normal toggle behavior instead of leaving the mobile conversation hidden. Thanks @LUgABeEEE for [#299](https://github.com/saya-ch/dsh-mobile/pull/299).
- Update the Android build toolchain and development-only YAML tooling. Thanks @LUgABeEEE for [#296](https://github.com/saya-ch/dsh-mobile/pull/296), [#293](https://github.com/saya-ch/dsh-mobile/pull/293) and [#294](https://github.com/saya-ch/dsh-mobile/pull/294).

## Android 0.7.0 - 2026-10-28

- Add optional experimental iroh pairing and transport in the full 64-bit APK. Existing HTTPS pairings, device management and WebView behavior remain available in both builds; standalone dsh-mobile-iroh App records do not migrate automatically.
- Publish a full `-iroh.apk` and a smaller compatibility `.apk`, with the same application ID, versionCode 85 and established signer. The legacy update/download filename continues to serve the compatibility build, including for 32-bit devices; install the full build explicitly to use iroh. Installing an official build over another retains local data, but the compatibility build cannot connect iroh records.
- Bundle native third-party notices and verify native ABI packaging, 16 KB alignment, compatibility-library exclusion and both signatures in the release workflow.

## 0.6.18 - 2026-10-26

- Preserve DSH's adaptive directory-picker composition. The dedicated Mobile page reuses an available upstream browse picker, including its **New folder** action; a host using the system chooser keeps that chooser on Desktop and gets a separate web directory flow on the remote page. Thanks @OranImp for [#271](https://github.com/saya-ch/dsh-mobile/issues/271).
- Add **New folder** to the Mobile-owned directory flow. Create one child under a confirmed existing directory, report duplicate names and permission errors, and enter the new directory on success. Reject drive-relative and invalid names, fence cancelled results, prevent duplicate submissions and retain cancellation while admitted work settles. Escape and Back first close the creation step; writes are never automatically replayed.
- Give the folder list more room: use one compact path/navigation row, icon controls, a taller picker and smaller header/footer spacing, while retaining touch-sized targets and localized accessible labels.
- Offer the device-scoped module recovery page for stale profile defaults as well as saved computer/device selections. Recovery changes only the current device's selection, not computer defaults, other devices or installed plugins. Thanks @LUgABeEEE for [#276](https://github.com/saya-ch/dsh-mobile/issues/276).
- Add optional `adminAllowedCidrs` for controlled NAS administration. The default remains loopback-only; extra direct peers also require active DSH authentication, with existing Host/Origin and cross-site restrictions. Forwarded IP headers do not grant access. See [trusted networks](docs/TRUSTED_NETWORKS.en.md#accessing-the-nas-administration-page). Thanks @LzBsA for [#272](https://github.com/saya-ch/dsh-mobile/issues/272).
- Refresh only the legacy `upstreamOrigin` snapshot in managed setup when DSH's active WebServer port changes. Runtime forwarding already follows that port; this prevents misleading stale configuration, rather than establishing the cause of every connection timeout. Thanks @LUgABeEEE for [#274](https://github.com/saya-ch/dsh-mobile/pull/274).
- Add a bilingual [mobile adaptation guide for plugin authors](docs/MOBILE_PLUGIN_ADAPTATION.en.md), covering container layout, touch targets, keyboard/focus, safe areas and measured browser acceptance. Thanks @LUgABeEEE for [#280](https://github.com/saya-ch/dsh-mobile/pull/280).

## Android 0.6.8 - 2026-10-26

- Let the existing overall connection deadline govern the first page download, instead of interrupting it with the shorter page timer and automatically restarting the download after renewal. A real first-load failure retains explicit manual retry; already running pages retain their recovery behavior. Existing TLS verification, cancellation and renderer-crash handling remain. Thanks @LUgABeEEE for [#275](https://github.com/saya-ch/dsh-mobile/issues/275).
- App 0.6.8/build 84 is released independently of plugin 0.6.18, retaining the established package identity and signer. Existing pairings remain in place when upgrading the officially signed App.

## 0.6.17 - 2026-10-25

- Keep DSH's own directory-picker composition instead of registering a second Host service and Client surface. Official Desktop retains its native chooser, **Add workspace** action and `Ctrl+O` shortcut independently of Mobile's in-page picker. Thanks @ChaoPhone for [#257](https://github.com/saya-ch/dsh-mobile/issues/257) and @bvbhu for [#258](https://github.com/saya-ch/dsh-mobile/issues/258).
- Keep a familiar in-page folder browser on the dedicated, paired Mobile page, with editable paths, parent navigation, retry and cancellation while browsing or loading. Late responses cannot replace a newer selection, and Back closes the picker before the page underneath. Once a directory is submitted, DSH owns workspace creation; it is not reported as cancelled. The mobile flow does not open an OS dialog on the remote computer or change the desktop's picker.
- Add an authenticated, read-only workspace-directory listing route for the Mobile picker. It lists folders without creating them and rejects unauthorized requests; the existing photo picker and its routes are unchanged.
- Improve slow-link loading with compression for complete text responses and the assembled start page, smaller merged script batches, and revalidation of owned static resources. Keep Session-bound HTML non-storable and preserve streaming and write behavior. Large valid module graphs fall back to individual resources rather than failing only because the optimization reached its batch count. Thanks @LUgABeEEE for [#259](https://github.com/saya-ch/dsh-mobile/pull/259), [#260](https://github.com/saya-ch/dsh-mobile/pull/260) and [#262](https://github.com/saya-ch/dsh-mobile/pull/262).
- Add explicit module transfer-size measurement, partial-size feedback and a required-modules preset without applying choices until saved. Measurement must not delay ordinary catalog reads or saving. Thanks @LUgABeEEE for [#261](https://github.com/saya-ch/dsh-mobile/pull/261).
- Keep fresh API reads and the existing backpressured proxy. The generic short API-cache proposal in [#263](https://github.com/saya-ch/dsh-mobile/pull/263) is not enabled in this release; the author's original contribution remains in the integration history. Thanks @LUgABeEEE for [#263](https://github.com/saya-ch/dsh-mobile/pull/263).

## 0.6.16 - 2026-10-22

- Support App 0.6.7's optional same-computer LAN/remote switching with authenticated installation grouping and limited same-Session plain-text draft transfer through public DSH APIs. Independently paired endpoints keep separate credentials and CA pins; conflicts and unsupported editor state are not silently migrated. Stop disposed draft observers from subscribing again. Thanks @abworks-dev for [#252](https://github.com/saya-ch/dsh-mobile/pull/252).
- Let browser pairing and reconnect pages remember the last supported language displayed by DSH on that gateway hostname. With no usable preference, retain browser-language negotiation. Native Android screens still follow the system language. Thanks @chintoleung for [#253](https://github.com/saya-ch/dsh-mobile/pull/253).
- Add **Gallery** beside **Take photo** and DSH's existing **File** action in the dedicated mobile attachment menu. Gallery opens the standard image-only picker, preserves cancellation and ignores results belonging to an old composer or document. Android App 0.6.4+ already supports this picker path; this plugin shortcut does not itself require a new APK. Thanks @abworks-dev for [#249](https://github.com/saya-ch/dsh-mobile/pull/249).
- Nudge DSH's public connection service when a disconnected page returns to the foreground. App 0.6.7 can also renew authentication once per continuous outage through its advertised native capability, without automatically replaying requests or refreshing the page. Older Apps retain browser-side reconnection. Thanks @ayiejosh for [#241](https://github.com/saya-ch/dsh-mobile/pull/241); original contributor commits are retained alongside maintainer corrections, without upstream bundle rewriting or broader immutable caching.
- Show field-specific FRP configuration errors in Chinese, English and Italian, focus the first invalid field and clear corrected errors. Keep the existing HTTPS, public-address and port checks rather than guessing a scheme or changing the server configuration. Thanks @chenyxuan for [#250](https://github.com/saya-ch/dsh-mobile/issues/250).

## Android 0.6.7 - 2026-10-22

- Add **Manual**, **Detect and ask**, and **Automatic switch and notify** under device-list Settings → Automatic same-computer connection. Manual remains the default. LAN and remote entries must be independently paired with the same computer; enabling this option does not authorize another computer or share endpoint credentials. Thanks @abworks-dev for [#252](https://github.com/saya-ch/dsh-mobile/pull/252).
- With plugin 0.6.16, automatic switching can retain the current Session's eligible plain-text draft while authenticating and staging the target. Keep the source on failed or cancelled migration, and retain native settings, zoom and renewal after adoption without another reload. Attachments, references, queued or in-flight operations, scroll and open panels are not full-page state migration; unsupported source state requires confirmation.
- Add page-requested native authentication renewal with existing cancellation and connection deadlines. Serialize Session Cookie writes by host across Activity replacement, await actual platform callbacks and reject stale results. An already displayed document keeps its compact **Stop reconnecting** action and keyboard state; Back still exits at the root. Thanks @ayiejosh for the renewal contribution in [#241](https://github.com/saya-ch/dsh-mobile/pull/241).
- Refresh pairing instructions in English, Chinese and Italian with the current Mobile Access entry and provider-neutral remote guidance.
- Give Debug builds the separate package `io.github.sayach.dshmobile.debug` and a `-debug` version suffix. They coexist with the official App but do not inherit its data or older unsuffixed Debug data. Official App identity and signing remain unchanged; this release is App 0.6.7/build 83.

## 0.6.15 - 2026-10-21

- Keep the dedicated Mobile page's plugin-update notifications connected during idle periods, without gzip buffering. Live module updates retain the mobile layout and the page's selected modules instead of replacing them with the desktop layout. Upgrade and reload the dedicated page to use the corrected stream; stock and older pages keep their existing behavior.
- Retain authentication, expiry, revocation and cancellation checks for module notifications. A page view does not migrate to a new authentication Session: after native renewal, an old view can return `409 mobile_document_view_invalid` until the page is loaded again. This does not clear pairings or automatically refresh the current conversation. See [connection troubleshooting](docs/SLOW_CONNECTIONS.en.md#keep-event-streams-distinct).
- Allow same-origin audio/video fetched into Blob URLs on the proxied DSH page. External media remains blocked, Gateway-owned pages retain their policy, and Android's media user-gesture requirement stays enabled.
- Fix computer-side JSON management actions when Firefox privacy settings omit Origin. Keep local connection and Host checks, cross-origin rejection and official Desktop authentication. Thanks @axlrose for [#246](https://github.com/saya-ch/dsh-mobile/issues/246).
- Add limited, credential-free diagnostics for the Gateway's authentication exchange with local DSH, separate from phone-side authorization failures.
- Update development bundler dependencies to address Windows editor-launch security advisories; runtime authentication and model routing are unchanged.
- Thanks @Void-LifeStream for the startup and reload report in [#243](https://github.com/saya-ch/dsh-mobile/issues/243). This release improves module updates and diagnostics; the complete reported symptom sequence remains unconfirmed.

## Android 0.6.6 - 2026-10-21

- Prevent repeated automatic recovery while renewal or Cookie installation is already pending, and serialize background restore work for the same credential until the previous worker exits.
- Keep cancellation and the overall connection deadline effective for queued work and late results, without clearing existing pairing data.
- Publish independently as App 0.6.6 (build 82). The pairing protocol and package identity remain unchanged; these native fixes require an App update and are not installed by updating the npm plugin.

## 0.6.14 - 2026-10-21

- Defer touch-triggered history loading until the gesture settles, cancel pending loading when the reader leaves the top zone, and scope movement/settle events to the conversation scrollport. Withdraw an older refused loading intent when a new gesture begins. Retain @chintoleung's three original commits from [#239](https://github.com/saya-ch/dsh-mobile/pull/239) alongside maintainer regression fixes.
- Keep Mobile Access usable beside other sidebar-footer actions: use a compact icon button when the row is shared, retain its accessible name, and restore the full label when it is alone. Thanks @gugubb5 for [#237](https://github.com/saya-ch/dsh-mobile/issues/237).
- Support explicit IPv6 loopback and ULA listeners and same-family private proxy-source CIDRs for an existing HTTPS reverse proxy. Display bracketed IPv6 backend URLs and clarify the difference between the phone-to-proxy and proxy-to-backend connections. Public frontend IPv6 does not require an IPv6 backend; exposing the plain HTTP backend publicly remains unsupported. Thanks @faruzanCN for [#238](https://github.com/saya-ch/dsh-mobile/issues/238).
- Add separate bug-report and feature-request forms with environment, reproduction, expected/actual behavior and third-party plugin comparison prompts.
- Link the independent experimental [dsh-mobile-iroh](https://github.com/saya-ch/dsh-mobile-iroh) project and summarize its local implementation progress without enabling a new provider in the stable plugin or App.
- Android App remains independently published as 0.6.5 (build 81); no native changes or new APK are included.

## 0.6.13 - 2026-10-19

- Distinguish inbound HTTP receive timeouts (408 `request_timeout`) and oversized request headers (431 `headers_too_large`) from other malformed HTTP requests (400 `bad_request`). Preserve the existing receive limits, authentication checks and single-attempt POST forwarding; do not automatically retry messages.
- Add sampled HTTP rejection diagnostics that distinguish parser errors, invalid targets and authenticated upstream prompt rejections without recording request contents, raw packets, Cookies or arbitrary URLs. Connect diagnostic sinks for all Gateway factories, including own-origin and self-signed FRP entries.
- Add packed real-page prompt-failure checks for restored text/images and visible errors on DSH 0.2.0-rc.2 and 0.2.1-rc.2. Separately reproduce a DSH lifecycle defect: leaving a Session during a pending send cancels that request and discards its recovery state, including in pure stock profiles without Mobile installed. The optional navigation diagnostic records that upstream Session-lifecycle failure but is not a passing regression lane. DSH source remains unchanged; this upstream defect and the exact cause of the reported #234 rejection are not claimed fixed. Thanks @Void-LifeStream for [#234](https://github.com/saya-ch/dsh-mobile/issues/234).
- Keep DSH source and installed frontend artifacts read-only. The proposed iroh P2P channel in [#235](https://github.com/saya-ch/dsh-mobile/issues/235) is intentionally outside this repository and this release; it requires a separate host-side proof of concept.

## 0.6.12 - 2026-10-18

- Send explicit non-navigation Fetch Metadata during the Gateway's internal DSH cookie exchange. This avoids the HTML navigation bounce produced by community authentication plugins without accepting arbitrary HTTP 200 pages, following redirects, or forwarding the upstream Cookie to the phone. Thanks @jamorzzz for [#230](https://github.com/saya-ch/dsh-mobile/issues/230).
- Separate invalid pairing/renewal/probe attempts from valid credentials behind a shared proxy. Invalid requests retain direct-peer limits; valid pairing secrets receive bounded admission, while renewal and probe budgets belong to the authenticated device. Keep operations accounted for until they settle even when the caller disconnects, and recheck credentials inside serialized writes. Forwarded IP headers remain untrusted. Thanks @Akiyuki1130 for [#231](https://github.com/saya-ch/dsh-mobile/issues/231).
- Extend the pre-boot compatibility script with identified missing array, string, object and structured-clone APIs. Add Chinese, English and Italian startup-failure feedback with explicit reload/wait actions when DSH has not rendered; mounted DSH and its own loader are not replaced, and no automatic reload is added.
- Identify unsupported class static-block syntax in DSH 0.2.1-rc.2's published frontend: Chromium 92 cannot parse that bundle. API shims and the existing old-engine advisory do not establish support for that engine. The feedback script itself targets Chromium 92; it does not transpile DSH. Thanks @yunyunlyk for the detailed engine and entry-mode comparison in [#232](https://github.com/saya-ch/dsh-mobile/issues/232).
- Add DSH 0.2.1-rc.2 to the packed-browser CI matrix and distinguish plugin-update SSE from conversation transport in troubleshooting. Android App 0.6.5 (build 81) remains independently published; no native change or new APK is part of this release.

## 0.6.11 - 2026-10-17

- Stabilize earlier-history loading by requiring fresh touch or wheel input before an automatic load near the top. DSH's own scroll-position compensation cannot re-arm loading; switching sessions or scroll containers withdraws the previous input. Track only touch contacts started on the owned scroller so another finger elsewhere cannot keep an old loading intent active.
- Keep the original localized Load earlier button visible and keyboard-accessible as a manual fallback, without the previous enabled/disabled collapse and expansion. Preserve usable button geometry and larger text. Thanks @chintoleung for [#228](https://github.com/saya-ch/dsh-mobile/issues/228) and [#229](https://github.com/saya-ch/dsh-mobile/pull/229); the author's five original commits are retained.
- Add bounded HTTP authentication and CSRF rejection diagnostics to the plugin log: rejection type/status, request method, a safe route or route category, credential presence/counts, normalized Origin and recognized fetch-site metadata. Credential values, query strings and arbitrary request paths are not logged.
- Rate-limit each Gateway's authorization and CSRF diagnostic categories separately, recording the first rejection immediately and aggregating suppressed repeats within a 30-second window. Keep the diagnostic callback from changing the HTTP rejection response if logging fails. This improves evidence collection; it does not repair an underlying 401/403 or cover every WebSocket/native-pairing failure.
- Retain @ayiejosh's original [#226](https://github.com/saya-ch/dsh-mobile/pull/226) contribution alongside maintainer privacy, rate-limit, cookie-counting and failure-containment corrections. Existing authorization, CSRF enforcement and remote-provider behavior remain unchanged; this plugin change does not require a new Android APK.
- Reorganize bilingual guides around installation, device settings and troubleshooting; clarify module selection, remote-channel prerequisites and the scope of compatibility checks. Link the independently released Android App 0.6.5 (build 81).

## Android 0.6.5 - 2026-10-17

- Keep an immediate Cancel connection action available during LAN/remote startup, saved-computer connection and pairing. Stop reconnecting keeps a usable DSH page; a blank or failed document returns to the device list. Preserve existing local pairings and prevent cancelled attempts or their queued retries from navigating later.
- End transient connection failures visibly instead of leaving a saved-computer row indefinitely at Connecting. Apply an overall 30-second LAN or 60-second remote budget through initial page loading; retries do not reset it. A cached unreachable status still permits a manual retry, and failure does not silently select a different computer.
- Retain the whale-girl connection background with a centered loading indicator and a cancellation button instead of a separate modal dialog. Reveal the trusted DSH page at its first visible commit while components continue loading; retain only a small cancellation button until usable controls appear. Keep the overall deadline during boot, discard stale readiness results and stop the completed document's loading timer instead of later reconnecting an already usable page.
- Request native HTTP cancellation and keep physical work accounted for until it exits. Computer-side pairing already accepted is not rolled back; a consumed one-time code must be replaced explicitly. Add Chinese, English and Italian cancellation and timeout copy. Thanks @Void-LifeStream for [#225](https://github.com/saya-ch/dsh-mobile/issues/225).
- Release build 81 with the existing package identity, permission list, pairing protocol and established signing certificate. Official installations can upgrade in place while retaining pairing data.

## 0.6.10 - 2026-10-16

- Preserve the first Funnel failure and its validated official authorization URL instead of replacing them with a later process-exit error. Discard queued events from the failed connection while allowing an explicit reconnect to start a new one. Failed resource cleanup remains visible and can be retried without discarding owned resources.
- Keep unmapped remote-controller error codes visible in localized diagnostics instead of rendering an empty error description. Thanks @Anyways366 for the detailed report and reproduction in [#223](https://github.com/saya-ch/dsh-mobile/issues/223).
- Clarify that custom file drops need iterable file items as well as files, and that successful event dispatch is not confirmation that DSH added the attachment. Thanks @Void-LifeStream for the extension findings and follow-up verification in [#205](https://github.com/saya-ch/dsh-mobile/issues/205).
- Android App remains independently published as 0.6.4 (build 80); these plugin changes do not require another APK.

## 0.6.9 - 2026-10-15

- Enable optional managed Caddy installation on Windows/Linux x64 with independently verified official component URLs, lengths and SHA-256 pins. Tencent Cloud DNSPod credentials, a domain and reachable public ingress are required; existing Cloudflared tunnels and external proxies remain available. Thanks @abworks-dev for the original managed-Caddy contributions in [#176](https://github.com/saya-ch/dsh-mobile/pull/176), [#184](https://github.com/saya-ch/dsh-mobile/pull/184), [#185](https://github.com/saya-ch/dsh-mobile/pull/185) and [#190](https://github.com/saya-ch/dsh-mobile/pull/190).
- Refresh managed Caddy component inputs to Caddy 2.11.7, Go 1.26.9 and an explicit golang.org/x/net 0.60.0 pin, retaining exact source, checksum and embedded dependency checks.
- Use explicit single-maintainer manual component publication instead of mandatory second-person approval. Preserve exact tag/source binding, same-run Windows/Linux native gates, draft/public asset verification and occupied-release protection; component publication does not publish npm or Android automatically.
- Cancel and drain accepted Caddy component work during plugin unload, retain recoverable files on failure, and wait for the owned Caddy process's actual close event before releasing it. Failed cleanup remains visible and retryable.
- Cover native CaddyController startup/shutdown and HTTP/1.1/HTTP/2 POST responses that remain quiet for more than 60 seconds, including exact response bytes and one upstream request per operation. These isolated checks do not establish public DNS-01 issuance or certificate renewal for the fixed component.
- Document scoped custom CSS selectors and same-page comparisons before applying older overrides. Current header behavior is retained rather than hiding working actions. Thanks @Void-LifeStream for [#219](https://github.com/saya-ch/dsh-mobile/issues/219).
- Android App remains the independently published 0.6.4 (build 80); these changes do not require another APK.

## 0.6.8 - 2026-10-15

- Fix remote pairing on computers with the same default state path overwriting one another in the Android device list. Automatically identified entries without a pairing CA use their persisted random installation identifier for new pairings; explicit operator IDs, LAN CA fingerprints and self-signed FRP CA fingerprints remain unchanged.
- Read both device-state versions and write version 2 on the next mutation, preserving each new credential's pairing identity. Existing credentials keep their previous native renewal/probe identity during ordinary upgrades with the same state path and gateway configuration, with no wire-protocol change or required Android App update. See [upgrade and downgrade precautions](SECURITY.md#installation-identity-and-device-state-upgrades).
- Publish the complete installation identifier atomically without replacing an existing one, avoiding a concurrent starter reading an empty file. Refuse invalid identity files and unsupported initial publication rather than silently changing the identity.
- Keep working pairings without re-pairing. A local App credential already overwritten by the collision cannot be recovered automatically: update and restart the plugin, then pair each affected computer again. Usable old rows remain valid; any duplicate local row can be removed explicitly without computer-side revocation.
- Adapt compatibility checks to DSH 0.2.1-alpha.3's authenticated Host-backed settings while retaining the Remote/Connection dependency checks and earlier settings policies. Mobile typography remains local to its Origin. Extend the browser test matrix to alpha.3 and recognize its first-run account dialog without submitting credentials.
- Add bilingual remote-channel selection notes distinguishing the maintainer's long-term network experience from provider limits and conditional self-hosted deployment characteristics.
- At this plugin release, Android App 0.6.3 was still the published native version; Android 0.6.4 was published independently later on the same day. Its file-picker changes are not part of this plugin fix. Thanks @Yurzi for reporting [#213](https://github.com/saya-ch/dsh-mobile/issues/213).

## Android 0.6.4 - 2026-10-15

- Prefer the system Photo Picker on Android 13+ for supported image requests, with document selection for other requests or an unavailable picker. Preserve multi-selection, MIME filtering and selected URI results without adding storage permission or forcing a vendor gallery.
- Bind standard file callbacks to the active WebView, Origin and document. Cancel them on navigation or teardown and prevent old results from consuming a newer request. This native update is released independently from plugin 0.6.8 and preserves existing paired records.
- On WebViews with navigation-listener support, settle file requests before replacing their document and pause new selection until all in-flight document navigations finish, including cancelled and non-committing navigations. This prevents a late cancellation from disabling the new page's file input. Older providers retain their available callbacks; update WebView or reopen the paired computer if selection still fails after changing pages.
- Retain the package identity, established release signer, permission list and native pairing protocol. Thanks @Void-LifeStream for the attachment report in [#205](https://github.com/saya-ch/dsh-mobile/issues/205), and @xhwxt for the document-picker proposal in [#203](https://github.com/saya-ch/dsh-mobile/pull/203).

## 0.6.7 - 2026-10-14

- Add optional `cpolarSubdomain` and `cpolarRegion` profile settings for a reserved cpolar address. Omitted or blank values keep provider defaults; only the validated HTTPS origin reported by cpolar is used. Existing pairing and authorization checks are unchanged. [Configuration guide](docs/CPOLAR_SUBDOMAIN.en.md).
- Include complete profile override examples and regressions for configuration-to-process arguments, invalid settings and provider startup failures. This feature does not require an Android App update.
- Improve narrow-screen sidebar interaction and scrolling with larger panel/footer content. Keep the Workspace list usable and footer actions reachable without enabling the shell overlay as a full-page click target.
- Load mobile customizations only on their authenticated Gateway entry, including the stock diagnostic page. Add deduplicated Chinese, English and Italian failure/recovery messages, pause unauthorized extension streams, and retain loaded styles and page state through temporary failures without weakening authentication.
- Ignore a cancelled manifest request before it can clear newer extensions. Preserve the existing custom-file and extension size limits, and keep preview Back handling separate from Gateway API loading.
- Clarify `/mobile` and both READMEs: detected files are not proof of page activation; ordinary DSH login or phone-sized preview does not establish mobile pairing. Thanks @Dantezcx for the detailed reports in [#209](https://github.com/saya-ch/dsh-mobile/issues/209) and [#210](https://github.com/saya-ch/dsh-mobile/issues/210).
- Thanks @GavinQiEr for the request in [#207](https://github.com/saya-ch/dsh-mobile/issues/207) and implementation in [#208](https://github.com/saya-ch/dsh-mobile/pull/208); the original author commit is retained alongside maintainer corrections.

## 0.6.6 - 2026-10-14

- Fix captured images not reaching DSH's attachment draft. Supply both files and iterable file items, with compatible drag-and-drop objects for browsers whose constructed objects are incomplete.
- Improve browser camera and extension file selection: returning to the page no longer discards a pending selection after one second. Handle explicit cancellation, late results, aborted requests and timeouts while preserving the current draft.
- Add packed DSH regressions for multiple images, decoded previews, cancellation and superseded requests. The Android App remains independently published as 0.6.3; this plugin update does not replace its system file chooser.
- Thanks @Void-LifeStream for the detailed report in [#205](https://github.com/saya-ch/dsh-mobile/issues/205), and @xhwxt for the document-picker proposal in [#203](https://github.com/saya-ch/dsh-mobile/pull/203).

## 0.6.5 - 2026-10-13

- Make mobile module selection easier to navigate: optional extensions first, collapsed DSH and boot-required groups, name/ID search, loading filters, and exact IDs and dependencies in details. Keep close and save actions outside the scrolling list, show unsaved changes, and confirm before discarding them.
- Retry failed module reads in place and retain choices after a failed save without replaying writes automatically. Outdated exclusions can be explicitly removed while preserving other choices and required-module protection. [Module guide](docs/CLIENT_MODULES.en.md).
- Show advanced mobile typography controls only when the active DSH theme consumes their public font variables. Retain unsupported saved values without a version allowlist, computer-wide settings writes or page reloads; body font-size controls remain available on older DSH versions.
- Improve mobile settings close targets in portrait and landscape. Prevent stale or duplicate notification-settings/computer-switch bridge calls and retain explicit failure retry without changing native navigation or timeout behavior.
- Read the pinned Windows cpolar ZIP with .NET and its embedded CAB through Unicode Windows APIs, extracting only the executable from a read-only MSI database instead of running `msiexec /a`. Retain ZIP/executable size and SHA-256 checks, rollback and staging cleanup; no installer action, elevation, service, registry or PATH change is requested. Thanks @WalkerJay666 for [#201](https://github.com/saya-ch/dsh-mobile/issues/201).
- Distinguish cpolar extraction-tool, ZIP, MSI-read, CAB and output-file failures in Chinese, English and Italian, with redacted diagnostic details. Add native Windows extraction and cleanup checks, including paths with spaces and non-ASCII characters.
- Protect the plugin-owned mobile root layout from broad skin overrides, fixing a populated Trajectory view collapsing to zero height. Missing skin backgrounds, decorations and text contrast still require skin adaptation; optional skins can be excluded on a phone without uninstalling them on the computer. Thanks @fishdivinity for [#202](https://github.com/saya-ch/dsh-mobile/issues/202). [Skin guide](docs/SKIN_COMPATIBILITY.en.md).
- Update settings, module and skin guides and correct stale App release descriptions. Android App 0.6.3 (build 79) remains the current native release; this plugin-only update does not require a new APK.

## 0.6.4 - 2026-10-12

- Release 0.6.4 improves the mobile composer, Windows Desktop startup composition and connection/data reliability. The Android App remains independently versioned; Android 0.6.3 (build 79) is published separately at `android-v0.6.3`.
- Integrate the focused composer overflow fix from [PR #200](https://github.com/saya-ch/dsh-mobile/pull/200): public-slot wrappers around compact non-switch buttons reserve the mobile 44px touch target without resizing switches, dialogs, menus, nested controls or wide layouts. The packed real-slot smoke covers the new geometry and activation cases; optional third-party services remain outside this presentation check. Thanks @abworks-dev.
- Detect the Windows Desktop profile service as well as its later runtime marker before enabling the in-page directory picker, avoiding competing picker providers during early Windows Desktop boot while retaining the portable picker on macOS/Linux. This covers an early-boot composition risk relevant to [#199](https://github.com/saya-ch/dsh-mobile/issues/199); the reported community Desktop 2.0.17 failure and remote timeout still require acceptance in that environment.
- Preserve custom Caddy sites during VPS deployment and cleanup. Recognize the complete stock file rather than matching a few default-site lines or a legacy comment; other configurations require an explicit manual merge.
- Persist remote enable/disable settings before changing the running provider, so a failed save retains the confirmed state and can be retried. Repair missing or mismatched FRP leaf keys under the pinned CA, stage certificate/key replacements with rollback, and use the shared pinned downloader for FRP response cleanup.
- Stop an owned Funnel process and gateway even when its private state directory becomes invalid, keep the failure retryable, and apply the same durable-before-stop rule to Managed Origin reconnects and disables. Reuse quoted extension-script ETags separately from local content digests and retain them across 304 responses.
- Honor configured Worker activation budgets through public loading and recovery while retaining cancellation. Match root prefix extension routes correctly without widening other path prefixes.
- Distinguish task notifications using complete session/question IDs and per-turn tags, including long and non-ASCII identifiers. Reuse the existing maintained SHA-256 dependency in the browser bundle; update the development source-map parser to its patched release.
- Android App 0.6.3 (build 79), published separately: keep authentic expired-CA records readable for per-device repair while TLS still rejects expiry, share a pairing owner across button/IME/scanned submissions, deduplicate slow device probes without consuming all connection capacity, improve dark primary-button contrast, update English/Chinese/Italian TLS recovery guidance, and exclude encrypted data from cloud backup and device transfer.
- Require administrator approval bypass to be disabled before official Caddy component distribution. Reconcile an occupied npm version with the candidate tarball integrity before continuing publication, and require final cleanup receipts for legacy negative browser checks.
- Explain browser pairing-code input next to the field in Chinese, English and Italian. Recognize Android App keys locally without submitting them as codes, retain entered values, prevent duplicate one-time submissions, and distinguish invalid/expired codes, rate limits, device limits and connection failures. Thanks @sznyhgm for [#96](https://github.com/saya-ch/dsh-mobile/issues/96).
- Correct authenticated resource ETag syntax, GET/HEAD weak/list/wildcard matching and 304 metadata. Preserve usable upstream validators across streaming gzip and keep encoding variants distinct. Upstream resources without validators and actual WebView cache reuse remain separate checks; this does not establish a complete fix for [#107](https://github.com/saya-ch/dsh-mobile/issues/107).
- Report Windows private-file permission failures by SID-query or ACL-apply stage and full wait duration, without logging raw command output, SID arguments or private paths. Hand freshly prepared inactive-provider state to initialization rather than reading and applying its ACL twice. Secure control-state temporary files before replacement and await every startup preparation write before reporting failure. Keep permission-before-use, existing timeout and retry behavior; the reported long startup contention in [#128](https://github.com/saya-ch/dsh-mobile/issues/128) remains under investigation.
- Add isolated real-DSH transport recovery and cross-client question regression checks, distinguishing healthy HTTP from a ready WebSocket and retaining the existing document and draft. These checks do not establish acceptance of a reporter's public tunnel or original device.
- Capture redacted module, batch and script-response evidence for browser startup failures, including HTTP-successful scripts that fail during execution or registration. Copy package files in isolated test profiles so another pnpm import cannot change their shared file metadata and trigger a DSH resource revision. Negative checks require the intended fault and completed cleanup; failed evidence capture or persistence cannot count as passing.
- Release discarded component-download response bodies before returning a rejection or following a validated redirect, and release reader locks after completion or failure. Keep the original validation error when cleanup fails instead of treating it as a retryable transport fault. Pinned sources, size/hash checks and redirect restrictions are unchanged; this does not establish the original cause of [#114](https://github.com/saya-ch/dsh-mobile/issues/114).
- Close extension response streams when invalid HTTP metadata or a response-header write fails before pipeline ownership. Preserve normal streaming, HEAD and client-disconnection cleanup.
- Android App 0.6.3 cancels previous automatic-recovery ownership when opening LAN, remote or pairing configuration. Late renewal/cookie callbacks and queued retries cannot replace the user's form or take over a newer retry. This native correction ships in the separate App release, not through a plugin update. Thanks @sznyhgm for [#96](https://github.com/saya-ch/dsh-mobile/issues/96).
- Plugin and native App releases remain independent. The signed Android 0.6.3 release is available separately and is not required for plugin-only updates.

## 0.6.3 - 2026-10-10

- Add opt-in, per-local-extension Worker execution with bounded threads/V8/IPC, cooperative cancellation followed by termination, fair streaming credit and explicit recovery without replay. The default remains in-process; Workers expose a logger-only context and are not a security sandbox. Retain @chintoleung's three original prototype commits from [#189](https://github.com/saya-ch/dsh-mobile/issues/189), with integration and lifecycle corrections. [Guide](docs/EXTENSION_WORKERS.en.md).
- Integrate @abworks-dev's [PR #192](https://github.com/saya-ch/dsh-mobile/pull/192) with plugin-only compact/overflow corrections. Keep native InputBar ownership, model width observation, original handlers, menus and live activity nodes; Send/Stop remain reachable. This is not the proposed shared upper scrollport, which still requires an upstream parent-toolbar seam. [Layout scope](docs/MOBILE_COMPOSER_TOOLBAR.en.md).
- Protect Android paired-record writes and legacy migration from unreadable encrypted data; retain old ciphertext rather than treating it as an empty list. Prevent cancelled SDK calls from starting queued Native operations after disposal.
- Correct audit regressions: preserve third-party HTML/iframe routes, reject unknown raw TLS modes, guard managed parent links and cleanup ownership, retain rollback backups, contain file-log failures and stop unverified authenticated SSH fallback before fingerprint confirmation. Await owned process/cleanup completion and align the guides with actual logging, permissions and independent versioning.
- Fix fresh installation and upgrades through DSH's plugin manager, including hoisted pnpm profiles. The question-card component remains inside the plugin package and independently switchable, without a separate package installation or user workaround. Thanks @MLYR for [#193](https://github.com/saya-ch/dsh-mobile/issues/193).
- Follow DSH 0.2.1-alpha.2 typography: mobile General settings retain device-local body size and add collapsed body/code font controls and a reset action. Preferences do not change the computer or other devices; existing mobile font settings are retained. Terminal fonts remain owned by DSH.
- Add Android App 0.6.2 (build 78), separately from plugin 0.6.3. Keep web content inside the native system-bar, cutout and keyboard area; add native-only page zoom in General settings, with 80–125% scaling and a 100% reset, without reloading the conversation. Older App versions and browsers do not show this control.
- Add a nonblocking update reminder for WebViews reporting Chromium below 100. Users may continue; unknown engine versions are not treated as obsolete, and each detected build is warned about once. This does not promise full compatibility with unsupported old engines.
- Improve bounded Windows retries and rollback for managed Caddy preparation while keeping official managed installation disabled. Thanks @abworks-dev for [PR #190](https://github.com/saya-ch/dsh-mobile/pull/190).
- Hide the duplicate passive pin marker on narrow mobile session lists while retaining pin actions and desktop presentation. Thanks @abworks-dev for [PR #191](https://github.com/saya-ch/dsh-mobile/pull/191).
- Add a repository-local Agent maintenance skill and discovery entrypoint covering compatibility, packaging, runtime/ADB, collaboration and independent releases, with guidance for updating demonstrated reusable lessons.

## 0.6.2 - 2026-10-08

- Supply missing `AbortSignal.throwIfAborted()` and cancellation reasons before DSH starts on older WebViews. Preserve native implementations, cancellation and the first supplied reason, fixing the reported model/provider and other client API failures caused by the missing method. Thanks @luoyangshovel for [#187](https://github.com/saya-ch/dsh-mobile/issues/187).
- Keep the mobile shell within the viewport when the browser does not support `dvh`, so DSH's existing conversation area retains a scroll range. Portrait/landscape touch checks cover this missing-feature case; the Android 13 devices in #187 still need confirmation from their actual WebViews.
- Release the npm plugin and Android App independently. Plugin updates retain the existing signed APK when native code is unchanged; App downloads use the published App descriptor, and plugin update notes follow the npm version. Android remains 0.6.1 (build 77) for this plugin update.
- Keep release history in this changelog, simplify both project READMEs and clarify which component needs updating.

## 0.6.1 - 2026-10-08

- Reorganize the remote HTTPS origin, external proxy and managed Caddy forms with native radio groups, responsive fields, separate actions and matching Chinese, English and Italian labels. Thanks @abworks-dev for [#184](https://github.com/saya-ch/dsh-mobile/pull/184).
- Add pinned, reproducible Caddy review builds: Go 1.26.6, xcaddy 0.4.7, Caddy 2.11.6 and Tencent Cloud DNS 0.4.3, with locked source/dependency inputs, fresh private caches, two-build byte comparison and complete artifact checks. Isolated native Windows/Linux tests cover installation, restart, rollback, TLS, pairing, API, WebSocket and cleanup. Thanks @abworks-dev for [#185](https://github.com/saya-ch/dsh-mobile/pull/185); original author commits are retained alongside maintainer fixes.
- Find Windows Git Bash from the active Git installation rather than a fixed path. Keep missing-shell, timeout and signal failures distinct from expected nonzero command exits, and prevent shell startup environment variables from changing test behavior.
- Keep official managed Caddy installation disabled. Review builds and optional TEST prereleases do not enable the production component table or establish public DNS-01/ACME issuance and public-route readiness. Existing external proxies and remote providers are unchanged. See [Caddy status](docs/CADDY_MANAGED.en.md).
- Synchronize Android release metadata to 0.6.1 (build 77). Native features and the pairing/renewal protocol are unchanged from 0.6.0; the official APK uses the established package and signer, preserving pairings on same-signer upgrades.

## 0.6.0 - 2026-10-07

Add mobile page module management, Android launcher choices, fixed device ordering and improved scanning, alongside connection, layout and WebView compatibility fixes. Update the plugin and Android app together. Original community commits are preserved alongside maintainer fixes; see [Contributors](CONTRIBUTORS.md).

### Connection reliability and compatibility

- Retry bodyless plugin/static GETs after transient upstream disconnects, only before response headers reach the client. API/write requests and actual HTTP error responses are not replayed; errors are not cached as immutable assets. Thanks @abworks-dev for the overlapping [#173](https://github.com/saya-ch/dsh-mobile/pull/173) and [#177](https://github.com/saya-ch/dsh-mobile/pull/177).
- Separate long-running authenticated API response waits from ordinary connection/upload/static timeouts. `upstreamApiTimeoutMs` defaults to `0` (no response-wait deadline), allowing operations such as `/compact` to finish without the former transport cutoff. Timeout/failure semantics are in the [slow-link guide](docs/SLOW_CONNECTIONS.en.md). Thanks @xhwxt for [#171](https://github.com/saya-ch/dsh-mobile/issues/171).
- Supply missing `Promise.withResolvers` and `AbortSignal.any` before dedicated mobile boot; the app also injects the Promise fallback at document start where supported, only for the paired Origin. This is not a guarantee for every older engine; Huawei WebView 114 has not been physically accepted. Thanks @fqf060420 for [#170](https://github.com/saya-ch/dsh-mobile/pull/170), @helan-1997 for [#168](https://github.com/saya-ch/dsh-mobile/issues/168) and @sanmaoAI1432 for [#169](https://github.com/saya-ch/dsh-mobile/issues/169).
- Check the actual public HTTPS host/port in FRP diagnostics. A successful TCP probe remains advisory, not device-identity proof. Thanks @sanmaoAI1432 for [#169](https://github.com/saya-ch/dsh-mobile/issues/169).

### Mobile layout and input

- Keep ordinary narrow composer controls compact, wrap only when needed and limit the scrollable draft in short viewports. Preserve references, images, standard plugin actions and primary touch targets.
- Add address-local **Mobile font size** (12–32px, default 16px), independent of the computer's font size. Editable inputs retain 16px minimum, and the color theme follows DSH. Thanks @rushpixy for [#165](https://github.com/saya-ch/dsh-mobile/issues/165).
- Use plain Enter for newlines in a nonempty main composer on touch-primary browsers; empty Enter does nothing. Retain IME composition, menus and modified shortcuts. Non-touch desktops are unchanged; external keyboards on touch-primary browsers follow the same newline rule. Thanks @chintoleung for [#161](https://github.com/saya-ch/dsh-mobile/pull/161).
- Close the narrow drawer after selecting a main panel and provide a reserved **Back to conversation** row without hiding actions or focusing the editor. Keep wide docked layouts unchanged, and avoid stale drawer state through navigation/rotation. Thanks @chintoleung for [#162](https://github.com/saya-ch/dsh-mobile/pull/162).

### Android app

- Add the mascot and six whale-mark launcher choices. Keep package/signing identity, explicit shortcuts, notification entry points and paired data; a failed switch retains an available launcher. Thanks @abworks-dev for [#175](https://github.com/saya-ch/dsh-mobile/pull/175).
- Fill the scanner preview without stretching, use supported continuous focus, and add pinch/double-tap zoom plus accessible 48dp zoom buttons. Ratios follow camera capabilities; closing releases the camera. Thanks @abworks-dev for [#179](https://github.com/saya-ch/dsh-mobile/pull/179).
- Keep a fixed paired-computer order, append new records and migrate the previously visible order. Add **Move up / Move to top** where useful; startup still chooses the last-used eligible computer, not the first row. Thanks @xhwxt for [#181](https://github.com/saya-ch/dsh-mobile/pull/181).
- Hold the dedicated page's top-left drawer toggle to return to the app's paired-computer list. Ordinary tap and **Settings → General → Switch computer** remain available; movement/cancellation/disposal cannot leave a delayed hold active. Browsers and apps without this native capability keep their existing action. Thanks @xhwxt for [#180](https://github.com/saya-ch/dsh-mobile/pull/180).

### Advanced settings and extensions

- Add **Mobile page modules** with computer defaults and authenticated device overrides, required/dependency checks and private atomic storage. Apply on the next manual open, never by automatically reloading a conversation or uninstalling plugins. If installed modules change, an explicit device-only recovery action loads all modules. Thanks @abworks-dev for [#174](https://github.com/saya-ch/dsh-mobile/issues/174). [Guide](docs/CLIENT_MODULES.en.md).
- Add explicit source CIDRs to managed LAN setup while retaining the current LAN subnet, certificate and identity. Restart is required; routes/VPN and Windows firewall are not changed automatically. Thanks @Quadrapole for [#178](https://github.com/saya-ch/dsh-mobile/issues/178). [Guide](docs/TRUSTED_NETWORKS.en.md).
- Give extension actions/routes a default 30-second asynchronous deadline, including input validation, with per-operation `timeoutMs` (1–300000ms). Release request slots when callers leave, abort timed-out invocations and discard late route streams. Detached unresolved work rejects further dispatch with `extension_busy` until settled; synchronous blocking code cannot be terminated by this deadline. Thanks @chintoleung for [#167](https://github.com/saya-ch/dsh-mobile/pull/167). [Timeout details](docs/SLOW_CONNECTIONS.en.md).

### Component availability and documentation

- Integrate managed Caddy as an upstream mode of Own reverse proxy, with separate private process/Gateway ownership. External mode remains the default and retains its settings and paired devices. **Managed installation is still disabled**: trusted pinned binaries have not been distributed, despite a fixed build and isolated TLS/authentication/API/WebSocket validation. Thanks @abworks-dev for [#176](https://github.com/saya-ch/dsh-mobile/pull/176). [Status](docs/CADDY_MANAGED.en.md).
- Reorganize setup, connection and developer guides; clarify component availability, cleanup scope and Cloudflare Quick Tunnel notification limits. Add local documentation checks and release guards for stale Android manuals.

## 0.5.5 - 2026-10-04

- Extend the mobile editable font floor to body-level model-search portals and the pairing page, while keeping desktop text and composer-dock spacing unchanged. Thanks @chintoleung for [PR #158](https://github.com/saya-ch/dsh-mobile/pull/158).
- Let Android Back return from the model list to its root menu, then close that menu through DSH's existing Escape handling, without selecting a model or submitting the draft.
- Keep the live Android WebView through rotation, window resizing and keyboard-availability changes, preserving the page, reference chips and unsent images. Locale, font-scale and system-theme changes retain Android's normal Activity recreation.
- Preserve a known **Removed on computer** status through automatic or manual reachability checks. Discard late results from an older credential so they cannot overwrite a revoked or re-paired device.
- Support on-demand cloudflared installation on macOS x64 and arm64. Verify the official compressed artifact and extracted executable separately, retain the pinned Windows/Linux files, and add isolated installation, reinitialization, and cleanup checks. Thanks @cjxh21 for [PR #155](https://github.com/saya-ch/dsh-mobile/pull/155).
- Keep an unfocused narrow-screen composer as a scrollable 72px draft preview and enlarge existing touch controls without changing DSH's draft or submission handlers. Expand browser coverage for focus, portaled menus, references, attachments, and keyboard states. Thanks @abworks-dev for [PR #152](https://github.com/saya-ch/dsh-mobile/pull/152).
- Add a real packed-profile screenshot tool for pairing, conversation, drawer, and settings surfaces. Mask pairing credentials and share isolated startup, readiness, and cleanup with browser checks. Thanks @cjxh21 for [PR #154](https://github.com/saya-ch/dsh-mobile/pull/154).
- Release Android 0.5.5 (build 75) with the same established signing certificate and compatible pairing protocol. Update the plugin and app together to receive all fixes; official same-signer upgrades retain paired devices.

## 0.5.4 - 2026-10-02

- Allow authenticated `PUT`, `PATCH`, and `DELETE` requests to ordinary DSH plugin routes, fixing mobile settings saves that returned `method_not_allowed`. Preserve same-origin, Session, CSRF, body-size, and request limits; document that paired devices operate through the gateway with local DSH privileges. Thanks @Ann-luo for [#150](https://github.com/saya-ch/dsh-mobile/issues/150).
- Resolve pairing and renewal conflicts from same-name Cookies on a shared hostname. Handle authentication Cookies individually, use protected Host-session/CSRF Cookies and a non-secret device binding, and keep the persistent device credential restricted to its renewal path. Android 0.5.4 (build 74) writes matching session/CSRF aliases so stale WebView Cookies can be replaced; the native pairing and renewal protocol remains compatible. Thanks @snailium for [#144](https://github.com/saya-ch/dsh-mobile/issues/144).
- Set a 16px minimum for mobile editables, including empty `contenteditable` attributes, while retaining larger inherited text and DSH font preferences on narrow and wide layouts. Thanks @chintoleung for [PR #147](https://github.com/saya-ch/dsh-mobile/pull/147).
- Dismiss the software keyboard after a trusted touch Send, Queue, or Steer consumes the active draft, including references, attachments, and asynchronous commands. Preserve keyboard, menu, Stop, and IME composition handling; cancel pending checks when input, focus, Session, or layout changes. Thanks @chintoleung for [PR #148](https://github.com/saya-ch/dsh-mobile/pull/148).
- Add optional WebSocket compression on exact, already authorized paths. The default remains an uncompressed relay; enabled paths negotiate stateless compression with the browser while keeping the DSH side uncompressed and relaying real Ping/Pong frames. Bound message and queue sizes; see the [configuration guide](docs/SLOW_CONNECTIONS.en.md#optional-websocket-compression). Thanks @xhwxt for [#145](https://github.com/saya-ch/dsh-mobile/issues/145).
- Add a [slow-link and reconnection guide](docs/SLOW_CONNECTIONS.en.md) covering WebSocket failures, DSH heartbeat and initialization settings, and the tradeoffs of longer deadlines. Thanks @xhwxt for [#146](https://github.com/saya-ch/dsh-mobile/issues/146).
- Verify the question-card component from a real npm tarball installed in an isolated DSH profile, using DSH's own dependency resolver and boot discovery. Preserve the bundled component distribution and strengthen installation checks. Thanks @fengfanfan-max for [PR #143](https://github.com/saya-ch/dsh-mobile/pull/143).
- Remove the obsolete `session.history` HTTP request clamp and endpoint-specific gzip handling. DSH versions in the current compatibility matrix use `session.follow` and `session.page` over WebSocket; DSH controls their history window and page budgets. Correct the README's 10-message paging claim. Thanks @xhwxt for [#149](https://github.com/saya-ch/dsh-mobile/issues/149).

## 0.5.3 - 2026-10-01

- Add a default-enabled, separately switchable question-card component: long questions, options, and footer actions share one bounded scroll area, while collapsed titles show up to two lines. Keep touch Enter as a newline without intercepting desktop shortcuts or IME composition; Android applies it only with an active software keyboard and no hardware keyboard. Answers remain in DSH's existing draft store rather than browser localStorage. Thanks @ayiejosh for [PR #133](https://github.com/saya-ch/dsh-mobile/pull/133).
- Fix large blank gaps after folded process sections by using DSH's message-flow spacing, which skips its hidden search-expandable sections. Thanks @xhwxt for [PR #134](https://github.com/saya-ch/dsh-mobile/pull/134).
- Let composer-dock entries wrap when community plugins add statistics or actions. Keep static statistics readable, limit context-ring ordering to the dock's direct children, and prevent adjacent entries from overlapping.
- During DSH voice input, request an available screen wake lock while the page is visible and dismiss mobile text focus only in the active composer. Release locks when capture ends, the page is hidden, or the plugin unloads; keep keyboard handling available without the wake-lock API. Thanks @ayiejosh for [PR #136](https://github.com/saya-ch/dsh-mobile/pull/136).
- Include the question-card component's built runtime in npm packages and add packed-installation and browser layout checks, covering long cards, keyboard modes, component disablement, folded sections, and additional composer-dock entries.
- Expand settings-save troubleshooting for Host/Origin rejection, a missing root Include, and file or lock errors, based on [#132](https://github.com/saya-ch/dsh-mobile/issues/132). This is diagnostic guidance, not a fix for DSH's reported duplicate-module problem; connection diagnostics do not attempt a settings write.
- Synchronize Android version metadata to 0.5.3 (build 73). Native behavior and the pairing protocol are unchanged from 0.5.2; existing paired devices do not need to pair again.
- Update the build and test development tools to tsdown 0.23 and Vitest 5 after Windows, Linux, Android, and DSH browser-startup checks.

## 0.5.2 - 2026-09-29

- Give each DSH Mobile installation a stable FRP proxy name on a shared frps and report proxy-name or entry-port conflicts directly instead of waiting for a generic timeout (thanks @liudasheng for [PR #130](https://github.com/saya-ch/dsh-mobile/pull/130)). Keep that name through first-time setup and restarts, and use it in copied attach instructions.
- Keep the four DSH peer names for host-side module resolution, but remove their per-release version ranges so a newly published DSH prerelease is not rejected solely by plugin metadata. Source-contract and isolated browser-startup checks now include DSH `0.2.0-rc.2`.
- Synchronize Android App version metadata with the plugin; native behavior and the pairing protocol are unchanged from 0.5.1.

## 0.5.1 - 2026-09-29

- Restore the Android system Back key on devices that deliver the legacy Activity callback even on Android 13 and later. The DSH page still uses its WebView history when available and exits the app at the root.
- On the dedicated mobile page, route Android Back through visible extension pages, supported DSH dialogs and menus, the details panel, narrow-screen drawer, and selected main panel before WebView navigation or app exit. Unknown dialogs stay in place instead of exposing a lower layer.
- Keep Android soft-keyboard Enter as a draft newline when an active conversation temporarily lacks a mobile-layout session ID. Camera results still require a matching session and composer origin, and a late result is discarded after navigation (thanks @ayiejosh for [PR #124](https://github.com/saya-ch/dsh-mobile/pull/124)).
- Declare Android's normal `MODIFY_AUDIO_SETTINGS` permission for WebView communication audio setup (thanks @ayiejosh for [PR #125](https://github.com/saya-ch/dsh-mobile/pull/125)). Microphone capture still requires the user's `RECORD_AUDIO` approval; recognition also depends on the device WebView and speech service.
- Accept DSH `0.2.0-rc.1` in the plugin's peer ranges and browser-startup checks. The paired mobile page and Workspace baseline were verified against the released runtime while retaining the tested `0.1.7` series.
- Avoid creating disabled control files for remote providers that have never been enabled, removing unnecessary file-permission work on first configuration. Existing private files retain their previous ACL-before-use handling; this does not remove the `whoami.exe`/`icacls.exe` waits reported in [#128](https://github.com/saya-ch/dsh-mobile/issues/128).
- Guide `/mobile` to inspect the running DSH page and, when available, matching frontend source before changing built-in controls, and to disclose when the result could not be checked on a phone. Shorten its command-menu description and refine the bilingual setup and remote-access guides.

## 0.5.0 - 2026-09-26

- Recognize the official DSH Desktop `dsh-app://app` page as a Mobile administration surface, while requiring its signed DSH browser session for forwarded management requests (thanks @Sanksu for [PR #118](https://github.com/saya-ch/dsh-mobile/pull/118) and @up-and-down-0618 for [#115](https://github.com/saya-ch/dsh-mobile/issues/115)).
- Send paired-page file uploads through the authenticated Mobile transport so PDF and other binary attachments reach DSH without bypassing the gateway's CSRF checks (thanks @ayiejosh for [PR #116](https://github.com/saya-ch/dsh-mobile/pull/116)).
- Allow the paired page to request microphone access for DSH voice input. App 0.5.0 asks for Android microphone permission on first use and grants audio-only capture to the paired HTTPS Origin (thanks @ayiejosh for [PR #119](https://github.com/saya-ch/dsh-mobile/pull/119)).
- Let narrow phone headers reveal hidden controls by horizontal drag or keyboard focus while keeping menus accessible; remove the redundant header arrow (thanks @ayiejosh for [PR #117](https://github.com/saya-ch/dsh-mobile/pull/117)).
- Keep composer statistics readable beside the context ring on narrow screens instead of clipping the values (thanks @ayiejosh for [PR #120](https://github.com/saya-ch/dsh-mobile/pull/120)).
- On touch devices, switching sessions no longer opens the soft keyboard automatically; tapping the composer still opens it normally.
- Explain cpolar download, extraction and private-storage failures more clearly and preserve the previous component if replacement fails ([#114](https://github.com/saya-ch/dsh-mobile/issues/114)). Diagnostics also flag an active, competing third-party remote pairing channel without modifying its traffic ([#111](https://github.com/saya-ch/dsh-mobile/issues/111)).

## 0.4.7 - 2026-09-25

- Expose `panelInfo` on the mobile layout service for DSH `0.1.7-rc.2`, so built-in panels such as Plugin Manager can mount without breaking the dedicated mobile frontend (thanks @chintoleung for [PR #104](https://github.com/saya-ch/dsh-mobile/pull/104) and [#103](https://github.com/saya-ch/dsh-mobile/issues/103)).
- Derive mobile boot batches in a canonical entry order. The same module set now produces stable batch URLs, response bodies and ETags when upstream entry order changes, avoiding unnecessary new cache entries (thanks @xhwxt for [PR #105](https://github.com/saya-ch/dsh-mobile/pull/105)).
- Remove the original application-batch preload when the dedicated mobile page replaces that batch, preventing a duplicate multi-megabyte transfer. On WebView 151+, raise this app's HTTP cache quota to at least 64 MiB so large versioned scripts can be reused after a cold start; older WebViews retain their default policy (thanks @xhwxt for [#107](https://github.com/saya-ch/dsh-mobile/issues/107)).
- Extend source-contract and isolated browser-startup checks to DSH `0.1.7-rc.2`, alongside `0.1.7-alpha.2` and `0.1.7-rc.1`.
- Add opt-in `excludedClientModules` for mobile-only boot slimming. Exact package ids are checked against the live graph; boot-critical entries and modules still required by retained entries are refused. The default graph, desktop page, and stock frontend remain unchanged (thanks @xhwxt for [#108](https://github.com/saya-ch/dsh-mobile/issues/108)).
- Let the right sidebar fill the phone viewport instead of clipping file and plugin panels behind a narrow overlay edge; keep the wide-screen column layout and a reachable collapse control.
- Keep the on-screen keyboard closed when opening the composer Add menu, without affecting other listbox controls (thanks @ayiejosh for [PR #109](https://github.com/saya-ch/dsh-mobile/pull/109)).
- In the Android App, use plain Enter to add a draft line when the on-screen keyboard is visible and no hardware keyboard is attached; retain DSH's original Enter behavior for browsers, unknown keyboard state, menus and IME composition (thanks @ayiejosh for [PR #110](https://github.com/saya-ch/dsh-mobile/pull/110)).
- Clear the Android page-load timer when WebView reports the same root document with a normalized URL, preventing a completed load from becoming a delayed false timeout. After native session renewal, keep a live DSH WebView instead of rebuilding it; reload only when the document is unavailable, and bound repeated renderer-crash recovery.

## 0.4.6 - 2026-09-24

- Use the configured HTTP proxy as a second, bounded remote-health probe only when the direct probe fails. The diagnostic respects `NO_PROXY`, reports proxy-only reachability as a warning rather than proof that a phone can connect, and retains the direct result if both routes fail (thanks @abworks-dev for [PR #99](https://github.com/saya-ch/dsh-mobile/pull/99)).
- Add a zero-SSH path for attaching to an existing frps without installing, changing, or restarting it. Users can choose a publicly trusted Caddy HTTPS entry through a loopback-only HTTP vhost, or a raw TCP entry whose self-signed gateway CA the 0.4.6 Android app pins during pairing. The latter uses a public IPv4 address and a finite-lived CA and leaf; older apps cannot use this entry (thanks @liudasheng for [PR #100](https://github.com/saya-ch/dsh-mobile/pull/100)).
- Require a CA-bound `dsh2` pairing key for self-signed ingress, prevent saved FRP tokens from being returned to page scripts, retain the CA identity across restarts, and renew the ingress leaf without replacing its CA.
- Keep Node-only imports out of the built mobile client so DSH can activate the App frontend; add a build check for this regression.
- Resolve Windows `whoami.exe` and `icacls.exe` from the system directory rather than `PATH`, fixing activation when Git for Windows places GNU tools first (thanks @jueruibo for [#101](https://github.com/saya-ch/dsh-mobile/issues/101)).
- Restore provider-specific recovery guidance in remote diagnostics for the supported error codes across all three languages; remove an unused Android restore-target ordering path without changing paired-device startup.
- Add an isolated DSH browser check for both 0.1.7-alpha.2 and 0.1.7-rc.1 that pairs a test client, mounts the mobile layout, and requires a workspace baseline over the authenticated `/api/remote.mux` WebSocket.
- Bound FRP discovery probes through the complete response body and reject bodyless HTTP statuses, so stalled or malformed public endpoints cannot leave startup pending indefinitely or throw from the response callback.

## 0.4.5 - 2026-09-23

- Support the document-relative plugin URLs introduced in DSH 0.1.7 without weakening the same-origin `/plugins/` check. This fixes mobile boot batches returning `502 upstream_unavailable`; local and remote gateways were verified against DSH 0.1.7-alpha.2 (thanks @miqian-nomad for [#97](https://github.com/saya-ch/dsh-mobile/issues/97)).
- Keep failed revisioned plugin scripts and hashed assets on `no-store` instead of caching their 404 responses as immutable for a year (thanks @abworks-dev for [PR #98](https://github.com/saya-ch/dsh-mobile/pull/98)).
- Guard WebSocket upgrade sockets before asynchronous authentication so disconnects during reconnect cannot emit an unhandled socket error (follow-up to [#95](https://github.com/saya-ch/dsh-mobile/issues/95)).
- Give Android connection restoration an exit after a short wait: direct-start Retry stays bound to that paired computer, while manual and legacy flows offer the Device list without retrying a different computer. Existing credentials remain intact (thanks @sznyhgm for [#96](https://github.com/saya-ch/dsh-mobile/issues/96)).
- Restore the task-notification permission entry in the Android App's DSH General settings without bringing back the hidden native toolbar; the action uses the exact-origin, main-frame native bridge and has Chinese, English, and Italian copy.
- Align development dependencies and optional peer ranges with DSH 0.1.7-alpha.2, and use the producer-owned message source for `/mobile` guidance.

## 0.4.4 - 2026-09-20

- Keep DSH running if mDNS response callbacks, the multicast-dns emitter, or the already-bound UDP discovery socket reports a network error. LAN discovery records the degraded channel and logs the error code while the authenticated HTTP and WebSocket gateway remains available (thanks @KMGTPEZY for [#95](https://github.com/saya-ch/dsh-mobile/issues/95)).
- Accept pinned cpolar and cloudflared component downloads when a proxy omits `Content-Length`, and stop reading as soon as the response exceeds the pinned size.
- Credit community PR authors, including work adapted after a PR was closed, and every historical issue author by contribution type in [CONTRIBUTORS.md](CONTRIBUTORS.md), separately from GitHub's commit-based Contributors panel.

## 0.4.3 - 2026-09-19

- Support Linux for the Funnel, cpolar and cloudflared remote providers, including x64 and arm64 Funnel host binaries.
- Stay compatible with DSH 0.1.6-alpha.2 (plan-review without scroll marker).
- Split oversized mobile boot batches so profiles with heavy client bundles (e.g. a 21 MB office viewer) boot on phones again: the layout batch is chunked under a 16 MiB budget, single bundles at or above the per-entry cap pass through on their own `/plugins` row, and pass-through fetches get the same bounded transient retry the merged assembly already has (thanks @abworks-dev for PR #91).
- A saved LAN interface that is not connected (e.g. after switching from Wi-Fi to Ethernet) no longer fails the whole DSH boot: mobile access logs a warning, stays dormant with its refresh poller armed, and recovers on its own when the adapter returns. Genuine config/TLS errors still fail loudly (thanks @1624318455 for PR #93).
- Correct the merged boot-batch separator accounting and mark the Linux Funnel binaries executable so the license/binary check passes in CI.

## 0.4.2 - 2026-09-16

- Add an Own reverse proxy provider under Remote → Self-hosted for an existing user-managed HTTPS proxy. It provides a separate authenticated private HTTP origin (default 3444), strict private bind/source-CIDR validation, custom public HTTPS ports, local configuration and safe settings-only purge (thanks @xingleiwu for PR #84).
- Distinguish backend listening from unverified public HTTPS/certificate/WebSocket reachability, with localized setup, errors and diagnostics; retain the existing LAN gateway, remote pairing and Android protocol.
- Cover the HTTPS proxy → private HTTP origin → DSH path with real loopback pairing, authenticated HTTP and WebSocket tests, including Host/Origin/forwarded-header rejection and LAN independence.
- Permanently remove revoked devices from durable storage and the desktop list, terminate their active Sessions, and compact legacy `revokedAt` rows on startup. Deleted credentials are rejected as `authentication_failed`; no revocation tombstones are retained. An offline revoked device is therefore re-paired rather than shown as revoked when it reconnects (thanks @xingleiwu for PR #85).
- Load a bundled Iterator compatibility script before DSH boot on the dedicated mobile frontend, preventing `Iterator is not defined` on WebViews without Iterator helpers. The script is served locally behind the existing gateway authentication and uses feature detection to preserve or repair native helpers without weakening CSP or dropping script nonces (thanks @xingleiwu for PR #86).
- Add a cloudflared remote provider (Windows x64) in two modes. The pinned official client is downloaded from the official release page and SHA-256 verified only after confirmation, is launched with automatic updates disabled, and does not add a system service, startup item, registry entry, or PATH entry. **Quick mode** needs no account, token, or DNS record: cloudflared allocates a temporary `*.trycloudflare.com` address, which the gateway validates before adopting it — including rejecting the reserved control-plane hosts the banner can print first, such as `api.trycloudflare.com`, which would otherwise have put Cloudflare's API in the pairing QR code. **Named mode** uses a connector token, a public hostname, and a local forward port: the hostname stays the same across restarts, the token is stored only in the DSH Mobile private directory and handed to cloudflared through `TUNNEL_TOKEN` rather than the command line, and it is never returned to any client. Because Cloudflare routes the hostname to that exact port, the port is bound as configured and a taken port is reported as a hard failure instead of silently moving; readiness comes from the connector's own `Registered tunnel connection` line, since a named tunnel prints no banner. Switching back to a quick tunnel removes the stored token.
- Let the Android app classify `*.trycloudflare.com` as a supported remote tunnel host, so a scanned cloudflared pairing link selects remote access on its own instead of being rejected while no flow has been chosen yet. A named tunnel uses a domain the operator owns, which the app cannot classify by itself, so it is accepted only while the Remote flow is active. Both require an app build that includes this change; earlier builds still pair from the Remote access flow.
- Keep the mobile gateway usable when its broadcast discovery socket cannot bind the UDP port: Windows keeps separate TCP and UDP port-exclusion tables, so the port the operating system handed the TCP listener can be refused for UDP, and another process may already hold it. Discovery now degrades on its own while mDNS, HTTP and WebSocket service continue, instead of failing the whole listener.
- Make the remote provider chooser readable now that it offers three providers: the cards list one per row instead of leaving the third orphaned in half a row, the card description — the copy that decides the choice — is no longer the smallest text in the panel, and the destructive inline actions are no longer its smallest targets.
- Fix the on-demand component download, so the cloudflared component can actually install: a pinned GitHub release URL answers with a redirect, and the downloader refused every redirect, which failed the install in under a second with `TypeError: fetch failed` and no bytes transferred. One redirect hop is now followed after validating its scheme and a release-asset host, and a transport failure is retried once, because a 55 MB transfer through a TUN proxy can reset mid-stream.
- Keep a failed provider action readable: the status line now holds its message through the repaint that follows, instead of being replaced by the server snapshot within a frame, which made a failed download look like a click that did nothing.
- Replace the panel's hardcoded colours and its smallest type with DSH tokens and one 11px floor, and reduce interactive targets to two tiers (36px inline, 44px primary). An earlier attempt at the colour work referenced four DSH aliases that do not exist, so every var() fell back to its light literal and the dark theme never adapted; the panel now uses the real border-l1/l2/l3 and state tokens, and a guard test parses the stylesheet so a stray brace can no longer silently drop declarations.
- Show a failed provider request in the user's own language. A rejection carries its error code, and the panel stringified the whole error, so a rejected tunnel hostname or a failed component download printed the raw code in every locale while the translated sentence sat unreachable; provider failures now resolve through one code-to-copy table.
- Keep broadcast discovery observable when its UDP port cannot be bound: the failure is reported through the management status and logged once at startup, instead of vanishing while the phone simply cannot find the computer. A missing bundled mobile asset is reported the same way rather than appearing only as a failed subresource.
- Never let the compatibility bundle break the mobile frontend. An index without a script tag used to fail the whole page, markup inside an HTML comment was accepted as the injection point (so the fix silently never ran), and an already-injected bundle went unrecognised when the document used single quotes.
- Reserve DSH's own WebServer port (3080) for the reverse-proxy backend and keep that port in the unprivileged range, matching the LAN gateway reservation that already refused 3443.
- Export the cloudflared tunnel configuration surface so installation tooling can pre-seed a named tunnel through the same validated path instead of writing JSON by hand.
- Document that a named tunnel must be scanned from inside the app's Remote flow, and that device credentials are bound to their exact origin, so moving a remote channel to a fixed hostname requires pairing the phone again.
- Reorganize the shipped guides into a bilingual index and remove their broken relative links.

## 0.4.1 - 2026-09-15

- Allow the desktop Mobile access admin API and sidebar control on RFC1918 and IPv4 link-local Host values when the TCP peer remains loopback, so headless Linux hosts and LAN reverse proxies can open DSH Web without a localhost-only browser. Public IPs, CGNAT, and arbitrary DNS names stay rejected. The dedicated Mobile HTTPS listener remains the phone surface (thanks @xingleiwu for PR #79).
- Let the proxied DSH GUI frame its own same-origin surfaces and embed external http(s) and blob: pages, so the right-sidebar browser tab, the HTML/diff previews, and the PDF preview work over LAN and remote access; gateway-owned login, pairing, and JSON responses keep refusing every frame (thanks @idoall for PR #77).
- Bound advisory operating-system route inspection so a slow Windows network query falls back to explicit network selection instead of holding the local setup page open.
- Keep Android CI and release setup limited to currently available SDK packages so APK verification is not blocked by the retired `tools` package.
- Require a same-origin `Origin` header on every mutating desktop management request, including clients that omit Fetch Metadata, so private-Host reverse proxies cannot bypass the browser CSRF check.
- Accept the DSH conversation scroll marker wherever it lives under the conversation skeleton, keeping the compatibility gate valid when upstream extracts the body into a separate component.
- Allow HTTP iframe sources for compatibility while showing a localized warning that unencrypted pages can be altered and should not be used for sensitive work.
- Fix mobile extension Host actions that sent JSON without an explicit content type, which caused every `api.host.invoke()` call to return `415 unsupported_media_type`.
- Accept callable Schemastery input schemas as well as existing `parse(value)` adapters for extension actions, so documented `api.schema.object(...)` inputs are validated and normalized before `run()`.
- Update the development peers and source compatibility gate for DeepSeek Harness `0.1.6-alpha.1`: the checker follows extracted conversation/composer markers and the named global transport hook without weakening the Host-trust or authenticated RPC checks.
- Correct bilingual navigation and historical issue links, clarify Android task-reminder versus browser-notification behavior, and add a complete English self-hosted FRP guide without changing runtime behavior.

## 0.4.0 - 2026-09-14

- Add multi-device management to the Android app: migrate existing LAN and remote credentials, show each paired computer with its Origin and HTTPS reachability state, connect the most recently used valid device on direct startup, and provide list, rename, re-pair, delete, and launch-behavior controls.
- Complete plugin-side localization for Chinese, English, and Italian, including diagnostic report copy, browser pairing pages, and reauthentication guidance selected from `Accept-Language`; Android resources remain key-complete across all three supported locales.
- Use a bounded session-free native probe for list reachability checks, with a renewal fallback for older plugins so status refreshes cannot evict an active DSH session.
- Preserve a local row after computer-side revocation, stop automatic retries for revoked credentials, and expose a short-lived undo action for local deletion without restoring a computer-side authorization.
- Follow the DSH conversation's actual nested scroll container when showing or hiding the Android toolbar, keeping task-notification settings reachable on current DSH Web layouts.
- Let cpolar choose its default route instead of forcing `cn`: the plugin no longer passes `-region`, so cpolar selects its own tunnel server. No profile or environment setting exposes an explicit region.
- Add Android task-completion and pending-input reminders through authenticated Host events and the exact-origin native bridge; notification permission is enabled explicitly from the foreground app menu, lock-screen text stays generic, and each completed turn keeps a separate reminder (thanks @qzyqmzn for PR #75).
- Show and re-copy remote pairing links without invalidating the QR code's active one-time pairing window (thanks @qzyqmzn for PR #75).
- Detect plugin-market installations that have not completed LAN setup, prevent the loopback-only `127.0.0.1` fallback from being presented as phone access, and provide a localized in-panel network picker that creates private TLS material and LAN-only Windows firewall rules after explicit confirmation. The configured gateway starts after one DSH restart (thanks @cangming99 for the report).
- Keep native DSH file selection in the composer Add group, add only camera capture there, and reuse the native menu-row styling for the mobile action.
- Add a native-app-only Switch computer action to the WebView's DSH General settings page, keeping the Android device-list settings and DSH content toolbar focused on their own controls.
- Hide the Android shell toolbar above the WebView so DSH occupies the full safe viewport; the system status-bar color continues to follow the page background.

## 0.3.16 - 2026-09-12

- Provide legacy dsh-web community pane markers and a collapsed-rail marker on the dedicated layout so DOM-mounting plugins such as `@linxin666/dsh-client-ui-task-board` can inject their sidebar entry and panel (thanks @idoall for PR #67).
- Preserve native rightbar track/fullscreen requests while shrinking or overlaying the panel whenever docking would leave less than 400 px for the conversation. The dedicated layout no longer consumes the retired Better Sidebar width variable (thanks @idoall for PR #66).
- Follow the active DSH WebServer port for LAN and remote proxy authentication, including managed and legacy setup files that saved an older 3080 upstream. The independently configurable Mobile HTTPS listener remains unchanged (thanks @CharlesLueng for #68).
- Limit the full-width question and plan-review adaptations to screens at most 600 px wide so desktop remote browsers retain DSH's native card width (thanks @idoall for #64).

### Contributors

- @idoall contributed PRs #66 and #67 and reported #64: responsive rightbar docking, legacy dsh-web community pane compatibility, and the question-card reproduction.
- @CharlesLueng reported #68 and identified the custom DSH Web port path that still targeted the saved default upstream.

## 0.3.15 - 2026-09-11

- Support the DeepSeek Harness 0.1.5 keyed `main` panel, root `panelInfo` hook, navigation lifecycle, and root right sidebar while retaining the earlier `conversation` and `details` paths.
- Recover mobile boot batches from transient upstream resets with bounded retry, lower concurrency, and one request-independent assembly shared by concurrent clients; proxy DSH installations that disable browser launch-token authentication (thanks @longisland-icetea for PRs #59 and #60).
- Synchronize Mobile drawer dismissal with the DSH 0.1.5 right-Sidebar state, and keep the wide-screen right panel non-modal so its scrim cannot cover the composer (thanks @idoall for reporting #62).
- Keep the injected drawer backdrop and transient toasts out of wide desktop document flow while preserving the narrow overlay behavior (thanks @longisland-icetea for PR #63).
- The gateway now proxies the DSH desktop UI's sidebar terminal by default: its upgrade path (`/sidebar/ws/terminal`, first-party DSH surface, renderer-v2) joins the built-in WebSocket allow-list, so pairing no longer fails with repeated `1006` when the terminal connects. Third-party plugin paths still require one-click approval in the connection diagnostics.
- Let the mobile-access entry share the desktop footer-action row, preserve the compact rail target, and separate folded or expanded reasoning from the reply (thanks @IvyC-zz for reporting #58).
- Declare DSH 0.1.5 prerelease peers, align the development toolchain with rc.2, and update `js-yaml` to the compatible security fix 4.3.2.
- Follow cpolar public-origin rotations by rebuilding the authenticated gateway on the existing loopback port. Android identifies an expired temporary cpolar address, opens the remote scanner directly, and never sends a stored device token to a different QR-provided Origin; the new Origin is accepted only through one-time pairing.
- Allow up to 120 seconds for an authenticated cpolar page to finish its first load while retaining the 15-second LAN and 30-second other-remote budgets. ADB and Chrome DevTools reproduced a valid 200 response whose 4.41 MB compressed DSH 0.1.5 boot module needed 88 seconds over the free route; the App now lets that transfer finish instead of misreporting the healthy tunnel as unreachable.
- The 0.1.5 LAN path was first verified on rc.1 by @idoall; current compatibility checks target rc.2. See [the verification record](docs/DSH_0.1.5_LAN.md).

### Contributors

- @longisland-icetea contributed PRs #59, #60, and #63: browser-auth-disabled proxying, the DSH 0.1.5 layout and boot-batch adaptation, and the wide-screen scrim fix.
- @idoall contributed PR #61's LAN verification and documentation, and provided the detailed right-Sidebar state report in #62.
- @IvyC-zz provided the terminal and mobile UI reproductions in #58.

## 0.3.14 - 2026-09-08

- The panel's “Update plugin” action now shows a preview card first: the latest release notes (fetched from the GitHub releases API, graceful fallback when unavailable) plus fixed upgrade notices (restart DSH after installing; apps and paired devices need no re-pairing; check the README compatibility table when unsure about the desktop version), then explicit Update now / Not now buttons. Notes are served from the release itself, so a user on any older plugin version sees the current guidance before updating.
- Fixed a regression in 0.3.13: its layout adaptation tracked the harness master branch (which renamed the right details seat to `rightbar`), but the published 0.1.3-alpha.2 host still exposes `details` — so on real hosts the mobile right panel rendered empty. The layout now registers and renders both seat names (`details` with the legacy empty owner share, `rightbar` with resolved column geometry), so the right panel works on 0.1.3-alpha.1, the published 0.1.3-alpha.2, and the master contract alike. The compatibility check still asserts the master (`rightbar`) contract.

## 0.3.13 - 2026-09-08

- Third-party WebSocket approval is interception-driven and generic: whenever a plugin's WebSocket connection is blocked, the diagnostics view groups the rejected paths by directory with attempt counts and offers per-path or allow-all approval, behind the same local-admin trust as pairing, and both the sidebar entry and the in-panel diagnostics button carry a red badge until reviewed. Manual path entry is tucked under an “advanced” disclosure that most users never need to open (thanks @idoall for reporting #47). Badge changes are announced to screen readers and the disclosure has a visible focus ring.
- Panel polish: number the FRP VPS deployment group as step 2, restyle its deploy-changes list, align the path input with sibling fields, and auto-expand the VPS group until FRP is configured.
- Adapted to DeepSeek Harness 0.1.3-alpha.2: the front-end layout contract renamed the right details slot from `details` to `rightbar` and now hands the occupant resolved column geometry; the mobile layout registers and renders the slot under its new name with the real width, viewport, and eligibility values. The mobile page requires a host exposing the `rightbar` seat — 0.1.3-alpha.2 or later.

## 0.3.12 - 2026-09-07

- Document remote notification limits: browser permission is per origin, OS toasts stay on the computer, and server-side channels (e.g. dsh-messager webhooks) are the reliable push path to the phone (thanks @idoall for reporting #46). No code change since 0.3.11.

## 0.3.11 - 2026-09-07

- Sync the browser tab title with the current session on the dedicated layout, matching the stock behavior (thanks @idoall for reporting #45).
- Allow installed plugins' WebSocket endpoints through the gateway via admin-approved exact paths (e.g. `/sidebar/ws/terminal`), managed in the remote panel behind local-admin trust; built-in DSH paths keep working and everything else stays blocked (thanks @idoall for reporting #47).
- Document remote notification limits: browser permission is per origin, OS toasts stay on the computer, and server-side channels (e.g. dsh-messager webhooks) are the reliable push path to the phone (thanks @idoall for reporting #46).

## 0.3.10 - 2026-09-07

- Keep the workspace sidebar open on desktop-sized viewports (≥900px): the dedicated layout docks it as a persistent panel that survives reconnects and no longer auto-closes after selecting a session, and the dimming scrim only covers the narrow overlay drawer and details panel. Narrow screens keep the overlay drawer behavior unchanged (thanks @idoall for reporting #42).
- Declare storefront screenshots (`screenshots.json`) so plugin markets show a curated order: repository hero, LAN pairing, remote access, and two mobile UI shots.
- Verify the mobile frontend, connection, and trust contracts against DeepSeek Harness 0.1.3-alpha.1 through the existing upstream-source CI gate; no compatibility code change was required.

## 0.3.9 - 2026-09-04

- Add one-click VPS deployment for self-hosted FRP (PR #38, thanks @qzyqmzn): fill in the SSH user, port, and key in the control panel and the plugin installs frps, Caddy, firewall rules, and a Let's Encrypt IP certificate over pinned SSH with user-confirmed host fingerprints. Server-side cleanup removes only DSH Mobile-owned artifacts through a reviewable uninstall script. Public IPv4 origins are accepted on both the panel and the Android app.
- Improve the `/mobile` customization command: inject the current mobile customization state (whether `mobile.css` / `mobile.js` exist and which extensions are installed) into the agent guide so earlier work is not overwritten blindly, teach the agent how to restore the built-in default appearance by removing those files, and require syntax and schema self-checks before it reports completion.
- Verify the mobile frontend, connection, and trust contracts against DeepSeek Harness 0.1.2-alpha.5, 0.1.2-rc.1, and 0.1.3-alpha.1 through the existing upstream-source CI gate; no plugin code change was required. Extend the DSH peer ranges with the `^0.1.3-0` family so fresh installs resolve against 0.1.3 prereleases.
- Shrink the composer dock stats strip on phones and link the community WeChat Mini-Program client in the README (thanks @StrawberryAO). Existing 0.3.3-0.3.8 Android apps and paired devices remain compatible.

## 0.3.8 - 2026-09-03

- Preserve the WeChat Mini-Program compatibility changes contributed in PR #34 by @StrawberryAO while deriving an unset upstream from the active DSH WebServer port. Standalone Web defaults, Desktop's configured port, and Desktop's bind-conflict retry port therefore use the same proxy target.
- Accept the observed `allowed-origin,undefined` WebSocket Origin form while rejecting mixed values that include an untrusted Origin.

## 0.3.7 - 2026-09-02

- Fix the Windows DSH Desktop startup failure reported in [#22](https://github.com/saya-ch/dsh-mobile/issues/22): capture subprocess output through the callback API instead of relying on `execFile` promisify metadata that a host wrapper may omit. Thanks @XChen446 for the precise 0.3.6 stack trace.
- Apply the same output handling to Windows SID resolution, private-file ACLs, route selection, and firewall diagnostics/setup. Invalid SID output and ACL failures still reject the operation; a failed SID lookup can be retried and Windows permission commands have bounded execution time.
- Retain the 0.3.6 removal of the exact DSH version allowlist. Existing 0.3.3-0.3.6 Android apps and paired devices remain compatible; the 0.3.7 APK updates version metadata only.

## 0.3.6 - 2026-09-02

- Remove the fixed DeepSeek Harness version allowlist from plugin startup and npm peer metadata. A compatible future DSH release can now load without waiting for DSH Mobile to enumerate its exact prerelease version.
- Verify the mobile frontend and trust contracts against DSH 0.1.2-alpha.3 and 0.1.2-alpha.4, while retaining the upstream-source CI gate that rejects actual interface changes instead of version-number changes.
- Keep the pairing protocol and Android behavior unchanged; existing 0.3.3-0.3.5 apps and paired devices remain compatible.

## 0.3.5 - 2026-09-01

- Fix [#26](https://github.com/saya-ch/dsh-mobile/issues/26): prevent mobile startup from remaining on “Loading plugins” over LAN or remote access when DSH sends the WebSocket upgrade response and initial snapshot together. The gateway now preserves that snapshot without relaxing its 16 KiB response-header limit. Thanks @oliverwan97 for the detailed report.

## 0.3.4 - 2026-08-31

- Support DeepSeek Harness 0.1.2-alpha.2, including its remote-backed settings dependencies. Initialize authenticated mobile trust before the API gateway caches Host facts, while retaining support for earlier declared DSH versions.
- Reuse the in-page directory picker supplied by Windows DSH Desktop, avoiding duplicate `directoryPicker` registration while retaining mobile workspace selection in the standalone Web profile and on other platforms.
- Align the Mobile Access sidebar action with the native Settings row, including spacing, theme-aware vector icons, keyboard focus, and expanded-state accessibility.
- Resolve plugin updates against the active Desktop profile instead of falling back to the Web profile; disable updates when the Desktop profile cannot be identified.
- Keep the pairing protocol and Android behavior unchanged; existing 0.3.3 apps remain compatible with this plugin update.

## 0.3.3 - 2026-08-30

- Add an advanced self-hosted FRP provider for users who already operate a VPS and public domain, without modifying DeepSeek Harness or expanding the default remote setup.
- Generate one restricted frps and Caddy template, manage only a pinned official `frpc` binary, and expose no arbitrary FRP configuration, TCP/UDP proxy, service installation, PATH entry, or startup task.
- Keep the FRP HTTP vhost on VPS loopback, reject a publicly reachable plaintext vhost, and mark the connection ready only after the public HTTPS discovery endpoint returns this computer's exact DSH Mobile installation identity.
- Add an accessible four-step desktop setup, localized status and diagnostics, complete local cleanup, and Android support for explicitly paired custom HTTPS remote domains. Older supported apps remain usable with LAN, cpolar, and Tailscale; custom domains require app 0.3.3 or later.
- Pin FRP 0.70.1 downloads for Windows, Linux, and macOS on x64 and arm64, with official-origin, exact-size, SHA-256, archive-path, executable-version, and private-storage checks.
- Add version-aware plugin update and Android download entries, while rejecting non-registry update sources and preserving the current DSH process on update failure.
- Reorganize remote setup, keep settings in mobile layout when session content contains lookalike panels, and correct dark-mode action and remote-card contrast.
- Serialize remote-provider changes, complete process-tree cleanup, and harden Android authentication, same-origin downloads, dark-theme surfaces, release signing, and package-size checks.

## 0.3.2 - 2026-08-29

- Special thanks to @JackRushante for [#16](https://github.com/saya-ch/dsh-mobile/pull/16): the secure Android media bridge, image attachments, localization foundation, bounded extension requests, and Funnel lifecycle hardening. This release retains all four original commits and their author metadata.
- Move image selection and camera capture into a dedicated top row of the composer command menu, without focusing the message editor.
- Push extension and `/mobile` changes to authenticated phones immediately, while retaining bounded polling as a network-recovery fallback.
- Bind each mobile UI to its matching Host, script, style, and asset generation; retain the previous Host through a bounded refresh window, fail closed on client activation errors, and tighten scoped requests against encoded path traversal.
- Bound long-running Android picker and camera interactions, release temporary provider grants across success, cancellation, timeout, rotation, and Activity teardown, and retain compatibility with supported WebView releases.
- Split mobile language dictionaries into dedicated modules; make native Android screens follow the system locale in Simplified Chinese, English, or Italian; make plugin-owned Web UI follow DSH's selected locale; and retain Italian resources for future DSH support.
- Correct the mobile extension and Funnel documentation, and record the Android runtime libraries shipped with the app.

## 0.3.1 - 2026-08-28

- Credit @BlueandwhiteXD ([#15](https://github.com/saya-ch/dsh-mobile/pull/15)) for the Android keyboard inset report and fix incorporated into the 0.3 mobile layout.

## 0.3.0 - 2026-08-28

- Add one-click connection diagnostics for versions, LAN gateway, network interface, Windows firewall, and the selected remote provider, with a sanitized report for support requests.
- Publish compatibility metadata separately from the stable discovery protocol so the Android app can distinguish app, plugin, and protocol mismatches.
- Keep the connection chooser interactive during background restoration, race saved LAN and remote trust, reuse trust after remote address changes, apply remote-aware timeouts and single-flight refresh backoff, and privately cache revisioned assets for faster reopening.
- Preserve fallback discovery when Android 13+ nearby Wi-Fi permission is declined, and provide concise guidance for QR, pairing, session, rate-limit, and service failures.
- Forward authenticated DSH and plugin mutations with CSRF protection, restoring mobile plugin-market and other non-GET actions.
- Coordinate Android and Web status-bar and safe-area behavior, keep settings actions readable on narrow screens, and refresh the app icon.
- Support DeepSeek Harness 0.1.2-alpha.1, including its `/api/remote.mux` state channel and batched renderer boot, so Workspaces, model selection, sessions, and community plugins remain available on mobile.
- Compress dedicated mobile boot batches and harden Android WebView origin checks, reducing remote startup transfer while avoiding background-thread WebView access.

## 0.2.2 - 2026-08-27

- Detect LAN and remote pairing links automatically after a QR scan, independent of the currently selected connection page.
- Clarify QR, network, firewall, certificate, and pairing failures so users can identify the shortest recovery path.

## 0.2.1 - 2026-08-25

- Add a stable Android app download entry to the desktop Mobile Access panel.

## 0.2.0 - 2026-08-24

- Add independent LAN and remote access flows with separate paired-device stores.
- Add optional Tailscale Funnel and managed cpolar remote providers.
- Restore saved Android connections automatically and improve mobile loading over limited links.
- Page older session history on demand and compress eligible gateway responses.
- Build the pinned Funnel host from source and publish checksums, an SBOM, and third-party notices.

## 0.1.4 - 2026-08-23

- Keep the plugin compatible with DeepSeek Harness 0.1.1.
- Continue mobile layout, safe-area, composer, settings, and interaction improvements.
- Restore bounded native response reads on Android 10 through 12.
- Publish Android releases as reproducible, signed release builds instead of temporary debug builds.
- Preserve the existing mobile protocol so older app builds can continue using the updated plugin; switching from the previous temporary Android signature requires one uninstall and re-pair.
- Refresh CI actions, Android lint coverage, build tooling, and maintenance documentation.

## 0.1.3 - 2026-08-23

- Added DeepSeek Harness 0.1.1 compatibility.
- Improved mobile layout and interaction behavior.
