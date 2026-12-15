# iPhone source preview (iOS shell)

[简体中文](<IOS_SHELL.md>) · [Documentation](<README.md>)

> **Optional, source-only preview.** `apps/ios` contains **DSH Mobile Preview**, a thin native shell around the same DSH Mobile page that Safari loads. Nobody provides a signed build, a TestFlight, an App Store listing or a download: you build it yourself in Xcode and development-sign it with your own Apple team. It does not replace the [Home Screen web app (PWA)](<../README.en.md#iphone-and-ipad-home-screen-web-app-pwa>), which remains the no-install way to use DSH Mobile on iPhone and iPad. Large parts of this preview are **unverified**; read the [verification status](<#verification-status>) before relying on it.

## What this preview is

- The plugin still runs on your computer. The shell is an iPhone app (iPhone only, iOS 18.4 or later) with one web view that opens **one** gateway: the HTTPS origin (scheme, host and effective port) you enter. It ships no copy of the page and adds no script or bridge to it. The gateway page has no permanent native header; **Gateway Settings** is separate.
- It never asks for a pairing code or a password in native UI. Sign-in, pairing, session renewal and chat all happen in the gateway's own pages.
- It adds no notifications. [Web Push](<WEB_PUSH.en.md#using-dsh-mobile-on-iphone-and-ipad>) is a capability of the Home Screen web app, not of this shell.
- Like the Home Screen web app, pairing and chat require the computer, DSH and Mobile Gateway to be running and reachable. The app's own **Gateway Settings** is available even when the gateway is unreachable.

## Build and prerequisites

You need:

- **The repository source.** The iOS project is not part of the npm package. Download or clone the [`saya-ch/dsh-mobile`](https://github.com/saya-ch/dsh-mobile) source and open `apps/ios/DSHMobilePreview.xcodeproj`.
- **Xcode 27.2.** The project file uses object version 110, which needs Xcode 27.2 (build 27B52) to open. Older Xcode versions cannot open it; newer versions are unverified.
- **Nothing else for the Simulator.** For your own iPhone you also need your own Apple team, see [below](<#sign-it-for-your-own-iphone>).

### Run it in the iOS Simulator (no signing)

Open the project, choose the `DSHMobilePreview` scheme and an iPhone Simulator as the run destination, then run. The repository contains no team, certificate or provisioning profile, and a Simulator build needs none: Xcode signs it ad hoc. Every committed check runs unsigned `build-for-testing` and `test-without-building` on Xcode 27.2; the plain `xcodebuild … build` shown below was run manually once and builds with ad-hoc “Sign to Run Locally” signing, which is not a committed check.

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

An earlier build was development-signed, installed and launched on an iPhone 17 Pro Max. The icon and Gateway Settings changes described here were not reinstalled on that device. According to Apple, with a Personal Team, which is what Xcode calls an Apple Account with no developer program membership, the provisioning profile expires 7 days after it is issued and you then need to rebuild and reinstall the app; other account types have different limits, so see Apple's [Developer account overview](https://developer.apple.com/help/account/basics/about-your-developer-account/).

### Keep signing changes local

Selecting a team or changing the bundle identifier writes both into `apps/ios/DSHMobilePreview.xcodeproj/project.pbxproj`, a tracked file. Do not commit that change. Before you update the source or contribute, inspect that file's diff and revert only your signing changes there (do not restore the whole tracked file, which would also discard unrelated local edits); or work in a separate local checkout. Select your team again afterwards. `xcodebuild` also accepts `DEVELOPMENT_TEAM` and `PRODUCT_BUNDLE_IDENTIFIER` as build settings on its command line, which leaves the project file untouched. The team-only override was used for the physical test of the earlier build. `apps/ios/.gitignore` lists `Local.xcconfig`, but nothing in the project reads that file.

### Customize the app icon for your own build

By default the preview uses the project's default app artwork, the same DSH whale-girl mascot holding a phone as Android's default launcher icon. To use your own artwork, open **Assets → AppIcon** in Xcode and drop an opaque 1024 × 1024 square PNG into the iOS **Any** slot. Fill the square edge to edge and leave the corners square: iOS rounds them. Rebuild and install over your existing app with the same signing team and bundle identifier to retain its data; don't uninstall first. This is a build-time change, not an option in the installed app. Keep personal artwork changes out of contributions.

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
3. The gateway's pages take over. On a computer signed in to DSH, open **Mobile Access**, choose the channel matching the phone's address, and select **Generate pairing QR code**. In the open pairing window, use **Copy Mobile pairing code**. On the phone, choose **Open pairing** on the gateway's reconnect page and enter the 43-character code before the window closes. The eight-character DSH Web sign-in code and Android keys (`dsh1.` or `dsh2.`) are not Mobile pairing codes. If an older gateway only provides a browser pairing link, the 43-character code is the value after `token=` in that link's fragment. Keep both the link and the code private.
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
- It does **not** remove the pairing or the device on the gateway. To revoke this phone, do it in the plugin's device list on the computer.
- Safari, the Home Screen web app and other apps keep their own data. A new enrollment gets fresh, empty website data, so you pair again.
- If the app cannot save the removal request, the gateway stays enrolled. Even before the first page loads, you can reopen **Gateway Settings** and try forgetting again. **Try Again**, if shown for a failed load, retries the page, not the removal.
- While data is being removed you see "Removing this gateway’s website data…". If WebKit still holds the view and removal cannot finish, you see "Could not remove this gateway’s website data. Try again." **Try Again** repeats the removal. The app is designed to resume removal at the next launch (two-launch completion is unverified in the repository's automated suite; an earlier manual two-launch probe on iOS 26.5 Simulator observed it completing). The address screen stays blocked until removal finishes.

**Known limitation observed on iOS 26.5:** after a gateway page asks for location, WebKit keeps its view alive and **Forget Gateway** cannot finish in that process. The shell shows the removal-failure notice, immediately cuts the old page off from shell features and tries to replace it with an empty page. Next-launch completion is unverified by automated two-process tests in the repository (a manual two-launch Simulator probe observed completion on the next launch). iOS 18.4 to 26.4 are unverified. The DSH Mobile page itself does not use location.

## Route status

The preview opens one HTTPS origin, and the phone itself must trust its certificate. The Android app can pin a private CA; this shell cannot. The real packed gateway was exercised on the iOS 27.2 Simulator through a loopback TLS-terminating reverse proxy in front of the plain loopback gateway. That test does not verify the routes below or gateway-terminated TLS (`provided` mode with `Secure` and `__Host-` cookies and HSTS).

| Route | Certificate the phone sees | In this preview |
| --- | --- | --- |
| [Local network](<../README.en.md#local-network>) | The plugin's private CA, which browsers warn about | Not usable by default: the shell can neither pin nor bypass it. No procedure for trusting that CA on an iPhone has been verified. Unverified. |
| Tailscale Funnel, cpolar, cloudflared quick or named tunnel ([Cloudflare](<CLOUDFLARE_TUNNEL.en.md>), [cpolar](<CPOLAR_SUBDOMAIN.en.md>)) | A public certificate | Expected to be trusted by iOS. Unverified in this preview. |
| Tailnet-only Tailscale Serve (tailnet members only, no public URL) | Depends on the tailnet's certificate setup | Basic pairing and conversation use were observed on an earlier physical build. The revised UI has not been tested on this route. Public Funnel is separate. |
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
- **Location**: on iOS 27 and later the request is denied. On iOS 26.5 it was neither granted nor answered: no prompt, no data, no crash, and the page stayed usable. See the Forget limitation above. iOS 18.4 to 26.4 are unverified.
- **Browser dialogs**: `window.confirm()` is shown only for the enrolled main frame, titled with the gateway address, with **Cancel** and **Continue**. `window.alert()` is not displayed and text-entry prompts are unavailable.
- **Downloads**: not supported. The shell can show a download notice; `blob:` and `data:` links instead get the generic refusal notice.
- **Other sites:** only the enrolled top page can request an external handoff. For an external HTTP(S) link or new window (`target="_blank"` or `window.open`), check the full URL in **Open external link?** Scripts can also trigger this prompt. Only **Open** passes the URL to iOS for the default browser or a linked app. The gateway page stays in place. URLs with a username or password, off-origin redirects or `location.href` changes, same-origin popups, form-submitted new windows and non-web schemes are not handed off. Embedded frames cannot trigger handoff; their own content follows normal WebKit rules.
- **Link previews and menus**: the shell disables WebKit link previews (`allowsLinkPreview = false`) and suppresses link context menus without disabling plain-text selection or copy. A long press on a link on iOS 27.2 showed neither a preview nor a link menu; it selected the link text and showed the system text menu. An interactive long press on iOS 26.5 is unverified.
- **Privacy**: while the app is inactive, an opaque cover hides the page, Gateway Settings (including the address), and shell-owned alerts. It hides them from accessibility without dismissing them, and restores them on activation. System sheets stay above the cover.

## Verification status

"Verified (Simulator)" means an automated test exercised it on iOS 27.2 and iOS 26.5 Simulators with Xcode 27.2 (27B52), unless stated otherwise. Physical results below are for the earlier build, not the revised icon, settings or pairing screens.

| Area | Evidence | Status |
| --- | --- | --- |
| Unsigned build and hosted tests | Local runs with Xcode 27.2 (27B52) on owned Simulators. iOS 26.5 controlled trust lane: 92 of 92 passed, none skipped. iOS 27.2 pure lane: 35 of 35 passed, none skipped. iOS 27.2 controlled trust lane: 92 of 92 passed, none skipped | Verified (Simulator) for all three lanes. Not a passing CI claim |
| Only the enrolled origin can replace the top page | Loopback tests for origin, port, scheme and new-window boundaries | Verified (Simulator); physical iPhone unverified |
| External link confirmation and refusal recovery | Policy tests and loopback WebKit tests with injected opener, including credential rejection, redirects and refusal before the first page loads | Simulator only; real browser and Universal Link handoff unverified |
| A trusted certificate loads; untrusted, name-mismatched and expired certificates are refused by platform trust | Automated tests with generated certificates | Verified (Simulator) |
| Closed-pairing-window notice with one retry; warm return without reload | Automated tests | Verified (Simulator) |
| Stopped-page notice with retry | Automated test with an injected termination event | Verified (Simulator) for the injected event; real content-process termination unverified |
| Forget Gateway removes local website data; a new enrollment gets fresh storage | Automated tests with real WebKit storage removal | Verified (Simulator) |
| iOS 26.5: **Forget Gateway** after a location request | Single-process automated tests in `GatewayEnrollmentTests` cover `.retiring` state persistence and stale-view blocking; an earlier manual two-launch Simulator probe observed completion on the second launch, with no multi-process automated test or saved run artifact in the repository | Unverified (two-launch completion; single-process `.retiring` persistence verified) |
| Privacy cover while the app is inactive | Automated tests; earlier build manually checked in the iPhone app switcher | Revised settings sheet not checked on a physical device |
| Location explicitly denied on iOS 27.2 and unanswered on iOS 26.5 | Automated tests on both runtimes | Verified (Simulator); iOS 18.4 to 26.4 unverified |
| Open-in-place Files picker, bounded staging, multiple selection and photo JPEG without location metadata | Simulator tests with injected picker and file inputs. Earlier manual checks covered opening and cancelling Files on the Simulator and selecting a file on the earlier physical build. | Current picker and file providers unverified on a phone |
| Real camera capture | A captured photo was delivered to the composer on the earlier physical build; the Simulator has no capture device | Revised build and first-permission, denial and cancellation paths not checked on the phone |
| Copy path and share from the mobile file preview | None | Unverified |
| Native text in the eight languages | String catalogs checked by an automated test; only English was rendered | Layout in the other languages unverified |
| iOS 18.4 to 26.4 | None | Unverified |
| Earlier build on iPhone 17 Pro Max (iOS 27.2.1) | Development-signed install, live use over private Tailscale Serve, cold relaunch, app-switcher privacy and retained draft, camera and Files, local Forget Gateway | Manual smoke; physical keyboard, VoiceOver, Dynamic Type and revised UI unverified |
| Real packed gateway (`dsh-mobile` 0.9.15, DSH 0.2.3-alpha.4) | iOS 27.2 Simulator through a loopback TLS-terminating reverse proxy: real web pairing, protected page and assets, live `/api/remote.mux`, draft retained through scene inactivation and a WebSocket interruption, renewal on the next root load with fixture-only shortened lifetimes (30 s session, 10 min device), revocation of the fixture's own pairing, closed-window 404 then one retry GET and fresh pairing in the same view, and module-setting confirmation whose Cancel (accessibility activation) left saved preferences byte-identical | Verified for this loopback setup only. Private routes and gateway-terminated TLS (`provided` mode) unverified |
| Hosted CI workflow | Check the selection and commit in the Actions run. A focused result is not evidence of a full run | Per commit |

## Running the tests

The hosted tests live in `apps/ios/DSHMobilePreviewTests`. The [test inventory](../apps/ios/scripts/preview-tests.mjs) defines two environments for a **full** run:

- **Pure lane** (35 tests): no loopback fixture or added CA; UIKit and WebKit can still run. The inventory excludes 57 fixture-dependent tests by name. Running the plain `xcodebuild` test action without the fixture reports those tests as skipped, not passed.
- **Controlled trust lane** (92 tests): the full suite, including all 57 trust-dependent tests. It needs the loopback HTTPS fixture that [`run-preview-trust-tests.mjs`](../apps/ios/scripts/run-preview-trust-tests.mjs) provides.

On a Simulator older than iOS 27, the trust runner also needs `idb` on `PATH` to tap real alert buttons on the owned Simulator. On iOS 27 and later, those tests activate the buttons through UIKit accessibility and do not need `idb`.

```sh
DSH_PREVIEW_LOCAL_OWNED_SIMULATOR=<DISPOSABLE-SIMULATOR-UDID> \
  node apps/ios/scripts/run-preview-trust-tests.mjs \
  --owned-simulator <DISPOSABLE-SIMULATOR-UDID> --evidence <NEW-directory>
```

The trust lane changes the Simulator you name. Use an iPhone Simulator that you created for this purpose and that is already booted, and address it by its exact UDID, never with `booted` or a Simulator you share with other work. The runner generates a throwaway certificate authority, installs it into that Simulator with `xcrun simctl keychain`, and the CA stays there until the Simulator is deleted. It writes logs, build products and the test result bundle into the new directory, which contains local paths and the Simulator's UDID: review it before sharing, and never publish it with a real gateway address, a pairing link or chat content. The unfiltered runner requires exactly 92 tests and all required cases: all passed, none skipped.

### Reading the iOS check

On every PR and `main` push, [the workflow](../.github/workflows/ios-preview.yml) checks the event commit on Linux. The [selector](../apps/ios/scripts/select-preview-ci.mjs) uses Git history, including deleted paths. Only unrelated changes skip the Mac. Unknown preview paths or incomplete history require a full run. Check that **select** succeeded: a skipped Mac job after a selector failure is not a pass.

- **Focused:** one unsigned build and one fresh iPhone 17 Simulator (Xcode 27.2, iOS 27.2). CI checks that Xcode discovers the entire inventory before filtering. The controlled fixture runs 22 essential tests, including real WebKit and negative TLS controls. Enrollment, files and navigation each add two cases; shared changes such as the controller, fixtures, project or CI select all 28. This does **not** test the independent no-fixture environment.
- **Full:** one build, first the 35 pure tests, then, only after success and deletion of that Simulator, all 92 tests on a fresh Simulator with the fixture. This is required on upstream `main` nightly (03:17 UTC), on manual candidate checks and on `main` pushes changing the workflow, inventory or runner. Verify both modes locally before publishing changes to those checks.

CI checks exact case identities and counts on the owned destination, with no skips or expected failures. It hashes the original test plan before and after testing; that detects accidental edits, not changes to binaries. Review changes to the checks themselves. The standalone command builds by default; `--only` is for diagnosis, not CI evidence.

**Runner requirement.** The Mac job names the repository/organisation runner label `xcode-27`, which resolves to GitHub-hosted macOS arm64 larger runners (`xcode-27-arm64`, macOS westus). The image's default Xcode is 27.1, so the workflow asserts `/Applications/Xcode_27.2.app` and the iOS 27.2 Simulator runtime before it compiles. A fork or another repository without that runner configuration queues indefinitely; there is no self-hosted runner to provision. Update the label, the `XCODE_27_2` path and the simulator version together when the image changes. Fork pull requests that touch preview paths can spend up to the 120-minute timeout on that billed runner; no secret is exposed because the event is `pull_request`, not `pull_request_target`.

**Local replay for maintainers:** use a disposable Mac environment with Xcode 27.2 selected and Node 24 on `PATH`. Follow the `ios-preview` job's [shell steps](../.github/workflows/ios-preview.yml) in order on the same reviewed checkout, once per mode. Omit checkout, Node setup and the `sudo xcode-select` step. This is **not** the standalone command above. For each run, in a fresh shell set:

```sh
export CI=true GITHUB_SHA="$(git rev-parse HEAD)" GITHUB_EVENT_NAME=pull_request
export RUNNER_TEMP="$(mktemp -d)"
export GITHUB_STEP_SUMMARY="$RUNNER_TEMP/summary" GITHUB_OUTPUT="$RUNNER_TEMP/outputs"
export SIM_RUNTIME=com.apple.CoreSimulator.SimRuntime.iOS-27-2 SIM_DEVICE_TYPE=com.apple.CoreSimulator.SimDeviceType.iPhone-17
export SELECTION=focused+enrollment+files+navigation  # use full on the second run
```

Run each `run` block in its own Bash process. Pass `started_at` from the clock output as `PURE_STARTED_AT`, and each newly created `udid` as `SIM_UDID`. Never substitute an existing device. Focused runs `discover-tests` and then `trust-lane` on the first device. Full instead runs `pure-lane`, `verify-pure-lane` and first-device deletion, then creates and boots a second device with `PURE_SIM_UDID` set to the first ID. Both modes use `--reuse-ci-build --selection "$SELECTION"`. Stop testing on any error; always check the original plan after a successful build, delete owned devices and run `verify-cleanup` with `FIRST_UDID` and `SECOND_UDID` (empty if absent).

Use the run summary and step durations to separate build, boot, fixture, tests and cleanup from queue time. No assigned runner is **not** a pass: only consider a bounded retry of that job at the same SHA if Actions confirms it never acquired a runner and ran no steps. Investigate test or cleanup failures instead of rerunning them. Keep raw logs and result bundles private.

### Verifying a preview candidate

1. Once the workflow is on the default branch, run **iOS source preview CI** manually in `saya-ch/dsh-mobile` on `main`. Enter its exact 40-character lowercase commit SHA as `expected_sha`. Wrong ref, repository or SHA fails.
2. Record the successful manual **full** run and successful upstream `main` Linux Node verification and applicable push/browser contract checks for that same SHA. A nightly run, PR merge commit or focused pass cannot substitute. A newer commit needs new evidence.
3. This verifies the source preview only. It does not prove Apple device acceptance, publish an app or gate the other release tracks.

## Reporting a problem

Follow [Report a problem](<../CONTRIBUTING.md#report-a-problem>) and add the iPhone model and iOS version, the Xcode version you built with, the route type and the exact notice text. Redact the real gateway address, and never attach a pairing link or code. For a suspected security flaw, use [private vulnerability reporting](<../SECURITY.md#reporting-a-vulnerability>).
