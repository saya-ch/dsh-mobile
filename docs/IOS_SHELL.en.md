# iPhone source preview (iOS shell)

[简体中文](<IOS_SHELL.md>) · [Documentation](<README.md>)

> **Optional, source-only preview.** `apps/ios` contains **DSH Mobile Preview**, a thin native shell around the same DSH Mobile page that Safari loads. Nobody provides a signed build, a TestFlight, an App Store listing or a download: you build it yourself in Xcode and development-sign it with your own Apple team. It does not replace the [Home Screen web app (PWA)](<../README.en.md#iphone-and-ipad-home-screen-web-app-pwa>), which remains the no-install way to use DSH Mobile on iPhone and iPad. Large parts of this preview are **unverified**; read the [verification status](<#verification-status>) before relying on it.

## What this preview is

- The plugin still runs on your computer. The shell is a single-screen iPhone app (iPhone only, iOS 18.4 or later) with one web view that opens **one** gateway: the HTTPS origin (scheme, host and effective port) you enter. It ships no copy of the page, adds no script or bridge to it, and has no settings beyond the gateway address and **Forget Gateway**.
- It never asks for a pairing code or a password in native UI. Sign-in, pairing, session renewal and chat all happen in the gateway's own pages.
- It adds no notifications. [Web Push](<WEB_PUSH.en.md#using-dsh-mobile-on-iphone-and-ipad>) is a capability of the Home Screen web app, not of this shell.
- The computer, DSH and the Mobile Gateway must stay running and be reachable from the phone, exactly as for the Home Screen web app. Nothing works offline.

## Build and prerequisites

You need:

- **The repository source.** The iOS project is not part of the npm package. Download or clone the [`saya-ch/dsh-mobile`](https://github.com/saya-ch/dsh-mobile) source and open `apps/ios/DSHMobilePreview.xcodeproj`.
- **Xcode 27.2.** The project file uses object version 110, which needs Xcode 27.2 (build 27B52) to open. Older Xcode versions cannot open it; newer versions are unverified.
- **Nothing else for the Simulator.** For your own iPhone you also need your own Apple team, see [below](<#sign-it-for-your-own-iphone>).

### Run it in the iOS Simulator (no signing)

Open the project, choose the `DSHMobilePreview` scheme and an iPhone Simulator as the run destination, then run. The repository contains no team, certificate or provisioning profile, and a Simulator build needs none: Xcode signs it ad hoc. Every committed check runs unsigned `test` or `build-for-testing` on Xcode 27.2; the plain `xcodebuild … build` shown below was run manually once and builds with ad-hoc “Sign to Run Locally” signing, which is not a committed check.

```sh
xcodebuild -project apps/ios/DSHMobilePreview.xcodeproj -scheme DSHMobilePreview \
  -destination "platform=iOS Simulator,id=<SIMULATOR-UDID>" build
```

Find the Simulator's UDID with `xcrun simctl list devices`.

### Sign it for your own iPhone

The general flow is Apple's, described in [Running your app on simulated or physical devices](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices) and [Enabling Developer Mode on a device](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device):

1. In Xcode, sign in with your Apple Account under **Xcode > Settings > Apple Accounts**.
2. Select the `DSHMobilePreview` target, open **Signing & Capabilities** and choose your Team. Signing is already set to automatic. If Xcode reports that the bundle identifier is not available, change it to one that is unique to you.
3. Pair the iPhone with your Mac, turn on **Developer Mode** on the phone (**Settings > Privacy & Security**) and select the phone as the run destination. Xcode registers the device and creates the development provisioning profile.
4. Run.

**Unverified:** nobody has yet built, signed, installed or launched this preview on a physical iPhone. This guide does not describe Apple account types or device limits. According to Apple, with a Personal Team, which is what Xcode calls an Apple Account with no developer program membership, the provisioning profile expires 7 days after it is issued and you then need to rebuild and reinstall the app; other account types have different limits, so see Apple's [Developer account overview](https://developer.apple.com/help/account/basics/about-your-developer-account/).

### Keep signing changes local

Selecting a team or changing the bundle identifier writes both into `apps/ios/DSHMobilePreview.xcodeproj/project.pbxproj`, a tracked file. Do not commit that change. Before you update the source or contribute, inspect that file's diff and revert only your signing changes there (do not restore the whole tracked file, which would also discard unrelated local edits); or work in a separate local checkout. Select your team again afterwards. `xcodebuild` also accepts `DEVELOPMENT_TEAM` and `PRODUCT_BUNDLE_IDENTIFIER` as build settings on its command line, which leaves the project file untouched; that route has not been verified on a device. `apps/ios/.gitignore` lists `Local.xcconfig`, but nothing in the project reads that file.

## Signing, trust and pairing

These are three separate things:

| | What it is | Provided by | When it is missing |
| --- | --- | --- | --- |
| Signing | Getting your own build onto your iPhone | Your Apple team, in Xcode | The app cannot be installed. It has nothing to do with the gateway. |
| Trust | The phone itself trusting the gateway's HTTPS certificate | The certificate's issuer, as verified by iOS | Nothing loads. No retry can succeed until the certificate is trustworthy. |
| Pairing | This device being allowed to use the gateway | The gateway's own pairing page | The page asks for a pairing code. |

- **Trust is never bypassed.** The shell uses WebKit's default certificate verification. It offers no way to continue past the error, no certificate pinning, and no way to import a CA or a credential. An untrusted, mismatched or expired certificate produces "Could not establish a trusted HTTPS connection to the gateway." and nothing is loaded.
- **Pairing is entered in the page, never in native UI.** The only value the app's own interface accepts is the gateway address.

## Connect and pair

1. On the computer, install and enable the plugin and set up a channel as described in the [connection guide](<../README.en.md#connection-guide>). Use a channel whose certificate the phone trusts; see [route status](<#route-status>).
2. In the app, enter the gateway's HTTPS origin, for example `https://dsh.example.com` or `https://dsh.example.com:8815`, then tap **Connect**. Only the scheme, host and port are accepted; any path other than a bare `/`, a query, a fragment or sign-in details are refused with "Enter an HTTPS gateway address without a path, query, or sign-in details." IPv4 and bracketed IPv6 addresses are accepted. Unicode domain names are refused; use the ASCII (Punycode) form.
3. The shell loads the gateway root and the gateway's usual pages take over. On the computer, open the pairing window (**Generate pairing QR code** or **Copy pairing link**). On the phone, choose **Open pairing** on the gateway's reconnect page and enter the 43-character pairing code while that window is open. Android keys (`dsh1.` or `dsh2.`) are not browser pairing codes.
4. On later launches the shell loads the gateway root again and the page signs in with the existing pairing. The app keeps one gateway at a time; to switch, use **Forget Gateway** first.

A temporary address that changes is a different origin: forget the gateway, then enter and pair the new address. Pairing does not move across origins on its own.

## Recovery

The shell never reloads the page on its own, never replays a form submission and never retries automatically. Every retry is one tap that loads one fixed address.

| Situation | What you see | What to do |
| --- | --- | --- |
| You switch away from the app and return | The open page is kept, not reloaded | Nothing |
| The gateway's certificate is not trusted, expired or wrong for the address | "Could not establish a trusted HTTPS connection to the gateway." | Fix the certificate or use a trusted route, then tap **Try Again** (loads the gateway root once) |
| The gateway cannot be reached or the connection is lost | "Could not reach the gateway. Check your connection and try again." | Check the network and the computer, then tap **Try Again** |
| The page's content process was stopped | "The gateway page stopped. Try loading it again." | Tap **Try Again** (loads the gateway root once; what was on the page is gone) |
| The computer's pairing window is closed | "Open pairing on your computer, then try again." | Open pairing on the computer, then tap **Try Again** |
| The gateway answers another HTTP error, such as 403, 500 or 503 (including while a reverse proxy is still starting) | "Could not load this gateway page." | Tap **Try Again** (loads the gateway root once). A gateway asking for HTTP authentication leaves the page blank with the same notice and **Try Again**; nothing is replayed from the failed form. |
| The page fails to load for another reason | The same notice, with **Try Again** | Tap **Try Again** (loads the gateway root once) |
| A link, a download or a new window is refused | "This page could not be opened in the preview." or the download notice | Nothing is sent to another app. Links that open another site or a new window cannot be opened from the preview; same-window links to other sites show the notice. Use Safari or the Home Screen app for that. |
| The setup cannot be saved after you tap **Connect** | "Could not save the gateway setup." | You stay on the address screen. Try again; if it persists, report it. |
| The saved setup cannot be read | "Could not read the saved gateway setup." | Tap **Try Again** to read it again. Until it can be read, the app neither connects nor enrolls anything. |

### Closed pairing window

The gateway serves its pairing page only while a pairing window is open on the computer. When that page answers 404, the shell cancels the response before displaying it, keeps the current page and shows "Open pairing on your computer, then try again." **Try Again** then loads the pairing page exactly once: there is no reload loop and no repeated request.

### Session renewal

When the session expires or the pairing is revoked, the open page keeps its last document, does not renew itself and shows no native notice. The gateway refuses its reconnect attempts. Relaunch the app to load the gateway root: the gateway's reconnect page renews the session using the existing pairing, or offers **Open pairing** if the device was revoked or reset. In that case, open a pairing window on the computer and use a fresh code. You do not need **Forget Gateway**. You can revoke or reset a pairing in the plugin's device list on the computer.

### Forget gateway

**Forget Gateway**, above the page, asks "Remove this gateway and its website data from this app? This does not change your account on the gateway."

- It removes this app's local website data for this gateway only and returns the app to the address screen. Retirement cuts the page off from shell features synchronously and replaces the document asynchronously with an empty page (a deny-all guard admits only the fixed `about:blank` until the view dies).
- It does **not** remove the pairing or the device on the gateway. To revoke this phone, do it in the plugin's device list on the computer.
- Safari, the Home Screen web app and other apps keep their own data. A new enrollment gets fresh, empty website data, so you pair again.
- If the change cannot be saved, the gateway stays enrolled: "Could not save this change. The gateway is still enrolled."
- While data is being removed you see "Removing this gateway’s website data…". If WebKit still holds the view and removal cannot finish, you see "Could not remove this gateway’s website data. Try again." **Try Again** repeats the removal. The app also resumes removal at the next launch, as measured in a two-launch test on iOS 26.5. The address screen stays blocked until removal finishes.

**Known limitation measured on iOS 26.5:** after a gateway page asks for location, WebKit keeps its view alive and **Forget Gateway** cannot finish in that process. The shell shows the removal-failure notice, cuts the old page off from shell features synchronously and replaces it asynchronously with an empty page. In a two-launch test, removal completed at the next launch. iOS 18.4 to 26.4 are unverified. The DSH Mobile page itself does not use location.

## Route status

The preview opens one HTTPS origin, and the phone itself must trust its certificate. The Android app can pin a private CA; this shell cannot. The real packed gateway was exercised on the iOS 27.2 Simulator through a loopback TLS-terminating reverse proxy in front of the plain loopback gateway. That test does not verify the routes below or gateway-terminated TLS (`provided` mode with `Secure` and `__Host-` cookies and HSTS).

| Route | Certificate the phone sees | In this preview |
| --- | --- | --- |
| [Local network](<../README.en.md#local-network>) | The plugin's private CA, which browsers warn about | Not usable by default: the shell can neither pin nor bypass it. No procedure for trusting that CA on an iPhone has been verified. Unverified. |
| Tailscale Funnel, cpolar, cloudflared quick or named tunnel ([Cloudflare](<CLOUDFLARE_TUNNEL.en.md>), [cpolar](<CPOLAR_SUBDOMAIN.en.md>)) | A public certificate | Expected to be trusted by iOS. Unverified in this preview. |
| Tailnet-only Tailscale Serve (tailnet members only, no public URL) | Depends on the tailnet's certificate setup | Unverified in this preview. Public Funnel is a separate route. |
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
| **Choose Files** | The system Files picker in copy mode. Several files can be picked when the page's own input allows it; folders cannot be picked. |
| **Take Photo** | Shown only when the device has a camera. It takes one still photo; there is no video. The camera permission is requested only after you choose this option. |
| **Cancel** | Nothing is attached. |

- A captured photo is attached as a JPEG named `photo-<random>.jpg`, with its orientation normalized and without location metadata.
- There is no photo-library picker, no video and no microphone.
- A file or photo whose result arrives too late, after the page navigated or the gateway was forgotten, is dropped and never delivered to a new page.

What a page can and cannot get from the shell:

- **Camera, microphone and motion** from page script: always denied.
- **Location**: on iOS 27 and later the request is denied. On iOS 26.5 it was neither granted nor answered: no prompt, no data, no crash, and the page stayed usable. See the Forget limitation above. iOS 18.4 to 26.4 are unverified.
- **Browser dialogs**: `window.confirm()` is shown only for the enrolled main frame, titled with the gateway address, with **Cancel** and **Continue**. `window.alert()` is not displayed and text-entry prompts are unavailable.
- **Downloads**: not supported. The shell can show a download notice; `blob:` and `data:` links instead get the generic refusal notice.
- **Other sites**: links to other origins, the same host on another port, non-HTTPS addresses and new windows are refused. Nothing is handed to Safari or any other app. Embedded content inside the page follows the page's and WebKit's normal rules; a frame can take the top page only to another address on the enrolled origin.
- **Link previews and menus**: the shell disables WebKit link previews (`allowsLinkPreview = false`) and suppresses link context menus without disabling plain-text selection or copy. A long press on a link on iOS 27.2 showed neither a preview nor a link menu; it selected the link text and showed the system text menu. An interactive long press on iOS 26.5 is unverified.
- **Privacy**: while the app is inactive, an opaque cover hides the page, the gateway address and shell-owned alerts (confirmation and chooser). It hides the alerts from accessibility without dismissing them, and restores them on activation. System sheets stay above the cover.

## Verification status

Everything below was measured at most in the iOS Simulator with Xcode 27.2 (27B52). **Nothing has been measured on a physical iPhone.** "Verified (Simulator)" means an automated test exercised it on iOS 27.2 and iOS 26.5 Simulators unless stated otherwise.

| Area | Evidence | Status |
| --- | --- | --- |
| Unsigned build and hosted tests | Local runs with Xcode 27.2 (27B52) on iOS 27.2 and 26.5 Simulators | Verified (Simulator) |
| Only the enrolled origin can replace the page; other origins, other ports, non-HTTPS addresses and new windows are refused | Automated tests against loopback fixtures | Verified (Simulator); physical iPhone unverified |
| A trusted certificate loads; untrusted, name-mismatched and expired certificates are refused by platform trust | Automated tests with generated certificates | Verified (Simulator) |
| Closed-pairing-window notice with one retry; warm return without reload | Automated tests | Verified (Simulator) |
| Stopped-page notice with retry | Automated test with an injected termination event | Verified (Simulator) for the injected event; real content-process termination unverified |
| Forget Gateway removes local website data; a new enrollment gets fresh storage | Automated tests with real WebKit storage removal | Verified (Simulator) |
| iOS 26.5: **Forget Gateway** after a location request | Two hosted launches: the first kept the saved `retiring` state with the view still held and the store still registered; the second reached setup with the old identifier gone, no view for the retired enrollment, and a different store on fresh enrollment | Verified (iOS 26.5 Simulator) |
| Privacy cover while the app is inactive | Automated test | Verified (Simulator); appearance in the app switcher on a device unverified |
| Location explicitly denied on iOS 27.2 and unanswered on iOS 26.5 | Automated tests on both runtimes | Verified (Simulator); iOS 18.4 to 26.4 unverified |
| File chooser policy, copy mode, multiple selection, photo JPEG without location metadata | Automated tests, mostly with a stand-in presenter. Separately, a manual interactive probe on iOS 27.2 opened the real chooser and the system Files picker and tapped the system Cancel; this probe is not a committed test. | Partly verified (Simulator). A real file chosen through the system Files picker and delivered to the page: unverified |
| Real camera capture | None; the Simulator has no capture device | Unverified |
| Copy path and share from the mobile file preview | None | Unverified |
| Native text in the eight languages | String catalogs checked by an automated test; only English was rendered | Layout in the other languages unverified |
| iOS 18.4 to 26.4 | None | Unverified |
| Any physical iPhone: signing, install, launch, keyboard, app switching, VoiceOver, Dynamic Type | None | Unverified |
| Real packed gateway (`dsh-mobile` 0.9.15, DSH 0.2.3-alpha.4) | iOS 27.2 Simulator through a loopback TLS-terminating reverse proxy: real web pairing, protected page and assets, live `/api/remote.mux`, draft retained through scene inactivation and a WebSocket interruption, renewal on the next root load with fixture-only shortened lifetimes (30 s session, 10 min device), revocation of the fixture's own pairing, closed-window 404 then one retry GET and fresh pairing in the same view, and module-setting confirmation whose Cancel (accessibility activation) left saved preferences byte-identical | Verified for this loopback setup only. Private routes and gateway-terminated TLS (`provided` mode) unverified |
| Hosted CI workflow | Never run on GitHub; its build and test commands were executed locally only | Unverified |

## Running the tests

The hosted tests live in `apps/ios/DSHMobilePreviewTests` and run in two lanes.

- **Pure lane** (21 tests, no network): the address rule, navigation policy, project configuration, eight-locale string catalog, enrollment state, recovery state and file-chooser policy with a stand-in presenter. The 47 trust-dependent tests are excluded in [ios-preview.yml](../.github/workflows/ios-preview.yml), and the lane fails if anything is skipped. Running the plain `xcodebuild` test action without the fixture reports those 47 tests as skipped, not passed.
- **Controlled trust lane** (68 tests): the full suite, including all 47 trust-dependent tests. It needs the loopback HTTPS fixture that [`run-preview-trust-tests.mjs`](../apps/ios/scripts/run-preview-trust-tests.mjs) provides.

On a Simulator older than iOS 27, the trust runner also needs `idb` on `PATH` to tap real alert buttons on the owned Simulator. On iOS 27 and later, those tests activate the buttons through UIKit accessibility and do not need `idb`.

```sh
DSH_PREVIEW_LOCAL_OWNED_SIMULATOR=<DISPOSABLE-SIMULATOR-UDID> \
  node apps/ios/scripts/run-preview-trust-tests.mjs \
  --owned-simulator <DISPOSABLE-SIMULATOR-UDID> --evidence <NEW-directory>
```

The trust lane changes the Simulator you name. Use an iPhone Simulator that you created for this purpose and that is already booted, and address it by its exact UDID, never with `booted` or a Simulator you share with other work. The runner generates a throwaway certificate authority, installs it into that Simulator with `xcrun simctl keychain`, and the CA stays there until the Simulator is deleted. It writes logs, build products and the test result bundle into the new directory, which contains local paths and the Simulator's UDID: review it before sharing, and never publish it with a real gateway address, a pairing link or chat content. The unfiltered runner requires exactly 68 tests and all required cases: all passed, none skipped.

The workflow runs both lanes on a GitHub-hosted macOS runner, each on a Simulator that the job creates and deletes itself, with Xcode 27.2 selected explicitly. It has not run on GitHub yet.

## Reporting a problem

Follow [Report a problem](<../CONTRIBUTING.md#report-a-problem>) and add the iPhone model and iOS version, the Xcode version you built with, the route type and the exact notice text. Redact the real gateway address, and never attach a pairing link or code. For a suspected security flaw, use [private vulnerability reporting](<../SECURITY.md#reporting-a-vulnerability>).
