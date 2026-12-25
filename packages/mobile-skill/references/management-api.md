# Management API

All local management routes live under `/api/mobile-access`. Two requirements apply to every call:

1. **Base URL** from `$DSH_WEB_URL` (the DSH port changes by launch, so never hard-code one).
2. **`Origin` header equal to that same URL.** Without it the gateway answers `403 {"error":"forbidden"}` before validating the body. With a wrong origin the same 403 appears, so a 403 means the header, not the payload.

`Content-Type: application/json` is required on POST. Body caps differ by route — 4096 or 8192 for configuration, 16384 for pairing and device routes, 1024 for the push reset — and an oversized body is rejected.

A successful configuration call answers `200` with the whole remote payload (`providers`, per-channel state and `configuration`), so the response already confirms the effect. Pairing routes answer `201`, and LAN routes answer with the LAN payload rather than the remote one.

## Reading state

| Route | Returns |
|---|---|
| `GET /remote/control` | Every channel's switch, runtime state and configuration metadata |
| `GET /diagnostics` | The full connection diagnostic with `checks`, `report` and `coverage` |
| `GET /remote/frp/self-check` | FRP entry details: certificate, CA fingerprint, reachability, component |
| `POST /remote/frp/attach-plan` | Attach-mode checklist with the token masked. **POST only** — a GET falls through to the generic `/remote/*` handler and answers 404 |
| `GET /lan/control` | `running`, `rebindSupported`, plus `origin`, `pendingOrigin`, `extensions` and `recoveryRequired` when they apply. `configured` and `restartRequired` appear only while the installation is still unconfigured |
| `GET /lan/networks` | Candidate LAN interfaces with the recommended one |
| `GET /lan/status`, `GET /remote/status` | Gateway host/port/origin, pairing window state, device count, live connection counts, discovery status |
| `GET /lan/devices`, `GET /remote/devices` | Paired devices (never the credentials) |

## Channels and switching

| Route | Body | Effect |
|---|---|---|
| `POST /remote/provider` | `{"provider":"tailscale"\|"cpolar"\|"cloudflared"\|"frp"\|"origin"\|"iroh"}` | Select the channel; disables the others |
| `POST /remote/control` | `{"running":true\|false,"provider"?:…}` | Turn the selected (or named) channel on or off |
| `POST /remote/reconnect` | `{}` | Restart the channel, keeping its identity and pairings |
| `POST /remote/reset` | `{"confirm":true}` | Turn off and delete `remote/devices.json` plus `remote/iroh/sidecar/paired.json` (preserving `identity.key`) — **every remote pairing is lost** |

## Per-channel configuration

### FRP

| Route | Body |
|---|---|
| `POST /remote/frp/configure` | `{serverAddress, serverPort, token, publicOrigin, mode?, entryTls?, vhostHttpPort?, publicPort?, user?}` |
| `POST /remote/frp/component/install` | `{confirm:true}` |
| `POST /remote/frp/component/purge` | `{confirm:true}` — also deletes the configuration and the self-signed certificates |
| `POST /remote/frp/vps/host-keys` | `{serverAddress, sshUser, sshPort, sshKeyPath?}` |
| `POST /remote/frp/vps/deploy` | `{confirm:true, serverAddress, serverPort, sshUser, sshPort, sshKeyPath?, hostFingerprints:[…]}` |
| `POST /remote/frp/vps/uninstall-script` | `{serverAddress?, serverPort?, certName?}` |
| `POST /remote/frp/vps/uninstall` | `{confirm:true, …ssh parameters, hostFingerprints, certName?}` |

`configure` **replaces** the whole record; only the token has reuse semantics. `serverAddress`, `serverPort`, `token` and `publicOrigin` are required on every call — omitting one is rejected, not carried over. An empty `token` reuses the stored one only when the address and port are unchanged; otherwise it is `frp_token_invalid`. Omitting `mode` or `entryTls` does not keep the saved value: they resolve to the `deploy` and `public-ip-cert` defaults, so a saved attach or self-signed configuration silently changes shape while the request still answers 200. Read the current settings first and resend every field you mean to keep. Merging is the opposite behaviour and belongs to `attach-plan` and `vps/deploy`, which do fill blanks from the saved record. Errors: `frp_settings_invalid`, `frp_server_address_invalid`, `frp_server_port_invalid`, `frp_token_invalid`, `frp_public_origin_invalid`, `frp_attach_mode_requires_vhost_port`, `frp_self_signed_requires_public_ipv4`, `frp_user_invalid`, `frp_config_missing`.

**SSH host keys must be confirmed by the user.** Call `host-keys`, show the fingerprints, and submit them only after the user has matched them against their provider. Never invent `hostFingerprints` to skip that check.

### cloudflared

| Route | Body |
|---|---|
| `POST /remote/cloudflared/tunnel` | `{mode?, hostname?, port?, token?, connect?}` |
| `POST /remote/cloudflared/tunnel/purge` | `{confirm:true}` — deletes the named-tunnel configuration, returning to quick mode |
| `POST /remote/cloudflared/component/install` | `{confirm:true}` |
| `POST /remote/cloudflared/component/purge` | `{confirm:true}` — keeps `tunnel.json` |

`{"mode":"quick","connect":true}` returns to quick mode. An empty `token` always keeps the stored one. Errors: `cloudflared_tunnel_token_invalid`, `_hostname_invalid`, `_port_invalid`, `_port_reserved`, `_settings_invalid`, `_config_missing`.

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
| `POST /remote/iroh/component/install` | `{confirm:true}` — reuses a verified companion copy matching the pinned bytes, otherwise downloads and verifies `0.1.0-alpha.3` (updating older sidecars, cleaning up superseded version directories, and automatically reconnecting an already-enabled iroh channel) |
| `POST /remote/iroh/component/purge` | `{confirm:true}` — refuses with `409 iroh_component_running` while the channel is on |
| `POST /remote/iroh/pairing/begin` | `{}` — returns the descriptor and `qrSvg`; requires `state === 'ready'` |
| `GET /remote/iroh/devices` | — list transport-layer authorized iroh peers (`paired.json`); requires iroh selected and `state === 'ready'` |
| `POST /remote/iroh/devices/forget` | `{"id":"<64 hex>"}` — remove one peer from `paired.json` and disconnect its live session; requires iroh selected and `state === 'ready'` |
| `POST /remote/iroh/relay` | `{mode:"default"\|"official"\|"custom", urls?}` — `default` and `official` need no `urls`; `custom` needs one to eight `https://` origins |

Component install progress and cancellation are shared across downloadable providers via `GET /remote/components/progress` and `POST /remote/components/cancel`.

Under `providers.iroh.component`, the status payload reports: `supported`, `installed`, `version`, `targetVersion`, `updateAvailable`, optional `previousVersion` (newest valid older non-symlink directory under `<state>/components/iroh/` when `installed` is `false`), `downloadBytes`, `installedBytes`, `sourceUrl`, `releasePage`, `storagePath`, and optional `errorCode`.

The descriptor contains the pairing code and the gateway token. Do not print it.

The relay body replaces the whole choice: `default` sends no relay arguments, `official` resolves to `https://relay.saya.work/` (and accepts only that URL in `urls`), and `custom` takes your own origins — an `https://` origin with a hostname and no path, credentials, query or fragment, no IP literal. At most 8 URLs may be submitted; duplicates are removed and the remaining origins must total at most 512 UTF-8 bytes. A successful write answers `200` with the whole remote payload and reconnects a running iroh channel. A rejected body answers `400 iroh_relay_invalid`. A relay the installed sidecar cannot carry answers `409 iroh_relay_sidecar_required` — the sidecar must be `0.1.0-alpha.3` or newer (which the plugin now pins). The setting is persisted in `<state>/remote/iroh/relay.json` and read back under `providers.iroh.configuration`: `mode` (`default`, `official` or `custom`), `urls` (the normalized origins in use, empty in `default` mode), `officialUrl` (`https://relay.saya.work/`), `maxUrls` (`8`), `sidecarVersion` (the installed component's version, empty when none is installed), `minSidecarVersion` (`0.1.0-alpha.3`) and `relaySupported` (false while the installed sidecar is older than `minSidecarVersion`). A running channel also reports the relays it was launched with and whether the current path is `direct` or via a `relay`.

### origin

| Route | Body |
|---|---|
| `POST /remote/origin/configure` | `{publicOrigin, listenHost, listenPort, allowedCidrs}` |
| `POST /remote/origin/purge` | `{confirm:true}` — keeps paired devices |
| `POST /remote/origin/mode` | `{"mode":"external"\|"managed"}` |
| `POST /remote/caddy/settings` | `{settings:{publicOrigin, dnsProvider:"tencentcloud", listenPort}, secretId?, secretKey?, connect?}` |
| `POST /remote/caddy/component/install` / `purge` | `{confirm:true}` |

Empty `secretId` and `secretKey` together keep the stored credentials. Note that Caddy configuration and install errors reach the API as `500 internal_error`; the real `caddy_*` code is only in the log.

## Push administration

| Route | Body | Notes |
|---|---|---|
| `GET /push/apns` | — | **Strictly loopback-only**; returns APNs configuration status (digest/metadata only, never the `.p8` key) |
| `POST /push/apns` | APNs config update + optional `editRevision` | **Strictly loopback-only**, requires `Origin` header; write-only `.p8` key is never echoed back; configured in the panel under **Mobile access → Settings** (alongside Diagnostics and Device) |
| `DELETE /push/apns` | — (optional `editRevision` header) | **Strictly loopback-only**, requires `Origin` header; removes saved APNs configuration |
| `POST /push/reset` | `{"confirm":"reset-web-push"}` | Destructive **loopback-only** Web Push key reset; never call unless explicitly requested by the user |

## Local network

| Route | Body |
|---|---|
| `POST /lan/setup` | `{confirm:true, address, configureFirewall?}` — only while unconfigured; needs one DSH restart afterwards |
| `POST /lan/control` | `{"running":true\|false}` |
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

The first two answer `201` with `{token, expiresAt, appKey, pairUrl, appPairUrl, qrSvg}`. A LAN gateway that has routed or loopback-tunnel entries may additionally return `routedPairUrls` or `loopbackPairUrl`: each uses the same one-time fragment with that accepted HTTPS origin. iroh answers with the ten base descriptor fields — plus `relay` when a non-default relay is configured — and `qrSvg`.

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

Then embed it with `![Pairing QR](<absolute path>)`. Resolving through the plugin entry is what makes this work from any working directory. If the module cannot be resolved, fall back to writing `qrSvg` to a `.svg` file and embedding that — DSH renders both.

Give the **complete** `pairUrl` as text too, every character including the token. Never truncate it, elide the middle, or replace the secret with `…`; the user needs to copy or open it. A browser opens it after accepting the certificate warning once. Android app users paste `appKey`. For iroh, give the descriptor JSON as text — it is the single unit the full app consumes.

A QR the user has to open from a path is not a delivered QR: put it in the message body. Delete the file once the user has scanned it; never leave it somewhere that outlives the window.

Only ever hand this to the user in the turn where they asked to pair. Do not write it into the plugin log, an issue, a commit, a README, or a file that survives the window. Opening a new window invalidates the previous code, so do not open one speculatively "to check it works".

## Error shape

Failures answer `{"error":"<code>"}` with a status that says what went wrong:

| Status | Meaning |
|---|---|
| 400 | The body failed validation; `error` names the field problem |
| 403 | Missing or wrong `Origin` header — the body was never examined |
| 404 | Unknown route, or no pairing window is open |
| 409 | The operation conflicts with current state (channel running, already configured, wrong selection, relay the installed sidecar cannot carry) |
| 429 | Too many pairing attempts |
| 500 | `internal_error`; the specific cause is in `<state>/logs/dsh-mobile.log` |
