# DSH Mobile Windows client

[中文](README.md) · [Project home](../../README.en.md) · [Architecture and security model](ARCHITECTURE.en.md)

A Windows client for DSH Mobile. It connects through the authenticated HTTPS page the DSH Mobile plugin already serves on the computer, and the program itself is a WebView2 shell with pairing and certificate validation — it does not bundle a second frontend and does not modify the page DOM.

- Same display name as the Android app: **DeepSeek Harness**
- Shares the phone's launcher artwork (4 mascot poses and 6 whale colourways, switchable in settings)
- Component responsibilities, the three transports and the trust model: [ARCHITECTURE.en.md](ARCHITECTURE.en.md)

## Download

**[Download the installer](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.12/dsh-mobile-windows-v0.1.12-win-x64-setup.exe)** · [SHA-256 checksum](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.12/dsh-mobile-windows-v0.1.12-win-x64-setup.exe.sha256) · [all releases](https://github.com/saya-ch/dsh-mobile/releases)

Run it, **choose the install location** in the wizard (the default is `%LocalAppData%\Programs\DshMobile`; no administrator rights needed), then launch from the Start Menu. You can also tick the desktop shortcut.

- Uninstall from Settings > Apps.
- **Uninstalling keeps `data\`** in the program folder by default: paired computers, settings and logs are not lost; only an explicit choice in the uninstall wizard removes it.
- The installer is **self-contained**; no separate .NET install is needed.

The device token in `data\devices.json` is sealed with the current Windows account, so moving to another machine or user means pairing again.

<details>
<summary>Need the portable build (no registry writes, folder you can carry)?</summary>

[Download the portable zip](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.12/dsh-mobile-windows-v0.1.12-win-x64.zip) · [checksum](https://github.com/saya-ch/dsh-mobile/releases/download/windows-v0.1.12/dsh-mobile-windows-v0.1.12-win-x64.zip.sha256)

Unzip into any writable folder and run `DshMobile.Win.exe`. Nothing is installed and nothing is written to the registry; the whole folder can be carried on a stick, with `data\` sitting beside the program.

Same contents as the installer, just without the Start Menu shortcut and the uninstall entry.

</details>

To verify a download, compare `Get-FileHash <file> -Algorithm SHA256` with the checksum file.

> **Independent release**: currently `0.1.12`, published on its own `windows-v*` track separately from the plugin and not part of the npm package. Attach `data\client.log` when reporting an issue.

## Requirements

| Item | Requirement |
| --- | --- |
| OS | Windows 10 1809+ / Windows 11 |
| Architecture | **x64** only (no ARM64; cannot run or be built on Linux/macOS) |
| Runtime | No .NET install needed (self-contained publish) |
| WebView2 | Evergreen Runtime. Included in Windows 11; install it once on Windows 10 — see https://developer.microsoft.com/microsoft-edge/webview2 |
| First iroh connection | Downloads and verifies the official component (about 15.3 MiB / 16,056,320 bytes; reuses the plugin's installed copy when available) |

## Features

### Connecting

- **Three transports**: `LAN`, `remote` (both paste a `https://…/mobile-access/pair#…` pairing link), and `iroh` (paste iroh pairing content; the official component builds the encrypted tunnel). Optional `relay` URLs and `relayPolicy` (`custom-only` / `relay-only`) from a pairing descriptor are saved on the device record and forwarded to the `phone-sim` sidecar via `--relay-url` / `--relay-policy`. Custom/official relay flags require sidecar **0.1.0-alpha.3 or newer**, and strict relay policies with `network-change` require the pinned **0.1.0-alpha.5 or newer** component; older pinned copies fail clearly asking you to update the component (Default n0 is unaffected). The Windows client currently runs the sidecar via `phone-sim` and does not yet expose `PeerPath` reporting or relay outage probing.
- **LAN discovery**: scan the network or type an address to find a computer, then paste that computer's pairing link. A link whose address disagrees with the discovery result asks for confirmation.
- **No re-scanning**: pair once, then just press Connect.
- **Address tracking**: when a remote address changes or a credential expires, paste that computer's current link to update the address and keep its name. A computer with a pinned certificate only accepts links that also require pinning; it is never downgraded.
- **Start behaviour**: show the device list on launch, or reconnect the last computer directly.

### Device list

- **Visible status**: each computer shows whether it is reachable (reachable / checking / unreachable / connected / credential expired / revoked on the computer / address may have changed / checked after connecting); the last one is an iroh computer, which can only be probed once its tunnel is up. Reachability is polled in the background and paused while connecting. The probe asks the computer directly with the stored device credential, so a computer reached through cpolar, cloudflared or FRP is reported correctly instead of as unreachable, and a computer that rejects the credential reads as revoked rather than unreachable.
- **Recency**: shows when the computer was last opened ("19 minutes ago", "2 days ago").
- **Rename and order**: rename, move up, move to front; the order survives a restart.
- **Undoable delete**: a delete can be undone within five seconds (it only removes the local record, not the computer's authorisation).

### Notifications and appearance

- **Task notifications**: completions raise a desktop notification while connected; switchable in settings. Revoking the device on the computer reports it and stops the notifications.
- **App icon**: 4 mascot poses and 6 whale colourways, the same artwork the phone ships. Frames below 32px use the simplified whale mark so the tray icon stays legible.
- **Light and dark**: follows Windows, or pin light/dark in settings.
- **Interface language**: follows the Windows display language by default, or pick Italian, English, Simplified Chinese, Japanese, Korean, Spanish, French or German in settings. The window reopens in the chosen language, in the same place and at the same size.
- **Page zoom, font size, reading mode** stay in the DSH page's own settings, exactly as on the phone.

### Updates

- **Update in place**: The client checks for new `windows-v*` releases quietly at startup. A manual check at the bottom of Settings takes priority. The button changes to “Update to x.y.z” only when the release includes both an installer and its `.sha256` file. Click it to download the installer with progress and cancellation. The client starts the installer and exits after verification, and removes the download if verification fails or is interrupted. The installer targets the current folder and preserves pairings, settings and logs in `data\`. If either asset is missing, open that version’s release page to download it manually.

### Security

- **Certificate pinning**: the computer's certificate is pinned when you pair, and a mismatch stops the connection instead of asking you to trust something. The client also verifies the pin over its own TLS handshake before handing the origin to the browser, rather than relying on the browser's verdict alone.
- **Encrypted credentials**: the device token is sealed with your Windows account; another machine or user means pairing again.
- **Downloads and permissions**: downloads from the gateway's own origin (including same-origin `blob:https://` links, preserving the WebView2 suggested filename) go through a save dialog; off-gateway origins and cross-origin/multi-segment `blob:` URLs are blocked; the page may use the microphone (routed to the computer), the camera and every other permission is refused.
- **No page injection**: the top bar is a native window control; the page DOM is neither injected nor modified.
- **Crash reporting**: the client reports an error's stack to Sentry anonymously. Only the stack and a few diagnostic fields (version, platform, error type) are sent. Request bodies, cookies, headers, the machine name, account identifiers, device information and the local paths inside a stack are removed before sending; the screen is never captured and your actions are never recorded. Turn it off with `"CrashReportingEnabled": false` in this folder's `data/settings.json`, or with the `DSH_MOBILE_SENTRY_DISABLE=1` environment variable; a change takes effect on the next launch. Third-party components and their licences are listed in `THIRD_PARTY_NOTICES.md` (next to `README.md` in the published package, and at the repository root).

## Using it

1. For the portable form, unzip and run `DshMobile.Win.exe`; for the installer, launch it from the Start Menu or the install folder;
2. In the computer's DSH "mobile access" panel, generate a pairing, paste the link into the client and press "Pair and connect";
3. Afterwards just press Connect.

Runtime data defaults to `data\` beside the executable; if that directory is not writable, the client falls back to `%LOCALAPPDATA%\DshMobile\data` and migrates existing data, and the UI footer shows the active directory:

| Path | Contents |
| --- | --- |
| `data\devices.json` | Paired computers (token sealed with the Windows account) |
| `data\settings.json` | Icon, theme, interface language (`Language`), start behaviour, notification switch and crash reporting switch (`CrashReportingEnabled`) |
| `data\client.log` | Log (rotates at 2 MB, keeps one previous file) |
| `data\components\iroh\` | Verified iroh component cache |
| `data\webview2\` | WebView2 user folder (cache and cookies) |

The iroh client identity is kept by the component in `%USERPROFILE%\.dsh-mobile-win\iroh`, so another machine means pairing again. When reusing the DSH Mobile plugin's installed sidecar copy, the client looks under `DSH_HOME\mobile-access\components\iroh\` (falling back to `%USERPROFILE%\.dsh` when `DSH_HOME` is unset).

## Building from source

Prerequisite: .NET 8 SDK (x64). Building and running are Windows x64 only.

```bash
cd apps/windows/DshMobile.Win

dotnet restore
dotnet build -c Release
dotnet test ../DshMobile.Win.Tests/DshMobile.Win.Tests.csproj -c Release

# Portable build (self-contained .NET, a folder you can copy)
dotnet publish -c Release -r win-x64 --self-contained true -o <target>

# Installer (requires Inno Setup 6; the version is read from DshMobile.Win.csproj)
pwsh ../installer/build-installer.ps1 -PublishDir <target>
```

No Rust or Android toolchain is needed: the iroh transport reuses the official published component, which is not in the repository. It is downloaded from a pinned address on first use, its size and SHA-256 are verified, and it is verified again before every launch.

The installer script is `installer/DshMobile.Win.iss`. Install Inno Setup 6 with `winget install --id JRSoftware.InnoSetup`; `build-installer.ps1` locates ISCC.exe automatically, or pass `-IsccPath`.

## Layout

```
apps/windows/
├── ARCHITECTURE.md / .en.md   # Architecture and security model
├── README.md / .en.md         # This document
├── installer/                 # Inno Setup installer script + Simplified Chinese language file
├── DshMobile.Win/             # Client source (WPF + WebView2)
│   ├── *.cs / *.xaml
│   ├── icons/                 # 10 selectable icons (multi-size ICO + brand art)
│   ├── Resources/             # UI strings in eight languages and their C# accessor
│   ├── sidecar/               # Pinned version / URL / SHA-256 + licence texts
│   └── DshMobile.Win.csproj
└── DshMobile.Win.Tests/       # Pure-logic unit tests (xunit)
```

## For maintainers

**Version and release**: the version lives in `<Version>` in `DshMobile.Win.csproj` and is independent of the plugin version and the iroh component pin. To release, push a `windows-v<version>` tag; `.github/workflows/windows-release.yml` checks the tag against the project version, builds, runs the unit tests, packages the portable zip and compiles the installer with Inno Setup, each with its own SHA-256, and uploads them to GitHub Releases (only tags with a hyphenated prerelease suffix are marked prerelease; stable tags publish as non-prerelease with `--latest=false`).

**The iroh component pin exists in three places** and `scripts/check-windows-sidecar-pin.mjs` asserts they agree: `IROH_COMPONENT_RELEASES['win32-x64']` in `src/iroh-component.ts` is authoritative, `SidecarProvisioner.cs` hardcodes the same value, and `sidecar/manifest.json` mirrors it. Changing the pin means changing all three.

**CI**: `.github/workflows/windows-client.yml` builds and runs the pure-logic tests on `windows-latest` and produces no package; only `windows-release.yml` produces one, when a tag is pushed.

This directory is a new surface and does not modify existing plugin or Android code; repository conventions are in the root `AGENTS.md`.
