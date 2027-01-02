# DSH Mobile access

DSH Mobile exposes the DSH desktop to a phone through one HTTPS gateway. Use this when a phone cannot reach DSH, when a channel must be enabled, switched or configured, or when the user asks which channel to use.

Two independent things exist, and confusing them is the most common diagnostic error:

- **Local network (LAN)** — the gateway listens on the computer's private IPv4 address. Works with no account and no internet.
- **One remote channel** — `tailscale` (Funnel), `cpolar`, `cloudflared`, `frp`, `origin` (own reverse proxy) or `iroh`. Exactly one can be enabled: changing the provider disables all others. LAN is unaffected by this.

## Five facts that decide most answers

1. **`enabled` is not "working".** Each channel persists a boolean switch; readiness is `state === 'ready'` plus an `origin`. `enabled: true` with `state: 'error'` is normal and means the switch is on but the channel failed.
2. **LAN and remote keep separate device stores.** LAN devices are in `<state>/devices.json`; all remote channels share `<state>/remote/devices.json`. Revoking on one side does not touch the other.
3. **Pairing is the only authorization.** A pairing code authorizes a phone; it does not keep a channel running. Codes live in gateway memory only, are single-use, and expire in **2 minutes** by default (5 minutes on iroh).
4. **The current channel is whatever `<state>/remote/provider.json` says.** Do not infer it from which directories exist; every channel keeps its configuration whether or not it is selected.
5. **A pairing secret belongs to the user's own phone and nowhere else.** Hand it to the user when they asked to pair — that is its purpose. Outside that moment, never print it, write it to a log, paste it into an issue, put it in a commit, or leave it in a file that outlives the window. The same applies to `deviceToken`, `sessionToken`, `csrfToken`, cookies, `identity.key`, `*-key.pem` and `tls-state.json`: those are never delivered to anyone, because nothing needs them handed over.

## Where the state lives

`<state>` is `$DSH_HOME/mobile-access` (`~/.dsh/mobile-access` by default).

```
mobile-access/
├── setup.json                 LAN configuration (version 2)
├── control.json               LAN on/off switch
├── devices.json               LAN device store
├── tls/                       LAN CA and leaf certificates
│   ├── ca.pem  ca-key.pem  server-cert.pem  server-key.pem
│   └── dsh-mobile-ca.cer      CA DER for the phone
├── logs/dsh-mobile.log        plugin log; rotated to .1 at 5 MiB
├── mobile.css  mobile.js      user customizations
├── extensions/                user extension modules
├── components/<name>/<ver>/   downloaded components
├── staging/                   install scratch space
├── caddy/                     managed Caddy config, credentials and data
├── iroh-tls/                  CA the phone pins for iroh (ca.pem)
├── mobile-push/               web-push state and APNs config/registration sidecars
├── installation-id            per-installation id, also the FRP proxy suffix
├── websocket-paths.json       third-party WebSocket paths the user allowed
├── client-modules.json        client modules excluded from the mobile page
├── state/cpolar/cpolar.yml    cpolar Authtoken (sibling of remote/, not inside it)
└── remote/
    ├── provider.json          {"version":1,"provider":"<channel>"}
    ├── devices.json           device store shared by all remote channels
    ├── control.json           Tailscale on/off switch
    ├── tailscale/             tsnet node state
    ├── cpolar/                control.json
    ├── cloudflared/           control.json + tunnel.json (quick/named config)
    ├── frp/                   control.json + config/settings.json + config/frpc.toml
    ├── origin/                control.json + config/settings.json + upstream.json
    ├── iroh/                  control.json + relay.json + sidecar/ (identity, peers, TLS)
    ├── iroh-identity.json     {"version":1,"endpointId","caFingerprint"}
    ├── ingress-identity.json  pinned self-signed FRP ingress CA fingerprint (outside ingress/)
    └── ingress/               self-signed FRP entry CA and leaf
```

Every file here is owned by the plugin. Do not hand-edit, move or delete one to "fix" something: `identity.key`, `tls-state.json`, `devices.json`, `control.json` and `provider.json` all encode state the running plugin already holds, and replacing a CA or an identity invalidates pairings. There is also **no** `<state>/lan/` directory.

## Channels at a glance

| Channel | Needs from the user | Configured in | Plugin downloads |
|---|---|---|---|
| LAN | Choosing a network; Windows UAC for two firewall rules; one DSH restart after first setup | `<state>/setup.json` | nothing |
| `tailscale` | Tailscale account; sign in once in a browser; **Funnel enabled** for the tailnet; **HTTPS certificates enabled**; Owner/Admin/Network-admin to authorize | panel only | nothing to do: the sidecar arrives as `dsh-mobile-funnel-<platform>-<arch>`, an optional npm package. A mirror that has not synced it leaves `component_missing` |
| `cpolar` | cpolar account; Authtoken from `dashboard.cpolar.com/auth`; optional reserved subdomain | panel + `<state>/state/cpolar/cpolar.yml` | cpolar 3.3.18 |
| `cloudflared` | Nothing for a quick tunnel; for a named tunnel: Cloudflare account, connector token, a hostname in that account, and the route pointing at `http://127.0.0.1:<port>` | `<state>/remote/cloudflared/tunnel.json` | cloudflared 2026.10.7 |
| `frp` | A public VPS running frps (or an existing frps to attach to), plus a domain or public IPv4 | `<state>/remote/frp/config/settings.json` | frpc 0.70.1 |
| `origin` | Their own reverse proxy terminating public HTTPS, plus reachable public ingress | `<state>/remote/origin/config/settings.json` | nothing (or Caddy 2.11.7 with DNS plugin v0.4.3, if managed mode) |
| `iroh` | The full Android app or Windows client; clicking **Install / Update official component** in the panel | `<state>/remote/iroh/control.json`, plus `relay.json` for the relay choice | iroh host 0.1.0-alpha.5 |

**Never perform an account step for the user.** Signing in to Tailscale, pasting a cpolar Authtoken, creating a Cloudflare tunnel and confirming an SSH host key all authorize access to their machine. Explain the step and let them do it.

**A component install is a download the user triggers.** Every install route requires an explicit `confirm: true`; do not install components on your own initiative.

## Choosing a channel

- Same Wi-Fi, no account → **LAN**. One setup command, no third party.
- Tailscale account exists, no public ingress → **Funnel**: stable `*.ts.net` name, no router changes.
- Mainland China networks → **cpolar** is usually more reliable than Cloudflare there.
- Cloudflare already in use → **cloudflared**; quick tunnel for a one-off address, named tunnel for a stable hostname.
- Already running frps → **frp** (attach mode touches nothing on their server).
- Own reverse proxy with public HTTPS → **origin**.
- No account anywhere and both ends can reach a relay → **iroh** (needs the full Android app or Windows client, not a browser).

State the trade-off instead of choosing silently: a remote channel puts the desktop behind a public URL, and pairing is what keeps it private.

## The iroh relay choice

The iroh channel can use relays other than the stock n0 ones: `default` (stock n0 relays), `official` (`https://relay.saya.work/`) or `custom` (your own `https://` origins). On sidecar `0.1.0-alpha.3`+ in `mixed` mode, chosen relays race n0 by measured latency and node discovery uses n0. On the published `0.1.0-alpha.5` pin, `official` mode additionally enables `--relay-fallback-n0` (migrating connections stuck on the HK relay to n0 with `dsh-mobile-iroh/1-drain`), and `custom` mode supports strict policies (`custom-only` / `relay-only`).

The choice lives in `<state>/remote/iroh/relay.json` (`{"version":1,"mode":"<default|official|custom>","urls":[...],"policy":"<mixed|custom-only|relay-only>"}`; `policy` is optional and valid only in `custom` mode, defaulting to `mixed` when omitted). A corrupt or invalid `relay.json` fails closed (`invalid: true` in `providers.iroh.configuration`) instead of launching with fallback settings, until repaired through the panel or API. **Read it from disk; change it through the management API** (hand-editing changes nothing because the plugin holds it in memory):

```bash
# switch the iroh channel to the DSH Mobile relay (mode: official)
curl -s -X POST "$DSH_WEB_URL/api/mobile-access/remote/iroh/relay" \
  -H "Content-Type: application/json" \
  -H "Origin: $DSH_WEB_URL" \
  -d '{"mode":"official"}'
```

Non-default relays require sidecar `0.1.0-alpha.3` or newer (`minSidecarVersion: 0.1.0-alpha.3`; older sidecars refuse with `409 iroh_relay_sidecar_required`). Strict policies (`custom-only` / `relay-only`), `relay-probes`, `phone-sim network-change`, and `1-drain` require the published `0.1.0-alpha.5` sidecar or newer. Older installed `< 0.1.0-alpha.5` copies surface **Update official component** and cannot run strict policies until updated. Check `providers.iroh.configuration.policySupported` for support and `providers.iroh.relayProbes` for optional relay diagnostics. Changing policy on, or removing an existing relay URL from, a saved or target strict configuration requires `confirmRePair: true` (otherwise `409 iroh_relay_repair_required`). An unreachable configured relay is a degradation hint (`iroh_relay_unreachable`) in `mixed` mode, not a channel failure, and clears on `relay-recovered` or reconnect (strict policies have no n0 fallback). When `providers.iroh.component.updateAvailable` is `true`, let the user click **Update official component** in the panel — never install or update components without their explicit request.

Full relay modes, accepted URL rules, recovery events and pairing effects: [channels.md](references/channels.md#iroh).

## Writing configuration

Read state from files. **Change it through the local management API.**

The plugin holds configuration in memory: it reads each settings file once when the plugin activates and only updates that copy when a management route writes it. Editing `<state>/remote/.../settings.json` directly therefore changes nothing — the panel keeps showing the previous value, and the channel keeps using it.

`adminRoute` in `src/plugin.ts` registers `/api/mobile-access` with `auth: 'required'`. On DSH 0.3+/0.4+ (`!legacyAdminAdmission`), the DSH WebServer requires desktop authentication (`peer.principal.kind === 'owner'`, e.g. via `dsh-host-authentication-token` or an authenticated browser session). Because `$DSH_WEB_URL` in an agent shell carries no authentication token, an unauthenticated `curl "$DSH_WEB_URL/api/mobile-access/..."` returns HTTP `401` (`admin_authentication_required`) on DSH 0.3+/0.4+. Only legacy DSH hosts with loopback admission accept unauthenticated loopback calls. In addition, both `POST` and `DELETE` require an `Origin` header equal to `$DSH_WEB_URL` — without it the gateway answers `403 forbidden` before validating the body.

- **From an agent shell without desktop auth:** inspect config/state files under `<state>`, read `<state>/logs/dsh-mobile.log`, and run CLI commands (`dsh-mobile setup`, etc.).
- **Changing settings or reading live runtime state:** use the DSH UI panel, an authenticated browser session holding desktop auth, or (only on legacy DSH hosts with loopback admission) curl with `$DSH_WEB_URL` and `Origin: $DSH_WEB_URL`.

```bash
# read the current state of every channel (requires desktop auth on DSH 0.3+/0.4+)
curl -s "$DSH_WEB_URL/api/mobile-access/remote/control" -H "Origin: $DSH_WEB_URL"

# write FRP configuration (POST and DELETE both require Origin: $DSH_WEB_URL)
curl -s -X POST "$DSH_WEB_URL/api/mobile-access/remote/frp/configure" \
  -H "Content-Type: application/json" \
  -H "Origin: $DSH_WEB_URL" \
  -d '{"serverAddress":"frp.example.com","serverPort":7000,
       "token":"<token>","publicOrigin":"https://mobile.example.com"}'
```

A successful write answers `200` with the whole remote payload, and the change is live immediately — there is no reload step and no DSH restart.

**Credentials are allowed through these routes, with a condition.** Before sending a token, key or account secret, state its purpose to the user in that same turn — "I will use the cpolar Authtoken you provided to register the tunnel". Then: never echo it back, never write it to a file or a log, never carry one over from an earlier turn without asking again. If the user has not supplied the credential, stop and ask for it rather than inventing one.

Two token-reuse rules differ and are easy to get wrong:

- **cloudflared** keeps the stored token whenever the field is empty.
- **frp** reuses the stored token only when the address and port are unchanged; changing either while leaving the token empty fails with `frp_token_invalid`.

See the [management API reference](references/management-api.md) for channel configuration, device management and pairing routes.

When the write is what completes a channel, the user's next step is pairing the phone. Open a window and put the QR **in the reply body** as a PNG, rendered from `pairUrl` with the plugin's own `qrcode` — the recipe is in the API reference — together with the **complete** `pairUrl`. The window lasts two minutes, so confirm the phone is at hand first.

## Reading state without the panel

Read files under `<state>` (all are JSON unless noted):

- Current channel: `remote/provider.json` → `provider`.
- Per-channel switch: `remote/<channel>/control.json` → `enabled` (Tailscale uses `remote/control.json`).
- LAN: `setup.json` (interface name, port, TLS paths) and `control.json`.
- iroh relay: `remote/iroh/relay.json` → `mode` (`default`, `official`, `custom`), `urls`, and optional `policy` (`mixed`, `custom-only`, `relay-only`; valid only in `custom` mode). The file exists only after a relay write; while it is absent the plugin's configured default applies.
- Devices: `devices.json` (LAN) and `remote/devices.json` (remote). Both are `{"version":2,"devices":[...]}` with `id`, `label`, `tokenDigest`, `createdAt`, `expiresAt`, `lastSeenAt`, `nativeInstanceId?`. **No device token, origin, endpoint id or certificate is stored there.**
- Components: `components/<name>/<version>/`.
- Log: `logs/dsh-mobile.log`, one JSON object per line: `{"timestamp","level","logger":"dsh-mobile","message"}`.

Runtime state (`state`, `origin`, `errorCode`, `loginUrl`, `setupUrl`) is **in memory only** — it is not on disk, so the management API is the only way to read it. On DSH 0.3+/0.4+, that route requires desktop authentication (`auth: 'required'`, owner principal) — a bare `curl` from an agent shell without a desktop auth token gets `401`, so ask the user to read/copy it from the panel (or use an authenticated browser session). Only legacy DSH hosts with loopback admission accept unauthenticated loopback calls. Both `POST` and `DELETE` additionally require `Origin: $DSH_WEB_URL`. Files answer "what is configured"; the API answers "what is running".

## Reading the log

`http failure` lines carry a `kind`:

- `parser` — malformed or oversized request; has `status` (400/408/431) and an HTTP parser `code`. `ERR_HTTP_REQUEST_TIMEOUT` means the whole request body took too long (5 minutes by default).
- `transport` — connection reset or closed (`ECONNRESET`, `EPIPE`, `ETIMEDOUT`); no HTTP status. Usually the network path, not a request defect.
- `target` — invalid request target (URL shape).
- `upstream` — an authenticated prompt was rejected by DSH itself; only `/api/session/prompt` is sampled.

Other lines: `auth failure` (authorize/CSRF), `upstream auth` (`outcome`, `stage`, `status` — `accepted` means the gateway authenticated to DSH successfully), `slow api` (≥3 s).

Every class is **sampled with a 30-second window** and carries `suppressed` for skipped occurrences. Absence of a line does not prove absence of the event.

## Boundaries

- Do not disable authentication, CSRF, certificate validation, ACL checks or CIDR restrictions to make something connect.
- Do not revoke devices, reset device stores, switch channels, purge components or run `dsh-mobile purge --yes` unless the user asked for it in that turn. Each disconnects phones immediately.
- Do not hand-edit or delete `devices.json`, `paired.json`, `identity.key`, `tls-state.json`, `iroh-identity.json`, `control.json`, `relay.json` or `provider.json`. Replacing a CA or identity invalidates pairings.
- Do not call `POST /api/mobile-access/release/update`. It runs a package-manager update inside the user's profile — upgrading their installation is a separate operation, not part of configuring access.
- Do not call `POST /api/mobile-access/push/reset` (body must be exactly `{"confirm":"reset-web-push"}`). It discards the push key state that every subscribed device depends on.
- Do not claim a channel is verified from its own status. Diagnostics measure the computer only; the phone, the authenticated page, resources and WebSockets are explicitly unverified.
- Do not treat a green diagnostic, `state: 'ready'` or `upstream auth accepted` as proof that the phone works.

## Web Push notifications

The phone can receive notifications for questions, plans, approvals, responses, goals and failures while the page is not focused. It is a browser/PWA feature, not an app feature:

- **Requires** an authenticated dedicated page on a stable, trusted HTTPS origin; consent does not migrate to a different origin. On capable iOS/iPadOS 18.4+ Home Screen web apps, use **Enable** in DSH General settings and ensure access to Apple push infrastructure.
- **Android Chrome candidate:** in a regular tab of stable Google Chrome on Android, use **Prepare browser → Enable**. No Home Screen installation is needed. The host needs outbound HTTPS to `fcm.googleapis.com` and Chrome needs Google's push infrastructure. Physical Chrome delivery and taps remain unverified. Other Chromium browsers, embedded WebViews and ordinary iOS Safari tabs do not qualify. Android App task notifications and iOS Web Push are unchanged.
- Preferences and consent belong to the paired browser installation on its origin. Use **Repair** if the settings offer it after a subscription mismatch, or **Disable** to stop new Host sends while keeping the browser subscription. Disable Chrome before a downgrade when possible: older builds cannot deliver FCM; do not reset all push state or remove pairings as a downgrade workaround.

Routes under `/mobile-access/push/`: `config`, `subscription`, `preferences`, `disable`, `test`, `resolve`. Device-side APNs routes live under `/mobile-access/push/apns/`: `config`, `enroll`, `token`, `preferences`, `disable`, `test`. Permission and enrollment follow the user's explicit gesture in DSH General settings, not page load. A test accepted by the provider is not a physical delivery receipt.

- **iOS App push (APNs):** configured under **Mobile access → Settings** (alongside Diagnostics and Device) through the strictly loopback-only `/api/mobile-access/push/apns` route; the `.p8` key is write-only and never echoed back.
- **Agent Team response deferral:** when DSH exposes the optional `subagents` runtime, ordinary lead responses on Web Push, iOS APNs and Android task notifications/progress wait for teammates to settle within the 30-minute outcome expiry so only the latest lead turn notifies.
- **General settings grouping:** on mobile pages, plugin-added rows live in their own **Mobile access** block under **Settings → General** on DSH hosts that support `settings.general.group` (falling back to flat rows on older hosts). Computer-side defaults (mobile page modules) and APNs live under **Mobile access → Settings**.
- **Desktop Settings entry (`0.9.25`+):** on desktop, **Settings → Mobile access** (`settings.section` id `dsh-mobile`) provides **Open Mobile access** to open the panel and a **Show Mobile access at the bottom of the sidebar** toggle. The preference is stored origin-locally in `localStorage` under `dsh-mobile:desktop:hide-footer`; the sidebar footer shortcut is visible by default and auto-restored when `sidebar.settings` or `settings.section` is absent.

## Other clients and version floors

The phone is not the only front end, and their versions are independent of the plugin's.

| Client | Version | Notes |
|---|---|---|
| Android app | minimum **0.2.2** | The gateway publishes it through `GET /mobile-access/metadata` and the diagnostic `versions` check only prints it — the computer cannot observe the installed App version, so the user has to report that |
| Android app, iroh | **0.7.0+**, full app (**0.8.15+** for mixed `relay` descriptors; **0.8.19+** for strict `relayPolicy` `custom-only` / `relay-only`) | The compatibility APK and mobile browsers cannot use iroh at all; `default` (n0) keeps working on 0.7.0+ |
| Windows desktop client | own `windows-v*` track, currently 0.1.12 (**0.1.11+** for strict `relayPolicy`) | A WebView2 shell opening the same authenticated page and pairing link; Windows 10 1809+/11 x64 (Evergreen WebView2). Also supports iroh via `phone-sim` (pinned sidecar `0.1.0-alpha.5`, including `--relay-policy` / `relayPolicy` for `custom-only` / `relay-only` from `0.1.11+`, `--relay-url` from `0.1.0-alpha.3`+, and `phone-sim` stdin `network-change`, without `PeerPath` reporting or relay outage probing) |
| iOS / iPadOS | Safari, PWA | Add to Home Screen is required for Web Push |
| iOS preview app | source preview, no public release track | Native APNs notifications configured via `/api/mobile-access/push/apns` |
| HarmonyOS preview client | unreleased source preview, no release track | No iroh support |
| Any browser | current | Works for LAN, Funnel, cpolar, cloudflared, frp and origin; **not** iroh |

Never equate the plugin version with a client version: a client can be behind the plugin and still work, and the plugin's release does not advance the Windows or Android version. When a user reports "version mismatch", ask which product they mean.

## Where to start

Users describe symptoms and wishes, not channels. Match the request, then read only what it needs.

| The user says | Start with | Then |
|---|---|---|
| "My phone can't connect" | `GET /remote/control` for `state` and `errorCode`, and the log | The channel section in [channels.md](references/channels.md); check LAN vs remote first — they fail independently |
| "Read the diagnosis for me" | `GET /diagnostics`, its `checks` and `report` | [diagnostics.md](references/diagnostics.md#connection-diagnostics) for what each reason means and what the computer cannot measure |
| "Help me set up remote access" | [Choosing a channel](#choosing-a-channel) | Write the configuration through the API ([management-api.md](references/management-api.md#per-channel-configuration)), then pair |
| "Pair my new phone" | Ask whether the phone is at hand **first** | Open a window ([management-api.md](references/management-api.md#pairing)), put the QR in the reply, give the complete `pairUrl` ([pairing.md](references/pairing.md#pairing-codes)) |
| "Which channel should I use?" | [Choosing a channel](#choosing-a-channel) | State the trade-off instead of picking silently |
| "Turn remote access on/off" | `POST /remote/control` | The switch is persisted; readiness is a separate question ([management-api.md](references/management-api.md#channels-and-switching)) |
| "Use a different relay for iroh" | `POST /remote/iroh/relay` | The relay is a channel setting, not a pairing one; the accepted URL shape is in [channels.md](references/channels.md#iroh) |
| "Update the iroh sidecar / DSH Mobile relay is disabled" | `GET /remote/control` (`providers.iroh.component`) | Check `updateAvailable`, `version`, `targetVersion` and `previousVersion`; let the user click **Update official component** or explicitly confirm `POST /remote/iroh/component/install` (`{confirm:true}`) |
| "I lost my phone, cut it off" | `GET /remote/devices` to find it, then `POST /remote/devices/revoke` | Revoking deletes the record and drops its live connections immediately ([pairing.md](references/pairing.md#revoking)) |
| "My phone gets no notifications" | [Web Push](#web-push-notifications) | Stable HTTPS, Apple Home Screen vs. Android Chrome candidate vs. independent App task reminders |
| "Some third-party plugin doesn't work on the phone" | `GET /remote/websocket-paths` and `GET /remote/websocket-paths/blocked` | Allow the exact path with `POST /remote/websocket-paths` ([management-api.md](references/management-api.md#per-channel-configuration)) |
| "The page looks broken on the phone" | Try the page with `?frontend=stock` appended | If that fixes it, the mobile boot rewrite is involved, not the channel |
| "How do I update the plugin?" | `GET /release` reports `installedVersion`, `latestVersion`, `updateAvailable` | Let the user run the update; never call `/release/update` yourself |
| "Is my app too old?" | [Other clients](#other-clients-and-version-floors) | Plugin and client versions are independent tracks |

## Further detail

- Public bilingual documentation: [Chinese site](https://dsh-mobile.saya.work/), [English user guide](https://dsh-mobile.saya.work/en/guide/), and [documentation index](https://dsh-mobile.saya.work/docs/) (English under `/en/docs/`)
- Channel fields, states and every error code: [channels.md](references/channels.md)
- Every management route, its body and its errors: [management-api.md](references/management-api.md)
- Pairing internals, device store and cookie attributes: [pairing.md](references/pairing.md)
- Log line fields and the diagnostic checks: [diagnostics.md](references/diagnostics.md)
