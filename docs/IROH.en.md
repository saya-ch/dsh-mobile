# iroh connection

iroh replaces public domains and tunnel accounts with an encrypted direct connection (relay fallback when direct fails): the phone finds the computer's cryptographic identity first, then traffic returns to the loopback gateway. You need no domain, port mapping, or separate HTTPS tunnel.

> Plugin 0.7.0 and the full App 0.7.0 integrate the computer provider, pinned TLS, pairing UI and Android native transport; the feature is off by default. iroh has been available since 0.7.0; the plugin pins sidecar 0.1.0-alpha.3 (macOS is supported from plugin 0.9.0, and upgrading from an earlier plugin requires installing the component again). Direct connectivity, relay use and speed depend on both networks; availability on every campus, corporate or carrier network is not guaranteed.
> The design lives in the companion's [integration seam](https://github.com/saya-ch/dsh-mobile-iroh/blob/main/docs/INTEGRATION_SEAM.md).

## Prerequisites

- **Host**: Windows x64 (`win32-x64`), Linux x64 (`linux-x64`), macOS x64 (`darwin-x64`), and macOS arm64 (`darwin-arm64`). `linux-arm64` and `win32-arm64` are **not** supported. (Note: the `iroh-host` CI matrix in this repository builds `linux-x64`, `win32-x64`, and `darwin-arm64`; `darwin-x64` is not yet in the CI matrix.)
- **Clients (supported)**:
  - Android 10+ with the full `-iroh.apk` (`arm64-v8a` and `x86_64` only). Both APKs share the same application ID and official signer; install only one.
  - Windows client (Alpha preview, `win-x64`): see the [Windows client guide](../apps/windows/README.en.md). It currently runs the sidecar via `phone-sim`, without `PeerPath` reporting or relay outage probing.
- **Clients (unsupported)**: iOS / iPadOS (both Safari PWA and the [iPhone source preview](https://github.com/saya-ch/dsh-mobile/blob/main/docs/IOS_SHELL.en.md)), HarmonyOS (including `apps/harmony`), all mobile and desktop browsers, 32-bit Android, and the compatibility `.apk` (no native libraries; retains existing HTTPS connections and older automatic-update links).
- Press **Install official component** once to fetch the sidecar: the plugin downloads the pinned `dsh-mobile-iroh 0.1.0-alpha.3` release per platform (about 14.4 MiB on Windows x64, 23.6 MiB on Linux x64, 17.6 MiB on macOS x64, 17.1 MiB on macOS arm64; the panel prompt rounds these to about 15 / 25 / 18 MB), verifies its SHA-256, and stores it in the plugin private directory. An installed companion plugin with a verified copy is reused instead, with no download. The Rust source lives with the main repository under `native/iroh-host` (shared core under `native/iroh-core`); `iroh-host` CI currently covers `win32-x64`, `linux-x64`, and `darwin-arm64`.
- DSH Mobile stays enabled; iroh is off by default. LAN runs independently, but only one remote provider is active: switching to iroh stops the previous remote channel.

Android features **excluded on iroh**: background task reminders, Task Island live progress, home-screen task widgets, automatic same-host LAN↔remote switching, and background device-list reachability checks (an iroh computer has no tunnel to probe until connected).

## Usage

1. Under **Mobile access**, pick `iroh`.
2. Press **Install official component** (labelled with the download size): the first run downloads and verifies the sidecar; later runs reuse the verified copy. A hash mismatch or an unsupported platform stops here with a reason instead of a half-started channel. Merely switching the channel on never triggers a download.
3. Turn remote access on: the plugin resolves the endpoint identity, issues the endpoint gateway certificate (own CA, 90-day leaf certificate auto-renewed within 30 days of expiry without rotating the CA), starts a dedicated gateway, launches the sidecar, and waits for `ready`. `ready` means the sidecar is connected and the gateway serves its loopback socket. If the sidecar crashes unexpectedly after reaching `ready`, the plugin performs bounded automatic restarts instead of leaving the channel permanently down.
4. Press **Generate iroh pairing QR code** and scan it with the full Android App, or copy the pairing info and paste it into the full Android App or Windows client (Alpha preview) iroh pairing screen. The descriptor binds the sidecar's six-digit code, the Gateway's one-time token and pinned CA. Generating another descriptor replaces the previous pairing window; pairing redeems the Gateway token through the normal pair endpoint over iroh. The sidecar stores at most 32 transport-layer authorized peers and returns `device-limit` once full.
5. Switching off or switching providers stops the owned process and Gateway without deleting stored pairings. The independent App has a different package identity; its Keystore credentials are not automatically migrated into this App.

Main actions stay hidden before component installation. Afterwards, the toggle, QR generation and Copy pairing info buttons share one row. Copy stays visible but disabled without valid pairing data. From plugin 0.8.3, when pairing data is valid but no QR image was generated, you can copy it and paste it into the App's iroh pairing screen. Copying does not generate another pairing code.

To reclaim component storage, turn off iroh remote access, expand the component details and choose **Remove the downloaded iroh component**. This removes only the pinned program downloaded by this plugin, keeping identities, pairings and external companion packages. Later use can reinstall it or reuse a verified external copy. Removal while enabled is refused by the management API as well as the panel.

## Relay choice and privacy boundary

Under **Mobile access → iroh → Relay** there are three choices, with **Default (n0)** selected by default (keeping the stock iroh n0 relays and existing behaviour):

- **Default (n0)**: no custom relay arguments are sent; behaviour matches previous releases.
- **Official relay (Hong Kong)**: fixed to `https://relay.saya.work/` (an optional switch, off by default). It is a single-region, maintainer-operated service offered **best-effort with no uptime SLA**, not a replacement for direct connections; Default remains n0. Use Default (n0) or your own custom relay if you need stronger availability or regional guarantees.
- **Custom URL**: one or more `https://` host names only (domain names only, no IP literals; no path, credentials, query or fragment; at most 8, deduplicated; at most 512 UTF-8 bytes in total after deduplication).

**This feature needs sidecar 0.1.0-alpha.3 or newer.** Official and custom relays are handed to the sidecar as `--relay-url`, and the plugin now pins `dsh-mobile-iroh 0.1.0-alpha.3`. If an older component below 0.1.0-alpha.3 is still installed (such as an un-updated companion copy), the panel disables both relay options and says that the component must be updated, and the management API rejects the choice with `iroh_relay_sidecar_required`. With a relay configured, the plugin also passes `--relay-recovery` to a sidecar that is 0.1.0-alpha.3 or newer so that it reports the relay recovery event; an older plugin does not pass it, so an older plugin never receives the new event from a new sidecar. Default (n0) is unaffected.

When a non-empty relay list is configured, the selected relays **join the candidate pool** and compete with the n0 relays by latency (RTT); there is no "preferred" or "fallback" order. iroh still starts from `presets::N0`, so `dns.iroh.link` / pkarr discovery stays available and peers remain findable by node ID, and the merged candidate relay pool (the selected relays together with the n0 relays) is then used as the candidate set. The official relay needs **UDP 7842 (QAD)** open: if it only serves 443 HTTPS, the n0 relays' QAD probe succeeds first and the selected relay will almost never win the race. Android and Windows clients also add the descriptor's relay addresses to the dialled address list, so a known relay is reachable even when discovery is blocked.

With a relay list configured, the host probes those relays in the background and only contacts the domains you configured: the relay iroh currently uses as its home relay is judged by iroh's own connection state, every other relay by one TCP connection (443, or the port named in its URL). Probing is **adaptive** (60 s interval in steady state, tightening to 5 s during an active outage) and Fake-IP aware to avoid false positives. Only when **every** configured relay has stayed unreachable for about 10 seconds does the panel receive an `iroh_relay_unreachable` hint (one hint per outage). When a relay answers again the sidecar sends one `relay-recovered` event and the panel clears the hint; reconnecting or restarting the channel clears it as well, and a later outage can be reported again. The recovery event is opt-in: the plugin passes `--relay-recovery` only when a relay is configured and the sidecar is 0.1.0-alpha.3 or newer, so an older plugin never receives an event type it does not know and keeps the hint until it reconnects. Because those relays share the candidate pool with the n0 relays, this hint is a **degradation hint, not a channel failure**: the channel usually still works and the sidecar keeps running. The default (n0) path configures no relay and therefore never produces the hint.

The panel shows whether the current path is direct or via a relay, including the relay hostname. Pairing QR codes/descriptors gain an optional `relay` field (the host's current relay URL list): new clients store that list and merge it into their own candidate pool (deduplicated, still sharing the pool with n0). With Default (n0) the descriptor keeps the original 10 fields, so old clients keep working; choosing Official or Custom adds `relay` and requires App 0.8.15 or newer (earlier builds refuse a descriptor that carries `relay`, so pair with Default (n0) there); old descriptors without `relay` always remain valid.

Privacy boundary: **a relay (including the optional Hong Kong official relay `https://relay.saya.work/`, n0 relays and custom relays) forwards only end-to-end encrypted traffic. It can see IP addresses, node IDs and traffic volume, never content.** TLS still terminates end to end between the client and the computer gateway. The n0 discovery services likewise see your node ID and IP address.

## Security boundaries

- Relay URL validation, descriptor round-trips and legacy compatibility are covered by `tests/iroh-relay-config.test.ts`, `tests/iroh-pairing.test.ts`, and Rust/Android/Windows unit tests.
- The sidecar proxies only to a `127.0.0.1`/`::1` loopback gateway with end-to-end TLS; commands and events are versioned and bounded (16 KiB command and event lines, 64 KiB peer lines), and rejected closed on unknown fields.
- A rotated CA fingerprint, replaced binary, or moved file fails verification instead of silently running a stale one: a missing or damaged component parks the channel at `unavailable`; a mismatched CA certificate/fingerprint, or a gateway start failure, reports `error` and the panel shows the remote gateway failed to start (`gateway_start_failed`); a corrupt or unreadable identity file is a different error code (`iroh_identity_invalid` / `iroh_identity_failed`), see the error table below. Replacing the sidecar identity file with another **valid** identity does not fail; it creates a new identity and the old pairings stop matching.
- Transport-layer authorization and device-token authorization are separate records. The panel and management API expose a transport-layer authorized peer list and removal flow (`GET /api/mobile-access/remote/iroh/devices` and `POST /api/mobile-access/remote/iroh/devices/forget`) to forget individual peers. Up to 32 peers can be authorized; pairing beyond that limit returns `device-limit`. `POST /api/mobile-access/remote/reset` clears both `remote/devices.json` and sidecar `paired.json` while preserving `identity.key` so the endpoint identity is not rotated unnecessarily.

## Troubleshooting

Store the iroh identity and certificates in a directory tree writable only by the current user or trusted system accounts. DSH's default state under the Windows user profile usually qualifies; custom locations also need private ancestors, and even the default location is rejected when an ancestor grants write or replacement rights to another account (some AppData, shared or redirected profiles). If access is refused, check the directory permissions first: do not loosen ACLs, delete real identities or move state into untrusted storage to get past the check. Back up and preserve existing identity files.

> Maintainer note: the first-use verification a component release must pass is covered by `tests/iroh-pinned-first-use.test.ts`.

| Symptom | Meaning |
| --- | --- |
| `iroh_companion_missing` | Nothing installed yet: press Install first, or point `DSH_MOBILE_IROH_COMPANION` at a companion absolute path to reuse |
| `iroh_sidecar_invalid` | An installed file was modified; reinstalling overwrites it in place, or reinstall the companion for a damaged companion copy |
| `iroh_platform_unsupported` | No sidecar is published for this OS/architecture |
| `iroh_data_directory_insecure` | A Windows parent directory of the state path grants write or replacement rights to another account. Move `DSH_HOME` to private storage or correct those ACLs; the plugin log retains the sidecar's bounded stderr explanation. Do not switch locations by hand-editing `stateFile` or the state directory: that field selects the whole DSH Mobile state directory, so changing it recreates pairings, device tokens, TLS and the iroh identity under the new path and nothing is migrated from the old one — the phone has to pair again; use the normal configuration entry and back up first. When editing `config` in a profile patch, supply every field, because DSH replaces the whole entry config instead of merging keys (see the config-override rule in [trusted networks](TRUSTED_NETWORKS.en.md)) |
| `iroh_identity_invalid` / `iroh_identity_failed` | Check private permissions on the state directory and its ancestors and check for damaged identity files, preserving originals. `id` reads an existing identity; first use invokes `tls-prepare`, not copying or deleting an identity |
| `iroh_start_timeout` | Inspect iroh errors in the DSH log and network connectivity, and verify that the pinned component runs; repeated pairing is not a substitute for process diagnosis |
| `iroh_relay_invalid` | The relay URL is invalid (https host names only, no IP literals, at most 8). This is a **startup** configuration error: the sidecar refuses to start with that list; fix the URL and reconnect |
| `iroh_relay_unreachable` | A runtime **degradation hint, not a channel failure**: the host probed the configured relays and found every one of them unreachable for a sustained window (about 10 seconds; one hint per outage). When a relay answers again the sidecar sends one `relay-recovered` event and the panel clears the hint; reconnecting or restarting the channel clears it as well, and a later outage can be reported again. The configured relays share the candidate pool with the n0 relays, so the channel usually still works and the sidecar keeps running. The hint names the relay domain and the reason (DNS failure / connection refused / timeout / authentication denied) and carries no credential or full URL; fix the relay or switch back to Default (n0) and reconnect |
| `iroh_relay_sidecar_required` | Official or custom relay was selected but the installed sidecar does not support `--relay-url`; update the iroh component (0.1.0-alpha.3 or newer) or switch back to Default (n0) |
| Channel `ready` but no phone connects | Check that the App is the full build, the device supports a packaged ABI and the descriptor is fresh. Computer readiness does not establish phone connectivity; a relay-service connection alone does not establish that data uses the relay |

## Ready channel but failed mobile customization

Desktop `ready` means the local component and endpoint are prepared, not that the phone loaded every manifest, stylesheet, script and event stream. If conversations work but customization fails, distinguish manifest and resource failures using the page notice and contemporaneous redacted HTTP diagnostics. `parser/400/other` does not identify a malformed request; a `transport` reset does not establish a server rejection. See [slow-link diagnostics](SLOW_CONNECTIONS.en.md).

If scanning fails while copied content pairs successfully, report the scanner entry, App version and elapsed time since generation separately. Do not upload the descriptor, QR code or pairing key. Channel readiness does not establish a fix; do not disable certificate verification, clear existing pairings or change global proxy settings as a diagnostic shortcut.

## VPN, proxies and network environments

iroh prefers direct connections with relay fallback. Direct connections use QUIC/UDP; discovery and relays also need their network services to be reachable. The following environment factors **can** interfere; they are troubleshooting directions, not confirmed failure mechanisms for every VPN or network:

- **Global VPN/TUN** (system-level virtual adapters) may take over UDP and DNS so that neither direct nor relay handshakes complete. One user on Win11 + WSL2 mirrored networking over mobile data reported ~6 s to connect after disabling the global VPN, and recovery after excluding DSH Mobile from the VPN. This is community evidence, not a statement about every VPN/network combination or both ABIs.
- **DNS policy** (fake-IP, filtering): discovery depends on DNS resolution; fake-IP modes may resolve discovery domains to a proxy virtual IP.
- **Loopback entry**: the app reaches the local gateway via `*.iroh.localhost`; this loopback address should not be handed to a remote proxy/DNS.

Things to try (voluntary, subject to your own security policy):

1. Add DSH Mobile (package `io.github.sayach.dshmobile`) to a per-app bypass/exclusion list in your VPN/proxy client; debug builds and the standalone app use different package names. This is the community Android App, not the official DSH Desktop application; configure the one you actually installed.
2. If your client supports per-domain rules, set discovery/relay domains to direct. Clash Meta example (illustrative; use your client's syntax): iroh 1.0 uses `*.relay.n0.iroh.link` and `dns.iroh.link`, both under the `iroh.link` suffix, so `DOMAIN-SUFFIX,iroh.link,DIRECT` covers them. If you enable the optional Hong Kong official relay or a custom relay, add `DOMAIN,relay.saya.work,DIRECT` or your custom relay domain as well. With fake-ip, add `+.iroh.link` and `+.relay.saya.work` (or your custom relay domain) to `fake-ip-filter`. Domain rules only cover client-side resolution — they **cannot** cover all direct peer IPs, relay services and loopback paths, and must not be summarized as "no UDP means it can never work".
3. `*.iroh.localhost` is the app's local entry point and must not be sent to a remote proxy/DNS.
4. Always-on/lockdown VPN policies may not allow per-app bypass; this plugin will not bypass system security policy, disable certificate verification, or force network switches.

A native "detect VPN and warn" is only an optional follow-up; the current version has no such feature, and whether to run a VPN remains the user's decision.

Chinese version: [IROH.md](IROH.md).
