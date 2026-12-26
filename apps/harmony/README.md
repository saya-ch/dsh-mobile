# HarmonyOS HTTPS client (unreleased community preview)

[简体中文](README.zh-CN.md) · [Architecture](ARCHITECTURE.en.md)

This is an **unreleased community preview** (`0.1.0-alpha.1`), not a published DSH Mobile app. There are no published download links, no release tag, and no release track. It provides an ArkTS/ArkWeb client for the existing computer-side `dsh-mobile` gateway. It does not contain another DSH frontend, run a model, or replace the computer's tools and workspace.

> Status: **not yet verified on physical HarmonyOS hardware**. The minimum is **HarmonyOS 6.0.0 (API 20)**. Older ArkWeb callbacks do not expose the certificate chain for both main resources and WSS, so this project does not claim secure private-CA pairing there. Public-CA operation on older systems is likewise unverified.

## Scope

- **Four-view coordinator (`HOME` / `PAIR` / `SETTINGS` / `WEB`)**: `Index.ets` acts as a thin coordinator with startup auto-connect, 15s status polling on `HOME`, device renaming, 5s undo-delete (immediately removing local credentials and attempting cookie expiry), and `deviceKey` (`mode:instanceId`) so LAN and remote entries sharing an `instanceId` stay distinct.
- **Pairing and LAN discovery**: paste a complete `dsh1.`/`dsh2.` pairing link, enter a manual origin, use zero-permission `PasteButton`, scan with the system QR scanner, or discover computers via bounded UDP broadcast `DSH_MOBILE_DISCOVER_V1` (with Tailscale/cpolar notices). A system-trusted HTTPS `/mobile-access/discovery` probe helper (`GatewayClient.probeDiscovery` / `LanDiscovery.probeOrigin`) is also provided and never widens `/mobile-access/ca.cer` bootstrap skip.
- **Private-CA pinning and native authentication**: verify a private CA against the pairing key's instance fingerprint before sending credentials; reuse the existing native pair, renew and probe endpoints; encrypt device tokens and CA records with HUKS AES-256-GCM.
- **Exact-origin web session**: install the four host-only secure Session/CSRF cookie aliases and open the DSH mobile web page; keep top-level navigation on the exact HTTPS origin; include safe-area immersion, 2vp progress bar, theme-aware error overlay (Retry and Switch computer), `lastDocumentPath` persistence, and back-handler preserving `accessStep(-1)`/`backward()`.
- **Exact-origin `WebMessagePort` bridge**: uses a single-use `initToken` and exact-origin handshake with no `javaScriptProxy`/`registerJavaScriptProxy`. Only `clipboard.write`, `auth.renew`/`auth.renew.cancel`, `mobile.switch-computer`, `mobile.display-scale.{get,set}`, `files.save.{begin,append,finish,cancel}`, `device.revoked`, `keyboard.subscribe`/`keyboard.state`, `page.background`, and `page.scroll` are supported. `clipboard.read`, `camera.capture`, `files.pick`, `notification.*`, `share`, and `files.share` are deliberately omitted.
- **In-app downloads**: handled via ArkWeb `WebDownloadDelegate` through a short staging path (`<= 255` bytes), saved via `DocumentViewPicker.save()`, with staging cleanup afterward.
- **Locales, dark theme and settings**: 8 interface languages (`en`, `zh_CN`, `ja`, `ko`, `es`, `fr`, `de`, `it`) plus follow system, light/dark/system themes (13 color tokens each), display scale (80–125%), auto-connect toggle, redacted in-memory client log viewer/copy/clear, and About with bundled `THIRD_PARTY_NOTICES.txt`.
- **Host UA recognition**: `USER_AGENT` is `DSHMobileHarmonyOS/0.1.0-alpha.1`; `src/client-platform.ts` recognizes `DSHMobileHarmonyOS/`, `HarmonyOS`, and `OpenHarmony` before `Android`/`Linux`.

This preview does not include iroh transport, a background task service, voice permission, or persistent native notifications. See [ARCHITECTURE.en.md](ARCHITECTURE.en.md) for the layer diagram and module map.

## Privacy and security boundary

- Only `ohos.permission.INTERNET` is requested. System QR scanning and `PasteButton` do not grant persistent camera or clipboard-read permissions; web permission requests are denied.
- The complete pairing link and device token are secrets. Never include them in logs, issue reports, screenshots or test fixtures.
- `/mobile-access/ca.cer` is the **only** request allowed to use API 18+'s `remoteValidation: 'skip'` bootstrap mode. Its response is bounded and its self-signed CA, validity and SHA-256 instance fingerprint must pass before any authenticated request. There is no trust-all authentication or WebView mode.
- RCP uses the saved CA in memory, disables redirects for every native request, and uses `ValidationCallback` to validate the chain, hostname and validity period against that CA. It does not assume a leaf-key SPKI pin remains valid while gateway leaf keys rotate. Unauthenticated `/mobile-access/discovery` provides metadata only and never establishes trust.
- Saved device records are encrypted with HUKS AES-256-GCM. Decryption failure fails closed with `DeviceStorageUnavailable` instead of appearing as an empty list or overwriting data; failed or interrupted sessions call `abortSession`.
- SSL exceptions require `Untrusted`, the paired HTTPS/WSS authority and successful chain/hostname/date validation against the saved anchor. Other SSL errors are cancelled, and failure to clear an old SSL decision closes the page.
- Cookie host scope ignores ports, so alias batches are serialized per host; connecting to a different gateway on the same host replaces that host's aliases. Use distinct hostnames if two independent web sessions must remain alive at once. Failed expiries are persisted in an encrypted retry list (`pending_cookie_origins_v1`) and cleared once fresh aliases are installed for that host.
- The in-memory client log keeps at most 120 entries and redacts pairing keys, tokens, cookies, auth headers, fragments and 43-character opaque tokens. The client has **no** crash reporting or Sentry integration and sends no telemetry.
- Removing a record only deletes the local encrypted credential. Revoke the device on the computer's Mobile Access page to revoke access.
- No signing private key, real CA, real device token or personal conversation belongs in this project. `setWebDebuggingAccess(false)` is set by default.

## Build

Use JDK 17 and the official **Command Line Tools 6.0.0.878 (API 20)**. Download the package from Huawei's [official download page](https://developer.huawei.com/consumer/cn/download/command-line-tools-for-hmos) and check its SHA-256. The project uses `modelVersion: 6.0.0`, `compatibleSdkVersion` and `targetSdkVersion` `6.0.0(20)`; these are not the hvigorw version numbers.

The CI workflow uses the Linux x64 package (`2,104,648,065` bytes) with SHA-256:

```text
e7259a012b0329267af6ac1c6885f3fcd4063c77c84c21999a9bbb5f2ee66e53
```

With the official tools' `bin` directory on `PATH`:

```sh
cd apps/harmony
ohpm install --all
(cd entry && ohpm install --all)
hvigorw clean --no-daemon
hvigorw assembleHap --mode module -p product=default -p buildMode=debug --no-daemon
```

On Linux, `scripts/build-harmony-linux.sh` wraps the verified download and build, accepting `--build-mode debug|release|both` (default `debug`) and `--prepare-only` (cache priming). Set `HARMONY_CLI_URL` to the official Linux CLI URL; `HARMONY_CLI_DIR` optionally selects a private local tool cache (defaulting to `${XDG_CACHE_HOME:-$HOME/.cache}/dsh-mobile-harmony-cli` with mode `0700`, symlink/owner/writability checks and a `.verified-sha256` stamp). Generated `oh_modules`, dependency resolution locks and HAP outputs are not source signing material.

`.github/workflows/harmony.yml` compiles both debug and release **unsigned** HAPs on API 20 Linux CLI `6.0.0.878`, runs `npm run check:harmony-project` and `tests/harmony-*.test.ts`, and uploads only the `harmony-development-hap` artifact without publishing a release. Physical-device installation requires the developer's own HarmonyOS signing setup. An unsigned HAP, a browser test or a Node test is not a physical-device acceptance result.

## Verification

From the repository root, run the static project check (wired into `npm run verify`) and all four portable ArkTS test suites:

```sh
npm run check:harmony-project
npx vitest run tests/harmony-gateway-policy.test.ts tests/harmony-async-policy.test.ts tests/harmony-product-policy.test.ts tests/harmony-project.test.ts
```

These tests execute the actual portable ArkTS policy through the repository's TypeScript toolchain (`tests/harmony-arkts-loader.ts`), checking URL/session policy parity with `apps/mobile/contract/url-policy-cases.json`, all 18 non-routable IPv4 ranges, bridge protocol and log redaction, resource/locale/version parity, manifest restrictions and static wiring. They do **not** execute ArkUI, HUKS, X.509, ArkWeb cookies, TLS or `DocumentViewPicker` on HarmonyOS.

## API 20 device and cloud-debug acceptance checklist

Before claiming physical-device support, verify every item on a HarmonyOS 6.0.0 (API 20) device or AGC cloud-debug handset:

- [ ] Pairing and startup: pasted `dsh1.`/`dsh2.` link, manual origin, zero-permission `PasteButton`, system QR scan, UDP broadcast LAN discovery, and startup auto-connect;
- [ ] Multi-channel and shared `instanceId`: `LAN` and remote entries coexist under `deviceKey` (`mode:instanceId`), plus rename, reorder, 15s `HOME` status polling and 5s undo-delete;
- [ ] TLS and session lifecycle: pair → web → renew → revoke, private-CA WSS, certificate rotation, cancellation, and page close if clearing old SSL decisions fails;
- [ ] 302 and boundary interception: redirect to `/mobile-access/login` across `onLoadIntercept`, `onOverrideUrlLoading` and `onPageBegin`, and external HTTPS links opening in the system browser only on explicit selection;
- [ ] Bridge protocol: exact-origin `WebMessagePort` single-use `initToken` handshake (confirming `MessageEvent.origin` delivered by ArkWeb matches `expectedOrigin`), `clipboard.write`, `auth.renew`/`auth.renew.cancel`, `mobile.switch-computer`, `mobile.display-scale.{get,set}`, `files.save.*`, `device.revoked`, `keyboard.subscribe`, `page.background`, `page.scroll`, with no `javaScriptProxy` or omitted capabilities exposed;
- [ ] In-app downloads: `WebDownloadDelegate` short staging (`<= 255` bytes), long/non-ASCII filenames, save cancellation, staging cleanup and `DocumentViewPicker.save()`;
- [ ] Keyboard and navigation: `setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE)` inside `loadContent`, draft retention, `accessStep(-1)`/`backward()` back handling and safe-area insets;
- [ ] Theme, locales and log: light/dark/system, all 8 locales, 80–125% display scale, and in-memory client log view/copy/clear with no leaked secrets;
- [ ] Native error paths and cleanup: RCP `httpEventsHandler` oversize cancellation, concurrent `onSslErrorEvent` single-settlement cancellation, HUKS `abortSession` cleanup, fail-closed `DeviceStorageUnavailable`, same-host port cookie replacement, and `pending_cookie_origins_v1` retry cleanup.

## Contribution boundary

There is no HarmonyOS release track yet, and this preview does not advance the plugin (`v*`), Android (`android-v*`) or Windows (`windows-v*`) release versions. The project is Apache-2.0, like the repository; retain its license and third-party notices.
