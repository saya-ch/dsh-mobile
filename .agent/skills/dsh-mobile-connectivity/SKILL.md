---
name: dsh-mobile-connectivity
description: Diagnose DSH Mobile LAN and remote access, iroh, FRP, TLS, rejected pairing codes, reconnect loops, provider switches, tunnel failures and gateway configuration edits that fail to take effect. Use for runtime connection state, authorization and pairing formats. Use plugin packaging for component installation and launch failures.
---

# DSH Mobile connectivity and pairing

**Keep this skill current.** When verified behavior, architecture or a durable requirement changes a maintenance decision, update the owning guidance alongside the authorized change. For a read-only review, report the finding. Link the source or test, replace superseded advice and keep one-off results out of the skill. See [maintenance guidance](../dsh-mobile-maintenance/references/collaboration-and-releases.md#maintain-the-guidance).

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once per task. Identify the affected device, provider and access path before choosing a section.

- A saved computer connects over LAN but fails remotely, or a tunnel drops after switching providers. Check [connection ownership and security](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#connection-ownership-and-security) for authorization, reconnects, cancellation and late events.
- A public URL loads slowly or the workspace stalls after login. Use [remote performance diagnostics](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#connectivity-and-remote-performance) to locate the failing stage and record which device measured it.
- The panel still shows old settings after a file edit, or a configuration request returns 403. Check [configuration stores](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#configuration-stores-hold-their-file-in-memory) for the management API and readback procedure.
- A pairing code works on one client but fails on another. Compare [all four descriptor parsers](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#pairing-descriptors-have-four-strict-parsers) and verify compatibility with saved descriptors.

For FRP, check process creation and readiness first. Use this route for gateway configuration responses such as HTTP 403 and for tunnel handshake, TLS, authorization, timeout or reconnect failures after launch. For missing binaries, archive failures, version checks or a denied executable launch, use [plugin packaging](../dsh-mobile-plugin/SKILL.md). For client-specific symptoms, see [Android and mobile UI](../dsh-mobile-android-ui/SKILL.md) or [Windows](../dsh-mobile-windows/SKILL.md). For flaky checks or release work, see [testing and CI](../dsh-mobile-testing-ci/SKILL.md) or [collaboration and releases](../dsh-mobile-collaboration-release/SKILL.md).
