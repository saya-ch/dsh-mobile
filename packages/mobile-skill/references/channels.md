# Channels

Every channel persists an on/off switch in `control.json` as `{"version":1,"enabled":<bool>}`. The selected channel is `remote/provider.json`. Runtime fields (`state`, `origin`, `errorCode`, `loginUrl`, `setupUrl`) exist only in the panel's management payload.

Common state values: `off`, `unavailable` (switch on, prerequisites missing), `starting`, `connecting`, `ready`, `error`. Tailscale adds `needs-login`. `origin` has no `connecting`.

---

## Local network

### Configuration: `<state>/setup.json` (version 2)

| Field | Type | Notes |
|---|---|---|
| `version` | `2` | |
| `networkInterface` | string | OS interface name — the address is **not** stored, so DHCP changes follow automatically |
| `listenPort` | integer 1024–65535 | Default 3443 |
| `upstreamOrigin` | string | Compatibility snapshot only; the runtime follows the live DSH WebServer port |
| `extraAllowedCidrs` | string[] | Additional trusted networks |
| `extraAccessAddresses` | optional string[] | Up to 16 private IPv4, CGNAT or IPv6 ULA literals. These routed aliases add HTTPS authorities without changing the listening address or trusted networks. |
| `loopbackTunnel` | boolean | Adds `127.0.0.1`/`::1` to the certificate SAN and accepted authorities |
| `loopbackTunnelPort` | integer 1–65535 | Defaults to `listenPort` |
| `tls` | object | Paths to the managed CA and leaf under `<state>/tls/` |

### What setup produces

A private EC P-256 CA (5 years) and a leaf (397 days) whose SANs include the LAN address, configured routed aliases and loopback when enabled. Two Windows firewall rules named exactly `DSH Mobile HTTPS` (TCP) and `DSH Mobile Discovery` (UDP), scoped to `LocalSubnet`. Non-Windows adds no rules at all.

### Setup facts

```bash
dsh-mobile setup [--address <ip>] [--port 3443] [--dsh-port 3080] [--no-firewall]
```

Run through the profile: `dsh plugin --profile <profile> exec dsh-mobile setup`.

- `--address` must exactly equal one active private LAN address; only the interface name is persisted.
- The CLI does **not** reject the reserved ports 3080/3443/3444.
- Firewall runs before `setup.json` is written: on failure the certificates remain on disk and the setup is not recorded.
- **The first setup requires one DSH restart.** Until then the panel answers `lan_setup_restart_required`.
- Address changes are followed automatically (10 s baseline polling, backing off up to 4× on consecutive failures, re-signed leaf, gateway rebind), but the phone's saved origin becomes stale, so it must rediscover or re-pair.

### Device store

`<state>/devices.json` — LAN only.

---

## Tailscale Funnel

### What actually runs

A Go `tsnet` sidecar for `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-x64` and `darwin-arm64`. **Not** the system `tailscale` binary — the plugin never invokes it, and it never downloads the sidecar either.

The sidecar does **not** ship inside the plugin tarball. Each target is its own optional npm package (`dsh-mobile-funnel-<platform>-<arch>`) whose `os`/`cpu` fields make the package manager install only the one this machine can run; the plugin resolves it through the module loader. Two consequences: a registry mirror that has not mirrored the new packages leaves a correct install with no sidecar, which reports `component_missing` even though nothing is wrong with the plugin; and there is no `win32-arm64` package, so Windows on ARM reports the same code.

The sidecar listens on port 443 with `FunnelOnly`, meaning it accepts only the public Funnel path — tailnet-internal access is intentionally rejected. This is why the diagnostic reason `remote-tailnet-shadowed` exists.

### Configuration

Only a switch: `<state>/remote/control.json`. Everything else — the node identity, the login and the certificate — lives in `<state>/remote/tailscale/` and is owned by tsnet. **Do not hand-edit it**; resetting deletes the whole tree and forces a new login.

### Prerequisites, all owned by the user

1. A Tailscale account and **one browser login**. The plugin never sees the password and strips `TS_AUTHKEY`-style environment variables, so an auth key cannot be used instead.
2. The node must be **authorized for Funnel** on the tailnet, by an Owner, Admin or Network admin. Otherwise `funnel_permission_required`.
3. The tailnet must have **HTTPS certificates enabled**. Otherwise `funnel_https_required`, and if the certificate cannot be issued, `funnel_certificate_failed`.
4. The node needs a `*.ts.net` DNS name, otherwise `tailscale_dns_missing`.

### Error codes

Controller: `component_missing`, `component_invalid`, `funnel_state_invalid`, `funnel_start_timeout` (45 s with no event), `sidecar_launch_failed`, `sidecar_stopped`, `sidecar_exited`, `invalid_sidecar_protocol`, `gateway_start_failed`, `control_channel_failed`, `funnel_cleanup_failed`.

Sidecar, passed through verbatim: `invalid_arguments`, `state_directory_failed`, `tailscale_start_failed`, `tailscale_identity_missing`, `tailscale_dns_missing`, `funnel_permission_required`, `funnel_https_required`, `funnel_start_failed`, `funnel_certificate_failed`, `control_channel_failed`.

Only `funnel_permission_required` and `funnel_https_required` carry a `setupUrl` (`https://tailscale.com/s/no-funnel`, `https://tailscale.com/s/https`), plus a validated `https://login.tailscale.com/...` page. Those three origins are the only ones accepted — do not construct a different URL.

### Lifecycle

`reconnect` keeps the login. `reset` deletes the node state (a logout) **and** `<state>/remote/devices.json`, invalidating every remote pairing.

---

## cpolar

### Configuration

| File | Content |
|---|---|
| `<state>/remote/cpolar/control.json` | on/off switch |
| `<state>/state/cpolar/cpolar.yml` | `authtoken: "<token>"`, `console_ui: false`, `update: false`, `inspect_db_size: -1` — 0600, private ACL |

The token is never returned by any status payload and never appears in process arguments. Do not read it out or reprint it.

### Component

Pinned `3.3.18` from `www.cpolar.com`. Supported: `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`. Windows ships a zip containing an MSI; the plugin extracts the binary from the MSI's CAB stream **without running the installer**. Verified by content length, archive SHA-256, then executable size and SHA-256.

### Prerequisites

Account; Authtoken from `https://dashboard.cpolar.com/auth`, pasted by the user; the plugin then runs `install` → `configure` → `control{running:true}`.

A **stable** address additionally needs a reserved subdomain in the cpolar console **and** `cpolarSubdomain`/`cpolarRegion` in the profile's `cordis.patch.yml` — the panel has no fields for those — followed by a full DSH restart. Even then the plugin only uses the address cpolar actually reports.

### Address behavior

Without a reserved subdomain, cpolar assigns the address; the plugin learns it from the process output (`Tunnel established at https://...`), validates the domain against the official suffixes, and keeps it **in memory only**. Any restart, reconnect or DSH restart can change it, and the old QR/URL stops working.

### Error codes

`cpolar_component_missing`, `cpolar_component_invalid`, `cpolar_config_missing`, `cpolar_config_invalid`, `cpolar_port_unavailable` (note: `state: 'error'`, not `unavailable`), `cpolar_launch_failed`, `cpolar_start_timeout` (45 s), `cpolar_stopped`, `cpolar_exited`, `cpolar_invalid_output`, `cpolar_invalid_origin`, `gateway_start_failed`.

Install/configure: `cpolar_component_unsupported`, `cpolar_download_failed`, `cpolar_download_timeout`, `cpolar_download_cancelled`, `cpolar_download_size_mismatch`, `cpolar_download_http_<status>`, `cpolar_download_redirect_missing`, `cpolar_download_redirect_invalid`, `cpolar_download_redirect_rejected`, `cpolar_download_hash_mismatch`, `cpolar_extract_failed`, `cpolar_executable_missing`, `cpolar_executable_hash_mismatch`, `cpolar_storage_failed`, `cpolar_authtoken_invalid` (HTTP 400).

---

## cloudflared

### Two modes

| Mode | Requires | Fields |
|---|---|---|
| `quick` (default) | Only the component | none — a stray `tunnel.json` in quick mode is deleted |
| `named` | Cloudflare account, connector token, a hostname in that account, a stable local port | `version:1`, `mode:"named"`, `token`, `hostname`, `port` |

`<state>/remote/cloudflared/tunnel.json`, 8192-byte cap, 0600.

Field rules: `token` 32–4096 chars of `[A-Za-z0-9_=+/-]`; `hostname` a real DNS name, not an IP, not a wildcard, and not under `trycloudflare.com`/`cfargotunnel.com`; `port` 1024–65535 and **not 3443** (the LAN gateway). Unknown fields are rejected.

### How it runs

The gateway listens in **plain HTTP** on `127.0.0.1:<port>`; Cloudflare terminates TLS. Quick mode passes `--url http://127.0.0.1:<port>`; named mode runs `tunnel --no-autoupdate run` with the token only in `TUNNEL_TOKEN`. Readiness for named mode requires the connector registration line in the log; for quick mode it requires parsing the public URL out of stdout/stderr.

The quick tunnel URL is random per start and changes on every reconnect. It is a test address: no availability guarantee, no SSE support.

### Component

Pinned `2026.10.7`, five platforms (`win32-x64`, `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`).

### Error codes

`cloudflared_component_missing`, `cloudflared_component_invalid`, `cloudflared_port_unavailable`, `cloudflared_tunnel_port_unavailable`, `cloudflared_port_reservation_failed`, `cloudflared_launch_failed`, `cloudflared_stopped`, `cloudflared_exited`, `cloudflared_start_timeout` (60 s quick, up to 300 s named), `cloudflared_invalid_output`, `cloudflared_invalid_origin`, `gateway_start_failed`.

Component install/archive: `cloudflared_component_unsupported`, `cloudflared_download_cancelled`, `cloudflared_download_timeout`, `cloudflared_download_size_mismatch`, `cloudflared_download_hash_mismatch`, `cloudflared_executable_hash_mismatch`, `cloudflared_archive_path_invalid`, `cloudflared_archive_entries_invalid`, `cloudflared_archive_executable_ambiguous`, `cloudflared_archive_executable_missing`, `cloudflared_archive_executable_invalid`.

Configuration codes: `providers.cloudflared.configuration.errorCode` only emits `cloudflared_tunnel_config_invalid` (from `CloudflaredTunnelStore.initialize()`). The specific validation codes are returned on `POST /remote/cloudflared/tunnel` as HTTP `409` (not `400`): `cloudflared_tunnel_target_invalid`, `cloudflared_tunnel_token_invalid`, `cloudflared_tunnel_hostname_invalid`, `cloudflared_tunnel_port_invalid`, `cloudflared_tunnel_port_reserved`, `cloudflared_tunnel_settings_invalid`, `cloudflared_tunnel_config_missing`.

An empty or omitted `token`, `hostname`, or `port` in `mergeSavedCloudflaredTunnelSettings` all preserve the stored value (when staying in `named` mode); FRP does not behave that way.

---

## frp

Two orthogonal dimensions:

| Dimension | Values |
|---|---|
| `mode` | `deploy` (plugin installs frps on a VPS over SSH) or `attach` (user's own frps; the plugin touches nothing on it) |
| `entryTls` | `public-ip-cert` (Caddy on the VPS terminates TLS) or `self-signed` (this computer terminates TLS with its own CA) |

Hard rules: `self-signed` requires `attach`; `attach` + `public-ip-cert` requires an explicit `vhostHttpPort`; `self-signed` requires a public IPv4 entry.

### Configuration: `<state>/remote/frp/config/settings.json`

| Field | Required | Notes |
|---|---|---|
| `serverAddress` | yes | IP or DNS name, no scheme or port |
| `serverPort` | yes | 1–65535 |
| `token` | yes | 16–512 chars |
| `publicOrigin` | yes | `https://` + domain or globally routable IPv4, no port/path/query |
| `mode` | no | `deploy` (default) or `attach` |
| `entryTls` | no | `public-ip-cert` (default) or `self-signed` |
| `vhostHttpPort` | attach+public | Default 7080; must be the real value |
| `publicPort` | no | Default 33080; not 3080/3443/3444 |
| `user` | no | Optional frps user |
| `tcpMux` | no | Optional boolean (`transport.tcpMux` in `frpc.toml`). In the panel, `default` drops the saved switch, `on` sets `true`, `off` sets `false`. Must match the server when attaching to an frps with `transport.tcpMux = false` |

The proxy name is derived from the installation id (`dsh-mobile-<12 hex>`), not configurable.

An empty token reuses the stored one **only if** the address and port are unchanged.

### Generated files

`config/frpc.toml` is rewritten per start and deleted on stop. Deploy mode installs frps `0.70.1` as a systemd service with config at `/etc/dsh-mobile/frps.toml`. Self-signed mode keeps its CA and leaf in `<state>/remote/ingress/` with a fingerprint in `<state>/remote/ingress-identity.json`.

Only `http` and `tcp` proxy types are generated. **There is no protocol selector.** stcp is a different feature (see loopback tunnel below) and the plugin manages no frp process for it.

### Components

frpc pinned `0.70.1` for six platforms: `win32-x64`, `win32-arm64`, `linux-x64`, `linux-arm64`, `darwin-x64`, and `darwin-arm64`. Verified by download size and SHA-256, then `frpc --version`.

### Error codes

Controller state: `frp_component_missing`, `frp_component_invalid`, `frp_component_launch_failed`, `frp_component_verify_failed`, `frp_config_missing`, `frp_entry_tls_invalid`, `frp_vhost_publicly_reachable` (a safety gate — the plugin refuses to start when the plaintext vhost port answers from the internet), `frp_vhost_probe_failed`, `gateway_start_failed`, `frp_attach_cert_unknown`, `frp_ingress_ca_invalid`, `frp_ingress_check_interval_invalid`, `frp_config_verify_failed`, `frp_launch_failed`, `frp_login_failed`, `frp_proxy_name_in_use`, `frp_remote_port_in_use`, `frp_proxy_start_failed`, `frp_discovery_mismatch`, `frp_discovery_invalid`, `frp_discovery_aborted`, `frp_discovery_timeout`, `frp_discovery_request_failed`, `frp_start_timeout` (45 s), `frp_stopped`, `frp_exited`, `frp_ingress_renewal_failed`.

`frp_config_missing` **is** published in controller `state: 'unavailable'` when no settings are saved (alongside `frp_component_missing`, in `start()` in `src/frp.ts`), and caught `frp_*` errors thrown during gateway creation (including `frp_entry_tls_invalid`) **are** published in controller `state: 'error'` (in `start()` in `src/frp.ts`). Diagnostics additionally refines `frp_config_verify_failed` to `frp_component_launch_failed` or `frp_component_verify_failed` via a fresh component inspection.

Configuration codes live in `providers.frp.configuration.errorCode`: `frp_config_invalid`, plus save-time `frp_settings_invalid`, `frp_server_address_invalid`, `frp_server_port_invalid`, `frp_token_invalid`, `frp_public_origin_invalid`, `frp_attach_mode_requires_vhost_port`, `frp_self_signed_requires_public_ipv4`, `frp_user_invalid`, `frp_tcp_mux_invalid`.

### Loopback tunnel (not an FRP channel)

A LAN setting: `<state>/setup.json` gains `loopbackTunnel` and `loopbackTunnelPort`. The plugin only adds `127.0.0.1`/`::1` to the certificate SAN and accepts those authorities. **The tunnel itself — for example an frp stcp visitor — is entirely the user's.** Changing it requires a DSH restart or a LAN rebind.

---

## origin

It is **not** a tunnel. The plugin runs a private, fully authenticated HTTP backend; the user's own reverse proxy terminates public HTTPS and forwards to it with the original `Host` and `Origin` preserved.

`external` mode readiness means **the local listener is up** — it says nothing about public reachability.

### Configuration: `<state>/remote/origin/config/settings.json`

| Field | Notes |
|---|---|
| `publicOrigin` | `https://` host; port optional (443); no IPv6 literal; no path/query/credentials; excludes `localhost`, `.local`, `.lan`, `.home`, `.internal`, `.home.arpa` |
| `listenHost` | Loopback, RFC1918, or IPv6 ULA only — `0.0.0.0` and public IPs are rejected |
| `listenPort` | 1024–65535; not 3443 or 3080; default 3444 |
| `allowedCidrs` | Up to 16; must fall inside loopback/RFC1918/ULA; a non-loopback listen host needs at least one non-loopback CIDR |

`upstream.json` selects `{"version":1,"mode":"external"|"managed"}`. Corrupt JSON in `upstream.json` is quarantined to `upstream.json.corrupt-<12hex>`, emits the warning code `DSH_MOBILE_ORIGIN_MODE_CORRUPT`, and falls back to `{"version":1,"mode":"external"}` (`JsonOriginModeStore.load()` in `src/managed-origin.ts`); a corrupt `settings.json` only degrades to `origin_config_invalid`.

### Managed Caddy mode

An `origin` upstream mode, not another channel. Requires a domain, **Tencent Cloud DNSPod credentials** (only `tencentcloud` is supported), a free local HTTPS port (1024–65535, not 3080/3443/3444; default 8443), and real public HTTPS ingress. DNS-01 proves domain control only — it does **not** solve CGNAT or a network without inbound access. Readiness is only reported after a public HTTPS probe returns this instance's `instanceId`.

Pinned Caddy `2.11.7` with DNS plugin `v0.4.3`. The Caddy component exists for `win32-x64` and `linux-x64` only.

`mapAdminError` in `src/plugin.ts` maps all `caddy_*` errors to HTTP `409` with the real `caddy_*` error code (not `500 internal_error`).

### Error codes

Controller: `origin_config_missing`, `origin_config_invalid`, `origin_listen_port_in_use`, `origin_listen_address_unavailable`, `origin_gateway_start_failed`.

Caddy runtime: `caddy_config_missing`, `caddy_component_unavailable`, `caddy_credentials_missing`, `caddy_config_validation_failed`, `caddy_launch_failed`, `caddy_exited`, `caddy_start_timeout` (120 s), `caddy_start_cancelled`, `caddy_public_identity_invalid`, `caddy_backend_port_in_use`, `caddy_start_failed`, `caddy_cleanup_failed`.

Caddy config/component: `caddy_artifact_invalid`, `caddy_component_invalid`, `caddy_download_timeout`, `caddy_download_failed`, `caddy_download_size_mismatch`, `caddy_download_hash_mismatch`, `caddy_executable_hash_mismatch`, `caddy_path_invalid`, `caddy_component_rollback_failed`, `caddy_component_cleanup_failed`, `caddy_component_closed`, `caddy_executable_version_mismatch`, `caddy_executable_modules_mismatch`, `caddy_config_invalid`, `caddy_dns_provider_invalid`, `caddy_settings_invalid`, `caddy_listen_port_invalid`, `caddy_listen_port_reserved`, `caddy_domain_required`, `caddy_credentials_invalid`, `caddy_backend_port_invalid`.

Save-time: `origin_settings_invalid`, `origin_public_origin_invalid`, `origin_listen_host_invalid`, `origin_listen_port_invalid`, `origin_listen_port_reserved`, `origin_allowed_cidrs_invalid`, `origin_mode_invalid`.

---

## iroh

The client must be the full Android app (`-iroh.apk`, `arm64-v8a` or `x86_64`) or the Windows client (`win-x64`). Browsers, iOS/iPadOS, HarmonyOS, 32-bit Android and the compatibility APK cannot use iroh.

### Component

`IROH_VERSION = 0.1.0-alpha.5`, four targets:

| Target | Bytes | SHA-256 |
|---|---|---|
| `win32-x64` | 16,056,320 | `fb1378f3c05d6b8b0119fcf2e1efc2c493cf12d82ae8ac152dc04ee139f0454d` |
| `linux-x64` | 25,794,888 | `061f5174763b02343271ae2f907e99877fca00aa83aa4f5809966eaba8096e86` |
| `darwin-x64` | 19,295,224 | `8ed454cd0ec46b6dc77ffc460f473f71fa1a73684cedef32f4a34fe58325918a` |
| `darwin-arm64` | 18,854,976 | `0b48dd2102ac6209a7c92b1bdb91355351a41bfd86f1d613a904ede3a5440634` |

Downloaded from `https://unpkg.com/dsh-mobile-iroh@<version>/native/<file>`. Any other platform reports `irohPlatformUnsupported` (component state) / `iroh_platform_unsupported` (thrown code).

**Installing is the only thing that downloads.** Starting a channel uses `ensureAvailable()` and never downloads; a component can also be reused from the companion `dsh-mobile-iroh` package when its native manifest validates and its bytes match the pinned artifact. Otherwise `install()` downloads and verifies the pinned `0.1.0-alpha.5` binary, promotes it, and removes superseded sibling version directories and `.previous-*` backups on a best-effort basis. Older installed copies (`< 0.1.0-alpha.5`) surface **Update official component** in the panel.

A damaged component reports `irohSidecarInvalid` / `iroh_sidecar_invalid` instead of downloading a replacement. `purge()` deletes `<state>/components/iroh/` and `<state>/staging/iroh/` while keeping the identity, pairings and external companion packages.

Component status reports `targetVersion`, `updateAvailable` and optional `previousVersion`: `updateAvailable` is `true` when an older verified companion copy is active (`installed: true`) or an older state version directory is present (`installed: false`, `previousVersion` set to the newest valid older non-symlink directory). Triggering `POST /remote/iroh/component/install` with `{confirm:true}` updates to the pinned version and automatically reconnects an already-enabled iroh channel; a reconnect error is logged separately so a promoted update is not misreported as an install failure.

### State

`<state>/remote/iroh/sidecar/` holds the transport layer's own files: `host.lock`, `identity.key` (the endpoint secret), `paired.json` (transport peers), `tls.lock`, `tls-state.json` and `tls/`. The path contains **no version**, so a component upgrade keeps the identity and transport pairings.

The certificate the **phone** pins is different: `<state>/iroh-tls/ca.pem` — a sibling of `remote/`, not a child of it — recorded with `caFingerprint` in `<state>/remote/iroh-identity.json`. Do not confuse the two.

### Relay choice

The relay choice is optional and `default` is preselected. Three modes, stored in `<state>/remote/iroh/relay.json` (`{"version":1,"mode":"<default|official|custom>","urls":[...],"policy":"<mixed|custom-only|relay-only>"}`; `policy` is optional and valid only in `custom` mode) and changed only through `POST /api/mobile-access/remote/iroh/relay`:

| Mode | Relays used | Notes |
|---|---|---|
| `default` | the stock iroh n0 relays | No relay arguments are sent; behaviour matches previous releases |
| `official` | `https://relay.saya.work/` | Operator-run relay; the URL is fixed |
| `custom` | your own origins | One to eight `https://` origins |

- Every URL is an `https://` origin with a domain name and no path, credentials, query or fragment. A host that is an IP literal (`192.0.2.7`, `[2001:db8::1]`), an address shorthand (`2130706433`, `0177.0.0.1`) or a numeric last label (`relay.example.123`) is refused.
- At most 8 URLs may be submitted. Duplicates are removed, and the remaining origins must total at most 512 UTF-8 bytes. The sidecar, the Android App and the Windows client apply the same limits.
- For custom relays, `mixed` is the default when `policy` is absent. Custom relays race n0 by measured latency. Earlier `0.1.0-alpha.3` sidecars use the same race for the official relay; the published `0.1.0-alpha.5` pin enables `--relay-fallback-n0` in `official` mode. n0 discovery stays enabled, so peers are still found by node ID. On a policy-capable panel, newly switching to `custom` preselects `custom-only`; users can explicitly choose `mixed`. This does not migrate saved old configurations.
- Strict policies are included in the published `0.1.0-alpha.5` pin (previous published pin: `0.1.0-alpha.3`). Both Host/Windows sidecar and Android native transport must support the same policy. `--relay-policy custom-only` permits hole-punched direct traffic but limits relaying to the configured custom domains; `--relay-policy relay-only` also disables direct IP transports, QAD and port mapping. Both disable public DNS/Pkarr discovery, n0 relays and fallback; system DNS still resolves custom domains. `relay-only` blocks P2P/direct IP transports, external QAD and port mapping, not all system UDP traffic (DNS may still use UDP). Non-empty custom origins are required, and plugin/pairing validation rejects `relay.saya.work`, `iroh.link`, `iroh.network`, `n0.computer` and their subdomains. Older installed sidecars (`< 0.1.0-alpha.5`) surface **Update official component** and are rejected with `iroh_relay_sidecar_required` for strict policies, never silently downgraded.
- Safely replace nodes under the same strict policy by adding new nodes while retaining every old node first, allowing clients to authenticate and sync through an old node, then explicitly removing old nodes. Offline clients may not have synced and can lose reachability when an old node is removed; arbitrary switches are not guaranteed to remain reachable. Either a saved or target strict configuration changing policy (including first entering strict policy) or removing any old node requires explicit user confirmation of disconnection and App re-pairing, and management POST `confirmRePair: true`; otherwise `iroh_relay_repair_required` rejects the change. Cancelling sends no request. Same-policy additions can sync; unchanged configuration does not reconnect. Network recovery has bounded, limited retries, never an infinite loop or strict-to-n0 downgrade. Device identities and names are retained.
- Entering, leaving or changing strict policy requires a fresh descriptor and re-pairing affected clients. Strict policy ALPNs cannot negotiate down to legacy peers. Preserve identities and unrelated pairings; do not reset state to bypass mismatch.
- DSH Mobile and custom relays need a sidecar that understands `--relay-url` — `0.1.0-alpha.3` or newer (`minSidecarVersion: 0.1.0-alpha.3`). The plugin now pins `0.1.0-alpha.5`; older installed copies (`< 0.1.0-alpha.5`) surface **Update official component**, sidecars older than `0.1.0-alpha.3` refuse non-default relays with `iroh_relay_sidecar_required`, and copies older than `0.1.0-alpha.5` refuse strict policies with `iroh_relay_sidecar_required`. `default` is unaffected.
- When every configured relay stayed unreachable and a relay answers again, the sidecar sends one `relay-recovered` event and the panel clears the `iroh_relay_unreachable` hint; reconnecting or restarting the channel clears it as well, and a later outage can be reported again. The event is opt-in with `--relay-recovery`, which the plugin passes only when a relay is configured and the sidecar is `0.1.0-alpha.3` or newer, so an older plugin never receives an event type it does not know.
- Authenticated `native-pair`, `native-renew`, and `native-probe` responses from the iroh gateway include an optional canonical `irohRelay` array when the client sends `X-DSH-Mobile-Iroh-Relay: 1` (leaving `X-DSH-Mobile-Capabilities: installation-id` unchanged), allowing paired Android and Windows clients to sync relay URL changes without re-pairing in mixed mode (works on `0.1.0-alpha.3`+). This URL-only sync does not change strict policy; policy changes require re-pairing. Android and Windows send `X-DSH-Mobile-Iroh-Relay: 1` + `X-DSH-Mobile-Iroh-Relay-Policy: 1`, and the gateway accepts either that pair or `X-DSH-Mobile-Iroh-Relay: 2` to include `irohRelayPolicy` in authenticated responses; clients with a saved strict policy accept the list only when the response policy matches it exactly. Mixed clients accept `mixed` or an omitted policy from older gateways.
- Included in the published `0.1.0-alpha.5` pin (folding in the unpublished `0.1.0-alpha.4` intermediate): the plugin sends `{"version":1,"type":"network-change"}` in-place on wake/network recovery instead of restarting (on `0.1.0-alpha.3` it performs a clean restart), and passes `--relay-fallback-n0` only for `mode: 'official'` (never `custom` or `default`) so connections stuck on the HK relay for 10 s migrate over `dsh-mobile-iroh/1` (`Wire::RelayMigrate`) to a pure-n0 endpoint while older peers keep `dsh-mobile-iroh/0`. `dsh-mobile-iroh/1-drain` marks authenticated migration connections: new streams switch to the new connection, already-started old streams drain naturally, and ordinary reconnects still replace the old session. A local fallback positive case verified uninterrupted existing downloads and WebSockets during migration. Live public Hong Kong migration, real-device Wi-Fi↔5G, and enterprise VPN packet-capture combinations remain unverified; do not describe migration as universally seamless. If the n0 dial fails, the existing connection remains active.
- A relay forwards only end-to-end encrypted traffic. It can see IP addresses, node IDs and traffic volume, never content.

### Relay diagnostics

The published `0.1.0-alpha.5` sidecar reports configured-origin-only independent probes through `relay-probes` events / `providers.iroh.relayProbes`: each entry has `url`, `https`, `qad`, `selected`. HTTPS checks TLS and a successful `/ping` HTTP status; QAD requires an external-address response. Codes are `ok`, `dns`, `tls`, `timeout`, `error`, `disabled` (`relay-only` QAD is intentionally disabled). The first round is immediate; healthy rounds use about 60 s, unhealthy rounds about 10 s. These probes are distinct from the older 60 s / 5 s degradation-hint monitor.

`selected` identifies the home relay, not a peer's actual traffic path. Probe success does not establish client reachability. In mixed mode, two consecutive custom HTTPS recovery rounds can request candidate remeasurement, without forcing a relay switch or interrupting an active connection. Strict modes have no n0 fallback: all custom relays down may make connections unavailable, not merely degraded.

### Pairing

Two-stage, unlike every other channel: the sidecar issues a 6-digit transport code (10 minutes, 3 attempts) and the gateway opens a 43-character token window (5 minutes). The QR content is a **JSON descriptor**, not a URL, with these ten base fields: `version`, `type` (`dsh-mobile-iroh-pairing`), `endpointId`, `origin`, `localPort` (25443), `irohCode`, `gatewayToken`, `caCertificate`, `instanceId` (the CA fingerprint), `expiresAt` — plus optional `relay`, an array of up to 8 `https://` relay origins, and optional `relayPolicy` (`custom-only` or `relay-only` only). `relayPolicy` requires a non-empty valid custom `relay` list; `mixed`, unknown policies and public relay domains are rejected. The host adds `relay` only when a non-default relay is configured; in `default` mode the descriptor keeps the ten base fields. A descriptor without `relay` stays valid, and one that carries `relay` needs a client that understands the field. Mixed descriptors omit `relayPolicy`; strict descriptors need matching updated clients and must not be stripped of the policy to make older clients accept them. Maximum 2200 bytes.

Treat the descriptor as a secret: it contains the code and the token.

The peer registry (`paired.json`) and the device store are separate authorizations. Revoking a device does not revoke the transport peer.

### Error codes

Component: `iroh_platform_unsupported`, `iroh_companion_missing`, `iroh_sidecar_invalid`, `iroh_artifact_invalid`, `iroh_download_failed`, `iroh_download_timeout`, `iroh_download_cancelled`, `iroh_download_size_mismatch`, `iroh_download_hash_mismatch`, `iroh_download_http_<status>`, `iroh_download_redirect_missing`, `iroh_download_redirect_invalid`, `iroh_download_redirect_rejected`, `iroh_component_cleanup_failed`, `iroh_path_invalid`, `iroh_native_platform_unsupported`, `iroh_native_hash_mismatch`, `iroh_native_file_changed`, `iroh_native_file_invalid`, `iroh_native_manifest_invalid`, `iroh_native_not_executable`.

Runtime: `iroh_not_ready`, `iroh_pairing_failed`, `iroh_identity_timeout`, `iroh_identity_output_too_large`, `iroh_identity_failed`, `iroh_identity_invalid`, `iroh_identity_cleanup_failed`, `iroh_data_directory_insecure`, `iroh_data_directory_invalid`, `iroh_launch_failed`, `iroh_start_timeout` (45 s), `iroh_start_failed`, `iroh_exited`, `iroh_cleanup_failed`, `iroh_tls_renewal_failed` (automatic renewal of the 90-day leaf TLS certificate within 30 days of expiry without rotating the CA), `gateway_start_failed` (hides the specific `iroh_tls_*` cause), `iroh_component_running` (HTTP 409), `iroh_relay_invalid` (a rejected relay configuration), `iroh_relay_repair_required` (changing policy or removing an existing relay URL when either the saved or target policy is strict needs explicit `confirmRePair: true`), `iroh_relay_unreachable` (the configured relay could not be reached; in mixed mode a degradation hint that leaves the channel usable unless the sidecar reports it as fatal; strict policies have no n0 fallback, cleared when the sidecar reports `relay-recovered` or the channel reconnects), `iroh_relay_sidecar_required` (the chosen relay needs a newer sidecar than the installed one).

For transport peers, `iroh_device_id_invalid` means the controller received an ID other than 64 lowercase hex digits. The HTTP forget route rejects such IDs earlier with `400 bad_request`. `iroh_devices_failed` means the controller received no device list when listing or forgetting peers, for example after a sidecar error or a timeout.

After reaching `ready`, an unexpected sidecar crash triggers bounded automatic restarts. The sidecar stores at most 32 transport-layer authorized peers and returns `device-limit` once full.

`ready` means the sidecar connected and the loopback gateway is listening. It does **not** mean the phone can reach it.
