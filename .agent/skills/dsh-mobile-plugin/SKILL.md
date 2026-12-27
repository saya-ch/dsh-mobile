---
name: dsh-mobile-plugin
description: Diagnose DSH Mobile plugin startup, missing modules or drawer switches after a DSH upgrade, stale hot reload (HMR), npm tarball installation failures and missing native components or execution permission errors. Use for React props, optional services, plugin compatibility, packaging and component delivery. Route live pairing and tunnel failures to connectivity.
---

# DSH Mobile plugin compatibility and installation

**Keep this skill current.** When verified behavior, architecture or a durable requirement changes a maintenance decision, update the owning guidance alongside the authorized change. For a read-only review, report the finding. Link the source or test, replace superseded advice and keep one-off results out of the skill. See [maintenance guidance](../dsh-mobile-maintenance/references/collaboration-and-releases.md#maintain-the-guidance).

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once per task. For React props, optional services and other API changes, start with [upstream compatibility](../dsh-mobile-maintenance/references/compatibility-and-upstream.md). Choose the section that fits the failure.

- Missing feature or startup failure after an upgrade? [Identify the loaded implementation](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#identify-the-loaded-implementation) in the affected profile. For changed host APIs, check [upstream behavior](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#adapt-to-upstream-behavior).
- Stale client after editing? Trace [hot reload](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#make-a-change-take-effect-without-restarting-dsh) through the live registry.
- Works in the checkout but fails after installation? Compare [source, tarball and live installation](../dsh-mobile-maintenance/references/packaging-and-components.md#source-package-and-live-installation-are-separate). For a missing Funnel helper, inspect [platform packages](../dsh-mobile-maintenance/references/packaging-and-components.md#bundled-binaries-and-the-package-they-live-in).
- For `frpc`, distinguish archive reads, extraction, process launch and version checks. Check the executable, permissions and system security logs if launch is denied. If the stage is unclear, inspect process creation and readiness logs. For handshake, TLS, authorization, tunnel timeouts or reconnects after launch, use [connectivity](../dsh-mobile-connectivity/SKILL.md).
- Component name missing or download failing? Check [display metadata](../dsh-mobile-maintenance/references/packaging-and-components.md#nested-components-need-a-package-specifier-to-show-display-metadata) or [download failures](../dsh-mobile-maintenance/references/packaging-and-components.md#a-component-download-can-fail-in-the-antivirus). For VPS setup, choose [deploy](../dsh-mobile-maintenance/references/packaging-and-components.md#the-deploy-tier-measured-on-a-real-host) or [attach](../dsh-mobile-maintenance/references/packaging-and-components.md#the-attach-tier-measured).

For a paired device with a missing drawer switch, check the live Host graph and packed client before changing the App. For live provider failures, check [connectivity](../dsh-mobile-connectivity/SKILL.md). Follow the affected surface for [Android and mobile UI](../dsh-mobile-android-ui/SKILL.md), [Windows](../dsh-mobile-windows/SKILL.md), [testing and CI](../dsh-mobile-testing-ci/SKILL.md) or [collaboration and releases](../dsh-mobile-collaboration-release/SKILL.md).
