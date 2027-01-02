# Management API

All local management routes live under `/api/mobile-access`. Three requirements apply:

1. **Base URL** from `$DSH_WEB_URL` (the DSH port changes by launch, so never hard-code one).
2. **Desktop authentication**: `adminRoute` in `src/plugin.ts` registers `/api/mobile-access` with `auth: 'required'`. On DSH 0.3+/0.4+ (`!legacyAdminAdmission`), the WebServer demands an owner principal (`peer.principal.kind === 'owner'`, e.g. from `dsh-host-authentication-token` or an authenticated browser session). An unauthenticated `curl` from an agent shell returns `401 {"error":"admin_authentication_required"}`. Only legacy DSH hosts with loopback admission accept unauthenticated loopback calls.
3. **`Origin` header equal to `$DSH_WEB_URL` on both `POST` and `DELETE`.** Without it or with a wrong origin, the gateway answers `403 {"error":"forbidden"}` before validating the body, so a `403` means the header, not the payload.

`Content-Type: application/json` is required on `POST`. Body caps differ by route: `4096` or `8192` bytes for configuration, `/remote/iroh/devices/forget`, `/remote/iroh/pairing/begin`, and most mutations; `16384` bytes (`16 * 1024`) for `/push/apns` and the delegated gateway `/lan/*` and `/remote/*` pairing/device routes (`MAX_CONTROL_BODY_BYTES`); `1024` bytes for `/push/reset`; and `template.maxBodyBytes` for `/client-modules`. Oversized bodies return `413 payload_too_large`; non-JSON `Content-Type` returns `415 unsupported_media_type`.

A successful configuration call answers `200` with the whole remote payload (`providers`, per-channel state and `configuration`), so the response already confirms the effect. Pairing routes answer `201`, and LAN routes answer with the LAN payload rather than the remote one.

## Reading state

| Route | Returns |
|---|---|
| `GET /remote/control` | Every channel's switch, runtime state and configuration metadata |
| `GET /diagnostics` | The full connection diagnostic with `checks`, `report` and `coverage` |
| `GET /release` | Plugin update metadata: `installedVersion`, `latestVersion`, `updateAvailable` |
| `GET /release/update/progress` | Live progress while a plugin update request is running |
| `POST /release/update` | **Do not call.** Runs a package-manager update inside the user's profile |
| `GET /extensions/hosts` | Extension host status and health |
| `POST /extensions/recover` | `{id, confirm:true}` — recover one extension host |
| `GET /client-modules`, `POST /client-modules` | Read or update excluded mobile client modules (`{excludedClientModules, revision?}`, `{reset:true}`, or `{measure:true}`; body cap `maxBodyBytes`; `409` on conflict) |
| `GET /remote/frp/self-check` | FRP entry details: certificate, CA fingerprint, reachability, component |
| `POST /remote/frp/attach-plan` | Attach-mode checklist with the token masked. **POST only** — a GET falls through to the `/remote/*` gateway handler and answers `409 gateway_stopped` when the remote gateway is stopped, or `404` when it is running |
| `GET /remote/websocket-paths` | Allowed third-party WebSocket upgrade paths |
| `GET /remote/websocket-paths/blocked` | Blocked WebSocket upgrade paths observed by the gateway |
| `POST /remote/websocket-paths` | `{"paths":[…]}` — replace allowed third-party WebSocket upgrade paths |
| `POST /remote/macos-file-access/open-settings` | Open macOS Full Disk Access settings on the host (`404` when not applicable) |
| `GET /control`, `GET /lan/control` | `running`, `rebindSupported`, plus `origin`, `pendingOrigin`, `extensions` and `recoveryRequired` when they apply. `configured` and `restartRequired` appear only while the installation is still unconfigured |
| `GET /lan/setup` | Current managed LAN setup status |
| `GET /lan/networks` | Candidate LAN interfaces with the recommended one |
| `GET /lan/trusted-networks` | Saved `extraAllowedCidrs` and `restartRequired` |
| `GET /lan/loopback-tunnel` | Saved loopback tunnel flag/port and `restartRequired` |
| `GET /lan/access-addresses` | Saved `extraAccessAddresses` and `restartRequired` |
| `GET /lan/status`, `GET /remote/status` | Gateway host/port/origin, pairing window state, device count, live connection counts, discovery status |
| `GET /lan/devices`, `GET /remote/devices` | Paired devices (never the credentials) |

## Channels and switching

| Route | Body | Effect |
|---|---|---|
| `POST /remote/provider` | `{"provider":"tailscale"\|"cpolar"\|"cloudflared"\|"frp"\|"origin"\|"iroh"}` | Select the channel; disables the others |
| `POST /remote/control` | `{"running":true\|false,"provider"?:…}` | Turn the currently selected channel on or off. `provider` is a **concurrency guard**, not a switcher: if it does not match the selected channel, the route answers `409 remote_provider_changed` |
| `POST /remote/reconnect` | `{}` | Restart the channel, keeping its identity and pairings |
| `POST /remote/reset` | `{"confirm":true}` | Turn off and delete `remote/devices.json` plus `remote/iroh/sidecar/paired.json` (preserving `identity.key`), and delete `remote/tailscale/` node state when Tailscale is selected (forcing a new login) — **every remote pairing is lost** |

## Per-channel configuration

### FRP

| Route | Body |
|---|---|
| `POST /remote/frp/configure` | `{serverAddress, serverPort, token, publicOrigin, mode?, entryTls?, vhostHttpPort?, publicPort?, user?, tcpMux?}` |
| `POST /remote/frp/component/install` | `{confirm:true}` |
| `POST /remote/frp/component/purge` | `{confirm:true}` — also deletes the configuration and the self-signed certificates |
| `POST /remote/frp/vps/host-keys` | `{serverAddress, sshUser, sshPort, sshKeyPath?}` |
| `POST /remote/frp/vps/deploy` | `{confirm:true, serverAddress, serverPort, sshUser, sshPort, sshKeyPath?, hostFingerprints:[…]}` |
| `POST /remote/frp/vps/uninstall-script` | `{serverAddress?, serverPort?, certName?}` |
| `POST /remote/frp/vps/uninstall` | `{confirm:true, …ssh parameters, hostFingerprints, certName?}` |

`configure` **replaces** the whole record; only the token has reuse semantics. `serverAddress`, `serverPort`, `token` and `publicOrigin` are required on every call — omitting one is rejected, not carried over. An empty `token` reuses the stored one only when the address and port are unchanged; otherwise it is `frp_token_invalid`. Omitting `mode` or `entryTls` does not keep the saved value: they resolve to the `deploy` and `public-ip-cert` defaults, so a saved attach or self-signed configuration silently changes shape while the request still answers 200. Read the current settings first and resend every field you mean to keep. Merging is the opposite behaviour and belongs to `attach-plan` and `vps/deploy`, which do fill blanks from the saved record. HTTP `400` errors: `frp_server_address_invalid`, `frp_server_port_invalid`, `frp_token_invalid`, `frp_public_origin_invalid`, `frp_settings_invalid`. All other `frp_*` errors map to HTTP `409` (`mapAdminError` in `src/plugin.ts`): `frp_attach_mode_requires_vhost_port`, `frp_self_signed_requires_public_ipv4`, `frp_user_invalid`, `frp_tcp_mux_invalid`, `frp_entry_tls_invalid`, `frp_config_missing`, `frp_attach_cert_unknown`, `frp_vhost_publicly_reachable`, `frp_vhost_probe_failed`.

**SSH host keys must be confirmed by the user.** Call `host-keys`, show the fingerprints, and submit them only after the user has matched them against their provider. Never invent `hostFingerprints` to skip that check.

### cloudflared

| Route | Body |
|---|---|
| `POST /remote/cloudflared/tunnel` | `{mode?, hostname?, port?, token?, connect?}` |
| `POST /remote/cloudflared/tunnel/purge` | `{confirm:true}` — deletes the named-tunnel configuration, returning to quick mode |
| `POST /remote/cloudflared/component/install` | `{confirm:true}` |
| `POST /remote/cloudflared/component/purge` | `{confirm:true}` — keeps `tunnel.json` |

`{"mode":"quick","connect":true}` returns to quick mode. Empty or omitted `token`, `hostname`, or `port` preserve the stored value when staying in `named` mode. All `cloudflared_*` errors return HTTP `409` (not `400`): `cloudflared_tunnel_token_invalid`, `cloudflared_tunnel_hostname_invalid`, `cloudflared_tunnel_port_invalid`, `cloudflared_tunnel_port_reserved`, `cloudflared_tunnel_settings_invalid`, `cloudflared_tunnel_config_missing`, `cloudflared_tunnel_target_invalid`.

### cpolar

| Route | Body |
|---|---|
| `POST /remote/cpolar/configure` | `{"authtoken":"<token>"}` |
| `POST /remote/cpolar/component/install` | `{confirm:true}` |
| `POST /remote/cpolar/component/purge` | `{confirm:true}` — keeps the device store |

The correct order is install, then configure, then `POST /remote/control {"running":true}`. An invalid token answers `400 cpolar_authtoken_invalid`.

### iroh

| Route | Body |
|---|---|
| `POST /remote/iroh/component/install` | `{confirm:true}` — reuses a verified companion copy matching the pinned bytes, otherwise downloads and verifies `0.1.0-alpha.5` (updating older sidecars, cleaning up superseded version directories, and automatically reconnecting an already-enabled iroh channel) |
| `POST /remote/iroh/component/purge` | `{confirm:true}` — refuses with `409 iroh_component_running` while the channel is on |
| `POST /remote/iroh/pairing/begin` | `{}` — returns the descriptor and `qrSvg`; requires `state === 'ready'` |
| `GET /remote/iroh/devices` | — list transport-layer authorized iroh peers (`paired.json`); requires iroh selected and `state === 'ready'` |
| `POST /remote/iroh/devices/forget` | `{"id":"<64 hex>"}` — remove one peer from `paired.json` and disconnect its live session; requires iroh selected and `state === 'ready'` |
| `POST /remote/iroh/relay` | `{mode:"default"\|"official"\|"custom", urls?, policy?, confirmRePair?}` — `default` and `official` need no `urls`; `custom` needs one to eight `https://` origins; optional `policy` (`mixed`\|`custom-only`\|`relay-only`) applies only in `custom` mode |

Component install progress and cancellation are shared across `cpolar`, `cloudflared`, `frp`, and `iroh` (excludes Caddy): `GET /remote/components/progress` returns `{components:{<name>:{active,phase,received,total}}}` and `POST /remote/components/cancel` takes `{"component":"cpolar"|"cloudflared"|"frp"|"iroh"}`.

Under `providers.iroh.component`, the status payload reports: `supported`, `installed`, `version`, `targetVersion`, `updateAvailable`, optional `previousVersion` (newest valid older non-symlink directory under `<state>/components/iroh/` when `installed` is `false`), `downloadBytes`, `installedBytes`, `sourceUrl`, `releasePage`, `storagePath`, and optional `errorCode`.

The descriptor contains the pairing code and the gateway token. Do not print it.

The relay body replaces the whole choice: `default` sends no relay arguments, `official` resolves to `https://relay.saya.work/` (and accepts only that URL in `urls`), and `custom` takes your own origins — an `https://` origin with a hostname and no path, credentials, query or fragment, no IP literal. At most 8 URLs may be submitted; duplicates are removed and the remaining origins must total at most 512 UTF-8 bytes. Optional `policy` (`mixed`, `custom-only` or `relay-only`) is valid only in `custom` mode; strict policies (`custom-only` and `relay-only`) reject public relay domains (`relay.saya.work`, `iroh.link`, `iroh.network`, `n0.computer` and their subdomains) and require the published `0.1.0-alpha.5` or newer sidecar (previous published pin: `0.1.0-alpha.3`). When either the saved or target configuration is strict, changing policy or removing any previously saved URL requires explicit `confirmRePair: true` (must be a boolean; invalid values return `400 iroh_relay_invalid`, and missing confirmation returns `409 iroh_relay_repair_required`). A successful write answers `200` with the whole remote payload and reconnects a running iroh channel. A rejected body answers `400 iroh_relay_invalid`. A relay or policy the installed sidecar cannot carry answers `409 iroh_relay_sidecar_required` — non-default relays need `0.1.0-alpha.3` or newer (`minSidecarVersion: 0.1.0-alpha.3`), while strict policies, `relay-probes`, `phone-sim network-change`, and `1-drain` need `0.1.0-alpha.5` or newer (older installed `< 0.1.0-alpha.5` copies surface **Update official component**). The setting is persisted in `<state>/remote/iroh/relay.json` and read back under `providers.iroh.configuration`: `mode` (`default`, `official` or `custom`), optional `policy` (`mixed`, `custom-only` or `relay-only`), `policySupported` (whether the installed sidecar supports strict policies), `urls` (the normalized origins in use, empty in `default` mode), `officialUrl` (`https://relay.saya.work/`), `maxUrls` (`8`), `sidecarVersion` (the installed component's version, empty when none is installed), `minSidecarVersion` (`0.1.0-alpha.3`), `relaySupported` (false while the installed sidecar is older than `minSidecarVersion`), and optional `invalid: true` when an existing `relay.json` failed validation and the channel is failing closed until repaired. A running channel also reports the relays it was launched with, whether the current path is `direct` or via a `relay`, and optional `relayProbes` diagnostics (emitted when opt-in `--relay-probes` is enabled on `0.1.0-alpha.5`+).

### origin

| Route | Body |
|---|---|
| `POST /remote/origin/configure` | `{publicOrigin, listenHost, listenPort, allowedCidrs}` |
| `POST /remote/origin/purge` | `{confirm:true}` — keeps paired devices |
| `POST /remote/origin/mode` | `{"mode":"external"\|"managed"}` |
| `POST /remote/caddy/settings` | `{settings:{publicOrigin, dnsProvider:"tencentcloud", listenPort}, secretId?, secretKey?, connect?}` |
| `POST /remote/caddy/component/install` | `{confirm:true}` |
| `POST /remote/caddy/component/purge` | `{confirm:true}` — switches `origin` back to `external`, purges the Caddy component and deletes its saved config and credentials |

Empty `secretId` and `secretKey` together keep the stored credentials. `mapAdminError` maps all `caddy_*` errors to HTTP `409` with the real `caddy_*` error code (not `500 internal_error`).

## Push administration

| Route | Body | Notes |
|---|---|---|
| `GET /push/apns` | — | **Strictly loopback-only**; returns `ApnsAdminEditStatus` metadata (`configured`, `teamId?`, `keyId?`, `bundleId?`, `environment?`, `hasPrivateKey`, `editRevision?`) — no `digest` and never the `.p8` key |
| `POST /push/apns` | APNs config update + optional `editRevision` (cap `16384` bytes) | **Strictly loopback-only**, requires `Origin` header; write-only `.p8` key is never echoed back; configured in the panel under **Mobile access → Settings** (alongside Diagnostics and Device) |
| `DELETE /push/apns` | — (optional `x-dsh-mobile-apns-edit-revision` header) | **Strictly loopback-only**, requires `Origin` header; removes saved APNs configuration |
| `POST /push/reset` | `{"confirm":"reset-web-push"}` (cap `1024` bytes) | Destructive **loopback-only** Web Push key reset; never call unless explicitly requested by the user |

## Local network

| Route | Body |
|---|---|
| `POST /lan/setup` | `{confirm:true, address, configureFirewall?}` — only while unconfigured; needs one DSH restart afterwards |
| `POST /lan/control`, `POST /control` | `{"running":true\|false}` |
| `POST /lan/rebind` | `{"networkInterface":"<name>"}` — reissues the certificate and restarts the listener |
| `POST /lan/trusted-networks` | `{"extraAllowedCidrs":[…]}` |
| `POST /lan/loopback-tunnel` | `{"enabled":true\|false,"port"?:…}` |
| `POST /lan/access-addresses` | `{"extraAccessAddresses":[…]}` — explicit private routed literals; GET reports `supported`, the saved list and `restartRequired` |
| `POST /lan/pairing/open` | `{ttlMs?}` — opens a pairing window and returns the code, URL and QR. `ttlMs` may only shorten it (10 s up to the configured `pairingTtlMs`) |
| `POST /lan/devices/revoke` | `{"deviceId":"<32 hex>"}` — 404 when the id is unknown |
| `POST /lan/devices/reset` | `{"confirm":true}` — LAN devices only |
| `POST /remote/devices/revoke` | `{"deviceId":"<32 hex>"}` — the remote store |
| `POST /remote/devices/reset` | `{"confirm":true}` — remote devices only; the LAN store is untouched |

`lan/access-addresses` compares the saved list against the snapshot applied when the listener started, so `restartRequired` stays `true` while they differ (including re-saving an unapplied value) and returns to `false` once the saved list matches the applied snapshot again or the listener is rebuilt. `lan/loopback-tunnel` sets `restartRequired` to `true` only when the saved value actually changes — re-saving the same value answers `false`. `lan/trusted-networks` sets the flag after every successful write, so re-saving an identical list still answers `true`; do not read that as a failed write. In all cases the change applies after a DSH restart; a LAN rebind or an off/on cycle also rebuilds the managed listener when supported. Routed addresses are certificate SANs and exact Host authorities, never bind addresses or source CIDRs.

## Pairing

Pairing is the step that actually lets a phone in, so when the user asks to pair, finish the job: open a window and hand them the material.

| Route | Body | When |
|---|---|---|
| `POST /lan/pairing/open` | `{}` | Local network |
| `POST /remote/pairing/open` | `{ttlMs?}` | The selected remote channel |
| `POST /remote/iroh/pairing/begin` | `{}` | iroh — a descriptor instead of a URL; requires `state === 'ready'` |

The first two answer `201` with `{token, expiresAt, appKey, pairUrl, appPairUrl, qrSvg}`. A LAN gateway that has routed or loopback-tunnel entries may additionally return `routedPairUrls` or `loopbackPairUrl`: each uses the same one-time fragment with that accepted HTTPS origin. iroh answers with the ten base descriptor fields — plus `relay` when a non-default relay is configured, and `relayPolicy` for strict `custom-only` / `relay-only` policies — and `qrSvg`.

**The window is short.** 2 minutes by default (`pairingTtlMs`), 5 minutes on iroh. Ask whether the phone is ready *before* opening it; a code generated while the user is still looking for their phone has usually expired by the time they scan it. Say when it expires.

Deliver it in the reply itself, not as a file path the user has to go find.

**Render the code as PNG.** The response carries `qrSvg`, but a PNG is what displays reliably in a message, so render one from `pairUrl`. This is not a second encoding of the secret: the plugin itself builds `qrSvg` from `appPairUrl`, and `appPairUrl === pairUrl`, so encoding `pairUrl` produces the identical payload. Use the plugin's own `qrcode` dependency so nothing has to be installed:

```bash
cat > /tmp/qr-pair.mjs <<'JS'
import { createRequire } from 'node:module'
import { statSync } from 'node:fs'
import { join } from 'node:path'
const pluginRequire = createRequire(join(process.env.DSH_PROFILE_DIR, 'node_modules', 'dsh-mobile', 'index.mjs'))
const qrcode = pluginRequire('qrcode')
const [url, out] = process.argv.slice(2)
await qrcode.toFile(out, url, { type: 'png', width: 360, margin: 2 })
console.log(`wrote ${out} (${statSync(out).size} bytes)`)
JS
node /tmp/qr-pair.mjs '<pairUrl>' ./pair-qr.png
```

On Windows PowerShell:

```powershell
$script = Join-Path ([IO.Path]::GetTempPath()) 'qr-pair.mjs'
@'
import { createRequire } from 'node:module'
import { statSync } from 'node:fs'
import { join } from 'node:path'
const pluginRequire = createRequire(join(process.env.DSH_PROFILE_DIR, 'node_modules', 'dsh-mobile', 'index.mjs'))
const qrcode = pluginRequire('qrcode')
const [url, out] = process.argv.slice(2)
await qrcode.toFile(out, url, { type: 'png', width: 360, margin: 2 })
console.log(`wrote ${out} (${statSync(out).size} bytes)`)
'@ | Set-Content -Path $script -Encoding UTF8
node $script '<pairUrl>' (Join-Path ([IO.Path]::GetTempPath()) 'pair-qr.png')
```

Then embed it with `![Pairing QR](<absolute path>)`. Resolving through the plugin entry is what makes this work from any working directory. If the module cannot be resolved, fall back to writing `qrSvg` to a `.svg` file and embedding that — DSH renders both.

Give the **complete** `pairUrl` as text too, every character including the token. Never truncate it, elide the middle, or replace the secret with `…`; the user needs to copy or open it. A browser opens it after accepting the certificate warning once. Android app users paste `appKey`. For iroh, give the descriptor JSON as text — it is the single unit the full app consumes.

A QR the user has to open from a path is not a delivered QR: put it in the message body. Delete the file once the user has scanned it; never leave it somewhere that outlives the window.

Only ever hand this to the user in the turn where they asked to pair. Do not write it into the plugin log, an issue, a commit, a README, or a file that survives the window. Opening a new window invalidates the previous code, so do not open one speculatively "to check it works".

## Error shape

Failures answer `{"error":"<code>"}` with a status that says what went wrong:

| Status | Meaning |
|---|---|
| 400 | The body failed validation or query string was present; `error` names the field problem |
| 401 | Missing desktop authentication (`admin_authentication_required`) on DSH 0.3+/0.4+ |
| 403 | Missing or wrong `Origin` header (`forbidden`) — the body was never examined |
| 404 | Unknown route, or no pairing window is open |
| 405 | Wrong HTTP method (`method_not_allowed`) |
| 409 | The operation conflicts with current state (channel running, already configured, wrong selection, `remote_provider_changed`, `gateway_stopped`, `caddy_*`, `cloudflared_*`, most `frp_*`, most `iroh_*`) |
| 413 | Request body exceeded the route's cap (`payload_too_large`) |
| 415 | Missing or non-JSON `Content-Type` on `POST` (`unsupported_media_type`) |
| 429 | Too many pairing attempts |
| 500 | `internal_error` (or `plugin_update_failed`); the specific cause is in `<state>/logs/dsh-mobile.log` |
| 503 | Service unavailable (`unavailable`, `push_unavailable`, `apns_admin_unavailable`) |
