# Architecture and security model

[简体中文](ARCHITECTURE.md) · [Back to README](README.md)

This document describes the HarmonyOS client internals and security boundaries for maintainers and device acceptance. Features, build commands and the acceptance checklist are in [README.md](README.md).

> Status: this client is an **unreleased community preview** (`0.1.0-alpha.1`, minimum HarmonyOS 6.0.0 / API 20). It has no published download links, no release tag, no release track, and **no physical-device acceptance yet**. It does not advance the plugin (`v*`), Android (`android-v*`) or Windows (`windows-v*`) release tracks.

## Layers

```mermaid
flowchart TB
  subgraph UI["UI views (ArkUI)"]
    Entry["EntryAbility"] --> Index["Index (thin coordinator)"]
    Index --> Home["HomeView"]
    Index --> Pair["PairView"]
    Index --> Settings["SettingsView"]
    Index --> WebPage["GatewayWebPage"]
    WebPage --> Bridge["WebBridgeController"]
  end

  subgraph Services["Native services (API 20)"]
    DevStore["DeviceStore (HUKS AES-256-GCM)"]
    SetStore["SettingsStore"]
    Log["ClientLog"]
    GwClient["GatewayClient (RCP)"]
    Cookies["SessionCookies"]
    Lan["LanDiscovery (UDP / HTTPS)"]
    Downloads["DownloadManager"]
  end

  subgraph Policy["Portable policy and models (zero @kit.* imports)"]
    AppVer["AppVersion"]
    GwPol["GatewayPolicy"]
    BrPol["BridgePolicy"]
    LogPol["ClientLogPolicy"]
    Trust["CertificateTrust / SslRequestTracker"]
    Async["BoundedBodyCollector / OperationGate / RequestOwner / SerialQueue"]
    Models["PairingModels / SettingsModels"]
  end

  subgraph Platform["Platform APIs and remote gateway"]
    Sys["HUKS / RCP / ArkWeb / UDP / DocumentViewPicker"]
    Gateway["DSH Mobile Gateway (HTTPS / WSS)"]
  end

  Bridge <-->|"exact-origin WebMessagePort"| WebPage
  UI --> Services
  Services --> Policy
  Bridge --> BrPol
  Services --> Sys
  GwClient --> Gateway
  WebPage --> Gateway
  Lan --> Gateway
```

The portable policy and model layer contains zero `@kit.*` imports and is executed directly under Node by Vitest through `tests/harmony-arkts-loader.ts`, so repository unit tests exercise the actual production logic rather than a duplicate copy.

## Module map

### Single source of truth for version

`0.1.0-alpha.1` (`versionCode: 1000000`, `USER_AGENT = 'DSHMobileHarmonyOS/0.1.0-alpha.1'`) is aligned across four files and verified by `scripts/check-harmony-project.mjs`:

- `apps/harmony/AppScope/app.json5`
- `apps/harmony/oh-package.json5`
- `apps/harmony/entry/oh-package.json5`
- `apps/harmony/entry/src/main/ets/security/AppVersion.ets`

### Portable policy and models (`entry/src/main/ets/`, zero `@kit.*`)

| File | Responsibility |
| --- | --- |
| `security/AppVersion.ets` | Version string, platform label and `USER_AGENT` constants |
| `security/GatewayPolicy.ets` | Origin canonicalization, navigation/download policy, `RemoteHostPolicy` parity with all 18 non-routable IPv4 ranges, `parseConnectionInput`, `parseManualOriginInput`, `parseDiscoveryAnnouncement`, download filename/MIME resolution |
| `security/BridgePolicy.ets` | Exact-origin `WebMessagePort` protocol validation, UTF-8 byte limits, `HARMONY_CAPABILITIES`, `buildPageAdapterScript` with single-use `initToken` and exact-origin handshake |
| `security/ClientLogPolicy.ets` | Bounded 120-entry ring buffer with redaction for pairing keys, tokens, cookies, auth headers, fragments and 43-character opaque tokens |
| `security/CertificateTrust.ets` | CA validation, self-signed/validity/SHA-256 fingerprint helper decisions |
| `security/BoundedBodyCollector.ets` | Bounded response body collection and oversize rejection |
| `security/OperationGate.ets` | Concurrent operation gating and lifecycle coordination |
| `security/RequestOwner.ets` | Request ownership and stale-result isolation |
| `security/SerialQueue.ets` | Per-host and storage serialization queue |
| `security/SslRequestTracker.ets` | Concurrent SSL error callback tracking and single-settlement cancellation |
| `model/PairingModels.ets` | `mode`, `requiresCa`, `lastConnectedAt`, `deviceKey = mode + ':' + instanceId`, backward-compatible decode, reorder/rename/startup-selection/relative-time helpers |
| `model/SettingsModels.ets` | Theme (`system\|light\|dark`), language (`system` + 8 locales), display scale (`80–125`), `autoConnectLast`, `lastDeviceKey` |

### Native services (API 20, zero third-party OHPM deps)

| File | Responsibility |
| --- | --- |
| `entryability/EntryAbility.ets` | Loads settings, applies `setColorMode` and `setAppPreferredLanguage`, full-screen safe-area insets with `avoidAreaChange`, `setWebDebuggingAccess(false)`, `KeyboardAvoidMode.RESIZE` inside `loadContent` |
| `model/DeviceStore.ets` | HUKS AES-256-GCM encrypted preferences; fail-closed `DeviceStorageUnavailable`; `abortSession` on failed/interrupted sessions; `pending_cookie_origins_v1`; `deviceKey`-keyed upsert/remove/`saveOrdered` |
| `model/SettingsStore.ets` | Non-secret app preference persistence |
| `model/ClientLog.ets` | In-memory redacted diagnostic log container |
| `model/GatewayClient.ets` | Non-redirecting RCP client; bootstrap `/mobile-access/ca.cer` only for `remoteValidation: 'skip'`; unauthenticated `GET /mobile-access/discovery` probe; pinned `ValidationCallback` for private CA |
| `model/SessionCookies.ets` | Host-serialized installation and expiry of the four Session/CSRF cookie aliases |
| `model/LanDiscovery.ets` | `PairView`'s LAN scan currently executes bounded UDP broadcast `DSH_MOBILE_DISCOVER_V1`; a system-trusted `probeOrigin` helper for HTTPS `/mobile-access/discovery` is also available with no extra permissions |
| `model/DownloadManager.ets` | ArkWeb `WebDownloadDelegate`, short staging path (`<= 255` bytes), `DocumentViewPicker.save()`, and staging cleanup |

### Views and bridge

| File | Responsibility |
| --- | --- |
| `pages/Index.ets` | Thin coordinator for `HOME` / `PAIR` / `SETTINGS` / `WEB`, startup auto-connect, 15s status polling on `HOME`, rename dialog, 5s undo-delete while running credential removal and cookie expiry immediately, `auth.renew` and `mobile.switch-computer` |
| `view/HomeView.ets` | Paired-computer list, reachability status display, reorder/rename/delete actions |
| `view/PairView.ets` | Pairing link and manual origin entry, zero-permission `PasteButton`, system QR scan, LAN discovery, Tailscale/cpolar notices |
| `view/SettingsView.ets` | Theme, 8 languages + follow system, display scale (80–125%), auto-connect toggle, redacted client log viewer/copy/clear, about and bundled `THIRD_PARTY_NOTICES.txt` |
| `view/GatewayWebPage.ets` | Safe-area immersion, 2vp progress bar, theme-aware error overlay with Retry and Switch computer, `.darkMode`, `.textZoomRatio`, `WebBridgeController`, `DownloadManager`, `lastDocumentPath` persistence, back-handler preserving `accessStep(-1)`/`backward()` |
| `view/WebBridgeController.ets` | Exact-origin `WebMessagePort` controller for bridge actions, events and capability exposure |

### Resources, host recognition and checks

- Resources: 9 string dictionaries (`base`, `en`, `zh_CN`, `ja`, `ko`, `es`, `fr`, `de`, `it`), 130 keys each; light (`base/element/color.json`) and dark (`dark/element/color.json`), 13 tokens each; bundled `resources/rawfile/THIRD_PARTY_NOTICES.txt`.
- Host recognition: `src/client-platform.ts` recognizes `DSHMobileHarmonyOS/`, `HarmonyOS` and `OpenHarmony` before `Android`/`Linux`.
- Checks and CI: `scripts/check-harmony-project.mjs` (`npm run check:harmony-project`, wired into `npm run verify`), `tests/harmony-{gateway-policy,async-policy,product-policy,project}.test.ts` (including `apps/mobile/contract/url-policy-cases.json` parity), `scripts/build-harmony-linux.sh --build-mode debug|release|both` (default `debug`), and `.github/workflows/harmony.yml`.

## Security invariants

- **Minimal permission**: only `ohos.permission.INTERNET` is requested. System QR scanning and `PasteButton` do not grant the app persistent camera or clipboard-read permissions.
- **Private-CA bootstrap and pinning**: `/mobile-access/ca.cer` is the only request permitted to use API 18+'s `remoteValidation: 'skip'` bootstrap mode. Its response is bounded and must pass self-signed CA, validity and SHA-256 instance fingerprint checks before any authenticated request is sent.
- **Non-redirecting native requests and in-memory CA validation**: every native RCP request disables redirects (preventing pairing tokens from being forwarded elsewhere), loads the pinned CA in memory, and validates chain, hostname and validity via `ValidationCallback`.
- **Discovery is not trust**: unauthenticated `/mobile-access/discovery` carries metadata only. It is never a trust anchor and is never used as the reachability verdict for a paired computer.
- **Fail-closed encrypted storage**: `DeviceStore` stores records in HUKS AES-256-GCM encrypted preferences. Decryption failure raises `DeviceStorageUnavailable` instead of presenting an empty list or overwriting data; failed or interrupted HUKS sessions call `abortSession`.
- **WebView boundary**: top-level navigation is restricted to the exact HTTPS origin; `onSslErrorEvent` permits an exception only when `Untrusted`, matching the paired HTTPS/WSS authority, and chain/hostname/date validation against the saved CA succeeds; failing to clear old SSL decisions closes the page; `setWebDebuggingAccess(false)` is set by default.
- **Redacted logging and zero telemetry**: `ClientLogPolicy` keeps at most 120 in-memory entries and redacts pairing keys, tokens, cookies, auth headers, fragments and 43-character opaque tokens. The client has **no** crash reporting or Sentry integration and sends no telemetry.

## WebMessagePort vs javaScriptProxy decision

This client deliberately does **not** use `javaScriptProxy` or `registerJavaScriptProxy` to expose a global native object to web content. Instead, it establishes a channel over an exact-origin `WebMessagePort`:

- The adapter script emitted by `BridgePolicy.buildPageAdapterScript` uses a single-use `initToken` and an exact-origin handshake so an off-origin frame or duplicate injection cannot hijack the port.
- Every incoming message is validated against UTF-8 byte limits (`MAX_BRIDGE_MESSAGE_BYTES`) and schema rules.
- Exposed capabilities and actions are strictly limited to:
  - `clipboard.write`
  - `auth.renew` / `auth.renew.cancel`
  - `mobile.switch-computer`
  - `mobile.display-scale.get` / `mobile.display-scale.set`
  - `files.save.begin` / `files.save.append` / `files.save.finish` / `files.save.cancel`
  - `device.revoked`
  - `keyboard.subscribe` / `keyboard.state`
  - `page.background` / `page.scroll`
- Deliberately **omitted** capabilities: `clipboard.read`, `camera.capture`, `files.pick`, `notification.*`, `share`, `files.share`.

## Device key and cookie host scope

- **`deviceKey` (`mode:instanceId`)**: saved records are keyed by `mode + ':' + instanceId` so `LAN` and remote entries sharing an `instanceId` remain distinct instead of overwriting each other. Decoding stays backward compatible with older records, and the same key drives ordering, renaming, startup selection and `lastDeviceKey`.
- **Cookie host scope**: ArkWeb cookie host scope ignores ports, so the four host-only secure Session/CSRF cookie aliases are serialized per host. Once a batch begins it must complete rather than leave a new Session paired with an old CSRF token. Connecting to another gateway on the same host replaces that host's aliases; use distinct hostnames when two independent web sessions must stay alive simultaneously. Failed expiries are persisted in the encrypted `pending_cookie_origins_v1` retry list and cleared when fresh aliases are installed for that host.

## Download staging limit

- `DownloadManager` handles downloads via ArkWeb `WebDownloadDelegate`, writes to a short staging path `${cacheDir}/dsh-downloads/dsh-dl-<seq>.tmp` (`<= 255` bytes, avoiding filesystem failures from long or UTF-8-heavy suggested filenames), hands the file to the user through `DocumentViewPicker.save()`, and cleans up staging files afterward.
- Bridge-initiated saves (`files.save.{begin,append,finish,cancel}`) enforce `MAX_SAVE_BYTES` (8 MiB); filename and MIME resolution are handled by `GatewayPolicy.ets`.

## Unreleased and unverified boundaries

- There are currently no published downloads, no release tag, and no release track.
- `.github/workflows/harmony.yml` compiles both debug and release **unsigned** HAPs on API 20 Linux CLI `6.0.0.878`, runs `npm run check:harmony-project` and `tests/harmony-*.test.ts`, and retains only the `harmony-development-hap` artifact.
- Node tests execute the portable ArkTS policy, resource parity, manifest restrictions and static wiring; they do **not** execute ArkUI, HUKS, X.509, ArkWeb cookies, TLS or `DocumentViewPicker` on HarmonyOS.
- Physical-device or AGC cloud-debug acceptance has not been performed yet; see the checklist in [README.md](README.md#api-20-device-and-cloud-debug-acceptance-checklist).
