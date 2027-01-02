# iPhone source preview (iOS shell)

[简体中文](<IOS_SHELL.md>) · [Documentation](<README.md>)

> **Optional, source-only preview.** Build this iPhone shell in Xcode. The project provides no signed download, TestFlight build, App Store release or hosted APNs relay. The [Home Screen web app (PWA)](<../README.en.md#iphone-and-ipad-home-screen-web-app-pwa>) remains the simplest option for iPhone and iPad. See [verification status](<#verification-status>) for the limits of the Simulator and physical-device tests.

## What this preview is

- The plugin runs on your computer. **DSH Mobile** (iPhone only, iOS 18.4+; Xcode project, target and scheme `DSHMobilePreview`) loads the same gateway page as Safari. A single web view keeps top-level navigation on the enrolled HTTPS origin (scheme, host and effective port). There is no permanent native header; **Gateway Settings** opens separately.
- It never asks for a pairing code, a password, or an APNs `.p8` key in native UI. Sign-in, pairing, session renewal, chat, and iPhone push category switches all happen in the gateway's own pages, while APNs sender credentials live only on the local computer gateway.
- **Optional native push notifications (APNs):** `WKWebView` does not expose browser [Web Push](<WEB_PUSH.en.md#using-dsh-mobile-on-iphone-and-ipad>) (which remains a capability of the Home Screen web app). Instead, this shell supports direct self-hosted APNs sent from your own computer gateway using your own `.p8` APNs Auth Key, with no external push relay. Because the device target carries the Push Notifications entitlement (`aps-environment`), signing it for a physical iPhone requires a **paid Apple Developer Program membership**; see [Native push notifications (APNs)](<#native-push-notifications-apns>) and [Alternatives without the Apple Developer fee](<#alternatives-without-the-apple-developer-fee>).
- Pairing and chat require a reachable gateway. The computer must keep running to send notifications, but the phone need not have the gateway page open to receive them. **Gateway Settings** works offline.

## Build and prerequisites

You need:

- **The repository source.** The iOS project is not part of the npm package. Download or clone the [`saya-ch/dsh-mobile`](https://github.com/saya-ch/dsh-mobile) source and open `apps/ios/DSHMobilePreview.xcodeproj`.
- **Xcode 27.2** (27B52) is the tested toolchain for this project (object version 110). Other Xcode versions are unverified.
- **Nothing else for the Simulator.** Unsigned iOS Simulator builds need no Apple Developer membership and no `.p8` key. For your own iPhone, you need a **paid Apple Developer Program membership** to sign this APNs-enabled target; see [below](<#sign-it-for-your-own-iphone>).

### Run it in the iOS Simulator (no signing)

Open the project, choose the `DSHMobilePreview` scheme and an iPhone Simulator as the run destination, then run. The repository contains no team, certificate, provisioning profile, or `.p8` key, and a Simulator build needs none: Xcode signs it ad hoc. The CI workflow uses `CODE_SIGNING_ALLOWED=NO` for `build-for-testing` and `test-without-building` on Xcode 27.2. In the tested owned Simulator build, there is no paid-team provisioning or embedded APNs entitlement. Separately, the source-only structural checker (`npm run check:ios-preview-entitlements`, run by `npm run verify`) inspects only `DSHMobilePreview.entitlements` and `project.pbxproj` wiring, not a built app. The plain `xcodebuild … build` shown below was run manually once and builds with ad-hoc “Sign to Run Locally” signing, which is not a committed check.

```sh
xcodebuild -project apps/ios/DSHMobilePreview.xcodeproj -scheme DSHMobilePreview \
  -destination "platform=iOS Simulator,id=<SIMULATOR-UDID>" build
```

Find the Simulator's UDID with `xcrun simctl list devices`.

### Sign it for your own iPhone

**Paid Apple Developer Program membership required:** The `DSHMobilePreview` app target declares the Push Notifications entitlement (`aps-environment = development` in `apps/ios/DSHMobilePreview/DSHMobilePreview.entitlements`, wired via `CODE_SIGN_ENTITLEMENTS` for both Debug and Release). Apple restricts the Push Notifications capability and APNs Auth Keys (`.p8`) to paid Apple Developer Program teams: a free **Personal Team** (an Apple Account with no paid Developer Program membership) **cannot** sign this APNs-enabled target or generate an APNs `.p8` key.

The general flow is Apple's, described in [Running your app on simulated or physical devices](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices) and [Enabling Developer Mode on a device](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device):

1. In Xcode, sign in with your paid Apple Developer Program account under **Xcode > Settings > Apple Accounts**.
2. Select the `DSHMobilePreview` target, open **Signing & Capabilities**, and choose your paid Team. Signing is already set to automatic. If Xcode reports that the bundle identifier is not available, change it to one unique to your team, and confirm **Push Notifications** is enabled for that App ID.
3. Pair the iPhone with your Mac, turn on **Developer Mode** on the phone (**Settings > Privacy & Security**) and select the phone as the run destination. Xcode registers the device and creates the development provisioning profile.
4. Run. On a signed device build, you can confirm the embedded entitlement with `codesign -d --entitlements :- <path-to-signed-app>`.

An earlier pre-APNs build (without `aps-environment`, the default app artwork icon, or the Gateway Settings revisions) was development-signed, installed and launched on an iPhone 17 Pro Max. Copying a path and the share sheet in the file preview were later checked on an installed development build, as the [verification table](<#verification-status>) records. The replaced icon and revised settings UI have not been verified on a physical device; notification delivery through Apple's sandbox APNs, and both a warm and a cold tap, were verified on 2026-12-14 with a development-signed build, as the verification table records. Even for apps without restricted capabilities, Apple documents that Personal Team provisioning profiles expire 7 days after issuance; for account-type differences and capability limits, see Apple's [Developer account overview](https://developer.apple.com/help/account/basics/about-your-developer-account/).

**Self-build vs. TestFlight:** TestFlight testers would not need paid accounts, but this preview is not distributed through TestFlight; build and sign it yourself in Xcode as described above. Never share an APNs private key with testers.

### Keep signing changes local

Selecting a team or changing the bundle identifier writes both into `apps/ios/DSHMobilePreview.xcodeproj/project.pbxproj`, a tracked file. Do not commit that change, and never commit a Team ID, bundle override, provisioning profile, or `.p8` key. Before you update the source or contribute, inspect that file's diff and revert only your signing changes there (do not restore the whole tracked file, which would also discard unrelated local edits); or work in a separate local checkout. Select your team again afterwards. `xcodebuild` also accepts `DEVELOPMENT_TEAM` and `PRODUCT_BUNDLE_IDENTIFIER` as build settings on its command line, which leaves the project file untouched. The team-only override was used for the physical test of the earlier pre-APNs build. `apps/ios/.gitignore` lists `Local.xcconfig`, but nothing in the project reads that file.

**Preserve the same signed application identifier for in-place updates:** When rebuilding to update an existing installation on your iPhone, keep the exact same signing identity — the original **application identifier** (same signing team / App ID prefix **and** same bundle identifier) — so iOS updates the app in place and preserves your enrolled gateway and website data. Never uninstall the app as a workaround for a signing or bundle mismatch unless you intentionally want to erase its local data and pair again.

### Customize the app icon for your own build

By default the preview uses the project's default app artwork, the same DSH whale-girl mascot holding a phone as Android's default launcher icon. To use your own artwork, open **Assets → AppIcon** in Xcode and drop an opaque 1024 × 1024 square PNG into the iOS **Any** slot. Fill the square edge to edge and leave the corners square: iOS rounds them. Rebuild and install over your existing app with the same signed application identifier (same signing team / App ID prefix and bundle identifier) to retain its data; never uninstall first as a workaround. This is a build-time change, not an option in the installed app. Keep personal artwork changes out of contributions.

## Signing, trust and pairing

These are three separate things:

| | What it is | Provided by | When it is missing |
| --- | --- | --- | --- |
| Signing | Getting your own build onto your iPhone | Your Apple team, in Xcode | The app cannot be installed. It has nothing to do with the gateway. |
| Trust | The phone itself trusting the gateway's HTTPS certificate | The certificate's issuer, as verified by iOS | Nothing loads. No retry can succeed until the certificate is trustworthy. |
| Pairing | This device being allowed to use the gateway | The gateway's own pairing page | The page asks for a pairing code. |

- **Trust is never bypassed.** The shell uses WebKit's default certificate verification. It offers no way to continue past the error, no certificate pinning, and no way to import a CA or a credential. An untrusted, mismatched or expired certificate produces "Could not establish a trusted HTTPS connection to the gateway." and nothing is loaded.
- **Pairing is entered in the page, never in native UI.** The only value the app's own interface accepts is the gateway address.
- **APNs sender credentials are separate again:** sending native push alerts requires a matching `.p8` APNs Auth Key configured locally on your computer gateway (under the same paid team and Bundle ID that signed the iPhone app). Without `.p8` configured on the computer, the signed app still pairs and chats normally; native push simply stays unconfigured.

## Connect and pair

1. On the computer, install and enable the plugin and set up a channel as described in the [connection guide](<../README.en.md#connection-guide>). Use a channel whose certificate the phone trusts; see [route status](<#route-status>).
2. In the app, enter the gateway's HTTPS origin, for example `https://dsh.example.com` or `https://dsh.example.com:8815`, then tap **Connect**. Only the scheme, host and port are accepted; any path other than a bare `/`, a query, a fragment or sign-in details are refused with "Enter an HTTPS gateway address without a path, query, or sign-in details." IPv4 and bracketed IPv6 addresses are accepted. Unicode domain names are refused; use the ASCII (Punycode) form.
3. The gateway's pages take over. On a computer signed in to DSH, open **Mobile Access**, choose the channel matching the phone's address, and select **Generate pairing QR code**. In the open pairing window, use **Copy Mobile pairing code**. On the phone, choose **Open pairing** on the gateway's reconnect page and enter the 43-character code before the window closes. The eight-character DSH Web sign-in code and Android keys (`dsh1.` or `dsh2.`) are not Mobile pairing codes. If an older gateway only provides a browser pairing link, the 43-character code is the value after `token=` in that link's fragment. Keep both the link and the code private.
4. A normal cold launch loads the gateway root and reuses a valid pairing. A [notification tap](<#notification-taps-session-renewal-and-switching-gateways>) can change the first page loaded. To switch gateways, use **Forget Gateway** first.

A changed hostname or port means a new origin. **Disable push on the old gateway or revoke the old pairing before switching**: [Forget Gateway](<#forget-gateway>) removes local data only. Enter the new address and pair again.

## Native push notifications (APNs)

Use a plugin build that includes native APNs support; browser [Web Push](<WEB_PUSH.en.md>) alone is not enough. The computer signs short-lived ES256 provider tokens with your `.p8` key and sends alerts directly to Apple over outbound HTTPS/HTTP/2. No extra inbound port or third-party relay is needed. Browser subscriptions and consent stay separate in `push-state.json`.

### Computer setup (local-only)

1. In Apple Developer, using the **same paid Apple Developer Program team** that signs your iPhone app, create an **APNs Auth Key (`.p8`)** and note its 10-character **Key ID** and your 10-character **Team ID**.
2. On the **same computer** running DSH, open DSH locally (local DSH Desktop, or local loopback DSH Web at `localhost`, `127.0.0.1`, or `[::1]`) and go to **Mobile Access → Settings → iOS App Push (APNs)**.
3. Enter the matching **Team ID**, **Key ID**, **Bundle ID** (matching the signed iPhone app's Bundle ID / APNs topic), **APNs environment** (**Auto (match app environment)**, **Sandbox**, or **Production**), and the operator-held **APNs Auth Key (.p8)**, then select **Save APNs settings**. If local APNs storage is unavailable, correct the path or permissions and select **Refresh APNs status** to recheck both the configuration and saved registrations. **Remove APNs settings** clears the configuration.

**Strict local-only key handling:**

- Keep the `.p8` key **on the operator’s computer**. The gateway stores it in `mobile-push/apns-config.json` beside the configured Mobile state file (`0600` on Unix; restricted ACL on Windows). Status reads never return the key. Never put it on the phone, in chat or Git, or in a public or LAN admin page.
- On Unix, the `mobile-push` directory must be owner-only. Its containing directories must be owned by the operator or root and must not be writable by a group or everyone unless the sticky bit protects their entries.
- The APNs administration endpoint (`/api/mobile-access/push/apns`) accepts **local control on the same DSH instance only**, enforcing a strict loopback peer and loopback Host guard (local DSH Desktop forwards to that same loopback+Host guard, not an exemption) and refusing LAN, `adminAllowedCidrs`, and remote admin links. **Do not expose or forward `/api/mobile-access/push/apns` through a reverse proxy that makes remote requests appear local.**
- Leaving **APNs Auth Key (.p8)** empty on a later metadata update preserves the stored private key on disk. Changing **Team ID** or **Bundle ID** clears saved APNs registrations (`apns-registrations.json`) and retires existing APNs connections so stale registrations cannot keep firing; selecting **Remove APNs settings** removes `apns-config.json` and clears APNs registrations without unpairing the phone.

### APNs key scope and environment

Apple documents in [Establishing a token-based connection to APNs — Team-scoped keys](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns#Team-scoped-keys) that **newly created APNs auth keys can be environment-scoped** (restricted to either Sandbox or Production), while legacy dual-environment keys may still work for both environments.

- The app detects its own APNs environment from its embedded provisioning profile (`aps-environment = development` → `sandbox`, `production` → `production`, falling back to Debug/Release when no profile is embedded, as in the Simulator).
- On the computer gateway, **Auto (match app environment)** accepts registrations from both `sandbox` and `production` builds and honors each registration's reported environment when choosing `api.sandbox.push.apple.com` versus `api.push.apple.com`.
- **Important:** Auto **cannot** let a Sandbox-only `.p8` key send to Production (or a Production-only key send to Sandbox). Do not expect one newly created key to serve both environments unless you hold a legacy dual-environment key.
- A default paid development-signed build installed from Xcode onto your own iPhone uses a development provisioning profile (`Sandbox`). For that default Xcode development-installed phone setup, create a Sandbox-capable key and normally select **Sandbox** (or **Auto (match app environment)** when matching your key's scope). Distribution/TestFlight/App Store profiles promote `aps-environment` to `production`, which requires a Production-capable key.
- Selecting an explicit **Sandbox** or **Production** environment on the gateway rejects mismatched device registrations (`apns_environment_mismatch`) and marks any previously mismatched registration as needing **Repair**.

### Enable, test, repair and disable on the iPhone

1. In the paired **DSH Mobile** iPhone app, open **Settings → General → iPhone push notifications** (inside the DSH page, not iOS Settings).
2. If the computer has not configured APNs yet, the row instructs you to ask the computer operator to configure APNs in Mobile Access → Settings.
3. Tap **Enable**. If this enrollment has no push grant, check the exact gateway origin in the native dialog before tapping **Continue**. iOS asks for notification permission if undecided. The shell saves a random grant ID for this enrollment, not for all gateways. If iOS has blocked notifications, allow them in iOS Settings first.
4. Choose from the same **six notification categories** as Web Push (**Questions**, **Plans**, **Approvals**, **Responses**, **Goals**, **Failures**; all six default on after enabling). Default lock-screen text is generic and localized in eight languages with no conversation content; trusted computer-side Host plugins using `mobilePush.notify` can also deliver custom text across both Web Push and APNs (see [Host-plugin custom text](<WEB_PUSH.en.md#host-plugin-custom-text>)).
5. Tap **Send test** to verify the pipeline (limited to one request per installation per minute with a 60-second TTL). Success means **accepted by Apple's APNs endpoint**, not confirmed lock-screen delivery on the phone.
6. **Refresh settings:** for an authorized enrollment without a cached token, launch or activation can silently retry APNs registration. If an enabled, healthy registration still lacks a token, use **Refresh settings** to retry and poll. The paired page can update a changed token without changing your preferences. A status read alone never requests permission or registers with APNs.
7. **Repair or disable:** correct a key, topic or environment mismatch before using **Repair** to re-register with saved preferences. **Disable** is available while the gateway still has an enabled registration, even if iOS permissions have changed. It stops sends without unpairing. If the registration has been removed (for example after `410 Unregistered`), use **Enable**. As with [Web Push](<WEB_PUSH.en.md#limits-and-delivery-failures>), delivery is best effort.

**Shared displayed name with a Home Screen web app:** Both this native app and a Safari Home Screen web app (PWA) of the gateway can appear on your iPhone under the displayed name **DSH Mobile**, with separate iOS notification permissions and separate push registrations. To avoid duplicate banners or ambiguity about which one is notifying, disable the channel you do not want: turn off **Web Push** in the Home Screen web app (or remove that Home Screen icon) if you use native APNs, or turn off **iPhone push notifications** in the native app's **Settings → General** (or in iOS **Settings → Notifications** for the native app) if you use Web Push.

### Notification taps, session renewal and switching gateways

- **What Apple receives:** the alert text (including any custom text), an opaque `recipient` UUID identifying this enrollment’s grant (`installationId`), and a relative `navigate` path. The `apns-collapse-id` header is the 64-character SHA-256 hex digest of the source ID, not a raw session or agent ID. The shell accepts only `/` or `/?mobile-push=<ref>` (`[A-Za-z0-9_-]{1,256}`) and a recipient matching the current saved grant. It drops malformed, missing or stale recipients and never forwards a former enrollment’s reference to the new gateway.
- **Test vs. normal notifications:** tapping a matching **Test** notification opens `/` (the gateway root, not a conversation). Tapping a matching normal notification opens `/?mobile-push=<ref>` on the currently paired gateway, which authenticates the paired device and resolves the opaque reference to the target session; tapping never bypasses login and never answers or approves a prompt, and expired, deleted, or foreign references fall back neutrally.
- **Cold and warm taps:**
  - **Cold tap** (app closed): launches the enrolled app and loads the gateway root plus the validated relative path as the initial `WKWebView` load only when `recipient` matches the current durable enrollment grant (deduplicated across scene launch options and `didReceive`).
  - **Warm tap** (app running): the shell asks a committed, idle page on the enrolled origin to open the notification's Session in place when no retry, sheet or prompt is pending. This can include a sign-in page. The gateway page accepts taps only while connected, and resolving a reference still requires authentication. Only the page's boolean `true` counts as acceptance; if the hook is absent (such as an older gateway page or a login/reconnect page), if the call fails, or if the page declines (for example when it is not connected), the shell falls back to loading the validated path in the enrolled `WKWebView`, as before, provided the tap is still the newest one for its grant and the view is still the live enrolled view of the owner that observes the router. A page that still reports itself connected can accept a tap and then fail to resolve it (for instance if the server session just expired or the reference is gone), showing a "session unavailable" notice rather than triggering a reload. The page keeps an accepted tap and proceeds with it only while it is connected, resuming it when its connection returns; a tap the page declined is never kept by the page. If the shell takes over a tap without asking the page to open it, it first asks a committed, idle document on the enrolled origin to drop any tap it still holds. This best-effort call never delays the load and is not made after a decline or an error. Only a `recipient` matching the current durable enrollment grant is ever used. A matching tap that arrives while the scene is inactive waits for activation, and once queued it stops an older tap's declined reply from starting its fallback. A newer tap that the page is asked to open replaces one still being opened there; a newer tap the shell takes over itself relies on that best-effort call. Mismatched taps, and taps that arrive while no valid gateway is enrolled or while retiring or forgetting, are discarded without loading anything. A **Test** notification always loads the gateway root.
- **Launch trace:** when a notification tap launches or resumes the app, the shell writes one redacted line per launch phase to the unified log (category `NotificationLaunch`): a phase and, for the restore step, one reason code. It contains no reference, recipient, token or gateway address. The lines are logged at notice level and are kept only where the system keeps notice-level logs; the trace is best effort. Read them from the device alongside the crash report when a tap does not open the app as expected.
- **Session renewal:** if only the short session expired, the gateway can use a still-valid pairing to renew it through `/mobile-access/login?return=...` and return to the notification path. A revoked or expired pairing requires a fresh code.
- **Local storage:** the shell asks iOS to exclude `GatewayPreview/enrollment.json` (including the grant ID) and its directory from backups. It reapplies the file flag after atomic writes and to existing state. This is best effort, not a guarantee about backups or WebKit storage.
- **Switching gateways:** [Forget Gateway](<#forget-gateway>) does not revoke the old pairing or stop system banners from the old gateway.

### Alternatives without the Apple Developer fee

If you do not want to pay for an Apple Developer Program membership or build in Xcode:

- **Safari Home Screen web app (PWA) with Web Push (iOS/iPadOS 18.4+):** built into the DSH Mobile plugin on your computer; needs no native iOS app and no Apple Developer membership (requires a stable, trusted HTTPS origin and adding the paired page to your Home Screen). See the [Web Push guide](<WEB_PUSH.en.md>).
- **Separate external chat / bot integrations:** independent DSH plugins or bots such as Telegram (`dsh-notifier`), WeChat/WeCom, QQ, or DingTalk. These are **external integrations** — they are not bundled with DSH Mobile or this iOS app, and they are **not guaranteed cost-free** (check each platform's own account, API, hosting, or plan terms).

## Recovery

The shell does not automatically retry a failed navigation or replay a form submission. Each navigation retry makes one GET request to a fixed address.

| Situation | What you see | What to do |
| --- | --- | --- |
| You return to a running app without tapping a notification | The open page is kept, not reloaded | Nothing |
| The gateway's certificate is not trusted, expired or wrong for the address | "Could not establish a trusted HTTPS connection to the gateway." | Fix the certificate or use a trusted route, then tap **Try Again** (loads the gateway root once) |
| The gateway cannot be reached or the connection is lost | "Could not reach the gateway. Check your connection and try again." | Check the network and the computer, then tap **Try Again** |
| The page's content process was stopped | "The gateway page stopped. Try loading it again." | Tap **Try Again** (loads the gateway root once; what was on the page is gone) |
| The computer's pairing window is closed | "Open a pairing window in Mobile Access on a signed-in computer, then try again." | Open a pairing window in **Mobile Access** on the computer, then tap **Try Again** |
| The gateway answers another HTTP error, such as 403, 500 or 503 (including while a reverse proxy is still starting) | "Could not load this gateway page." | Tap **Try Again** (loads the gateway root once). A gateway asking for HTTP authentication leaves the page blank with the same notice and **Try Again**; nothing is replayed from the failed form. |
| The page fails to load for another reason | The same notice, with **Try Again** | Tap **Try Again** (loads the gateway root once) |
| A link, download or new window is refused | “This page could not be opened in the preview.” or a download notice | If a page has loaded, **Dismiss** hides the refusal without reloading. Before the first page loads, use **Gateway Settings** instead. Storage and retry notices cannot be dismissed. |
| The setup cannot be saved after you tap **Connect** | "Could not save the gateway setup." | You stay on the address screen. Try again; if it persists, report it. |
| The saved setup cannot be read | "Could not read the saved gateway setup." | Tap **Try Again** to read it again. Until it can be read, the app neither connects nor enrolls anything. |

### Closed pairing window

The gateway serves its pairing page only while a pairing window is open on the computer. If `GET /mobile-access/pair` (exact path, no query string) returns 404, the shell keeps the current page. Open a pairing window in **Mobile Access** on the computer, then tap **Try Again** to load the pairing page once. For other 404 responses, including `GET /mobile-access/pair?fixture=1`, **Try Again** loads the gateway root instead. The shell does not automatically retry or reopen a pairing window.

### Session renewal

When the session expires or the pairing is revoked, the open page keeps its last document, does not renew itself and shows no native notice. The gateway refuses its reconnect attempts. Relaunch the app to load the gateway root: the gateway's reconnect page renews the session using the existing pairing, or offers **Open pairing** if the device was revoked or reset. In that case, open a pairing window on the computer and use a fresh code. You do not need **Forget Gateway**. You can revoke or reset a pairing in the plugin's device list on the computer.

### Forget gateway

After the app has been launched once, touch and hold its own icon on the iPhone Home Screen and choose **Gateway Settings**. If a saved gateway can't load, you can also open **Gateway Settings** from the shell's recovery controls. The sheet shows the full gateway address. Choose **Forget Gateway…**, then confirm with **Forget Gateway**. The confirmation explains that this removes the gateway and its website data from this app, not the account on the gateway.

- It removes this app's local website data for this gateway only and returns the app to the address screen. Retirement immediately cuts the page off from shell features. Until the view is released, a guard allows only the fixed `about:blank` page. Replacement is asynchronous and best effort: if the old page interrupts the blank before it starts loading, the shell can retry once after a short pause.
- **Disable iPhone push notifications** in **Settings → General** before forgetting, or revoke the old pairing in **Mobile Access** on the computer. Forget clears the local grant, so old taps no longer navigate, but it does not contact the gateway, revoke pairing, stop remote sends or retract notifications.
- Safari, the Home Screen web app and other apps keep their own data. A new enrollment gets fresh, empty website data, so you pair again.
- If the app cannot save the removal request, the gateway stays enrolled. Even before the first page loads, you can reopen **Gateway Settings** and try forgetting again. **Try Again**, if shown for a failed load, retries the page, not the removal.
- While data is being removed you see "Removing this gateway’s website data…". If WebKit still holds the view and removal cannot finish, you see "Could not remove this gateway’s website data. Try again." **Try Again** repeats the removal. The app also resumes pending removal at the next launch. The address screen stays blocked until removal finishes.

**Known limitation observed on iOS 26.5:** after a gateway page asks for location, WebKit keeps its view alive and **Forget Gateway** cannot finish in that process. The shell shows the removal-failure notice, immediately cuts the old page off from shell features and tries to replace it with an empty page. Removal completed at the next launch in an earlier manual two-launch Simulator probe, not a committed two-process automated test. iOS 18.4 to 26.4 are unverified. The DSH Mobile page itself does not use location.

## Route status

The preview opens one HTTPS origin, and the phone itself must trust its certificate. The Android app can pin a private CA; this shell cannot. An earlier pre-APNs baseline of the packed gateway was exercised on the iOS 27.2 Simulator through a loopback TLS-terminating reverse proxy in front of the plain loopback gateway. That pre-APNs test does not verify the routes below, native APNs routes, or gateway-terminated TLS (`provided` mode with `Secure` and `__Host-` cookies and HSTS).

| Route | Certificate the phone sees | In this preview |
| --- | --- | --- |
| [Local network](<../README.en.md#local-network>) | The plugin's private CA, which browsers warn about | Not usable by default: the shell can neither pin nor bypass it. No procedure for trusting that CA on an iPhone has been verified. Unverified. |
| Tailscale Funnel, cpolar, cloudflared quick or named tunnel ([Cloudflare](<CLOUDFLARE_TUNNEL.en.md>), [cpolar](<CPOLAR_SUBDOMAIN.en.md>)) | A public certificate | Expected to be trusted by iOS. Unverified in this preview. |
| Tailnet-only Tailscale Serve (tailnet members only, no public URL) | Depends on the tailnet's certificate setup | Basic pairing and conversation use were observed on an earlier pre-APNs physical build. The revised UI has not been checked on this route; the APNs-enabled build opened notification taps over a private Tailscale Serve route on 2026-12-14. Public Funnel is separate. |
| Self-hosted FRP with the public-certificate entry ([deploy](<SELF_HOSTED_FRP.en.md>), [attach](<ATTACH_EXISTING_FRPS.en.md#choose-the-https-entry>)) | A public certificate | Expected to be trusted by iOS. Unverified in this preview. |
| Existing frps, self-signed passthrough entry ([attach](<ATTACH_EXISTING_FRPS.en.md#self-signed-passthrough-mode>)) | The gateway's own CA | Not usable: it requires the Android app's CA pinning, and ordinary iPhone browsers do not trust it either. Unverified. |
| Own reverse proxy, including one in front of your own cloudflared ([guide](<SELF_HOSTED_ORIGIN.en.md>)) | Your public certificate | Expected to be trusted by iOS. Unverified in this preview. |
| Managed Caddy ([guide](<CADDY_MANAGED.en.md>)) | A public certificate | Expected to be trusted by iOS. Unverified in this preview. |
| Loopback tunnel with your own frp stcp ([guide](<LOOPBACK_TUNNEL.en.md>)) | The plugin's private CA, on the phone's own `127.0.0.1` address | Not usable by default, like the local network. Unverified. |
| iroh connection ([guide](<IROH.en.md>)) | Not an HTTPS origin for this shell | Not usable: it requires the full Android app. |
| Additional trusted networks ([guide](<TRUSTED_NETWORKS.en.md>)), such as a VPN | Depends on the address the phone opens | That setting changes which source networks the gateway accepts, not certificate trust. Unverified. |

The operational steps for each channel stay in the linked guides; nothing in them changes for this preview except that a certificate the phone does not trust cannot be clicked through.

## Attachments, permissions and refusals

When a page asks for files, the shell shows its own small chooser:

| Choice | What happens |
| --- | --- |
| **Choose Files** | The system picker opens files in place (`asCopy: false`). The shell checks limits and stages temporary copies for upload without editing the originals. Multiple files are allowed if the page requests them; folders are not. |
| **Take Photo** | Shown only when the device has a camera. It takes one still photo; there is no video. The camera permission is requested only after you choose this option. |
| **Cancel** | Nothing is attached. |

- A captured photo is attached as a JPEG named `photo-<random>.jpg`, with its orientation normalized and without location metadata.
- Limits: **160 MiB** per file, **32 files / 200 MiB** per selection, **128 files / 256 MiB** retained per gateway view. Still photos are limited to **16,384 px** per side, **64 MP** and **50 MiB** per JPEG. The shell rejects an interrupted or over-limit batch and attempts to remove partial copies.
- There is no photo-library picker, no video and no microphone.
- A file or photo whose result arrives too late, after the page navigated or the gateway was forgotten, is dropped and never delivered to a new page.

What a page can and cannot get from the shell:

- **Camera, microphone and motion** from page script: always denied.
- **Native push:** the only script message handler, `window.webkit.messageHandlers.dshMobilePush`, accepts valid requests only from the enrolled origin’s main frame. It detaches when the view retires. After waiting for APNs registration, the shell rechecks both the gateway grant and iOS authorization before returning a token. If the wait times out, the shell returns neither a token nor a grant ID. If the same grant is still current, the page reports the timeout without changing its last known permission.
- **Location**: on iOS 27 and later the request is denied. On iOS 26.5 it was neither granted nor answered: no prompt, no data, no crash, and the page stayed usable. See the Forget limitation above. iOS 18.4 to 26.4 are unverified.
- **Browser dialogs**: `window.confirm()` is shown only for the enrolled main frame, titled with the gateway address, with **Cancel** and **Continue**. `window.alert()` is not displayed and text-entry prompts are unavailable.
- **Downloads**: not supported. The shell can show a download notice; `blob:` and `data:` links instead get the generic refusal notice.
- **Other sites:** only the enrolled top page can request an external handoff. For an external HTTP(S) link or new window (`target="_blank"` or `window.open`), check the full URL in **Open external link?** Scripts can also trigger this prompt. Only **Open** passes the URL to iOS for the default browser or a linked app. The gateway page stays in place. URLs with a username or password, off-origin redirects or `location.href` changes, same-origin popups, form-submitted new windows and non-web schemes are not handed off. Embedded frames cannot trigger handoff; their own content follows normal WebKit rules.
- **Link previews and menus**: the shell disables WebKit link previews (`allowsLinkPreview = false`) and suppresses link context menus without disabling plain-text selection or copy. A long press on a link on iOS 27.2 showed neither a preview nor a link menu; it selected the link text and showed the system text menu. An interactive long press on iOS 26.5 is unverified.
- **Privacy**: while the app is inactive, an opaque cover hides the page, Gateway Settings (including the address), and shell-owned alerts. It hides them from accessibility without dismissing them, and restores them on activation. System sheets stay above the cover.

## Verification status

These are **local test records**, not acceptance of a production build or hosted CI. Simulator results used Xcode 27.2 (27B52). Physical-device observations on an iPhone 17 Pro Max (iOS 27.2.1) cover: (1) an earlier **pre-APNs** build over private Tailscale Serve (cold relaunch, app-switcher privacy, retained draft, camera, Files, and local Forget Gateway); (2) an installed development build for copying a path and the share sheet in the mobile file preview; and (3) a development-signed APNs build on 2026-12-14 for the embedded development entitlement, Apple sandbox delivery over private Tailscale Serve, and both a warm and a cold notification tap. The replaced default-artwork icon, the revised Settings UI, production/TestFlight/App Store builds, lock-screen text, per-category options, and whether an unsent draft survives an in-place warm tap remain unverified on a device, as the table records.

| Area | Evidence | Status |
| --- | --- | --- |
| Unsigned Simulator tests | Earlier local runs with Xcode 27.2 (27B52) on owned Simulators. iOS 26.5 controlled trust (full suite): **150/150**, none skipped. iOS 27.2 pure: **60/60** (90 trust-dependent tests excluded), none skipped. iOS 27.2 controlled trust (full suite): **150/150**, none skipped. | Verified (Simulator) for these local runs. Not a passing CI claim |
| Display name (`DSH Mobile`) and source `aps-environment` wiring | Three checks: (1) source-only structural checker `npm run check:ios-preview-entitlements` verified `DSHMobilePreview.entitlements` (`aps-environment = development`) and `CODE_SIGN_ENTITLEMENTS` on Debug and Release in `project.pbxproj`; (2) owned Simulator build audit and pure XCTest (`PreviewConfigurationTests`) verified `CFBundleDisplayName == "DSH Mobile"`, `.entitlements` is not copied as a bundle resource, and no paid-team provisioning or embedded `aps-environment` entitlement is present in the tested Simulator build; (3) `codesign -d --entitlements :-` on the 2026-12-14 development-signed device build confirmed embedded `aps-environment = development` | Verified for source metadata, owned Simulator build, and the development-signed build; production-signed embedded entitlement unverified |
| Push bridge and per-enrollment consent | Injected permission and registration callbacks, including revocation while waiting for a token; backup flags and loopback `WKWebView` documents | Simulator only; real APNs callbacks and backup/restore unverified |
| Notification tap routing | Synthetic cold, warm and inactive taps; the in-place open through a stand-in page call injected into the loopback fixture page, which is not the real gateway page; the reload fallback when the call is absent, the page declines or is busy, or the app was backgrounded; the strict reply, where only the page's boolean `true` opens in place and a truthy non-Boolean reply or a thrown error falls back; before a fallback load that the shell takes without asking the page, a committed, idle page on the enrolled origin is told to drop any tap it still holds, as a best-effort call whose reply is never awaited and does not delay the load, and nothing is evaluated before a document has committed; a superseded reply, or an older reply arriving under the cover while a newer tap for the same grant waits, never loads, while a pending tap for another grant does not stop the fallback; an owner that no longer observes the router never loads from a stale reply; a declined reply that arrives while a confirmed Forget's cleanup is held, or after the durable enrollment was replaced while the asked view is still live, never loads; one navigation for a cold tap delivered through both the scene and the delegate in either order; duplicate, missing and stale recipient cases | Automated checks: Simulator lanes and Vitest. The real page's call is covered at runtime by the Vitest suites (`tests/client-lifecycle.test.ts`, `tests/mobile-push-navigation.test.ts`), not by the Simulator lanes. Real system notification taps verified on a physical iPhone 17 Pro Max (iOS 27.2.1) on 2026-12-14 through Apple's sandbox APNs with the development-signed shell and the gateway page from the same commit: a warm tap opened the Session in place and a cold tap launched into it; neither crashed (the earlier async notification delegate crashed on every tap before it was made synchronous). |
| Gateway APNs config/storage, ES256 HTTP/2 sender, delivery fan-out & paired phone routes | Node/Vitest suites on macOS with synthetic in-process EC keys, synthetic device tokens, and an owned loopback HTTP/2 mock server (private `0600` config IO, strict loopback-only `/api/mobile-access/push/apns`, `apns-registrations.json` sidecar preserving `push-state.json` v1, JWT & connection invalidation, HTTP/2 status handling, `notifyCustom` fan-out, tap `resolve`, logout/revocation, `/mobile-access/push/apns/*` short-session ordering), plus an isolated actual DSH public Host contract fixture (`0.2.2-rc.2`) passing **39/39** (not a packed-package or full-runtime claim) | Automated suite verified on Node/gateway & isolated public Host contract fixtures only; sandbox delivery through Apple's APNs server was verified separately on a development-signed build (see the physical-device row below). Apple's production APNs server and Windows private-file ACL checks remain unverified |
| Phone **Settings → General → iPhone push notifications** UI & silent token refresh | Vitest suites (8 locales, controller states, Repair/Disable/Test/refresh guards) and provider-free Chromium mounted settings smoke (`smoke:push-settings`) at 320px and 900px with a mocked bridge and stand-in Switch | Verified (Vitest & provider-free Chromium fixture only); live gateway and physical iPhone WebView unverified |
| Desktop **Mobile Access → Settings → iOS App Push (APNs)** admin UI | Built local-web Chromium control smoke (`smoke:control-state`, historical result documented in `6546e065`) passed **58/58** (**6** APNs cases, 52 legacy, `en` 1100 light and `zh` 360 dark, synthetic fixture); Desktop `dsh-app://app` transport exercised via mocks only (Vitest) | Verified (built local-web Chromium fixture & mocked Desktop transport only); live Electron DSH Desktop, real profiles, and real `.p8` keys unverified |
| Physical signed-device APNs (paid Apple Developer team, `.p8`, Apple delivery & taps) | Development-signed build on an iPhone 17 Pro Max (iOS 27.2.1), an operator-supplied `.p8` key, and Apple's sandbox delivery, with a warm and a cold tap on 2026-12-14 | Sandbox delivery and taps verified on a development-signed build; the production environment, a TestFlight or App Store build, lock-screen text and per-category options unverified |
| Only the enrolled origin can replace the top page | Loopback tests for origin, port, scheme and new-window boundaries | Verified (Simulator); physical iPhone unverified |
| External link confirmation and refusal recovery | Policy tests and loopback WebKit tests with injected opener, including credential rejection, redirects and refusal before the first page loads | Simulator only; real browser and Universal Link handoff unverified |
| A trusted certificate loads; untrusted, name-mismatched and expired certificates are refused by platform trust | Automated tests with generated certificates | Verified (Simulator) |
| Closed-pairing-window notice with one retry; warm return without reload | Automated tests | Verified (Simulator) |
| Stopped-page notice with retry | Automated test with an injected termination event | Verified (Simulator) for the injected event; real content-process termination unverified |
| Forget Gateway removes local website data; a new enrollment gets fresh storage | Automated tests with real WebKit storage removal | Verified (Simulator) |
| iOS 26.5: **Forget Gateway** after a location request | Single-process automated tests in `GatewayEnrollmentTests` cover `.retiring` state persistence and stale-view blocking. In an earlier manual probe across two hosted launches, the first kept the saved `retiring` state with the view still held and the store still registered; the second reached setup with the old identifier gone, no view for the retired enrollment, and a different store on fresh enrollment | Observed on an iOS 26.5 Simulator; the repository contains no two-process automated test for next-launch completion or saved run artifact for the probe |
| Privacy cover while the app is inactive | Automated tests; earlier pre-APNs build manually checked in the iPhone app switcher | Revised settings sheet not checked on a physical device |
| Location explicitly denied on iOS 27.2 and unanswered on iOS 26.5 | Automated tests on both runtimes | Verified (Simulator); iOS 18.4 to 26.4 unverified |
| Open-in-place Files picker, bounded staging, multiple selection and photo JPEG without location metadata | Simulator tests with injected picker and file inputs. Earlier manual checks covered opening and cancelling Files on the Simulator and selecting a file on a pre-APNs phone build. | Current picker and file providers unverified on a phone |
| Real camera capture | A captured photo was delivered to the composer on the earlier pre-APNs physical build; the Simulator has no capture device | Revised build and first-permission, denial and cancellation paths not checked on the phone |
| Copy path and share from the mobile file preview | Manual check by the maintainer on a physical iPhone 17 Pro Max (iOS 27.2.1): copying the path and the share sheet both work | Verified (physical iPhone) on the installed development build |
| Native text in the eight languages | String catalogs checked by an automated test; only English was rendered | Layout in the other languages unverified |
| iOS 18.4 to 26.4 | None | Unverified |
| Earlier pre-APNs build on iPhone 17 Pro Max (iOS 27.2.1) | Development-signed install, live use over private Tailscale Serve, cold relaunch, app-switcher privacy and retained draft, camera and Files, local Forget Gateway | Manual smoke of the pre-APNs build only; revised icon/settings, physical keyboard, VoiceOver, and Dynamic Type unverified |
| Real packed gateway (`dsh-mobile` 0.9.15, DSH 0.2.3-alpha.4, pre-APNs baseline) | iOS 27.2 Simulator through a loopback TLS-terminating reverse proxy: real web pairing, protected page and assets, live `/api/remote.mux`, draft retained through scene inactivation and a WebSocket interruption, renewal on the next root load with fixture-only shortened lifetimes (30 s session, 10 min device), revocation of the fixture's own pairing, closed-window 404 then one retry GET and fresh pairing in the same view, and module-setting confirmation whose Cancel (accessibility activation) left saved preferences byte-identical | Verified for this pre-APNs loopback setup only. Native APNs routes, private routes, and gateway-terminated TLS (`provided` mode) unverified |
| Hosted CI workflow | Check the selection and commit in the Actions run. A focused result is not evidence of a full run | Per commit |

## Running the tests

The hosted tests live in `apps/ios/DSHMobilePreviewTests`. The [test inventory](../apps/ios/scripts/preview-tests.mjs) defines two environments for a **full** run:

- **Pure lane** (60 tests): no loopback fixture or added CA; UIKit and WebKit can still run. This includes notification routing and push bridge logic. The inventory excludes 90 fixture-dependent tests by name. Running the plain `xcodebuild` test action without the fixture reports those tests as skipped, not passed.
- **Controlled trust lane** (150 tests): the full suite, including all 90 trust-dependent tests. Notification taps and the `WKWebView` push bridge use the loopback HTTPS fixture that [`run-preview-trust-tests.mjs`](../apps/ios/scripts/run-preview-trust-tests.mjs) provides, not live APNs.
- **Host / gateway Node checks (synthetic local fixtures):** `npm run check:ios-preview-entitlements` (included in `npm run verify`) checks source entitlement and `project.pbxproj` wiring only; `npm test` covers APNs config/storage, loopback HTTP/2 sender, delivery fan-out, paired phone routes, and settings logic using synthetic local fixtures without contacting Apple; `npm run smoke:push-settings` exercises the mounted APNs settings view in a provider-free Chromium fixture; `npm run smoke:control-state` exercises the built local-web Mobile Access APNs admin section in a synthetic Chromium fixture.

On a Simulator older than iOS 27, the trust runner also needs `idb` on `PATH` to tap real alert buttons on the owned Simulator. On iOS 27 and later, those tests activate the buttons through UIKit accessibility and do not need `idb`.

```sh
DSH_PREVIEW_LOCAL_OWNED_SIMULATOR=<DISPOSABLE-SIMULATOR-UDID> \
  node apps/ios/scripts/run-preview-trust-tests.mjs \
  --owned-simulator <DISPOSABLE-SIMULATOR-UDID> --evidence <NEW-directory>
```

The trust lane changes the Simulator you name. Use an iPhone Simulator that you created for this purpose and that is already booted, and address it by its exact UDID, never with `booted` or a Simulator you share with other work. The runner generates a throwaway certificate authority, installs it into that Simulator with `xcrun simctl keychain`, and the CA stays there until the Simulator is deleted. It writes logs, build products and the test result bundle into the new directory, which contains local paths and the Simulator's UDID: review it before sharing, and never publish it with a real gateway address, a pairing link or chat content. Unfiltered runs must match the full inventory by test identifier: all passed, none skipped.

### Reading the iOS check

On every PR and `main` push, [the workflow](../.github/workflows/ios-preview.yml) checks the event commit on Linux. The [selector](../apps/ios/scripts/select-preview-ci.mjs) uses Git history, including deleted paths. Only unrelated changes skip the Mac. Unknown preview paths or incomplete history require a full run. Check that **select** succeeded: a skipped Mac job after a selector failure is not a pass.

- **Focused:** one unsigned build and one fresh iPhone 17 Simulator (Xcode 27.2, iOS 27.2). CI checks that Xcode discovers the entire inventory before filtering. The controlled fixture runs 30 essential tests, including real WebKit, negative TLS controls and push isolation. Enrollment, files and navigation each add two cases; push adds five, including forgetting a gateway after a push grant. Shared changes such as the controller, fixtures, project or CI select all 41. This does **not** test the independent no-fixture environment.
- **Full:** one build, first the 60 pure tests, then, only after success and deletion of that Simulator, all 150 tests on a fresh Simulator with the fixture. This is required on upstream `main` nightly (03:17 UTC), on manual candidate checks and on `main` pushes changing the workflow, inventory or runner. Verify both modes locally before publishing changes to those checks.

CI checks exact case identities and counts on the owned destination, with no skips or expected failures. It hashes the original test plan before and after testing; that detects accidental edits, not changes to binaries. Review changes to the checks themselves. The standalone command builds by default; `--only` is for diagnosis, not CI evidence.

**Runner requirement.** The Mac job names the repository/organisation runner label `xcode-27`, which resolves to GitHub-hosted macOS arm64 larger runners (`xcode-27-arm64`, macOS westus). The image's default Xcode is 27.1, so the workflow asserts `/Applications/Xcode_27.2.app` and the iOS 27.2 Simulator runtime before it compiles. A fork or another repository without that runner configuration queues indefinitely; there is no self-hosted runner to provision. Update the label, the `XCODE_27_2` path and the simulator version together when the image changes. Fork pull requests that touch preview paths can spend up to the 120-minute timeout on that billed runner; no secret is exposed because the event is `pull_request`, not `pull_request_target`.

**Local replay for maintainers:** use a disposable Mac environment with Xcode 27.2 selected and Node 24 on `PATH`. Follow the `ios-preview` job's [shell steps](../.github/workflows/ios-preview.yml) in order on the same reviewed checkout, once per mode. Omit checkout, Node setup and the `sudo xcode-select` step. This is **not** the standalone command above. For each run, in a fresh shell set:

```sh
export CI=true GITHUB_SHA="$(git rev-parse HEAD)" GITHUB_EVENT_NAME=pull_request
export RUNNER_TEMP="$(mktemp -d)"
export GITHUB_STEP_SUMMARY="$RUNNER_TEMP/summary" GITHUB_OUTPUT="$RUNNER_TEMP/outputs"
export SIM_RUNTIME=com.apple.CoreSimulator.SimRuntime.iOS-27-2 SIM_DEVICE_TYPE=com.apple.CoreSimulator.SimDeviceType.iPhone-17
export SELECTION=focused+enrollment+files+navigation+push  # use full on the second run
```

Run each `run` block in its own Bash process. Pass `started_at` from the clock output as `PURE_STARTED_AT`, and each newly created `udid` as `SIM_UDID`. Never substitute an existing device. Focused runs `discover-tests` and then `trust-lane` on the first device. Full instead runs `pure-lane`, `verify-pure-lane` and first-device deletion, then creates and boots a second device with `PURE_SIM_UDID` set to the first ID. Both modes use `--reuse-ci-build --selection "$SELECTION"`. Stop testing on any error; always check the original plan after a successful build, delete owned devices and run `verify-cleanup` with `FIRST_UDID` and `SECOND_UDID` (empty if absent).

Use the run summary and step durations to separate build, boot, fixture, tests and cleanup from queue time. No assigned runner is **not** a pass: only consider a bounded retry of that job at the same SHA if Actions confirms it never acquired a runner and ran no steps. Investigate test or cleanup failures instead of rerunning them. Keep raw logs and result bundles private.

### Verifying a preview candidate

1. Once the workflow is on the default branch, run **iOS source preview CI** manually in `saya-ch/dsh-mobile` on `main`. Enter its exact 40-character lowercase commit SHA as `expected_sha`. Wrong ref, repository or SHA fails.
2. Record the successful manual **full** run and successful upstream `main` Linux Node verification and applicable push/browser contract checks for that same SHA. A nightly run, PR merge commit or focused pass cannot substitute. A newer commit needs new evidence.
3. This verifies the source preview only. It does not prove Apple device acceptance, publish an app or gate the other release tracks.

## Reporting a problem

Follow [Report a problem](<../CONTRIBUTING.md#report-a-problem>) and add the iPhone model and iOS version, the Xcode version you built with, the route type and the exact notice text. Redact the real gateway address, and never attach a pairing link or code. For a suspected security flaw, use [private vulnerability reporting](<../SECURITY.md#reporting-a-vulnerability>).
