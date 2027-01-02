# Logs and diagnostics

## Log file

`<state>/logs/dsh-mobile.log`. One JSON object per line:

```json
{"timestamp":"<ISO 8601>","level":"info|warn|error|debug","logger":"dsh-mobile","message":"<text>"}
```

`logger` is always `dsh-mobile` — this is the plugin's log, not DSH's. The file rotates to `dsh-mobile.log.1` at 5 MiB, keeping one generation. Writes are `0600` and refuse symlinks. If the file cannot be written the sink disables itself, prints a warning, and other logging continues.

Diagnostic payloads are JSON **inside the message string**, because the plugin logs `'http failure %s', JSON.stringify(entry)`.

## `http failure`

Four mutually exclusive shapes, plus an optional `suppressed` count:

| `kind` | Fields | Meaning |
|---|---|---|
| `parser` | `status` 400/408/431, `code` | Malformed or oversized request. `ERR_HTTP_REQUEST_TIMEOUT` → 408; `HPE_HEADER_OVERFLOW` → 431; everything else 400, unknown codes become `other`. |
| `transport` | `code` = `ECONNRESET` / `EPIPE` / `ETIMEDOUT` / `ERR_STREAM_PREMATURE_CLOSE` | Connection-layer failure. **No HTTP status** — this is not a 400 and does not indicate a malformed request. |
| `target` | `status` 400, `code` `bad_request` | Invalid request target (URL shape). |
| `upstream` | `status` 4xx/5xx, `method` POST, `path` `/api/session/prompt` | An authenticated prompt was rejected by DSH. Only this route is sampled. |

`suppressed` counts occurrences skipped since the last recorded line of the same kind.

## `auth failure`

`{kind: 'authorize'|'csrf', status, method, path, sessionCookie, csrfHeader, csrfCookies, origin?, site?, device?, suppressed?}`

`path` is either one of the 12 exact allowlisted paths in `src/auth-failure-log.ts` — `/`, `/index.html`, `/api/session/prompt`, `/api/events.mux`, `/api/events.host`, `/api/remote.mux`, `/mobile-access/compat.js`, `/mobile-access/mobile-layout.js`, `/mobile-access/custom.js`, `/mobile-access/custom.css`, `/mobile-access/client-modules`, `/mobile-access/events` — or a fixed category prefix: `/api/*`, `/plugins/*`, `/assets/*`, `/mobile-access/extensions/*`, `/mobile-access/*`, or `/*`. Revisioned compatibility bundles matching `/mobile-access/compat-<64hex>.js` normalize to `/mobile-access/compat.js`. Raw request paths and query strings are never logged. `device` is the first 8 characters of an authorized device id.

## `upstream auth`

`{sequence, outcome, stage, durationMs, status?, suppressed?}`

- `outcome`: `accepted`, `target-unavailable`, `invalid-target`, `unexpected-status`, `invalid-cookie`, `timeout`, `transport-error`.
- `stage`: `target` → `request` → `response` → `cookie`.
- `status` is the **upstream** HTTP status, not what the phone saw.

At the `target` stage, `target-unavailable` means DSH supplied no authenticated URL. `invalid-target` means the URL failed validation.

`accepted` means the gateway successfully authenticated to DSH. A browser still seeing a login page after that points at browser cookies, not at DSH.

## `slow api`

`{kind: 'api', method, path, status, durationMs, suppressed?}` for proxied API responses taking at least 3000 ms. `path` is a fixed first-segment category; query strings are dropped. `status: 0` means no response headers were sent (the client gave up).

## Sampling

Every class keeps a 30-second window per kind, recording the first occurrence immediately and counting the rest into `suppressed`. **No line does not prove no event**, and a `suppressed` count is not the real failure total.

## Connection diagnostics

`GET /api/mobile-access/diagnostics` returns:

`{version, generatedAt, overall, versions, summary, checks[], report, coverage}`

`overall` is `ok`, `attention` or `error`. `coverage` states `measuredFrom: 'computer'` and lists `phone`, `authenticated-page`, `resources`, `websocket` as **unverified**. A green report therefore does not mean the phone works.

### Checks, in order

| id | What it reports |
|---|---|
| `versions` | Plugin, DSH and minimum Android app version |
| `remote-plugin-conflict` | Another plugin owns the page transport |
| `plugin-inspection` | Whether page injection could be read |
| `network` | LAN setup state, chosen interface, unavailable/fixed network |
| `lan` | LAN listener up or off |
| `firewall` | Windows rules present and enabled (read-only probe) |
| `remote-service` | Remote channel running and ready |
| `remote-dns` | DNS classification: public, tailnet, fake-IP, private, mixed, unknown |
| `remote` | Per-channel readiness, or the controller error with `facts.controllerCode` |
| `phone-network` | Always `unknown` — the computer cannot measure it |

Remote health probing runs for a running, ready, non-`origin`, non-`iroh` channel with an `origin`, by requesting `<origin>/mobile-access/health` (6 s budget). If a direct attempt fails and a proxy is configured, it retries through the proxy.

**Self-signed FRP exception:** when `frp` is running in `self-signed` ingress mode, diagnostics replaces the standard health probe with a pinned probe to `<origin>/mobile-access/discovery` (5.5 s timeout), pinned to the local ingress CA (`readFrpIngressTrustAnchor`), with no proxy retry (`pinnedFrpProbe` in `src/plugin.ts`).

When `frp` reports `errorCode === 'frp_config_verify_failed'`, diagnostics refreshes the component status and refines `facts.controllerCode` to `frp_component_launch_failed` or `frp_component_verify_failed` when the executable inspection fails (`src/diagnostics.ts`).

### Diagnostic reasons (all 38 `DiagnosticReason` literals)

| Reason | Meaning |
|---|---|
| `versions-current` | Versions check reporting plugin, DSH and minimum Android app version |
| `lan-setup-required` | Managed LAN setup has not been completed yet |
| `network-unavailable` | The saved LAN network interface is currently unavailable |
| `network-interface` | LAN is following the named OS interface |
| `network-fixed` | LAN uses a fixed network configuration |
| `lan-ready` | The LAN gateway listener is up on the computer (phone reachability unverified) |
| `lan-off` | The LAN gateway is currently turned off |
| `firewall-ready` | Both Windows LAN firewall rules are present and enabled |
| `firewall-missing` | One or both Windows LAN firewall rules are missing or disabled |
| `firewall-unknown` | The plugin was not permitted to read Windows firewall state |
| `firewall-inactive` | LAN is off, so Windows firewall rules were not checked |
| `remote-off` | The selected remote channel is turned off |
| `remote-ready` | The computer-side egress probe reached the remote endpoint |
| `remote-origin-ready` | `origin` private HTTP backend is up; public HTTPS/WebSocket unverified |
| `remote-iroh-ready` | `iroh` sidecar and loopback TLS gateway are ready; phone reachability unverified |
| `remote-iroh-relay-unreachable` | `iroh` is ready, but the configured relay is unreachable (degradation hint) |
| `remote-rate-limited` | The remote endpoint returned HTTP 429 during the probe |
| `remote-fake-ip` | System DNS returned a proxy fake-IP and the probe failed (not proof of public outage) |
| `remote-unreachable` | Remote probe failed without a more specific stage |
| `remote-needs-login` | Tailscale Funnel is waiting for browser login |
| `remote-connecting` | The remote channel is starting or connecting |
| `remote-controller-error` | Remote channel failed; see `facts.controllerCode` (includes FRP component refinement) |
| `remote-service-ready` | The remote provider reports its local service is ready |
| `remote-tailnet-shadowed` | Funnel DNS resolves to a tailnet address, which Funnel-only rejects locally |
| `dns-public` | System DNS classified the remote host as a public IP |
| `dns-tailnet` | System DNS classified the remote host as a tailnet IP |
| `dns-fake-ip` | System DNS classified the remote host as a proxy fake-IP range |
| `dns-private` | System DNS classified the remote host as a private/LAN IP |
| `dns-mixed` | System DNS returned addresses spanning multiple classifications |
| `dns-unknown` | System DNS classification could not be determined |
| `remote-dns-failed` | Remote probe failed during DNS resolution |
| `remote-connect-failed` | Remote probe failed establishing the TCP connection |
| `remote-tls-failed` | Remote probe failed during TLS handshake or certificate verification |
| `remote-probe-timeout` | Remote probe exceeded its time budget |
| `remote-http-failed` | Remote probe received a non-2xx HTTP status |
| `competing-remote-channel` | Another plugin injects `__DSH_REMOTE_CHANNEL_BOOT__` |
| `plugin-inspection-unavailable` | Active page script injection could not be inspected |
| `phone-network-unknown` | Always emitted — the computer cannot verify the phone network |

## Diagnosing from evidence

| Observation | Conclusion | What it does not tell you |
|---|---|---|
| `parser` + `ERR_HTTP_REQUEST_TIMEOUT` | The whole request took longer than the receive deadline (5 minutes by default) | Not that the model is slow; not that upstream rejected anything |
| `parser` + `HPE_HEADER_OVERFLOW` | Request headers exceeded the budget | Which side sent them |
| `transport` + `ECONNRESET` | Connection reset | **Not** a 400; not a request-format problem |
| `auth failure` `sessionCookie: false` | The browser sent no session cookie | Not that the password or pairing is wrong |
| `auth failure` `kind: csrf` | Session present, CSRF header missing or wrong | Not that an attack succeeded |
| `upstream auth accepted` | The gateway authenticated to DSH | Not that the page, assets or WebSocket work |
| `upstream auth` `stage: response` | Token exchange returned an unexpected status | Not that session data is corrupt |
| `slow api` ≥3000 ms | The proxied request waited | Not where the latency was introduced |
| No `iroh_tls_*` code anywhere | Expected: iroh collapses TLS failures into `gateway_start_failed` | The specific TLS cause, which is only in the log text |

## What cannot be measured from here

The computer cannot verify the phone's network, the authenticated page in the phone's browser, resource loading, or WebSocket behaviour. Say so instead of presenting a computer-side check as end-to-end verification.
