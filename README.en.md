<p align="center">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/brand/repository-hero.png?v=0bfc8f909993" alt="Use DeepSeek Harness from a phone" width="100%">
</p>

<h1 align="center">DSH Mobile</h1>

<p align="center">Secure, live access to DeepSeek Harness from a phone.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-mobile"><img src="https://img.shields.io/npm/v/dsh-mobile?label=npm&amp;color=CB3837" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/dsh-mobile"><img src="https://img.shields.io/npm/dt/dsh-mobile?label=downloads&amp;color=2563EB" alt="total npm downloads"></a>
  <a href="https://github.com/saya-ch/dsh-mobile/actions/workflows/ci.yml"><img src="https://github.com/saya-ch/dsh-mobile/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/saya-ch/dsh-mobile/releases"><img src="https://img.shields.io/badge/Android-10%2B-3DDC84?logo=android&amp;logoColor=white" alt="Android 10+"></a>
  <a href="#iphone-and-ipad-home-screen-web-app-pwa"><img src="https://img.shields.io/badge/iOS%20%2F%20iPadOS-PWA-111111?logo=apple&amp;logoColor=white" alt="iOS / iPadOS Home Screen web app (PWA)"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-0F172A" alt="Apache-2.0"></a>
  <a href="https://github.com/awesome-dsh-plugin/awesome-dsh-plugin"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin"></a>
</p>

<p align="center">
  <a href="#what-it-does">What it does</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#iphone-and-ipad-home-screen-web-app-pwa">iPhone / iPad</a> ·
  <a href="#connection-guide">Connection guide</a> ·
  <a href="#extend-and-customize">Extend and customize</a> ·
  <a href="#device-management">Device management</a> ·
  <a href="#third-party-plugin-compatibility">Third-party plugins</a> ·
  <a href="#security">Security</a> ·
  <a href="#compatibility">Compatibility</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="#contributors">Contributors</a> ·
  <a href="https://github.com/saya-ch/dsh-mobile/releases/tag/v0.9.22">Release notes</a> ·
  <a href="README.md">简体中文</a>
</p>

> DSH Mobile is a DeepSeek Harness community plugin. The native app currently ships for Android; there is also a **Windows client (alpha preview)** for Windows 10 1809+ / 11 x64: [download the installer](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64-setup.exe) · [guide](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.en.md). **Using an iPhone or iPad?** Use Safari or [add DSH Mobile to your Home Screen as a web app (PWA)](<#iphone-and-ipad-home-screen-web-app-pwa>)—no native iOS download is needed. The optional [iPhone shell](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.en.md) and [HarmonyOS client](https://github.com/saya-ch/dsh-mobile/blob/main/apps/harmony/README.md) (API 20+) are source previews, not downloads.
>
> **Current stable release: 0.9.22**. This release restores file previews, sharing and history scrolling on DSH 0.4 and adds mobile folder selection to workspace dialogs. Android App users can enable Back button opens session list in General settings. The option is off by default. See [CHANGELOG.md](CHANGELOG.md) for the full changelog.
>
> **Not sure which remote channel to pick?** See the [channel selection guide](https://github.com/saya-ch/dsh-mobile/discussions/479) — from "configure nothing" to "I already have a domain and a reverse proxy", with the recommendation, the cost and the platform limits for each.

<p align="center">
  <a href="https://github.com/saya-ch/dsh-mobile/releases/download/android-v0.8.16/dsh-mobile-android-v0.8.16.apk"><img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/brand/app-icon-rounded.svg?v=ecdd13c4e227" alt="DSH Mobile Android app icon" width="64" height="64"></a>
  <br>
  <b>Android App 0.8.16</b>
  &nbsp;<a href="https://github.com/saya-ch/dsh-mobile/releases/download/android-v0.8.16/dsh-mobile-android-v0.8.16.apk">compatibility</a>
  · <a href="https://github.com/saya-ch/dsh-mobile/releases/download/android-v0.8.16/dsh-mobile-android-v0.8.16-iroh.apk">64-bit full</a>
  · <a href="https://github.com/saya-ch/dsh-mobile/releases/tag/android-v0.8.16">release notes</a>
  <br>
  <b>Windows client 0.1.8-alpha</b>
  &nbsp;<a href="https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64-setup.exe">installer</a>
  · <a href="https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.en.md">guide</a>
  · <a href="https://github.com/saya-ch/dsh-mobile/releases/tag/windows-v0.1.8-alpha">release notes</a>
</p>

DSH Mobile is a DeepSeek Harness plugin that lets a mobile browser or the Android app connect over a protected LAN or an optional Tailscale Funnel, cpolar, cloudflared, self-hosted FRP, or own reverse-proxy remote path. The full Android App also supports iroh encrypted direct connections with relay fallback. The phone reaches the computer's sessions, Workspaces, messages and tools. The computer manages LAN and remote switches and pairing authorizations separately; the Android app lists paired computers together. The plugin does not modify DeepSeek Harness source.

Mobile access uses a dedicated HTTPS origin and device pairing. The Android app pins the private LAN CA; public remote paths use platform-trusted certificates. The self-signed FRP entry additionally requires the 0.4.6 app to pin a remote CA during pairing.

It also lets you customize the phone from a DSH conversation: `/mobile <what you want>`.

### Sponsors

<table>
  <tr>
    <td width="640">
      <a href="https://www.ipfoxy.com/invite/QhQ7Z8">
        <img src="assets/sponsors/ipfoxy-banner-en.jpg" alt="IPFoxy" width="100%">
      </a>
    </td>
    <td align="center" width="200">
      <a href="https://www.ipfoxy.com/invite/QhQ7Z8"><b>IPFoxy</b></a>
      <br>
      <sub>Pure residential proxies worldwide — native ISP, rotating residential and mobile. Free 200MB trial for new accounts.</sub>
      <br>
      <sub><a href="https://github.com/saya-ch/dsh-mobile/discussions/510">Read the guide →</a></sub>
    </td>
  </tr>
  <tr>
    <td width="640">
      <a href="https://www.lcayun.com/cart?utm_source=dsh_mobile&utm_medium=sponsor&utm_campaign=cloud_server&utm_content=readme_en">
        <img src="assets/sponsors/lcayun-banner-en.png" alt="LCAYUN multi-region cloud servers with BGP and CN2 route options" width="100%">
      </a>
    </td>
    <td align="center" width="200">
      <a href="https://www.lcayun.com/cart?utm_source=dsh_mobile&utm_medium=sponsor&utm_campaign=cloud_server&utm_content=readme_en"><b>LCAYUN</b></a>
      <br>
      <sub>Multi-region cloud servers with BGP and CN2 route options</sub>
      <br>
      <sub><a href="https://github.com/saya-ch/dsh-mobile/discussions/618">Buyer's guide →</a></sub>
    </td>
  </tr>
  <tr>
    <td width="640">
      <a href="https://www.infistar.cc/register?aff=BU7LK7UG&ref_source=link">
        <img src="assets/sponsors/infistar-banner-en.jpg" alt="Infistar" width="100%">
      </a>
    </td>
    <td align="center" width="200">
      <a href="https://www.infistar.cc/register?aff=BU7LK7UG&ref_source=link"><b>Infistar</b></a>
      <br>
      <sub>One key, 200+ models across Claude, GPT, Gemini and DeepSeek — up to 99% off official pricing, ¥5 free on sign-up for dsh-mobile users.</sub>
      <br>
      <sub><a href="https://github.com/saya-ch/dsh-mobile/discussions/559">Setup guide →</a></sub>
    </td>
  </tr>
</table>

## What it does

- **Continue DSH work from a phone**: the same sessions, Workspaces, messages, and tools, in real time.
- **Customize the phone UI by talking to DSH**: request layout, interaction, or feature changes in a conversation; changed customization resources are usually picked up automatically.
- **A dedicated touch layout**: session drawer, tool details, settings, question cards, and composer reorganized for phones. The sidebar remembers its list position within the page instead of jumping to the top after a session switch. The app follows the system locale by default and can be pinned in its own settings (Chinese/English/Italian/Japanese/Korean/Spanish/French/German), plugin UI follows DSH's locale. On a wide window such as a tablet the sidebar stays docked and both side panels can be dragged to a preferred width; the conversation column always takes the remaining space at full width, and an open right panel owns its own column so the divider lines up with the conversation.
- **[Tap the filename to copy or share](#copy-or-share-from-the-mobile-file-viewer)**: copy the path from a file preview or share the original file on clients that support file sharing.
- **Several remote options**: Tailscale, cpolar, cloudflared quick/named tunnels, self-hosted FRP, your own reverse proxy, and iroh without a domain or public port; Windows/Linux x64 can also let the plugin manage Caddy HTTPS and certificates.
- **Pairing and multi-device**: pair once via QR code, link, or key; the same Origin renews automatically, while an address, certificate or listener change requires pairing again through **Change network** (while LAN access runs) or takes effect the next time you enable it; the app lists LAN and remote paired computers together, checks their reachability periodically, and lets you switch, re-pair, or delete a local record.
- **One-click diagnostics and approval**: check versions, gateway, network interface, firewall, and the remote path with a redacted report; approve blocked third-party plugin connections per exact path.
- **Mobile access skill**: an optional documentation component supplies the agent with each of the six remote channels' configuration fields, where their state lives, what every error code means, and the management API, so configuration and troubleshooting can happen in a conversation. [Details](#mobile-access-skill).
- **iPhone / iPad Web Push**: add the page to your Home Screen and explicitly enable notifications in DSH General settings. Choose from six categories and receive alerts while the page is closed or the screen is locked; default text never includes conversation content, while custom text sent by a trusted Host plugin through `mobilePush.notify` (since 0.8.6) is supplied by that plugin. [Requirements and setup](docs/WEB_PUSH.en.md).
- **Android Chrome Web Push (candidate)**: on a stable, trusted HTTPS origin, pair in an ordinary Google Chrome tab and use **Prepare browser → Enable** in DSH General settings. No Home Screen installation or Android App update is required. Physical Android Chrome delivery and taps are [pending verification](docs/WEB_PUSH.en.md#verification-status).
- **Android task notifications**: enable completion and pending-input alerts in DSH General settings inside the app, using its separate native notification channel with redacted lock-screen text.
- **Defense in depth**: a private CA pinned for LAN, trusted HTTPS for public remote paths, and a remote CA pinned by the 0.4.6 app for the self-signed FRP entry. Credentials are Keystore-backed, device tokens go only to their exact Origin, and third-party WebSockets are blocked by default.

A paired device can operate DSH on the computer and must be treated as fully trusted. Enable LAN access only on trusted networks, and use a reliable HTTPS channel for remote access. Revoke a lost phone from the computer immediately.

## Quick start

Install the plugin on the computer, then pair the Android app or a mobile browser. Choose the installation path for your DSH host.

### Official DSH Desktop

Install and enable `dsh-mobile` from the app's **Plugins** page, then open **Mobile Access** to configure LAN or a remote channel. The app manages its Desktop profile; the `--profile web` commands below do not apply to it. Install through the plugin manager or `npm install dsh-mobile` without pinning a version: the release version named at the top of this file can lead the registry by a few minutes, because the procedure announces the version before it produces the package. `npm view dsh-mobile version` reports what is installable right now.

After installing or updating, quit Desktop from the application menu and reopen it without clearing sessions or pairing data. If it still reports `dsh-mobile-question-fixes: failed to import`, check the installation log; a component-resolution failure may not be fixed by restarting alone.

### DSH Web

With an installed `dsh` command, run:

```powershell
dsh plugin --profile web add dsh-mobile@latest
dsh plugin --profile web exec dsh-mobile setup
dsh --profile web
```

<details>
<summary>DeepSeek Harness source checkout or community plugin market</summary>

From the DeepSeek Harness source directory, run:

```powershell
pnpm install
pnpm dsh plugin --profile web add dsh-mobile@latest
pnpm dsh plugin --profile web exec dsh-mobile setup
pnpm dsh --profile web
```

Or via the plugin market (optional):

```powershell
dsh plugin --profile web add dshmarket
```

Restart DSH, then search for **dsh-mobile** under **Settings → Plugin Market** and install it. On first opening Mobile access, the Local network page lists this computer's current networks; confirm one to create private certificates and LAN configuration, then restart DSH once as prompted. No terminal `setup` command is required for this path.

</details>

`setup` automatically selects and remembers the current LAN from RFC1918 and `100.64.0.0/10` candidates; the gateway follows address changes, but a phone renews automatically only on the same Origin, while an address, certificate or listener change requires pairing through **Change network** (while LAN access runs) or takes effect the next time you enable it. Use `--address 192.168.x.x` to name the actual address only when automatic selection fails. Settings, certificates, devices, and customization files live under `$DSH_HOME/mobile-access/`.

### Install the Android app

Download the official Android APK using the link above. Then choose LAN or remote access in the [connection guide](#connection-guide); the phone needs no separate tunnel client. For browser access, including iOS, follow the steps below.

Registry-installed plugins check for updates when the desktop UI loads and show “Update plugin” beside the access-panel title when a newer release is available. Restart DSH after installation. The app download entry shows the latest version; local development packages are not overwritten; the Android app does not check for or push app-version updates on its own — from 0.7.5 the device-list settings offer a manual “Check for updates”, and from 0.8.3 that entry downloads the build matching the installed variant, verifies it, and hands it to the system installer (allowing “Install unknown apps” once), with a retry by reported reason or a browser download as the fallback.

### iPhone and iPad: Home Screen web app (PWA)

The plugin runs on the **computer**; Safari loads its mobile interface. This is the no-install route: nothing needs to be downloaded or installed.

1. Install and enable the plugin on the computer as above. In **Mobile Access**, configure your [connection](<#connection-guide>); prefer a stable, trusted HTTPS address for a lasting Home Screen installation.
2. Stay in that connection's panel: use **Copy pairing link** for LAN, or **Generate pairing QR code** (the same label as LAN; the button sits inside the Remote panel) then **Copy remote pairing link** for Remote. Open the resulting browser link in **Safari** and complete pairing. Use the dedicated Mobile Access link, not the computer's ordinary DSH page; Android `dsh1.`/`dsh2.` keys are not browser pairing codes.
3. From the paired page, open Safari's **Share** menu → **Add to Home Screen**. Turn on **Open as Web App** if offered, then tap **Add**. Menu layout varies; see [Apple's iPhone instructions](<https://support.apple.com/guide/iphone/bookmark-a-website-iph42ab2f3a7/ios>).
4. Launch the new Home Screen icon to continue the same DSH sessions and Workspaces. If it shows a **Pairing code** form, follow the [fresh-code recovery steps](<docs/WEB_PUSH.en.md#if-the-home-screen-app-shows-a-pairing-form>); Safari's first code is single-use. A normal reconnect page uses saved pairing instead. Keep existing installations and pairing/site data when troubleshooting.

You can also keep using Safari without installing an icon. The computer, DSH and Mobile Gateway must stay running and reachable; adding the web app does **not** provide offline DSH. A changing tunnel hostname does not automatically transfer pairing or push consent.

**Enable Web Push on iPhone or iPad:** launch the Home Screen icon, open **DSH Settings → General → Web push notifications**, select **Enable**, allow notifications and choose your categories. This targets capable iOS/iPadOS **18.4+** Home Screen apps on trusted HTTPS. An ordinary Safari tab may show setup guidance or an unavailable explanation, but cannot enable Web Push. The native Android app does not show the browser Web Push row; it has separate **Task notifications**. Notifications are optional and are not required for ordinary access. [Full guide and troubleshooting](docs/WEB_PUSH.en.md).

On Android, see the [Android Chrome Web Push candidate setup](docs/WEB_PUSH.en.md#enable-explicitly) for a paired Chrome tab without a Home Screen installation. Delivery and taps on physical Android devices are still unverified.

**Optional: [self-built iPhone shell](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.en.md) (iOS 18.4+).** This source preview opens one trusted HTTPS gateway in a native web view. It does not bypass certificate checks. There is no signed download, TestFlight build, App Store listing or hosted push relay; build and sign it yourself in Xcode to run on your iPhone. The Simulator needs no paid team or `.p8` key. Signing the supplied target for an iPhone requires a **paid Apple Developer Program team** because it includes the Push Notifications entitlement, even if you never enable notifications.

**Native push is separate from Web Push.** Use a gateway build with APNs support. Configure a matching `.p8` key on the computer under **Mobile Access → Settings → iOS App Push (APNs)**, then enable **iPhone push notifications** in the paired app’s **DSH Settings → General**. The computer sends directly to Apple. Sandbox delivery and warm/cold taps were verified on a development-signed build; production, TestFlight and App Store builds remain unverified. To avoid the Apple Developer fee, use the Home Screen web app with Web Push above.

### Other platforms: Windows client (alpha preview)

DSH Mobile also runs on Windows: the [Windows client](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.en.md) is a WebView2 shell that connects through the same plugin-authenticated HTTPS page as the Android app.

**[Download the installer](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64-setup.exe)** · [SHA-256 checksum](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64-setup.exe.sha256) · [all releases](https://github.com/saya-ch/dsh-mobile/releases)

Run it, pick the install location in the wizard (the default is `%LocalAppData%\Programs\DshMobile`; **no administrator rights needed**), then launch from the Start Menu. Uninstalling keeps `data\`, so paired computers and settings survive. No separate .NET install. Windows 10 1809+ / Windows 11 **x64** only.

<sub>If you need no registry writes and a folder you can carry on a stick, use the [portable zip](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64.zip) instead ([checksum](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64.zip.sha256)): unzip into any writable folder and run `DshMobile.Win.exe`.</sub>

> This client is still an **alpha preview** (currently `0.1.8-alpha`), published separately as a prerelease. It does not ship with the plugin and is not part of the npm package; the plugin and the Android app remain the stable surfaces. It has not been accepted on real Windows hardware, so failures are expected at this stage; attach `data\client.log` when reporting one. See the [Windows client guide](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.en.md).

## Connection guide

LAN and remote access are independent connections. Prefer LAN while the phone is near the computer for the lowest latency, and enable remote access only when leaving that network. The computer manages their switches and pairing authorizations separately; the Android app shows all paired computers together in its device list.

### Local network

Use this when the phone and computer share Wi-Fi, Ethernet, or a phone hotspot. It is the default and simplest path.

<p align="center">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/lan-access-en.png" width="82%" alt="DSH Mobile LAN access, pairing QR code, and device management">
</p>

1. Connect the phone and computer to the same local network, then open **Mobile Access → Local network** in the lower-left corner of DeepSeek Harness.
2. If needed, select **Enable local access**, then select **Generate pairing QR code**. The panel displays a pairing QR code.
3. In the Android app, open **Local network**, scan for computers, select the device, then scan the QR code or paste the pairing key.
4. Pairing creates persistent device trust. Later app launches discover and connect automatically and renew on the same Origin; an address, certificate or listener change requires pairing again through **Change network** (while LAN access runs) or takes effect the next time you enable it.

LAN and HTTPS remote pairing codes show their expiry time. Generate a new code after expiry; doing so invalidates the previous code. **Copy pairing link** reuses the current valid code instead of invalidating the displayed QR. The computer-side **Device** entry lists and revokes LAN and remote authorizations in separate tabs; it does not manage the saved computer list in the App.

Once LAN is configured, the panel shows **Change network**: it rescans the computer's current interfaces and, after you confirm one, keeps the private CA and paired devices while re-signing only the server certificate and updating the listen address and allowed network. Switching while LAN access is running briefly disconnects connected phones and requires reconnecting with a new pairing QR code; when it is stopped, the configuration is only saved and takes effect the next time you enable LAN access.

When other plugin entries share the sidebar footer, **Mobile access** follows one shared capacity rule instead of shrinking alone: the row keeps 42px label buttons while it can still hold a 112px label per occupant (so up to two occupants), and every occupant switches to the 36px icon target together when it cannot. The name stays in the tooltip and the accessible label, and clicking still opens the same panel.

Port note: `dsh web --port` changes the DSH Web upstream port (3080 by default), which the plugin follows automatically. `dsh-mobile setup --port` changes the Mobile HTTPS listener (3443 by default), and the pairing QR code includes the selected port. When DSH Desktop starts with `--port 0`, the gateway follows the **actual port in use**; `upstreamOrigin` in `mobile-access/setup.json` is only the snapshot from the first setup, and the plugin refreshes it at startup — do not read it as the upstream the gateway uses.

<details>
<summary>Headless hosts, private proxies and additional source networks</summary>

Headless Linux hosts, and browsers that open DSH Web through a LAN IP or reverse proxy, can use the same **Mobile access** control in the lower-left corner. The admin API accepts a loopback TCP peer by default (for example a local `socat` or reverse proxy to `127.0.0.1`), so the plugin itself is not exposed to the public internet; since 0.6.18, `adminAllowedCidrs` can additionally admit listed direct non-loopback peers, and each such request must also pass DSH's current request authentication ([fields and limits](docs/TRUSTED_NETWORKS.en.md#accessing-the-nas-administration-page)). The browser Host may be `localhost`, RFC1918, or an IPv4 link-local address; public IPs and arbitrary DNS names still return 403. The reverse proxy must be limited to trusted local or LAN callers and must not publicly forward `/api/mobile-access`. The dedicated Mobile HTTPS listener (3443 by default) remains the phone surface and does not become the desktop admin panel.

For a routed network such as WireGuard, 0.6.0 offers [additional trusted networks](docs/TRUSTED_NETWORKS.en.md). It adds explicit source CIDRs only, without creating a VPN or routes or changing Windows firewall rules.

</details>

The app is optional: select **Copy pairing link** and open it in a mobile browser. LAN uses a private certificate, which the browser may warn about on first visit; continue only after confirming that this is your DSH gateway. A public-certificate remote origin should not show a certificate warning. If it does, check the channel and certificate instead of bypassing the warning.

Browser pairing and reauthentication pages support Simplified Chinese, English, Italian, Japanese, Korean, Spanish, French and German. Since plugin 0.6.16, they prefer the DSH display language remembered for that gateway hostname, falling back to the browser's `Accept-Language` when no usable preference exists; clearing site data or changing hostname can reset it. Native Android screens follow the system language, while the DSH plugin control panel follows DSH's current language.

For manual browser pairing, choose **Copy Mobile pairing code** in the current LAN or HTTPS remote pairing window if available. Paste just the 43-character code, not a DSH Web sign-in code or an Android `dsh1.` / `dsh2.` key. The browser pairing link fills in the code automatically. Generate a new one if it expires or has already been used.

**HarmonyOS phones and tablets:** If you cannot install the Android APK, try opening the browser pairing link copied from the computer, preferably through a trusted HTTPS entry. There is no published native HarmonyOS package, and browser use on physical HarmonyOS devices has not been verified. An [experimental API 20+ HTTPS shell](https://github.com/saya-ch/dsh-mobile/blob/main/apps/harmony/README.md) is under community development; it is not a released app or an accepted feature. Check pairing, opening a conversation, and reconnecting. If one of these fails, report the device model, system and browser versions, and the failing step without sharing the original pairing link.

### Remote access

Use this after the phone leaves the computer's network. Remote access is disabled by default, and the phone needs no separate Tailscale, cpolar, cloudflared, or FRP app.

**Without a domain or public inbound access, you can also try iroh.** Install the pinned computer component and pair from the **full Android App 0.7.0+ (`-iroh.apk`, `arm64-v8a` / `x86_64` only)** or the **Windows client (Alpha preview, `win-x64`)** to connect through encrypted direct links with relay fallback. Computer support covers Windows x64, Linux x64 and macOS x64/arm64 (`linux-arm64` and `win32-arm64` are unsupported). iPhone/iPad (PWA and `apps/ios`), HarmonyOS (including `apps/harmony`), all mobile and desktop browsers, 32-bit Android and the compatibility `.apk` are **not** supported. Relays default to iroh / n0, with an optional DSH Mobile relay (Hong Kong, `https://relay.saya.work/`, single-region best-effort, no SLA) or custom `https://` domain relays (both require sidecar `0.1.0-alpha.3+`). This is not a guaranteed connectivity or acceleration service: VPNs, proxies and both networks can affect it. See [iroh setup and troubleshooting](docs/IROH.en.md).

Remote providers may impose bandwidth and connection limits: the [cpolar Free plan](https://svip.cpolar.com/pricing) currently lists 1 Mbps, while [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations) has non-configurable bandwidth limits, and a cloudflared quick tunnel is a free Cloudflare address with randomized hostnames and rate limiting. DSH Mobile uses gzip for static assets, persistent WebSockets, and load-on-scroll history to improve loading; DSH controls the Session history window and page sizes, and the plugin cannot raise provider quotas.

If the page opens but stays on “Reconnecting,” distinguish WebSocket upgrade failures, slow synchronization, and heartbeat deadlines using the [slow-link and reconnection guide](docs/SLOW_CONNECTIONS.en.md). Version 0.5.4 introduced per-path WebSocket compression, and since 0.8.0 `/api/remote.mux` is compressed by default; set `paths` to `[]` to turn it off. For long Sessions or metered links, follow the guide and compare actual transfer volume.

The usage notes below reflect the maintainer's long-term experience on a personal mainland-China network, not a universal comparison. Performance depends on the carrier, network and plan; verify the route on your own phone's network.

| Channel | Prerequisites | Address and limitation | Maintainer's usage notes |
| --- | --- | --- | --- |
| iroh | Windows/Linux/macOS (x64 / macOS arm64) component, with full Android App 0.7.0+ (`-iroh.apk`) or Windows Alpha client | No domain, port forwarding or tunnel account; encrypted direct links with relay fallback (default iroh / n0, optional DSH Mobile HK or custom relay requiring sidecar `0.1.0-alpha.3+`); [setup and VPN troubleshooting](docs/IROH.en.md) | Unsupported on iPhone/iPad, HarmonyOS, browsers, and compat/32-bit Android; verify on both actual networks |
| cpolar | Account and Authtoken | Free temporary URLs may change | The free plan has bandwidth and connection limits; see the provider's published plan |
| cloudflared quick tunnel | No account or domain | Random temporary URL; no SSE, with [notification limits](docs/CLOUDFLARE_TUNNEL.en.md#quick-tunnel-feature-limits); [officially intended only for development and testing](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) | Frequent disconnections in long-term use, with the cause still unconfirmed; a temporary or testing choice |
| cloudflared named tunnel | Cloudflare account and domain | Fixed hostname; [setup guide](docs/CLOUDFLARE_TUNNEL.en.md) | The most stable of the channels used long-term; worth trying first if you have an account and domain |
| Tailscale Funnel | Sign-in and Funnel authorization | Availability depends on the network | This personal network often needs proxy assistance and may still fail to connect; not every user needs a proxy |
| Self-hosted FRP | VPS and domain or real public IPv4 | Server maintenance required; [deploy](docs/SELF_HOSTED_FRP.en.md) or [attach to existing frps](docs/ATTACH_EXISTING_FRPS.en.md) | More control over deployment and resources; long-term stability depends on the VPS route, configuration and maintenance |
| Own reverse proxy | Existing public HTTPS proxy | The plugin provides only its private authenticated backend; [guide](docs/SELF_HOSTED_ORIGIN.en.md) | Reuses your proxy infrastructure; stability depends on the proxy, network route and maintenance |
| Managed Caddy | Tencent Cloud DNSPod-managed domain and reachable public ingress | Plugin-managed HTTPS and certificates on Windows/Linux x64; [guide](docs/CADDY_MANAGED.en.md) | Does not traverse NAT; check inbound ports and forwarding. Existing Cloudflared users do not need to migrate |

If you already run your own frps, frp's **stcp** mode also lets the phone connect through a local loopback address without publishing any public port: run a `type = stcp` frpc on the computer and an stcp visitor frpc on the phone (Termux), forwarding the gateway's HTTPS port through frps to the phone's own `127.0.0.1`. This needs the **Loopback tunnel** switch from plugin **0.8.12**; the phone port matches the **computer's gateway listener port** by default (3443), and since **0.8.13** you can give the tunnel a port of its own in the panel. Unlike the plugin-managed channels above, you run these frpc instances yourself; see [loopback tunnel access](docs/LOOPBACK_TUNNEL.en.md) for the configuration steps, the port constraint and the residual risks.

<p align="center">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/remote-access-en.png" width="82%" alt="DSH Mobile remote access and provider selection">
</p>

The following steps cover HTTPS remote channels. **iroh uses its own “Generate iroh pairing QR code” action and the full App, as described below.** Do not open its descriptor as an ordinary browser URL.

1. Open **Mobile Access** in the lower-left corner of DeepSeek Harness, choose an HTTPS channel and complete its sign-in or configuration.
2. Once ready, select **Generate pairing QR code**. External proxy mode's **Backend listening** does not establish public readiness; verify public HTTPS and WebSocket access as well.
3. Select **Remote access** in the Android app and scan the current QR code. A publicly trusted certificate also permits pairing from a mobile browser.
4. Later launches reconnect using the saved address and credential. If a temporary address changes, scan the current computer QR code to verify it. Do not clear app data; the stored device token never goes to a new Origin.

<details>
<summary>Installation and sign-in for each channel</summary>

After selecting the channel in the panel:
   - **iroh**: select iroh, choose **Install official component**, then enable remote access after installation and verification. Once ready, choose **Generate iroh pairing QR code** and scan it through the full Android App's iroh flow, or copy the pairing link. Main actions stay hidden before installation; afterwards all three share one row, with Copy disabled until valid pairing data exists. After stopping the channel, component details let you remove the downloaded program without deleting identity or pairings. See the [iroh guide](docs/IROH.en.md) for the full procedure and limits.
   - **Tailscale Funnel**: select **Enable remote access**, complete the one-time Tailscale sign-in on the official page, follow the panel prompt to allow Funnel, then return to DSH and wait until the connection is ready.
   - **cpolar**: select **Install official component**, sign in to the cpolar dashboard and obtain an Authtoken, paste it, then select **Save and connect**. The component is downloaded into the plugin's private directory only after confirmation; free temporary addresses may change after DSH or cpolar restarts.
   - **Self-hosted FRP (advanced)**: if you have a VPS, select **Self-hosted FRP** under **Mobile access** and enter its frps details and a public HTTPS domain or real public IPv4 address. Apply the restricted frps + Caddy template manually, or deploy with an SSH key on Ubuntu/Debian with systemd. Password login is unsupported. Use manual deployment and merge the import as described in the guide when custom Caddy sites already exist. Verify the VPS host keys against its console before deployment or cleanup. The local `frpc` is downloaded and verified on demand; VPS cleanup is separate. Android app 0.3.3 or later is required. The [self-hosted FRP guide](docs/SELF_HOSTED_FRP.en.md) covers certificates, ports, and the complete procedure. Need a VPS? Consider [View LCAYUN cloud server plans and pricing](https://www.lcayun.com/cart?utm_source=dsh_mobile&utm_medium=sponsor&utm_campaign=cloud_server&utm_content=frp_en), or deploy on an entry-level Linux instance from [RainYun (first-month 50% off coupon)](https://www.rainyun.com/MTMxNTg1NQ==_?s=dsh-mobile) , [Alibaba Cloud Simple Application Server](https://www.aliyun.com/product/swas?source=5176.29345612&userCode=04bsbci1), or [Tencent Cloud Lighthouse](https://cloud.tencent.com/act/cps/redirect?redirect=1079&cps_key=01ff1e5cc4165758424229fd214b8291&from=console).
   - **Own reverse proxy**: open **Mobile access → Own reverse proxy**, enter the public HTTPS origin (custom ports supported), private listen IP (IPv4 or IPv6 loopback/ULA), separate HTTP backend port (default 3444), and allowed direct proxy source CIDRs, then select **Save and start backend**. This uses your existing Lucky/Nginx/Caddy without a tunnel component and requires Android app 0.4.0 or later. See the [own reverse proxy guide](docs/SELF_HOSTED_ORIGIN.en.md).
   - **Managed Caddy**: under **Mobile access → Own reverse proxy**, select **Managed Caddy**, choose **Install managed Caddy**, and confirm the download. Enter the public HTTPS origin, Tencent Cloud DNSPod credentials and local HTTPS listen port, then choose **Save and start Caddy**. A domain and reachable public ingress are required; this does not bypass CGNAT. See the [managed Caddy guide](docs/CADDY_MANAGED.en.md) for forwarding and complete steps.
   - **cloudflared quick tunnel**: select **Install official component**. After you confirm, the plugin downloads a pinned build from the official release page into its private directory and requests a temporary public address (a quick tunnel) with **no sign-up or sign-in**. Choose this when you would rather not create an account. The quick-tunnel hostname changes on every reconnect, and Cloudflare positions quick tunnels for testing: they are rate-limited and carry no uptime guarantee, so do not rely on one for production access that must stay reachable; it suits temporary or verification use.
   - **cloudflared named tunnel**: with a Cloudflare account and domain, switch **Tunnel type** to **Named**, then supply a connector token, a public hostname and a local forward port to get an address that survives restarts. The token is stored only in the private directory and reaches cloudflared through the environment rather than the command line; see [Cloudflare named tunnel](docs/CLOUDFLARE_TUNNEL.en.md).

</details>

<details>
<summary>Remote notifications, server maintenance and security limits</summary>

> **Remote notifications**: Android App task reminders use the independent page/SSE path. [Browser Web Push](docs/WEB_PUSH.en.md) is opt-in on capable Apple Home Screen apps and is a candidate for ordinary Android Chrome tabs. The optional self-built [iPhone shell](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.en.md) uses optional direct APNs instead of Web Push (sandbox delivery and taps verified on a development-signed build; production, TestFlight and App Store builds unverified). DSH must stay running on the computer; networks, Focus settings and platform scheduling can delay delivery. Independently configured channels such as dsh-ping or external chat/bot integrations remain unchanged.

The Funnel runtime ties the public listener to the parent process and a bounded control channel; parent exit, channel closure, or an explicit stop ends the current generation and cleans up its resources. An unregistered domain on a mainland-China VPS may be intercepted by the cloud provider; public IPv4 mode avoids that dependency. The plugin validates pinned on-demand components; locally managed configuration and binaries live under `$DSH_HOME/mobile-access/` and can be cleaned up from the panel. VPS files require separate cleanup through the self-hosted connection guide.

Managed self-hosted FRP uses an HTTP vhost to the DSH loopback gateway. Its plaintext VPS listener must be loopback-only, with Caddy providing public HTTPS. Version 0.4.6 adds existing-frps attachment without installing or changing the server: its public-CA mode still needs a restricted HTTP vhost and Caddy, while its self-signed mode forwards raw TCP to a computer-side HTTPS gateway whose CA the 0.4.6 Android app pins during pairing. The self-signed mode currently uses public IPv4 and is unavailable to older apps. Neither mode exposes arbitrary FRP configuration. Because frps `proxyBindAddr` governs proxy listeners globally, do not change it for the new TCP entry without checking existing plaintext vhosts. See the [attachment guide](docs/ATTACH_EXISTING_FRPS.en.md).

The own-proxy HTTP backend must remain on a trusted private network: **never port-forward it publicly or bypass it by proxying to DSH or the existing LAN 3443 gateway**. CIDRs match the proxy's direct TCP peer, not forwarded headers. Preserve the external Host (including port), Origin, cookies and WebSocket. Clearing proxy settings keeps paired remote devices.

See [Compatibility](#compatibility) for the supported components and platforms. Locally managed programs, credentials and settings can be removed from the panel; VPS files require separate cleanup through the corresponding guide.

</details>

### iroh connection

Since plugin 0.7.0, the transport from [dsh-mobile-iroh](https://github.com/saya-ch/dsh-mobile-iroh) is integrated into this repository. Its computer component, native Android transport and full APK are maintained here. The standalone repository retains the design and prototype records; normal installation uses this project's plugin and App, without maintaining two Apps. See the [iroh guide](docs/IROH.en.md) for setup, platform limits and troubleshooting.

## Extend and customize

Type `/mobile <what you want>` in a DSH conversation to hand the request to the current agent. Changed customization resources are usually picked up within a few seconds. For example:

```text
/mobile turn the phone UI into an old CRT terminal, with messages scrolling like terminal output
```

It can also drive computer capabilities the phone can use, like reading the machine's live state:

```text
/mobile give the phone a cyberpunk-style computer monitor panel that shows live CPU, memory, and disk usage
```

Two kinds of changes are supported: the phone UI itself (theme, layout, buttons), and computer capabilities the phone can use (browsing computer files, running programs on the computer). `/mobile` hands the request to the DSH agent, which edits files under the local DSH configuration directory (`$DSH_HOME/mobile-access/`); paired mobile pages automatically check and apply them. UI changes live in `mobile.css`/`mobile.js`. Computer capabilities come from extensions under `extensions/`, whose `host.mjs` runs with the local user's privileges on the computer. DeepSeek Harness source is not modified.

`package.json` declares portable customization files under the default `$DSH_HOME/mobile-access` through the third-party [dsh.dataDirs v2 protocol](https://github.com/xiajiajun516/dsh-data-dirs/blob/main/SPECIFICATION.md). Compatible tools should collect only `mobile.css`, `mobile.js`, and `extension.json`, `host.mjs`, `mobile.js`, `mobile.css` and `assets/` under `extensions/<id>/`. A file allowlist leaves out pairings, push keys, certificates, remote configuration, logs and runtime state; the declaration does not run a backup. Explicitly select an export in a compatible tool and inspect its contents: code and assets can contain hardcoded secrets. Other extension dependencies, arbitrary state files, per-device UI preferences and custom paths require separately reviewed migration. Restoring Host code into the watched directory can execute it automatically at plugin startup or on the next scan; review it before copying files and restore only trusted sources. Do not export this directory with a tool that ignores `include` or does not support v2.

Open customizations through the **Mobile Access pairing entry**. Opening an ordinary DSH page or selecting a phone-sized browser viewport is not mobile pairing, and a file's presence does not establish that the current page loaded it. If extension requests return `401`, check the entry and pairing state; do not enable anonymous access or share Cookies or Tokens.

An old `mobile.css` patch can override a newer built-in fix. Back up that file and compare the same session, orientation and font settings with and without its styles before adding more rules. Scope CSS Modules selectors to an inspected ancestor, such as `[data-dsh-mobile-session-header] [class*="_titleRow"]`, rather than matching bare class suffixes/substrings across the page. That marker is the header of whichever page the shared centre column shows, so a global panel such as the plugin manager carries it too: a rule that only holds for the conversation needs `[data-dsh-mobile-session-header]`. Hiding an action area with `display: none` removes access to its controls; it is not a collapsible presentation. Thanks for the controlled comparison in [#219](https://github.com/saya-ch/dsh-mobile/issues/219).

Extension manifests, scripts, styles, and assets are revisioned. When the plugin observes a `/mobile` or extension-file change, it notifies authenticated phones to refresh immediately; 45-second visible and 5-minute hidden checks remain only as recovery fallbacks. A failed Host staging pass keeps the current version; if the Host has changed but the new phone UI cannot activate, that extension closes and retries instead of mixing generations.

An extension action's `input` may use a callable Schemastery schema such as `api.schema.object(...)` or an adapter with `parse(value)`; mobile `api.host.invoke()` sends JSON explicitly, and the input is validated and normalized before the computer-side action runs.

Prefer DSH's built-in file upload for attachments. If an extension must simulate a drop, its `dataTransfer` needs iterable `items` (file items) as well as `files`; a `files` array alone is insufficient. Some WebViews have incomplete native drag-and-drop constructors; see the [plugin's file-delivery implementation](https://github.com/saya-ch/dsh-mobile/blob/main/src/native-mobile.ts) for compatibility handling. An accepted `dragover` or successfully dispatched event does not confirm attachment delivery: check the composer's attachments and previews.

The 0.6.3 release adds optional [Worker execution](docs/EXTENSION_WORKERS.en.md) for trusted local JavaScript hosts. It is disabled by default, selectable by extension, and recovers explicitly without replaying interrupted actions. It is not a permission sandbox and does not require a matching App version.

> `host.mjs` has the same privileges as a local program. Create and run only computer-side extensions that you understand and trust.

The examples above, applied:

<p align="center">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/crt-terminal-2.png" width="22%" alt="Mobile UI customized into an old CRT terminal">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/crt-terminal-1.png" width="22%" alt="Mobile UI customized into an old CRT terminal">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/cyberpunk-monitor-2.png" width="22%" style="margin-left:10px" alt="Mobile UI customized into a cyberpunk computer monitor">
  <img src="https://raw.githubusercontent.com/saya-ch/dsh-mobile/main/assets/screenshots/cyberpunk-monitor-1.png" width="22%" style="margin-left:8px" alt="Mobile UI customized into a cyberpunk computer monitor">
</p>

## Mobile access skill

Since 0.9.1 the plugin includes an optional documentation component, `dsh-mobile-skill` (component name **Mobile access skill**), that supplies the plugin's configuration interface and troubleshooting knowledge to the agent. Once registered, the `dsh-mobile-access` skill appears in the session skill catalog and the agent can load it.

**Purpose**: connecting a phone means choosing a channel, preparing an account or a server, filling in parameters, handling certificates and opening a pairing window, and a failed step answers only with an error code. The skill makes those steps doable in a conversation — the agent knows which fields exist, what their ranges are, where state is written and what each error code means, so it can write the configuration, explain a failure, and hand over scannable pairing material without the user filling in fields against the documentation by hand.

Operations it can perform:

- **Configure and enable a channel**: pick one from the user's constraints (a Tailscale account or not, a public server or not, whether a third-party relay is acceptable), write the configuration through the management API and enable it.
- **Diagnose a connection failure**: read the log and state files under `<state>`, map the `errorCode` and the diagnostic result to an actual cause, and give the next action instead of restating the code.
- **Pair a phone**: open a pairing window and deliver the QR and complete link. The window defaults to two minutes, so it confirms the phone is at hand first.
- **Revoke a lost device**: locate the device in the store and revoke its authorization, dropping its live connections immediately.
- **Change existing configuration**: after a network change, a channel switch, or a port or hostname edit, write it again and verify.
- **Approve a blocked third-party WebSocket path**: write the exact path the diagnostic reports into the allow list.

What it provides:

- **Configuration fields and validation**: the options, types, defaults and accepted ranges for each of the six remote channels (Tailscale, cpolar, cloudflared, frp, origin, iroh) and for local network access, plus the cause and handling of every error code.
- **Where state lives**: what each file under `<state>` holds, and which values are on disk rather than only in the plugin's memory. Configuration is held in memory, so editing `settings.json` directly has no effect; it has to be written through the management API.
- **The local management API**: the `/api/mobile-access/*` routes, request bodies and response shapes. The API accepts loopback peers by default, and `adminAllowedCidrs` can admit additional direct non-loopback peers; a POST needs an `Origin` header matching `DSH_WEB_URL`.
- **Pairing material**: the QR code and link returned by `pairing/open`, the two-minute window, and how `qrSvg` relates to `pairUrl`.

The credential rule is part of the skill: the agent may write a token on the user's behalf, but must state its purpose in the same turn and never echo, store or carry it across turns. The management API is reachable from loopback by default.

The component is documentation only: it registers one entry in the skill catalog, adds no tools or capabilities, and makes no network requests. UI customization is outside its scope and remains with `/mobile` and extensions. It has its own switch in the DSH plugin detail list, and turning it off leaves mobile access unaffected; a deployment without the skill service keeps it inactive.

## Device management

The Android app lists computers and their LAN/remote records under **Paired computers**. The two authorization types remain separate, so one computer can have two rows. Upgrades migrate old credentials without re-pairing; after a changed address is verified, matching identities merge and keep their names. Self-signed FRP uses a separate CA fingerprint and may create another row. Android Keystore encrypts tokens and pinned CAs. A pairing QR code contains temporary pairing information, never a long-lived device token or CA private key.

The **App icon** entry in that settings menu switches the launcher artwork: the default is the DSH whale-girl mascot holding a phone, with Whale girl A, B, C and D poses plus six whale-mark colors to choose from. Switching only changes the launcher entry — package identity, paired data and the background service stay untouched.

Unless an identifier is configured manually, new pairings through a public-certificate remote entry use a random identifier saved on the computer, preventing identical installation paths from overwriting another computer's row. Working connections need no re-pairing or Android App update; LAN and self-signed FRP still use their respective CAs. Quit DSH normally and restart after updating; read the [state-backup precautions](SECURITY.md#installation-identity-and-device-state-upgrades) before downgrading.

Each row shows its custom name, transport, Origin, periodically refreshed reachability, and last connection time. A green dot means **Reachable**; a gray dot means **Checking**, **Temporarily unreachable**, **Pairing expired**, or **Removed on computer**. The check validates the DSH Gateway over HTTPS instead of using ICMP, so a temporary network outage is not mistaken for computer-side revocation.

- **Startup behavior → Open DSH directly** (default): one device connects directly; with multiple devices, the app tries the last-used device first, then the still-valid device with the most recent connection. A bounded connection budget returns to the list instead of spinning forever.
- **Startup behavior → Show device list**: choose a computer on every launch, which is useful when switching between several machines. Open the list's top-right **Settings → Startup behavior**; changes are saved immediately.
- Tap a row to connect. The overflow button and long press open the same action sheet for rename, check now, pair again, or delete the local record. Deletion has a second confirmation and a short undo window; undo restores only the local row and never restores a computer-side revocation.
- Open DSH **Settings → General → Switch computer** in the WebView to return to the list. An online computer-side revocation keeps the row as **Removed on computer**, stops reconnection and offers re-pairing or local deletion.
- **Added in 0.6.0**: fixed order, new computers appended, and migration of the previously visible order. **Move up / Move to top** save the arrangement independently from startup selection. Inside the app, hold the top-left drawer toggle to return to the list; a normal tap still toggles the drawer. Browsers have no such native action.

With App 0.6.7 and plugin 0.6.16, open the list's **Settings → Automatic same-computer connection** to choose **Manual** (default), **Detect and ask**, or **Automatic switch and notify**. Pair the computer's LAN and remote entries separately. Automatic mode transfers only eligible plain-text drafts in the current Session, not full page state; attachments, references or pending operations require confirmation. See the [App switching guide](apps/mobile/README.md#automatic-same-computer-connection).

Revoking a device permanently deletes its durable record and token digest instead of retaining a `revokedAt` tombstone. Startup also removes legacy revoked rows. A deleted token receives `401 authentication_failed`, just like an unknown token. Existing apps checking a device that was revoked while offline may therefore show **Pairing expired** and require pairing again; online Sessions still receive the revocation notification and disconnect immediately.

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <img src="https://cdn.jsdelivr.net/gh/saya-ch/dsh-mobile@main/assets/screenshots/device-management.jpg?v=067b814bfc51" width="44%" alt="Paired computer list in the Android app: remote and LAN computers with reachability"><br>
      <sub>Paired computers: each computer's name, transport, reachability and last connection time, with an add-computer action</sub>
    </td>
    <td align="center" valign="top" width="50%">
      <img src="https://cdn.jsdelivr.net/gh/saya-ch/dsh-mobile@main/assets/screenshots/startup-behavior.jpg?v=b6fe814aa2ed" width="44%" alt="Android app settings: startup behavior, appearance, app icon, same-computer auto-connect and update check"><br>
      <sub>Settings: startup behavior (open DSH directly or show the device list), appearance, app icon, same-computer auto-connect and update check</sub>
    </td>
  </tr>
</table>

## Third-party plugin compatibility

Version 0.5.3 includes the independently switchable `dsh-mobile-question-fixes` component, enabled by default. Disable it in DSH's plugin component list to restore the stock card immediately. Long questions, options, and footer actions share one bounded scroll area, and collapsed titles show up to two lines. Touch Enter retains its newline in phone browsers; the Android app applies this behavior only when its software keyboard is open and no hardware keyboard is connected. DSH continues to own answer drafts, with no additional copy in browser localStorage.

DSH Mobile keeps the Workspace, task-management, terminal and file-panel entry points; DSH still loads third-party plugins. The mobile layer adapts layout and access without changing DSH source. A particular plugin's usability on a small screen still depends on its own layout and interactions.

A third-party plugin must work in DSH Web and use reachable HTTP/WebSocket interfaces. The mobile layer cannot guarantee a phone layout for every plugin or replace a desktop-native window required by that plugin.

A skin tied to stock layout containers may not mount its backgrounds or decorations in the dedicated mobile layout. Mobile page module settings can omit an optional skin on this device without uninstalling the computer plugin; see [skins and mobile layout](docs/SKIN_COMPATIBILITY.en.md) for theme behavior and diagnosis.

### WebSocket approval

- The gateway allows first-party DSH WebSocket paths by default, including `/sidebar/ws/terminal`. Other paths used by community sidebar plugins are blocked by default and appear in Diagnostics; the `/sidebar/ws/agent-opens` and `/sidebar/ws/agent-terminals` paths in the image are examples that must be reviewed for the actual plugin.
- In **Connection diagnostics → Third-party WebSocket paths**, select **Allow** only for an exact path you have verified. Query strings and fuzzy prefixes are rejected; **Allow all** is not recommended. Approved paths can be removed at any time, and the same policy applies to LAN and remote connections.
- Approval only lets that path pass through the authenticated, same-origin DSH Mobile gateway. It does not open arbitrary TCP/UDP ports or bypass device pairing. If a community plugin still fails, check the path recorded by Diagnostics and approve one path at a time.

If another remote-access plugin shows its own “not paired” page inside DSH Mobile, the two authorization systems are separate. Temporarily turn off the other plugin's remote access on the computer to check whether the Mobile path recovers; do not enter a DSH Mobile pairing key on that page. Excluding its client module below does not necessarily remove a request-rewriting script injected before client boot. See [#111](https://github.com/saya-ch/dsh-mobile/issues/111).

Allowing HTTP frames in the gateway does not make every client load them: the content is unencrypted, Android still blocks HTTP mixed content inside HTTPS pages, and browsers may block it too. Prefer HTTPS. The remote panel shows this risk when opened through an HTTPS administration entry.

### Optional modules and advanced configuration

Version 0.6.0 adds [mobile page module settings](docs/CLIENT_MODULES.en.md) for computer defaults and device choices without uninstalling plugins. Changes apply on the next manual open, not an automatic conversation reload; an outdated saved selection offers an explicit recovery action.

<details>
<summary>Configure excludedClientModules in the profile</summary>

Advanced users can reduce mobile startup traffic by adding exact package ids to `excludedClientModules` in the current profile's `mobile-access` plugin configuration, then restarting DSH. This changes only the dedicated mobile page served through the gateway; desktop and `?frontend=stock` pages are unaffected. If both packages are present in the current boot graph, this example removes document preview and its dependent “Open In…” feature:

```yaml
excludedClientModules:
  - '@deepseek-ai/dsh-client-ui-sidebar-documentpreview'
  - '@deepseek-ai/dsh-client-ui-open-in-app'
```

There is no default exclusion list. The plugin rejects unknown or boot-critical modules and modules still referenced through `inject` or `external` by retained entries. If a DSH or community-plugin update invalidates the selection, a settings write returns `409 excluded_client_modules_invalid` with the conflicting module, while a page load that fails shows a recovery page (HTTP 200); the computer also warns so you can adjust or remove the option. Bundle sizes and dependencies change between DSH installations and versions; another user's savings are not a prediction for yours.

Selection priority is device choice → computer defaults → plugin configuration. See the [module guide](docs/CLIENT_MODULES.en.md) for application and recovery rules.

</details>

## App or mobile browser

| Client | Best for | Notes |
| --- | --- | --- |
| Android app | Everyday use | Separate Local and Remote entries at first pairing; LAN discovery, system trust for public remote certificates, and app-pinned CA for the self-signed FRP entry |
| iPhone/iPad Safari or Home Screen web app (PWA) | Everyday iOS access and optional push | [Pair in Safari and add a Home Screen icon](<#iphone-and-ipad-home-screen-web-app-pwa>); no native iOS app to download or install. Capable Home Screen apps can enable [Web Push](docs/WEB_PUSH.en.md) |
| [iPhone shell (source preview)](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.en.md) | Build **DSH Mobile** in Xcode (`apps/ios`, scheme `DSHMobilePreview`) | No binary distribution. A paid Apple Developer team is required for device signing. Native APNs is optional: sandbox delivery and taps verified on a development-signed build; production, TestFlight and App Store builds unverified. The project and guide are not in the npm package |
| Mobile browser | Everyday or cross-platform access | Open the HTTPS origin shown by Mobile Access; a private LAN certificate may need confirmation, while a public remote certificate should not warn. Continuing through a certificate warning does not make the page eligible for Web Push |
| [Windows client (alpha preview)](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.en.md) | Access from a Windows PC | [Download the installer](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.8-alpha/dsh-mobile-windows-v0.1.8-alpha-win-x64-setup.exe); a WebView2 shell that pins the computer's certificate at pairing. Supports the LAN, remote and iroh entry points with the same pairing links the phone uses. Still a preview |

The Android app is a thin Kotlin WebView shell and contains no frontend copy; mobile browsers load the same page. Developers can append `?frontend=stock` to an authenticated mobile URL to diagnose boot and layout behavior. This entry skips dedicated mobile boot rewriting and module selection, but installed client adaptation and authenticated customizations may still apply. It is not a plugin-free control; some API operations may be rejected, so it does not replace normal mobile access. See [skins and mobile layout](docs/SKIN_COMPATIBILITY.en.md).

Before the first DSH boot script, the dedicated mobile page synchronously loads the authenticated, same-origin compatibility script; since 0.8.0 the page references it by content hash (`/mobile-access/compat-<sha256>.js`), and the plain `/mobile-access/compat.js` remains only the fallback when the bundle cannot be read. This bundled compatibility layer supplies missing `Iterator` / Iterator helpers, `Promise.withResolvers` and `AbortSignal.any`, and restores the `dsh-resource:` authority that a WebView parsing a custom scheme as an opaque path would otherwise drop, so file previews can resolve their addresses. It uses feature detection to preserve or repair native implementations, needs no CDN, and does not weaken CSP. The desktop and `?frontend=stock` pages do not load this gateway script. On WebViews that support document-start injection, the Android App also supplies `Promise.withResolvers` early for the paired exact Origin.

**Old-engine limits**: API shims cannot repair JavaScript syntax an engine cannot parse. The published **DSH 0.2.1-rc.2** frontend contains class static blocks, which Chromium **92** cannot parse. This syntax became enabled by default in Chrome 94, but that does not establish full DSH compatibility on 94. [V8 announcement](https://v8.dev/blog/v8-release-94). The App's below-100 advisory is not a compatibility guarantee; choosing Continue does not make the current DSH runnable. If system WebView cannot be updated, use a phone browser already confirmed to work with the computer's mobile address, without clearing existing App pairings.

The current plugin retains the 0.6.12 compatibility layer and startup feedback, alongside 0.6.13's Gateway receive-timeout/header-size classification and packed text/image prompt-failure checks. It does not transpile or modify DSH, and it does not automatically replay messages; acceptance on the physical Huawei Chromium 92 App remains unverified. Reports should include DSH/plugin/App and WebView versions, entry mode and the first redacted console error, never tokens or complete pairing URLs.

> **Community client (unofficial)**: [WeChat Mini-Program client](https://github.com/StrawberryAO/dsh-mobile-minapp)
> A native WeChat Mini-Program that reuses the Mobile Access pairing and Remote stream protocol (requires dsh-mobile ≥ 0.3.8).
> Because WeChat release builds enforce a domain allow-list (ICP-registered HTTPS origins only), it currently works via WeChat DevTools / real-device debugging; see its README.

### Copy or share from the mobile file viewer

On a paired touch client that supports file sharing, tap the filename in the file preview. The two-action menu is anchored below the filename bar, or appears as a bottom sheet on small screens:

- **Copy Path** copies the full, untruncated path to the clipboard without reading the file. It replaces the clipboard contents and briefly shows the copied path at the bottom (shortened on screen if long).
- **Share File…** shares the current bytes of the original file, up to **8 MiB**, not rendered text or a converted PDF. On iPhone Safari and other capable browsers it uses Web Share (the iOS Share Sheet on iPhone). If a slow read outlasts iOS’s window for opening the share sheet from the original tap, tap **Ready to share — tap to share** within 60 seconds. The Android app stages the file via `files.share` and opens the system chooser with a read-only grant. This Android capability ships in 0.8.3; it requires App 0.8.3 or later.

Files over 8 MiB, files of unknown size, and files that have changed are refused with a neutral message, never truncated. Cancelling is not an error.

Without file-sharing support, one tap still copies the path directly. Desktop behaviour is unchanged: mouse clicks do not trigger either action. Delivered-file cards still only open the preview, and the changes-review file switcher is unaffected.

## How it works

```mermaid
flowchart LR
  Phone["Android / mobile browser"] -->|"LAN HTTPS"| Lan["LAN gateway"]
  Phone -->|"remote HTTPS"| Remote["separate remote gateway"]
  Lan --> Gateway["DSH Mobile Gateway Core"]
  Remote --> Gateway
  Gateway -->|"loopback proxy"| DSH["Stock DSH Web and Host"]
  DSH -->|"same workspace, sessions and event stream"| Phone
```

Three layers: the Host face for discovery, pairing, HTTPS, loopback proxying, and extension registration; the Client face for the dedicated mobile layout and extension SDK; and the Android app for a narrow native bridge. The bridge uses `androidx.webkit` WebMessage, which verifies the exact top-level origin and main frame on every bounded message, and never uses `addJavascriptInterface`. The plugin does not rewrite source or webpage files in the DeepSeek Harness installation. Its mobile gateway serves the startup compatibility layer and dedicated layout per request; installation and removal use the plugin mechanism. The upstream DSH Web port defaults to 3080 and is configurable through `dsh web --port`. Reading mode (opt-in, off by default) collapses the composer into a slim 40px bar once net upward scrolling reaches 160px and the viewport is at least 240px from the bottom; scrolling back near the bottom (within 80px), tapping the bar, focusing the composer, or opening the software keyboard restores it. It never collapses while a draft (including attachments) exists, a submission is in flight, or a reply is streaming. Enable it from Settings → General.

Switching sessions tears down the client Session instance and its live stream. The dedicated layout ships an opt-in, off-by-default session prefetch ([#291](https://github.com/saya-ch/dsh-mobile/issues/291)): after a switch settles, it issues one bounded, read-only `session/projections` request for the session the user just left, so a follow-back hits DSH session-query's prepared cache instead of re-parsing the whole log. Guarded by a per-session cooldown and a bounded timeout, failures are silent and never disturb normal requests or live streams; the behavior stays disabled until the "Prefetch the session you just left" switch in Settings → General is turned on (off by default; the choice is persisted).

## Security

- Use the LAN listener only on a trusted home, office, or hotspot network; do not add your own port forwarding.
- A remote origin is publicly reachable, but unpaired requests cannot enter DSH; turn the remote switch off when it is not needed.
- cpolar downloads a pinned official build only after confirmation and verifies its size and SHA-256. It installs no system service, PATH entry, or startup task, and plugin cleanup removes its managed files.
- cloudflared likewise downloads a pinned build from the official GitHub Release only after confirmation and verifies the exact size and SHA-256, and it launches the client with automatic updates disabled so the running binary is always the verified one. A quick tunnel needs no account, token, or DNS record; a named tunnel token is stored only in the plugin private directory and reaches cloudflared through the environment, and cleanup deletes every file it manages.
- Managed Caddy downloads a fixed component reviewed and published by DSH Mobile, only after confirmation, and checks its size, SHA-256, core and DNS module versions. DNS credentials and certificates stay in a private directory; no system service, PATH entry or system trust certificate is added. Removing the component preserves other channels and paired devices.
- Self-hosted FRP downloads pinned official `frpc` only after confirmation and verifies the origin, exact size, SHA-256, archive paths, and executable version. The shared token never appears in status, diagnostics, or attachment-plan responses. Copying a server template, or explicitly copying a token-bearing attach config after re-entering its token, places it on the system clipboard; clear it after use. Local cleanup removes only plugin-managed files. Managed VPS deployments require separate uninstall-script or one-click cleanup; attaching to an existing frps neither changes nor cleans up that VPS. Automatic deployment and server cleanup require SSH host-key verification against the VPS console.
- A paired device is a fully trusted DeepSeek Harness operator and can run tools on the computer; revoke lost devices from the computer.
- The mobile gateway proxies requests as a local DSH operator and supports `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, and `DELETE` on ordinary plugin routes; writes still require a paired Session, exact Origin, and CSRF validation. Third-party plugins must not treat the upstream loopback Host as proof that the client is physically local to the computer.
- The LAN gateway listens only while Mobile Access is enabled; with it off, DSH keeps running normally on the computer.
- This plugin uses Sentry to collect anonymous crash and error reports. Because no report carries a user identifier, every issue in that project shows zero affected users. That zero means "not measured", not "nobody is affected"; read the event count and the release instead. What is sent is an error's stack plus a few diagnostic fields (version, platform, error type), to Sentry's servers outside the country of use. The plugin does not collect session content, credentials or pairing tokens; an error message is not rewritten apart from the reductions applied to the paths and URLs inside it, so if an upstream failure quotes a session identifier or a LAN address, that travels with the message.
  - Plugin process: no Sentry client library is used at all. The event is assembled directly and posted with `fetch`, so the reported fields are only the ones written in `src/sentry.ts` — there is no request capture, breadcrumb, span, device context, automatic instrumentation or performance sampling. The machine name is never reported and local variables are never captured. A frame in this package keeps only its path below the package root (`lib/index.mjs`), which is what lets a crash be mapped back to the released source; every other location is reduced by the existing path rules, which cover the roots that carry an account name (home, a drive letter, a UNC share) and leave a foreign path as the scrubber found it. Each report also carries an `origin` tag saying whether the failure is in this plugin (`plugin`, including a dependency installed inside the plugin's directory), in code outside that directory (`host`), or unattributable (`unknown` — for instance a stack of Node internals only, or one where no frame names a module position; the one exception is a record from this plugin's own logger with no stack, which is read as `plugin`).
  - The Android and Windows clients (the app is on 0.8.16 and the client on 0.1.8-alpha today) disable screenshots, view hierarchy, interaction recording, request-body capture and performance sampling, and clear identity identifiers (including the persistent installation id), device information, the server name and local paths before sending (paths that name no account, such as system library paths, are left as they stand; see SECURITY.md for the full rules).
  - No client sends a `user.ip_address` field, a user identity, or a device or geolocation block. A LAN address can still appear as the host of a URL, because the endpoint that survives the reduction keeps its authority; that is the same fact as an error message quoting a LAN address. Sentry's servers derive a coarse location — country, and sometimes city — from the address of the request that carried the report, and that happens even when the project is set not to store IP addresses. It appears in the issue view as `user.geo`, not as a field any client of this project sends. Removing it needs one thing: an Advanced Data Scrubbing rule (`[Remove] [Anything] from [$user.geo.**]`) in the Sentry project. The "Prevent Storing of IP Addresses" setting is a separate matter — it governs whether the `ip_address` field itself is stored, and it does not remove the geo data Sentry derives from that address, so neither setting substitutes for the other and neither needs the other. The rule cannot be enforced from this repository, so it is maintained in the Sentry project itself.
  - A test run never reports. Set `DSH_MOBILE_SENTRY_DSN=` (empty, in the DSH host process environment) to switch off reporting for the plugin. On Android, call `CrashReporting.setEnabled(context, false)` — there is no settings entry for it yet; on Windows, set `"CrashReportingEnabled": false` in `data/settings.json`, or `DSH_MOBILE_SENTRY_DISABLE=1` for a temporary opt-out. The client-side switches take effect on the next launch.

See [SECURITY.md](SECURITY.md).

## Troubleshooting

- **The composer stays behind the keyboard in Firefox for Android**: update the plugin, quit and restart DSH normally, then reopen the Mobile page in your phone browser. The keyboard may briefly cover the composer as it opens. The composer should be visible and usable once the keyboard is fully open.
- **Pairing a second computer overwrites the first**: see [#213](https://github.com/saya-ch/dsh-mobile/issues/213). Update to plugin 0.6.8 or newer, restart DSH normally, then scan each affected computer's current QR code. An App credential already overwritten cannot be recovered automatically; working old rows need no re-pairing. If the same address has both an old and a new row, confirm the new one works, then delete only the extra local App row. Do not reset remote access. Read the [device-state backup and downgrade precautions](SECURITY.md#installation-identity-and-device-state-upgrades) before upgrading.
- **Pairing succeeds but renewal returns `401` or repeatedly asks to pair again**: other services on the same hostname or stale Cookies may interfere with authentication. Update to the latest plugin and app, then retry through the current Mobile Access entry. In a browser, scanning the current QR code again refreshes this plugin's authentication Cookies without clearing all website data. If it still fails, inspect the failed request and sanitized logs; other authentication or proxy errors can also return `401`.
- **The testing notice cannot be confirmed or settings cannot be saved**: open DSH directly at its local address on the computer, then inspect the terminal log or the failed settings request in the browser's Network panel. Connection diagnostics do not test settings writes. Keep the existing configuration and `settings.yaml.imported`, and investigate the specific error; the same UI message can have different causes. See [DSH #860](https://github.com/deepseek-ai/deepseek-harness/discussions/860).
- **A settings request returns HTTP `403`**: first inspect DSH's Host/Origin trust checks and any proxy response. Check whether an iframe, proxy, or browser extension changes the request's origin, and verify direct local access. Keep the trust checks enabled.
- **The error contains `profile reload requires the root Include entry`**: this error occurs while DSH reloads the profile. [Issue #132](https://github.com/saya-ch/dsh-mobile/issues/132) reports it after two copies of `dsh-app-boot` were loaded, but the message alone does not establish that cause. Compare the versions and installation paths used by the running DSH command and the active profile; keep the configuration and follow the [official DSH documentation](https://deepseek-harness.github.io/deepseek-harness/) to repair the dependencies. If it still fails, report the versions, module paths, and full sanitized error upstream.
- **The settings error contains `EACCES`, `EPERM`, or a lock-file failure**: inspect the reported file's permissions and any file-operation tools injected into the launch environment. Lock cleanup can fail after a write, so check what was actually saved.
- **The phone shows another plugin’s pairing-code page**: `dsh-remote-web-ui` and DSH Mobile have separate remote channels and pairing codes; they cannot be mixed. If DSH Mobile diagnostics warn about a competing remote plugin, turn off that plugin’s remote access on the computer, refresh, and scan the current DSH Mobile QR code. Merely installing the other plugin without enabling its remote channel does not trigger this warning.
- **Windows initialization waits on permissions or fails**: `sid-query` identifies the current-account SID lookup and `acl-apply` identifies private-file permission setup; failures also report the full wait duration for that stage. Do not disable permission checks or make sensitive files readable by everyone. Share the redacted stage, duration, error code and DSH version for diagnosis. These diagnostics do not establish a fix for the startup-contention problem in [#128](https://github.com/saya-ch/dsh-mobile/issues/128).
- **Remote diagnostics say “reachable through the computer's proxy”**: the check tries a direct request first, then an HTTP proxy from the DSH process environment only if direct access fails; `NO_PROXY` may exclude the target. This proves only that the computer completed an HTTPS probe through the proxy, not that the phone or actual tunnel can connect. Test from the phone's mobile network. If both paths fail, diagnostics continue to report the endpoint unreachable instead of treating an offline route as ready.
- **LAN access stops after switching networks**: if the log reports `saved LAN interface "XXX" is not connected`, the saved adapter is unavailable. DSH keeps running while Mobile Access stays dormant and retries when the adapter returns. If you have moved to a different adapter, configure LAN again or re-run `setup`. If mobile access is not needed, disable `mobile-access` in `cordis.patch.yml`.

## Compatibility

Since plugin **0.6.2** the Android app and the plugin ship as independent releases: their version numbers do not need to match, and a plugin upgrade does not require an app upgrade. The app icon can be changed in settings without affecting the version or pairings.

The plugin retains DSH host peer declarations without rejecting installation or startup solely by DSH version. If mobile access breaks after a DSH update, update the plugin and check the verified scope below. An installable version does not establish that every feature is compatible. Release history lives in [CHANGELOG.md](CHANGELOG.md).

### OS support matrix

This table describes the **computer running the plugin**, not the phone's OS; iPhone/iPad access uses the [browser/Home Screen route](<#iphone-and-ipad-home-screen-web-app-pwa>).

| Channel | Windows x64 | Linux x64 | Linux arm64 | macOS |
| --- | --- | --- | --- | --- |
| Local network | Yes (firewall automated) | Yes (open the firewall yourself) | Yes | Yes |
| Tailscale Funnel | Yes (per-platform package) | Yes (per-platform package) | Yes (per-platform package) | Yes, x64/arm64 (per-platform package) |
| cpolar | Yes (on-demand) | Yes (on-demand) | Yes (on-demand) | Yes, x64/arm64 (on-demand) |
| cloudflared quick/named tunnel | Yes (on-demand) | Yes (on-demand) | Yes (on-demand) | Yes, x64/arm64 (on-demand) |
| Self-hosted FRP | Yes (on-demand) | Yes (on-demand) | Yes (on-demand) | Yes (on-demand) |
| Own reverse proxy | Yes (config only) | Yes (config only) | Yes (config only) | Yes (config only) |
| Managed Caddy | Yes (on-demand) | Yes (on-demand) | No | No |
| iroh | Yes (on-demand) | Yes (on-demand) | No | Yes, x64/arm64 (on-demand) |

On macOS, local network, Tailscale Funnel, cpolar, cloudflared, self-hosted FRP, the own reverse proxy and iroh all work. The diagnostics firewall check currently covers Windows only and reports “not applicable” elsewhere.

This table describes the **computer**. Phones and tablets use the Android app or a mobile browser; a Windows computer can also use the [portable client](https://github.com/saya-ch/dsh-mobile/blob/main/apps/windows/README.en.md), which connects through the same gateway and pairing links and does not change the channel support above.

The table highlights selected historical checks. See [CI](https://github.com/saya-ch/dsh-mobile/actions/workflows/ci.yml) for recent results.

| DSH Mobile plugin | Verified DeepSeek Harness version |
| --- | --- |
| `0.9.3` | The plugin UI and its diagnostic copy speak eight languages instead of three — Japanese, Korean, Spanish, French and German join Chinese, English and Italian — The number and date formats of Web Push notifications and the diagnostics panel follow the chosen language, and the release gate now checks format placeholders and plural forms and enumerates every Android language from the locale directories. Android app 0.8.4 |
| `0.9.2` | The sidebar Mobile access glyph matches the ink width of the entries beside it; the narrow threshold matches DSH's 768px drawer breakpoint; the bundled skill and every guide were re-checked against the source and corrected; the China AtomGit mirror serves releases and installers. Android app 0.8.5 |
| `0.9.1` | The sidebar follows the mobile font-size setting, which previously only moved the composer; a new optional component, Mobile access skill, gives the agent each channel's configuration interface and troubleshooting knowledge; bundled components show readable names in the plugin list. |
| `0.9.0` | macOS gains cpolar, iroh and Tailscale Funnel, all on both architectures; Funnel helpers install per platform, shrinking the plugin from 74.6 MB to 9.2 MB unpacked; the iroh component moves to 0.1.0-alpha.2. Android app 0.8.3 |
| `0.8.16` | The wide conversation column is full width again and both side panels are draggable, and the sidebar no longer stutters when opening (#465); file previews work on opaque-path WebViews (#415). Android app 0.8.3 |
| `0.8.15` | Firefox for Android no longer hides the composer behind the keyboard (#457); the preview filename offers Copy Path / Share File (#459); DSH 0.2.3-alpha.2 compatibility restored (#462). Android app 0.8.3 |
| `0.8.14` | Assistant text no longer disappears on Android WebViews below Chromium 120 (#450); the sidebar footer entry shares one capacity contract with its neighbours (#440); a `transient` first renewal during a disconnect retries once (#338). Android app 0.8.2 |
| `0.8.13` | The **loopback tunnel** can use a port of its own instead of matching the gateway listener port (#444); mobile customization recovers by itself after a DSH reconnect (#338). Android app 0.8.2 |
| `0.8.12` | Add an opt-in **loopback tunnel** so a local tunnel you run yourself (for example frp stcp) reaches the gateway without exposing a public port (#444); a user message bubble is no longer squeezed into a vertical sliver by the runtime-label rule when a third-party plugin is installed (#441). Android app 0.8.0 |
| `0.8.11` | Give the Funnel certificate fetch a budget based on real issuance time, up to 180 seconds and overridable by environment variable (#348). Android app 0.8.0 |
| `0.8.10` | Tailscale Funnel no longer reports a ready listener before its certificate exists; the conversation column is centred with a fixed width on wide tablets and the composer shares its axis (#347); the file-preview read path has end-to-end evidence. Android app 0.7.6 |
| `0.8.9` | Tap the preview path bar on touch devices to copy the full path; the gateway answers an untrusted source network with `source_network_untrusted`; the drawer no longer clips stock fixed-position panels (#413); the repository adds the source of the unpublished portable Windows client. The Android App is 0.7.5 |
| `0.8.8` | On the `0.2.2-rc.2` target, restore Web Push after the AgentRegistry ownership change, carry the Session title and a bounded summary with task-completion events and yield page notifications only when the App reports it can post, add an opt-in reading mode, and stop arming push wake timers while the send queue is at capacity. The Android App is 0.7.4 |
| `0.8.7` | On the `0.2.2-rc.1` packed target, add an opt-in session prefetch, close an expiring Gateway WebSocket normally with clearer authentication-failure categories, and prepare the background-reminder status and in-place notification open for Android 0.7.4; also update the plugin icon and iroh troubleshooting notes. The Android App is 0.7.4, with the device-side page cache and real background-reminder status |
| `0.8.6` | On the `0.2.2-rc.1` packed target, forward paired third-party plugin `x-dsh-*` headers, keep the push subscription after a Disable, expose the trusted Host push-text service, and fix Windows firewall verification, iroh directory diagnostics and the LAN diagnostic scope. The Android App is 0.7.3 with opt-in background reminders |
| `0.8.5` | Maintenance and performance update on the `0.2.2-rc.1` packed-DSH target: catalog cache, Desktop update targeting, CGNAT LAN discovery, firewall protection and a macOS permission notice. The Android App remains 0.7.2 |
| `0.8.4` | Plugin maintenance update. The packed DSH test target remains `0.2.2-rc.1`, alongside existing compatibility checks. The upstream rc.1 npm CLI requires Node.js 24.9 or later |
| `0.8.3` | Adapted to DSH 0.2.2-rc.1 with landscape, Plugins and Web Push settings layout fixes, shared FRP usernames and iroh pairing improvements |
| `0.8.2` | The DSH 0.2.2 preview target for this release was `0.2.2-alpha.3`. Fresh `0.2.2-alpha.2` installs can fail to save settings because of an upstream dependency mismatch; see the [independent reproduction](https://github.com/deepseek-ai/deepseek-harness/discussions/11994#discussioncomment-19373554). Users still on alpha.2 should upgrade to rc.1 |
| `0.8.1` | Add packed boot, settings, directory selection, attachments, sidebar and compressed Workspace checks on `0.2.1-rc.5` and `0.2.2-alpha.2`; see [CI](https://github.com/saya-ch/dsh-mobile/actions/workflows/ci.yml) for the complete version matrix |
| `0.8.0` | Push public-contract, settings, encrypted-payload and tap-ownership checks are pinned to `0.2.1-rc.2 / rc.3`; see [CI](https://github.com/saya-ch/dsh-mobile/actions/workflows/ci.yml) for the general boot/layout matrix. iOS device results accept contributor testing; browser checks do not establish every phone, plugin or public route |

<details>
<summary>Earlier release checks</summary>

| DSH Mobile plugin | Verified DeepSeek Harness version |
| --- | --- |
| `0.7.1` | Isolated packed installation, mobile sidebar and breakpoint hit tests on `0.2.1-rc.3`, plus access-panel, pairing-expiry and component-cleanup checks |
| `0.6.11` | Isolated packed-browser CI on `0.1.7-alpha.2`, `0.1.7-rc.1`, `0.1.7-rc.2`, `0.2.0-rc.1`, `0.2.0-rc.2`, `0.2.1-alpha.2` and `0.2.1-alpha.3`; additional real history-pagination, viewport-preservation and manual-loading checks on `0.2.0-rc.2` and `0.2.1-alpha.3`. Browser checks do not establish acceptance of every phone engine, third-party plugin or public route |
| `0.6.12` | Packed installation, mobile boot, missing-API simulation, Workspace streaming, retained-page transport recovery and mobile settings on `0.2.1-rc.2`; authentication/resource regression with the actual community `dsh-web-startup-auth@0.1.12` on `0.2.0-rc.2`. This does not establish physical Chromium 92, arbitrary auth-plugin or public-route acceptance |
| `0.6.13` | Packed text/image HTTP 400 recovery, Host refusal guard and error-feedback checks on `0.2.0-rc.2` and `0.2.1-rc.2`; Gateway 408/431 classification, bounded diagnostics and four Gateway factory wiring passed local tests. DSH source, iroh P2P and Android native code are outside this release |
| `0.6.14` | Release CI packed-browser jobs green on all eight DSH versions from `0.1.7-alpha.2` to `0.2.1-rc.2`; no additional per-version manual acceptance was recorded for this release |
| `0.6.15` | `0.2.1-rc.2`: real admin-panel pairing in Firefox 158 privacy mode, the HTTPS mobile page and Workspace-read baseline, and silent Blob playback; release CI green on all eight versions |
| `0.6.16` | `0.2.1-rc.2`: Gallery selection, plain-text draft transfer through public DSH input APIs, real mux recovery and cross-client pending questions; CI additionally covered `0.1.7-alpha.2`, `0.1.7-rc.1`, `0.1.7-rc.2`, `0.2.0-rc.1`, `0.2.0-rc.2`, `0.2.1-alpha.2` and `0.2.1-alpha.3` |
| `0.6.17` | `0.2.0-rc.2` and `0.2.1-rc.2`: 15 real packed Chromium directory-picker checks, the old-WebView missing-API simulation and Workspace mux reads; the published package was then installed into official Desktop `0.2.1-rc.2` and its files matched byte for byte |
| `0.6.18` | `0.2.1-rc.2`: 18 real packed Chromium directory-picker checks, including compact layout, folder creation and cancellation; the candidate was installed in local official Desktop `0.2.1-rc.3` with LAN and Cloudflare gateways running |
| `0.7.0` | Packed-browser CI across eight DSH versions (`0.1.7-alpha.2`–`0.2.1-rc.2`), Windows/Linux Gateway and iroh Host checks, both Android ABIs and compatibility APK checks. See the [iroh guide](docs/IROH.en.md) for device and network limits |
| `0.6.8` | Packed mobile boot, legacy-WebView API simulation, WebSocket Workspace reads, mobile settings, module management, sidebar and composer regressions on `0.2.1-alpha.3`; separate real HTTP/TLS and legacy-credential upgrade tests cover the identity fix. The local official Desktop `0.2.0-rc.2` loads this plugin version with existing pairings preserved. This does not establish phone cellular or every third-party plugin combination |
| `0.6.6` | Packed attachment intake and decoded-preview regressions on `0.2.0-rc.2` and `0.2.1-alpha.2`, covering multiple images, cancellation, late results and superseded requests. Android system-picker changes are released independently, not through the npm update |
| `0.6.5` | Packed module-management and mobile-settings regressions on `0.2.0-rc.2` and `0.2.1-alpha.2`; additionally Windows cpolar extraction and populated Trajectory layout with published `maid-atelier` 0.1.7. This does not establish acceptance of every third-party skin or reporter device |
| `0.6.4` | `0.2.0-rc.2` (packed installation, isolated pairing, mobile boot and WebSocket Workspace reads); additionally 72 real public-slot composer layouts, Windows Desktop directory-picker composition and cross-platform regressions. The reported remote timeout in community Desktop 2.0.17 remains unclaimed as accepted |
| `0.6.3` | `0.2.0-rc.2` and `0.2.1-alpha.2` (packed installation, isolated pairing, mobile boot and WebSocket Workspace reads); additional checks cover the composer, settings and extension Worker timeout, streaming and explicit recovery |
| `0.6.2` | Packed legacy-WebView boot, touch scrolling and missing-API/viewport negative controls passed on `0.2.0-rc.2`, with release CI passing. The reporter's physical old devices in #187 were not claimed as accepted |
| `0.6.0` | `0.1.7-alpha.2`, `0.1.7-rc.1`, `0.1.7-rc.2`, `0.2.0-rc.1` and `0.2.0-rc.2` (packed installation, pairing, mobile-page boot and WebSocket Workspace reads); additional checks cover the mobile composer, module settings and component loading after a normal official Desktop restart |
| `0.5.5` | `0.1.7-alpha.2`, `0.1.7-rc.1`, `0.1.7-rc.2`, `0.2.0-rc.1`, and `0.2.0-rc.2` (npm installation, isolated pairing, mobile-page boot, and WebSocket Workspace baseline) |
| `0.5.4` | `0.1.7-alpha.2`, `0.1.7-rc.1`, `0.1.7-rc.2`, `0.2.0-rc.1`, and `0.2.0-rc.2` (npm installation, isolated pairing, mobile-page boot, and WebSocket Workspace baseline) |
| `0.5.3` | `0.1.7-alpha.2`, `0.1.7-rc.1`, `0.1.7-rc.2`, `0.2.0-rc.1`, and `0.2.0-rc.2` (source contract, npm installation, isolated pairing, mobile-page boot, and WebSocket Workspace baseline) |
| `0.5.2` | `0.1.7-alpha.2`, `0.1.7-rc.1`, `0.1.7-rc.2`, and `0.2.0-rc.1` (carried forward from earlier verification); `0.2.0-rc.2` (source contract, isolated pairing, mobile-page boot, and WebSocket Workspace baseline) |
| `0.5.1` | `0.1.7-alpha.2`, `0.1.7-rc.1`, `0.1.7-rc.2`, and `0.2.0-rc.1`; official Desktop `0.1.7-rc.2` (administration surface) |
| `0.5.0` | `0.1.7-alpha.2`, `0.1.7-rc.1`, and `0.1.7-rc.2`; official Desktop `0.1.7-rc.2` (administration surface) |
| `0.4.7` | `0.1.7-alpha.2`, `0.1.7-rc.1`, and `0.1.7-rc.2` (source contract, isolated pairing, and workspace baseline over WebSocket) |
| `0.4.6` | `0.1.7-alpha.2` and `0.1.7-rc.1` (source contract, isolated pairing, and workspace baseline over WebSocket) |
| `0.4.5` | `0.1.7-alpha.2` (source contract check, local and remote gateway integration) |
| `0.4.4` | `0.1.6-alpha.2` (local source and renderer-v2 contract check) |
| `0.4.3` | `0.1.6-alpha.2` (local source and renderer-v2 contract check) |
| `0.4.2` | `0.1.6-alpha.1` (local source and renderer-v2 contract check) |
| `0.4.1` | `0.1.6-alpha.1` (local source and renderer-v2 contract check) |
| `0.3.15`, `0.3.16`, `0.4.0` | `0.1.5-rc.2` (contract check); `0.1.5-rc.1` (@idoall LAN verification) |
| `0.3.14` | `0.1.3-alpha.2` |
| `0.3.9`-`0.3.12` | `0.1.3-alpha.1` |
| `0.3.6`-`0.3.8` | `0.1.2-rc.1` |
| `0.3.4`, `0.3.5` | `0.1.2-alpha.2` |
| `0.3.0`-`0.3.3` | `0.1.2-alpha.1` |
| `0.1.4`, `0.2.x` | `0.1.1-rc.2` |

</details>

Existing apps (0.3.3 and later) do not need re-pairing. cpolar users should use app 0.3.15 or later because earlier apps may time out before a slow first load over the free route finishes; earlier apps also use a different status-bar strategy. The 0.4.0 app adds the multi-device list, startup behavior, and computer-side revocation status; older apps continue to connect to their saved single device. App 0.1.3 or earlier requires reinstalling and pairing again.

See the [App guide](apps/mobile/README.md) for native release versions and changes. Package identity, signing and the pairing/renewal protocol remain compatible without requiring re-pairing. Plugin and app version numbers do not need to match; connections check protocol and minimum-version requirements. Features with additional native requirements state the app version they need.

GitHub Release APKs use a stable signing certificate, so an older official APK with the same signer can be upgraded in place while retaining pairings. A locally built Debug APK with a different signer cannot be overwritten by the official APK; plan to pair again when switching between them.

## Uninstall

Choose one of the two Web-profile paths below. In official DSH Desktop, uninstall the plugin from the app's **Plugins** page. Uninstalling the package alone leaves certificates, pairing records, and custom files under `$DSH_HOME/mobile-access/` intact.

Remove only the plugin and keep local data:

```powershell
dsh plugin --profile web remove dsh-mobile
```

To remove local plugin data as well, first back up extensions and custom files you want to keep. **Run `purge --yes` before removing the plugin**; do not run the preceding remove-only command first. `purge` deletes the entire `$DSH_HOME/mobile-access/` directory and the plugin's Windows firewall rules, but it does not remove VPS files.

```powershell
dsh plugin --profile web exec dsh-mobile purge --yes
dsh plugin --profile web remove dsh-mobile
```

Source users replace `dsh` with `pnpm dsh`.

## Contributors

Thanks to everyone who submitted PRs, reproduced issues, or proposed improvements. [The contributors list](CONTRIBUTORS.md) credits merged PRs, PR work later incorporated without a direct merge, and issue reports separately. GitHub's sidebar Contributors panel is generated from commits on the default branch and cannot be manually extended with issue-only contributors.

[![Contributors](https://contrib.rocks/image?repo=saya-ch/dsh-mobile)](https://github.com/saya-ch/dsh-mobile/graphs/contributors)

## Development

```powershell
npm ci
npm run verify
```

Use `npm run check:docs` for quick documentation checks. [CONTRIBUTING.md](https://github.com/saya-ch/dsh-mobile/blob/main/CONTRIBUTING.md) covers behavior-specific browser tests, isolated packed DSH acceptance, captures and release steps; the [Android manual](apps/mobile/README.md#build) covers app builds. Do not substitute real user profiles or official app data for test fixtures. Merge rights, version numbers, scope decisions and the three release tracks are in [GOVERNANCE.md](https://github.com/saya-ch/dsh-mobile/blob/main/GOVERNANCE.md).

## Sponsors & Support

<table>
  <tr>
    <td width="640">
      <a href="https://mozhenzhen.com/go/dsh-mobile">
        <img src="assets/sponsors/mozhenzhen-banner-en.jpg" alt="Mozhenzhen" width="100%">
      </a>
    </td>
    <td align="center" width="200">
      <a href="https://mozhenzhen.com/go/dsh-mobile"><b>Mozhenzhen</b></a>
      <br>
      <sub>Stop overpaying for AI — compare prices and verify models for free at mozhenzhen.com.</sub>
    </td>
  </tr>
</table>

- **Support maintenance**: If you find this project helpful, you can support it via [Afdian](https://afdian.com/a/saya-ch) or [Buy Me a Tokens](https://buymeatokens.com/saya-ch).
- **Sponsorships & business inquiries**: README sponsor slots and partnerships are welcome at `2065586050@qq.com`.
- **Custom development & deployment**: Available for private deployment, custom AI Agent workflows, and multi-platform integration.
- **Recommended API provider**: For reliable access to DeepSeek and other models, you can try [SiliconFlow (free starter credits)](https://cloud.siliconflow.cn/i/qHBsrZ2i).
- **AtomGit mirror (China)**: [saya-ch/dsh-mobile](https://atomgit.com/saya-ch/dsh-mobile). Code, tags and releases (including APK downloads) are mirrored automatically from this repository; download from its Releases page.

[![Tencent EdgeOne](https://img.shields.io/badge/CDN%20%26%20Security-Tencent%20EdgeOne-0052D9?style=flat-square)](https://edgeone.ai/?from=github "Tencent EdgeOne - Free CDN & Security for Open Source") [![Sentry](https://img.shields.io/badge/Error%20Monitoring-Sentry-362D59?style=flat-square&logo=sentry&logoColor=white)](https://sentry.io "Error monitoring sponsored by Sentry") [![CodeRabbit](https://img.shields.io/badge/Code%20Review-CodeRabbit-FF6B35?style=flat-square)](https://coderabbit.ai "Code review provided by CodeRabbit") [![HNCloud](https://img.shields.io/badge/Cloud%20Server-HNCloud-1E6FD9?style=flat-square)](https://www.hncloud.com "Hong Kong CN2 server sponsored by HNCloud")

CDN acceleration and security protection for this project are sponsored by [Tencent EdgeOne](https://edgeone.ai/?from=github); error monitoring is sponsored by [Sentry](https://sentry.io), code review is provided by [CodeRabbit](https://coderabbit.ai), and the remote gateway test server (Hong Kong, 2 vCPU / 4 GB, CN2) is sponsored by [HNCloud](https://www.hncloud.com).

Licensed under [Apache-2.0](LICENSE).
