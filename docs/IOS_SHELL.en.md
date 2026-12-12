# iPhone source preview (iOS shell)

[简体中文](<IOS_SHELL.md>) · [Documentation](<README.md>)

> **Optional, source-only preview.** `apps/ios` contains a thin native iPhone shell around the same DSH Mobile page that Safari loads. Its installed display name is **DSH Mobile**, while the Xcode project, target, and scheme remain `DSHMobilePreview`. Nobody provides a signed build, a TestFlight release, an App Store listing, a download, or a hosted APNs relay: you build it yourself in Xcode, and signing this APNs-enabled target for a physical iPhone requires your own **paid Apple Developer Program** team (unsigned iOS Simulator runs need neither a paid team nor a `.p8` key). It does not replace the [Home Screen web app (PWA)](<../README.en.md#iphone-and-ipad-home-screen-web-app-pwa>), which remains the no-install way to use DSH Mobile on iPhone and iPad. Signed-device installation, real Apple APNs delivery, real routes on this APNs-enabled build, and GitHub Actions CI are **unverified**; read the [verification status](<#verification-status>) before relying on it.

## What this preview is

- The plugin still runs on your computer. The shell is an iPhone app (iPhone only, iOS 18.4 or later; installed display name **DSH Mobile**, Xcode project/target/scheme `DSHMobilePreview`) with one web view that opens **one** gateway: the HTTPS origin (scheme, host and effective port) you enter. It ships no copy of the page and injects no general script or Android-style bridge (`window.__DSH_MOBILE_NATIVE__`). Its only page-facing native seam is a narrow, origin-locked `WKScriptMessageHandlerWithReply` (`dshMobilePush`) exposed exclusively to the main frame on the exact enrolled gateway origin for native push setup and token status. The gateway page has no permanent native header; **Gateway Settings** is separate.
- It never asks for a pairing code, a password, or an APNs `.p8` key in native UI. Sign-in, pairing, session renewal, chat, and iPhone push category switches all happen in the gateway's own pages, while APNs sender credentials live only on the local computer gateway.
- **Optional native push notifications (APNs):** `WKWebView` does not expose browser [Web Push](<WEB_PUSH.en.md#using-dsh-mobile-on-iphone-and-ipad>) (which remains a capability of the Home Screen web app). Instead, this shell supports direct self-hosted APNs sent from your own computer gateway using your own `.p8` APNs Auth Key, with no external push relay. Because the device target carries the Push Notifications entitlement (`aps-environment`), signing it for a physical iPhone requires a **paid Apple Developer Program membership**; see [Native push notifications (APNs)](<#native-push-notifications-apns>) and [Alternatives without the Apple Developer fee](<#alternatives-without-the-apple-developer-fee>).
- Like the Home Screen web app, pairing, chat, and sending notifications require the computer, DSH and Mobile Gateway to be running and reachable. The app's own **Gateway Settings** is available even when the gateway is unreachable.

## Build and prerequisites

You need:

- **The repository source.** The iOS project is not part of the npm package. Download or clone the [`saya-ch/dsh-mobile`](https://github.com/saya-ch/dsh-mobile) source and open `apps/ios/DSHMobilePreview.xcodeproj`.
- **Xcode 27.2.** The project file uses object version 110, which needs Xcode 27.2 (build 27B52) to open. Older Xcode versions cannot open it; newer versions are unverified.
- **Nothing else for the Simulator.** Unsigned iOS Simulator builds need no Apple Developer membership and no `.p8` key. For your own iPhone, you need a **paid Apple Developer Program membership** to sign this APNs-enabled target; see [below](<#sign-it-for-your-own-iphone>).

### Run it in the iOS Simulator (no signing)

Open the project, choose the `DSHMobilePreview` scheme and an iPhone Simulator as the run destination, then run. The repository contains no team, certificate, provisioning profile, or `.p8` key, and a Simulator build needs none: Xcode signs it ad hoc (and automated Simulator test checks run with `CODE_SIGNING_ALLOWED=NO`). In the tested owned Simulator build, there is no paid-team provisioning or embedded APNs entitlement. Separately, the source-only structural checker (`npm run check:ios-preview-entitlements`, run by `npm run verify`) inspects only `DSHMobilePreview.entitlements` and `project.pbxproj` wiring, not a built app. The plain `xcodebuild … build` shown below was run manually once and builds with ad-hoc “Sign to Run Locally” signing, which is not a committed check.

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

An earlier pre-APNs build (without `aps-environment`, the updated icon, or the Gateway Settings revisions) was development-signed, installed and launched on an iPhone 17 Pro Max. Neither the revised UI nor this APNs-enabled build has been signed or installed on a physical device yet. Even for apps without restricted capabilities, Apple documents that Personal Team provisioning profiles expire 7 days after issuance; for account-type differences and capability limits, see Apple's [Developer account overview](https://developer.apple.com/help/account/basics/about-your-developer-account/).

**No TestFlight release (and how testers differ from self-builders):** This repository ships no signed binary, TestFlight build, App Store listing, or maintainer-hosted APNs relay. In a hypothetical TestFlight distribution where a distributor signs the app with their own paid Apple Developer team and the push sender holds matching APNs credentials and topic (for example through a distributor-operated relay), a **TestFlight tester** does not need a paid Apple Developer account. That is not how this source preview works: here, you build and sign the app with your own paid team and run direct self-hosted APNs on your own local gateway with a matching `.p8` key from that same team.

### Keep signing changes local

Selecting a team or changing the bundle identifier writes both into `apps/ios/DSHMobilePreview.xcodeproj/project.pbxproj`, a tracked file. Do not commit that change, and never commit a Team ID, bundle override, provisioning profile, or `.p8` key. Before you update the source or contribute, inspect that file's diff and revert only your signing changes there (do not restore the whole tracked file, which would also discard unrelated local edits); or work in a separate local checkout. Select your team again afterwards. `xcodebuild` also accepts `DEVELOPMENT_TEAM` and `PRODUCT_BUNDLE_IDENTIFIER` as build settings on its command line, which leaves the project file untouched. The team-only override was used for the physical test of the earlier pre-APNs build. `apps/ios/.gitignore` lists `Local.xcconfig`, but nothing in the project reads that file.

**Preserve the same signed application identifier for in-place updates:** When rebuilding to update an existing installation on your iPhone, keep the exact same signing identity — the original **application identifier** (same signing team / App ID prefix **and** same bundle identifier) — so iOS updates the app in place and preserves your enrolled gateway and website data. Never uninstall the app as a workaround for a signing or bundle mismatch unless you intentionally want to erase its local data and pair again.

### Customize the app icon for your own build

The preview uses a dark whale icon by default. To use your own artwork, open **Assets → AppIcon** in Xcode and drop an opaque 1024 × 1024 square PNG into the iOS **Any** slot. Fill the square edge to edge and leave the corners square: iOS rounds them. Rebuild and install over your existing app with the same signed application identifier (same signing team / App ID prefix and bundle identifier) to retain its data; never uninstall first as a workaround. This is a build-time change, not an option in the installed app. Keep personal artwork changes out of contributions.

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
4. On later launches the shell loads the gateway root again and the page signs in with the existing pairing. The app keeps one gateway at a time; to switch, use **Forget Gateway** first.

A temporary address that changes is a different origin: forget the gateway, then enter and pair the new address. Pairing does not move across origins on its own.

## Native push notifications (APNs)

Native iPhone push is optional and direct self-hosted: the computer running DSH signs short-lived ES256 provider JWTs from your own `.p8` key and sends HTTP/2 requests directly to Apple (`api.sandbox.push.apple.com` or `api.push.apple.com`), with no third-party relay server and no extra inbound port. Outbound HTTPS/HTTP/2 access from the computer to Apple's APNs endpoints is required. Existing browser [Web Push](<WEB_PUSH.en.md>) (`push-state.json`) stays independent and unchanged.

### Computer setup (local-only)

1. In Apple Developer, using the **same paid Apple Developer Program team** that signs your iPhone app, create an **APNs Auth Key (`.p8`)** and note its 10-character **Key ID** and your 10-character **Team ID**.
2. On the **same computer** running DSH, open DSH locally (local DSH Desktop, or local loopback DSH Web at `localhost`, `127.0.0.1`, or `[::1]`) and go to **Mobile Access → iOS App Push (APNs)**.
3. Enter the matching **Team ID**, **Key ID**, **Bundle ID** (matching the signed iPhone app's Bundle ID / APNs topic), **APNs environment** (**Auto (match app environment)**, **Sandbox**, or **Production**), and the operator-held **APNs Auth Key (.p8)**, then select **Save APNs settings**. If local APNs storage is unavailable, correct the path or permissions and select **Refresh APNs status** to recheck both the configuration and saved registrations. **Remove APNs settings** clears the configuration.

**Strict local-only key handling:**

- The `.p8` key **only belongs on the matching local operator gateway** (saved privately under `$DSH_HOME/mobile-access/mobile-push/apns-config.json` with owner-only file permissions — `0600` on Unix / restricted private ACL on Windows — and never echoed back on read). Never copy a `.p8` key to the phone, paste it into chat or a Git repository, or enter it through a public or LAN admin page.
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
2. If the computer has not configured APNs yet, the row instructs you to ask the computer operator to configure APNs in Mobile Access.
3. Tap **Enable**. The first time push is enabled (or repaired) for an enrollment — including after switching gateways, forgetting and re-enrolling the same origin, or upgrading from an earlier pre-grant enrollment — the shell presents a native confirmation dialog titled with the exact enrolled gateway origin (**Cancel** / **Continue**) before requesting iOS notification permission (`alert`, `sound`, `badge`, when not yet determined) and persisting a per-enrollment random grant ID. Page loads and status checks never prompt, never register with APNs, and never expose the app's cached device token to an ungranted enrollment.
4. Choose from the same **six notification categories** as Web Push (**Questions**, **Plans**, **Approvals**, **Responses**, **Goals**, **Failures**; all six default on after enabling). Default lock-screen text is generic and localized in eight languages with no conversation content; trusted computer-side Host plugins using `mobilePush.notify` can also deliver custom text across both Web Push and APNs (see [Host-plugin custom text](<WEB_PUSH.en.md#host-plugin-custom-text>)).
5. Tap **Send test** to verify the pipeline (limited to one request per installation per minute with a 60-second TTL). Success means **accepted by Apple's APNs endpoint**, not confirmed lock-screen delivery on the phone.
6. **Silent startup token refresh:** on later launches or warm activations of an enrollment that already holds a persisted native push grant, if iOS notification permission is already allowed and no token is cached, the app silently refreshes its APNs token from iOS and updates the paired gateway in place when the token changes, without prompting or changing your category preferences.
7. **Repair, Refresh settings, and Disable:** if the saved registration becomes mismatched (for example after an environment or configuration change, or after upgrading an earlier enrollment that has no persisted native push grant) or APNs rejects delivery (`BadDeviceToken`, `DeviceTokenNotForTopic`, `InvalidProviderToken`), the row offers **Repair** (explicit re-registration preserving your category preferences) and **Disable** (stops gateway sends for this installation without unpairing). If notifications are blocked in iOS Settings, allow them there and return to the app; for an already-granted enrollment without a cached token, activation silently retries iOS registration. For an already-granted, enabled, healthy registration whose token could not be obtained transiently, tapping **Refresh settings** silently re-attempts iOS APNs registration (`retryRegistration`) and polls for the token without prompting for OS or gateway consent and without needing an app relaunch or reactivation; automatic status polling and ordinary Host read-failure refreshes remain pure reads (`status`). For a new or disabled registration use **Enable**; if the row still offers **Repair**, use it explicitly. Push is best effort, not an alarm service, and follows the same freshness/retry bounds as [Web Push](<WEB_PUSH.en.md#limits-and-delivery-failures>) (an Apple `410 Unregistered` removes the dead registration).

### Notification taps, session renewal and switching gateways

- **Validated relative paths bound to the current enrollment's grant ID:** the gateway includes an opaque per-enrollment random UUID in `userInfo["recipient"]` (equal to the enrollment's native grant / APNs `installationId`, carrying no gateway origin, session ID, pairing ID, or WebKit store identifier) alongside `userInfo["navigate"]`. The app admits only `/` or `/?mobile-push=<opaque-reference>` (`[A-Za-z0-9_-]{1,256}`) paired with a valid `recipient` UUID matching the **current** durable enrollment's persisted native push grant. Foreign URLs, malformed paths, legacy payloads without `recipient`, and taps for a different or earlier enrollment are discarded without navigating or forwarding old opaque references.
- **Test vs. normal notifications:** tapping a matching **Test** notification opens `/` (the gateway root, not a conversation). Tapping a matching normal notification opens `/?mobile-push=<ref>` on the currently paired gateway, which authenticates the paired device and resolves the opaque reference to the target session; tapping never bypasses login and never answers or approves a prompt, and expired, deleted, or foreign references fall back neutrally.
- **Cold and warm taps:**
  - **Cold tap** (app closed): launches the enrolled app and loads the gateway root plus the validated relative path as the initial `WKWebView` load only when `recipient` matches the current durable enrollment grant (deduplicated across scene launch options and `didReceive`).
  - **Warm tap** (app running and active): immediately loads the validated path in the enrolled `WKWebView` only when `recipient` matches the current durable enrollment grant. If a matching tap arrives while the scene is inactive, it loads once the scene becomes active; mismatched taps and taps arriving while no valid gateway is enrolled or while retiring/forgetting are discarded immediately.
- **Pairing-based session renewal:** if the short login session expired before you tap, the gateway's existing pairing-based renewal flow (`/mobile-access/login?return=...`) renews the session and redirects back to `/?mobile-push=<ref>` so the target session opens without re-pairing.
- **Switching or forgetting gateways (`Forget Gateway` is local-only):**
  - **Forget Gateway** removes only this app's local enrollment and website data. It does **not** contact the old gateway, revoke the pairing, or disable remote APNs alerts from that gateway.
  - **Stale tap routing vs. OS-level APNs delivery:** dropping wrong-ID or legacy unbound taps prevents old notifications from navigating or forwarding stale opaque references to a switched or re-enrolled gateway (whether a different origin or a freshly re-enrolled same origin). It does **not** retroactively revoke pairing, retract already-delivered alerts, or stop Apple APNs from displaying banners from an unrevoked old gateway (foreground presentation is also unchanged, and there is no APNs relay or Notification Service Extension).
  - Before forgetting or switching gateways, **Disable** native push in **Settings → General** beforehand, or **revoke** the old phone pairing in the computer's **Mobile Access** device list.

### Alternatives without the Apple Developer fee

If you do not want to pay for an Apple Developer Program membership or build in Xcode:

- **Safari Home Screen web app (PWA) with Web Push (iOS/iPadOS 18.4+):** built into the DSH Mobile plugin on your computer; needs no native iOS app and no Apple Developer membership (requires a stable, trusted HTTPS origin and adding the paired page to your Home Screen). See the [Web Push guide](<WEB_PUSH.en.md>).
- **Separate external chat / bot integrations:** independent DSH plugins or bots such as Telegram (`dsh-notifier`), WeChat/WeCom, QQ, or DingTalk. These are **external integrations** — they are not bundled with DSH Mobile or this iOS app, and they are **not guaranteed cost-free** (check each platform's own account, API, hosting, or plan terms).

## Recovery

The shell never reloads the page on its own, never replays a form submission and never retries automatically. Every retry is one tap that loads one fixed address.

| Situation | What you see | What to do |
| --- | --- | --- |
| You switch away from the app and return | The open page is kept, not reloaded | Nothing |
| The gateway's certificate is not trusted, expired or wrong for the address | "Could not establish a trusted HTTPS connection to the gateway." | Fix the certificate or use a trusted route, then tap **Try Again** (loads the gateway root once) |
| The gateway cannot be reached or the connection is lost | "Could not reach the gateway. Check your connection and try again." | Check the network and the computer, then tap **Try Again** |
| The page's content process was stopped | "The gateway page stopped. Try loading it again." | Tap **Try Again** (loads the gateway root once; what was on the page is gone) |
| The computer's pairing window is closed | "Open Mobile Access on a signed-in computer, then try again." | Open a pairing window in **Mobile Access** on the computer, then tap **Try Again** |
| The gateway answers another HTTP error, such as 403, 500 or 503 (including while a reverse proxy is still starting) | "Could not load this gateway page." | Tap **Try Again** (loads the gateway root once). A gateway asking for HTTP authentication leaves the page blank with the same notice and **Try Again**; nothing is replayed from the failed form. |
| The page fails to load for another reason | The same notice, with **Try Again** | Tap **Try Again** (loads the gateway root once) |
| A link, download or new window is refused | “This page could not be opened in the preview.” or a download notice | If a page has loaded, **Dismiss** hides the refusal without reloading. Before the first page loads, use **Gateway Settings** instead. Storage and retry notices cannot be dismissed. |
| The setup cannot be saved after you tap **Connect** | "Could not save the gateway setup." | You stay on the address screen. Try again; if it persists, report it. |
| The saved setup cannot be read | "Could not read the saved gateway setup." | Tap **Try Again** to read it again. Until it can be read, the app neither connects nor enrolls anything. |

### Closed pairing window

The gateway serves its pairing page only while a pairing window is open on the computer. When that page answers 404, the shell cancels the response before displaying it and keeps the current page. After opening a window in **Mobile Access** on the computer, tap **Try Again** to load the pairing page exactly once. The shell does not automatically retry or reopen a pairing window.

### Session renewal

When the session expires or the pairing is revoked, the open page keeps its last document, does not renew itself and shows no native notice. The gateway refuses its reconnect attempts. Relaunch the app to load the gateway root: the gateway's reconnect page renews the session using the existing pairing, or offers **Open pairing** if the device was revoked or reset. In that case, open a pairing window on the computer and use a fresh code. You do not need **Forget Gateway**. You can revoke or reset a pairing in the plugin's device list on the computer.

### Forget gateway

After the app has been launched once, touch and hold its own icon on the iPhone Home Screen and choose **Gateway Settings**. If a saved gateway can't load, you can also open **Gateway Settings** from the shell's recovery controls. The sheet shows the full gateway address. Choose **Forget Gateway…**, then confirm with **Forget Gateway**. The confirmation explains that this removes the gateway and its website data from this app, not the account on the gateway.

- It removes this app's local website data for this gateway only and returns the app to the address screen. Retirement cuts the page off from shell features synchronously and replaces the document asynchronously with an empty page (a deny-all guard admits only the fixed `about:blank` until the view dies).
- It does **not** remove the pairing, revoke the device, or disable remote APNs alerts on the old gateway. Forgetting erases the local per-enrollment push grant ID, so tapping a later alert from the old gateway (or an earlier enrollment of the same origin) is dropped instead of forwarding its path or reference to a new enrollment; however, Apple APNs can still deliver visible banners from the unrevoked old gateway until you disable **iPhone push notifications** in **Settings → General** beforehand or revoke the old pairing in the plugin's device list on the computer.
- Safari, the Home Screen web app and other apps keep their own data. A new enrollment gets fresh, empty website data, so you pair again.
- If the app cannot save the removal request, the gateway stays enrolled. Even before the first page loads, you can reopen **Gateway Settings** and try forgetting again. **Try Again**, if shown for a failed load, retries the page, not the removal.
- While data is being removed you see "Removing this gateway’s website data…". If WebKit still holds the view and removal cannot finish, you see "Could not remove this gateway’s website data. Try again." **Try Again** repeats the removal. The app also resumes removal at the next launch, as measured in a two-launch test on iOS 26.5. The address screen stays blocked until removal finishes.

**Known limitation measured on iOS 26.5:** after a gateway page asks for location, WebKit keeps its view alive and **Forget Gateway** cannot finish in that process. The shell shows the removal-failure notice, cuts the old page off from shell features synchronously and replaces it asynchronously with an empty page. In a two-launch test, removal completed at the next launch. iOS 18.4 to 26.4 are unverified. The DSH Mobile page itself does not use location.

## Route status

The preview opens one HTTPS origin, and the phone itself must trust its certificate. The Android app can pin a private CA; this shell cannot. An earlier pre-APNs baseline of the packed gateway was exercised on the iOS 27.2 Simulator through a loopback TLS-terminating reverse proxy in front of the plain loopback gateway. That pre-APNs test does not verify the routes below, native APNs routes, or gateway-terminated TLS (`provided` mode with `Secure` and `__Host-` cookies and HSTS).

| Route | Certificate the phone sees | In this preview |
| --- | --- | --- |
| [Local network](<../README.en.md#local-network>) | The plugin's private CA, which browsers warn about | Not usable by default: the shell can neither pin nor bypass it. No procedure for trusting that CA on an iPhone has been verified. Unverified. |
| Tailscale Funnel, cpolar, cloudflared quick or named tunnel ([Cloudflare](<CLOUDFLARE_TUNNEL.en.md>), [cpolar](<CPOLAR_SUBDOMAIN.en.md>)) | A public certificate | Expected to be trusted by iOS. Unverified in this preview. |
| Tailnet-only Tailscale Serve (tailnet members only, no public URL) | Depends on the tailnet's certificate setup | Basic pairing and conversation use were observed on an earlier pre-APNs physical build. The revised UI and current APNs-enabled build have not been tested on this route. Public Funnel is separate. |
| Self-hosted FRP with the public-certificate entry ([deploy](<SELF_HOSTED_FRP.en.md>), [attach](<ATTACH_EXISTING_FRPS.en.md#choose-the-https-entry>)) | A public certificate | Expected to be trusted by iOS. Unverified in this preview. |
| Existing frps, self-signed passthrough entry ([attach](<ATTACH_EXISTING_FRPS.en.md#self-signed-passthrough-mode>)) | The gateway's own CA | Not usable: it requires the Android app's CA pinning, and ordinary iPhone browsers do not trust it either. Unverified. |
| Own reverse proxy, including one in front of your own cloudflared ([guide](<SELF_HOSTED_ORIGIN.en.md>)) | Your public certificate | Expected to be trusted by iOS. Unverified in this preview. |
| Managed Caddy ([guide](<CADDY_MANAGED.en.md>)) | A public certificate | Expected to be trusted by iOS. Unverified in this preview. |
| Loopback tunnel with your own frp stcp ([guide](<LOOPBACK_TUNNEL.en.md>)) | The plugin's private CA, on the phone's own `127.0.0.1` address | Not usable by default, like the local network. Unverified. |
| iroh experimental connection ([guide](<IROH.en.md>)) | Not an HTTPS origin for this shell | Not usable: it requires the full Android app. |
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
- **Notifications and native push bridge**: only `window.webkit.messageHandlers.dshMobilePush` is exposed, and only to the main frame on the exact enrolled gateway origin (subframes, foreign origins, and malformed messages are rejected; the handler detaches synchronously on retirement before the deny-all guard). Creating a per-enrollment push grant requires a native shell confirmation dialog displaying the exact enrolled origin (plus iOS notification permission when undetermined). Page loads and status checks never prompt, never start APNs registration, and never expose the cached device token to an ungranted enrollment; explicit **Refresh settings** recovery (`retryRegistration`) re-attempts APNs registration silently only after a grant exists, without granting OS or gateway consent.
- **Location**: on iOS 27 and later the request is denied. On iOS 26.5 it was neither granted nor answered: no prompt, no data, no crash, and the page stayed usable. See the Forget limitation above. iOS 18.4 to 26.4 are unverified.
- **Browser dialogs**: `window.confirm()` is shown only for the enrolled main frame, titled with the gateway address, with **Cancel** and **Continue**. `window.alert()` is not displayed and text-entry prompts are unavailable.
- **Downloads**: not supported. The shell can show a download notice; `blob:` and `data:` links instead get the generic refusal notice.
- **Other sites:** only the enrolled top page can request an external handoff. For an external HTTP(S) link or new window (`target="_blank"` or `window.open`), check the full URL in **Open external link?** Scripts can also trigger this prompt. Only **Open** passes the URL to iOS for the default browser or a linked app. The gateway page stays in place. URLs with a username or password, off-origin redirects or `location.href` changes, same-origin popups, form-submitted new windows and non-web schemes are not handed off. Embedded frames cannot trigger handoff; their own content follows normal WebKit rules.
- **Link previews and menus**: the shell disables WebKit link previews (`allowsLinkPreview = false`) and suppresses link context menus without disabling plain-text selection or copy. A long press on a link on iOS 27.2 showed neither a preview nor a link menu; it selected the link text and showed the system text menu. An interactive long press on iOS 26.5 is unverified.
- **Privacy**: while the app is inactive, an opaque cover hides the page, Gateway Settings (including the address), and shell-owned alerts. It hides them from accessibility without dismissing them, and restores them on activation. System sheets stay above the cover.

## Verification status

"Verified (Simulator)" means an automated test exercised it locally with Xcode 27.2 (27B52) on owned iOS Simulators, as noted per row. On the current integrated follow-up branch: the owned **iOS 26.5** Simulator passed the full controlled trust lane (**108/108**, 0 skipped, 0 XCResult runtime warnings); the owned **iOS 27.2** Simulator passed the **pure lane (43/43, 65 excluded)** and recorded **103/108** on the full controlled trust lane (all 15 APNs bridge tests, all 10 notification router tests, and all 20 new Task 2/3/4 tests passed; the 5 failures remain the unchanged pre-existing `GatewayFilePanelTests.activate(_:in:)` alert assistive-activation tests — **not** a passing strict/CI claim). Physical results below are for the earlier pre-APNs build only; signed-device APNs and GitHub Actions CI are **unverified**.

| Area | Evidence | Status |
| --- | --- | --- |
| Unsigned build and hosted tests | Integrated runs with local Xcode 27.2 (27B52): owned iOS 26.5 strict **108/108 passed** (0 skipped); owned iOS 27.2 pure **43/43 passed** (65 excluded, 0 skipped); owned iOS 27.2 full strict **103/108 passed, 5 failed** (5 unchanged pre-existing `GatewayFilePanelTests.activate(_:in:)` alert assistive-activation failures reproduced on the pre-APNs baseline) | Verified (iOS 26.5 strict & iOS 27.2 pure Simulator); iOS 27.2 full strict is red on 5 baseline alert tests (not a passing strict/CI claim) |
| Display name (`DSH Mobile`) and source `aps-environment` wiring | Two separate checks: (1) source-only structural checker `npm run check:ios-preview-entitlements` verified `DSHMobilePreview.entitlements` (`aps-environment = development`) and `CODE_SIGN_ENTITLEMENTS` on Debug and Release in `project.pbxproj`; (2) owned Simulator build audit and pure XCTest (`PreviewConfigurationTests`) verified `CFBundleDisplayName == "DSH Mobile"`, `.entitlements` is not copied as a bundle resource, and no paid-team provisioning or embedded `aps-environment` entitlement is present in the tested Simulator build | Verified (source metadata & owned Simulator build observations separately); signed embedded entitlement (`codesign -d --entitlements :-`) unverified |
| Origin-locked `dshMobilePush` bridge, per-enrollment grant & explicit retry (`GatewayPushBridge`) | 15 XCTest cases (8 pure + 7 loopback HTTPS fixture) passed on owned iOS 26.5 and iOS 27.2 Simulators using injected native permission/registration closures and real `WKWebView` documents | Verified (Simulator); real UIKit APNs callbacks and signed device unverified |
| Notification tap routing (`GatewayNotificationRouter`, recipient-bound cold/warm/inactive taps) | 10 XCTest cases (5 pure + 5 loopback HTTPS fixture) passed on owned iOS 26.5 and iOS 27.2 Simulators using projected tap fixtures (path & UUID validation, dedup, cold launch, warm active, inactive-to-active handoff, stale/legacy/wrong-recipient discard) | Verified (Simulator); real OS notification taps unverified |
| Gateway APNs config/storage, ES256 HTTP/2 sender, delivery fan-out & paired phone routes | Node/Vitest suites on macOS with synthetic in-process EC keys, synthetic device tokens, and an owned loopback HTTP/2 mock server (private `0600` config IO, strict loopback-only `/api/mobile-access/push/apns`, `apns-registrations.json` sidecar preserving `push-state.json` v1, JWT & connection invalidation, HTTP/2 status handling, `notifyCustom` fan-out, tap `resolve`, logout/revocation, `/mobile-access/push/apns/*` short-session ordering), plus an isolated actual DSH public Host contract fixture (`0.2.2-rc.2`) passing **39/39** (not a packed-package or full-runtime claim) | Verified (Node/gateway & isolated public Host contract fixtures only); real Apple APNs servers and Windows private-file ACL checks unverified |
| Phone **Settings → General → iPhone push notifications** UI & silent token refresh | Vitest suites (8 locales, controller states, Repair/Disable/Test/refresh guards) and provider-free Chromium mounted settings smoke (`smoke:push-settings`) at 320px and 900px with a mocked bridge and stand-in Switch | Verified (Vitest & provider-free Chromium fixture only); live gateway and physical iPhone WebView unverified |
| Desktop **Mobile Access → iOS App Push (APNs)** admin UI | Built local-web Chromium control smoke (`smoke:control-state`) passed **58/58** (**6** APNs cases, 52 legacy, `en` 1100 light and `zh` 360 dark, synthetic fixture); Desktop `dsh-app://app` transport exercised via mocks only (Vitest) | Verified (built local-web Chromium fixture & mocked Desktop transport only); live Electron DSH Desktop, real profiles, and real `.p8` keys unverified |
| Physical signed-device APNs (paid Apple Developer team, `.p8`, Apple delivery & taps) | None | Unverified |
| Only the enrolled origin can replace the top page | Loopback tests for origin, port, scheme and new-window boundaries | Verified (Simulator); physical iPhone unverified |
| External link confirmation and refusal recovery | Policy tests and loopback WebKit tests with injected opener, including credential rejection, redirects and refusal before the first page loads | Simulator only; real browser and Universal Link handoff unverified |
| A trusted certificate loads; untrusted, name-mismatched and expired certificates are refused by platform trust | Automated tests with generated certificates | Verified (Simulator) |
| Closed-pairing-window notice with one retry; warm return without reload | Automated tests | Verified (Simulator) |
| Stopped-page notice with retry | Automated test with an injected termination event | Verified (Simulator) for the injected event; real content-process termination unverified |
| Forget Gateway removes local website data; a new enrollment gets fresh storage | Automated tests with real WebKit storage removal | Verified (Simulator) |
| iOS 26.5: **Forget Gateway** after a location request | Two hosted launches: the first kept the saved `retiring` state with the view still held and the store still registered; the second reached setup with the old identifier gone, no view for the retired enrollment, and a different store on fresh enrollment | Verified (iOS 26.5 Simulator) |
| Privacy cover while the app is inactive | Automated tests; earlier pre-APNs build manually checked in the iPhone app switcher | Revised settings sheet not checked on a physical device |
| Location explicitly denied on iOS 27.2 and unanswered on iOS 26.5 | Automated tests on both runtimes | Verified (Simulator); iOS 18.4 to 26.4 unverified |
| Open-in-place Files picker, bounded staging, multiple selection and photo JPEG without location metadata | Simulator tests with injected picker and file inputs. Earlier manual checks covered opening and cancelling Files on the Simulator and selecting a file on the earlier pre-APNs physical build. | Current picker and file providers unverified on a phone |
| Real camera capture | A captured photo was delivered to the composer on the earlier pre-APNs physical build; the Simulator has no capture device | Revised build and first-permission, denial and cancellation paths not checked on the phone |
| Copy path and share from the mobile file preview | None | Unverified |
| Native text in the eight languages | String catalogs checked by an automated test; only English was rendered | Layout in the other languages unverified |
| iOS 18.4 to 26.4 | None | Unverified |
| Earlier pre-APNs build on iPhone 17 Pro Max (iOS 27.2.1) | Development-signed install, live use over private Tailscale Serve, cold relaunch, app-switcher privacy and retained draft, camera and Files, local Forget Gateway | Manual smoke of the pre-APNs build only; APNs, `DSH Mobile` display name, revised icon/settings, physical keyboard, VoiceOver, and Dynamic Type unverified |
| Real packed gateway (`dsh-mobile` 0.9.15, DSH 0.2.3-alpha.4, pre-APNs baseline) | iOS 27.2 Simulator through a loopback TLS-terminating reverse proxy: real web pairing, protected page and assets, live `/api/remote.mux`, draft retained through scene inactivation and a WebSocket interruption, renewal on the next root load with fixture-only shortened lifetimes (30 s session, 10 min device), revocation of the fixture's own pairing, closed-window 404 then one retry GET and fresh pairing in the same view, and module-setting confirmation whose Cancel (accessibility activation) left saved preferences byte-identical | Verified for this pre-APNs loopback setup only. Native APNs routes, private routes, and gateway-terminated TLS (`provided` mode) unverified |
| Hosted CI workflow | Never run on GitHub Actions; its pure-lane commands passed locally (**43/43**, 65 excluded) on owned iOS 27.2 Simulator, while full strict on iOS 27.2 hit 5 pre-existing alert assistive-activation failures (**103/108**) | Unverified (not a passing CI claim) |

## Running the tests

The hosted tests live in `apps/ios/DSHMobilePreviewTests` and run in two lanes whose exact expected test counts and exclusions are enforced by [ios-preview.yml](../.github/workflows/ios-preview.yml) and [`run-preview-trust-tests.mjs`](../apps/ios/scripts/run-preview-trust-tests.mjs).

- **Pure lane** (no network): the address rule, navigation policy, project configuration (`CFBundleDisplayName == "DSH Mobile"`, `.entitlements` not bundled as a resource), eight-locale string catalog, enrollment state, recovery state, file-chooser policy with a stand-in presenter, pure notification-router tests, and pure push-bridge tests. Trust-dependent tests are excluded by name in [ios-preview.yml](../.github/workflows/ios-preview.yml), and the lane fails if anything is skipped. Running the plain `xcodebuild` test action without the fixture reports trust-dependent tests as skipped, not passed.
- **Controlled trust lane** (full suite): runs every hosted test, including all loopback HTTPS trust-dependent tests (notification tap lifecycle and `WKWebView` push-bridge tests among them), using the fixture that [`run-preview-trust-tests.mjs`](../apps/ios/scripts/run-preview-trust-tests.mjs) provides.
- **Host / gateway Node checks (synthetic local fixtures):** `npm run check:ios-preview-entitlements` (included in `npm run verify`) checks source entitlement and `project.pbxproj` wiring only; `npm test` covers APNs config/storage, loopback HTTP/2 sender, delivery fan-out, paired phone routes, and settings logic using synthetic local fixtures without contacting Apple; `npm run smoke:push-settings` exercises the mounted APNs settings view in a provider-free Chromium fixture; `npm run smoke:control-state` exercises the built local-web Mobile Access APNs admin section in a synthetic Chromium fixture.

On a Simulator older than iOS 27, the trust runner also needs `idb` on `PATH` to tap real alert buttons on the owned Simulator. On iOS 27 and later, those tests activate the buttons through UIKit accessibility and do not need `idb`.

```sh
DSH_PREVIEW_LOCAL_OWNED_SIMULATOR=<DISPOSABLE-SIMULATOR-UDID> \
  node apps/ios/scripts/run-preview-trust-tests.mjs \
  --owned-simulator <DISPOSABLE-SIMULATOR-UDID> --evidence <NEW-directory>
```

The trust lane changes the Simulator you name. Use an iPhone Simulator that you created for this purpose and that is already booted, and address it by its exact UDID, never with `booted` or a Simulator you share with other work. The runner generates a throwaway certificate authority, installs it into that Simulator with `xcrun simctl keychain`, and the CA stays there until the Simulator is deleted. It writes logs, build products and the test result bundle into the new directory, which contains local paths and the Simulator's UDID: review it before sharing, and never publish it with a real gateway address, a pairing link or chat content. Unfiltered runs enforce the runner's exact `EXPECTED_TOTAL` count and required cases: all passed, none skipped.

The workflow runs both lanes on a GitHub-hosted macOS runner, each on a Simulator that the job creates and deletes itself, with Xcode 27.2 and iOS 27.2 selected explicitly. It has not run on GitHub Actions yet; locally on iOS 27.2, the pure lane passed **43/43** while the controlled trust lane recorded **103/108** due to five unchanged pre-existing alert assistive-activation failures in `GatewayFilePanelTests` (the owned iOS 26.5 Simulator passed **108/108**).

## Reporting a problem

Follow [Report a problem](<../CONTRIBUTING.md#report-a-problem>) and add the iPhone model and iOS version, the Xcode version you built with, the route type and the exact notice text. Redact the real gateway address, and never attach a pairing link or code. For a suspected security flaw, use [private vulnerability reporting](<../SECURITY.md#reporting-a-vulnerability>).
