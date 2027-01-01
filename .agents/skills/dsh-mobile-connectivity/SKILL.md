---
name: dsh-mobile-connectivity
description: >-
  Diagnose DSH Mobile LAN and remote access, iroh, FRP, Caddy managed origin, TLS, rejected
  pairing codes, reconnect loops, provider switches, tunnel failures, blocked websocket-paths
  and gateway configuration edits that fail to take effect. Use for runtime connection state,
  authorization, pairing formats, Web Push/APNs, iroh relays and dsh.dataDirs boundaries.
  用于局域网与远程通道排查、iroh/FRP/Caddy/TLS、websocket-paths 放行、配对码、重连、配置生效、Web Push/APNs 推送与 dsh.dataDirs。
---

# DSH Mobile connectivity and pairing

**Keep this skill current.** Follow the [shared update rules](../dsh-mobile-maintenance/SKILL.md#keep-this-skill-useful) when an authorized change affects this guidance.

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once per task. Identify the affected device, provider and access path before choosing a section.

- A saved computer connects over LAN but fails remotely, or a tunnel drops after switching providers. Check [connection ownership, reconnects and security](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#connection-ownership-reconnects-and-security) for authorization, reconnects, cancellation and late events.
- A public URL loads slowly or the workspace stalls after login. Use [connectivity and remote performance](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#connectivity-and-remote-performance) to locate the failing stage and record which device measured it.
- The panel still shows old settings after a file edit, or a configuration request returns 403. Check [configuration stores](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#configuration-stores-hold-their-file-in-memory) for `auth: 'required'` / owner-principal management API admission and readback procedure.
- A pairing code works on one client but fails on another. Compare [the three strict descriptor parsers plus the panel serializer/field-copier](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#pairing-descriptors-and-strict-parser-parity) (`src/iroh-pairing.ts`, `IrohPairingDescriptor.kt`, `PairingDescriptor.cs`, and `openIrohPairing` in `src/client.ts`) and verify compatibility with saved descriptors.
- An error message loses its code, PowerShell stderr arrives garbled on CP936, or `dsh.dataDirs` allow/deny rules change. See [error propagation, child-process encoding and data directories](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#error-propagation-child-process-encoding-and-data-directories).
- Web Push, iOS APNs loopback admin, Agent Team deferral or iroh relay semantics (published `0.1.0-alpha.5` pin, older `0.1.0-alpha.3`+ upgrade compatibility, and skipped `0.1.0-alpha.4` intermediate). See [Web Push, APNs and two-stage iroh relays](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#web-push-apns-and-two-stage-iroh-relays).
- A relay is switched, or a channel keeps reporting an old URL or error code? The channel facts and their owning reference are in [the bundled access skill](../dsh-mobile-maintenance/references/packaging-and-components.md#the-bundled-access-skill-is-a-live-contract-not-documentation); read `packages/mobile-skill/references/channels.md` for the channel you are changing.
- A diagnostic check or reason changed, or the agent cannot read the current diagnosis? The owning reference is `packages/mobile-skill/references/diagnostics.md`, listed in [the ownership table](../dsh-mobile-maintenance/references/packaging-and-components.md#the-bundled-access-skill-is-a-live-contract-not-documentation).

For FRP, check process creation and readiness first. Use this route for gateway configuration responses such as HTTP 403 and for tunnel handshake, TLS, authorization, timeout or reconnect failures after launch. For missing binaries, archive failures, version checks or a denied executable launch, use [plugin packaging](../dsh-mobile-plugin/SKILL.md). For client-specific symptoms, see [Android and mobile UI](../dsh-mobile-android-ui/SKILL.md) or [Windows](../dsh-mobile-windows/SKILL.md). For flaky checks or release work, see [testing and CI](../dsh-mobile-testing-ci/SKILL.md) or [collaboration and releases](../dsh-mobile-collaboration-release/SKILL.md).
