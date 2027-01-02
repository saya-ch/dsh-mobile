---
name: dsh-mobile-plugin
description: >-
  Diagnose DSH Mobile plugin startup, missing modules or drawer switches after a DSH upgrade,
  stale hot reload (HMR), npm tarball installation failures and missing native components or
  execution permission errors. Use for React props, optional services, plugin compatibility,
  DSH desktop Mobile Access panel, dsh.dataDirs, origin-proxy.ts error wrapping, bundled
  mobile-skill/locale, packaging and component delivery. Route live pairing and tunnel failures to connectivity.
  用于插件启动与热重载、DSH 升级兼容、桌面管理面板、dsh.dataDirs、内置访问技能与 locale、npm 打包安装、组件下载与 MSI 提取。
---

# DSH Mobile plugin compatibility and installation

**Keep this skill current.** Follow the [shared update rules](../dsh-mobile-maintenance/SKILL.md#keep-this-skill-useful) when an authorized change affects this guidance.

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once per task. For React props, optional services and other API changes, start with [upstream compatibility](../dsh-mobile-maintenance/references/compatibility-and-upstream.md). Choose the section that fits the failure.

## Upstream compatibility

- Missing feature or startup failure after an upgrade? [Identify the loaded implementation](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#identify-the-loaded-implementation) in the affected profile.
- For changed host APIs, `workspaceFiles` shapes or viewer and history invariants, check [adapt to upstream behavior](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#adapt-to-upstream-behavior) and [viewer identity across Host generations](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#check-viewer-identity-across-host-generations).
- A React prop or optional service behaves differently across hosts? Check [client props and the host's React version](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#client-props-and-the-hosts-react-version) and [scoped optional services](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#scoped-optional-services).
- A request observer or a persisted source check misbehaves? [Passive request observers and persisted-source checks](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#passive-request-observers-and-persisted-source-checks) explain when a check must survive a restart.
- Stale client after editing? Trace [hot reload](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#make-a-change-take-effect-without-restarting-dsh) through the live registry.
- Matrix or supported DSH release window? Follow [rolling upstream version support](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#rolling-upstream-version-support).
- Older phone engines are covered by [older WebViews](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#older-webviews).
- Lost error codes, shared error identities or CP936 stderr encoding? See [error propagation, child-process encoding and data directories](../dsh-mobile-maintenance/references/runtime-and-connectivity.md#error-propagation-child-process-encoding-and-data-directories).

## Packaging and components

- For a missing Funnel helper or platform package, inspect [bundled binaries and the package they live in](../dsh-mobile-maintenance/references/packaging-and-components.md#bundled-binaries-and-the-package-they-live-in).
- Works in the checkout but fails after installation? Compare [source, package and live installation](../dsh-mobile-maintenance/references/packaging-and-components.md#source-package-and-live-installation-are-separate).
- Components that ship from their own repositories are covered by [native components ship from their own repositories](../dsh-mobile-maintenance/references/packaging-and-components.md#native-components-ship-from-their-own-repositories).
- Component display title missing in Plugin Manager? Check [nested components need a package specifier to show display metadata](../dsh-mobile-maintenance/references/packaging-and-components.md#nested-components-need-a-package-specifier-to-show-display-metadata).
- The bundled access skill in `packages/mobile-skill` is the agent-facing access contract: keep it in sync and run `npm run check:mobile-skill`; see [the bundled access skill is a live contract, not documentation](../dsh-mobile-maintenance/references/packaging-and-components.md#the-bundled-access-skill-is-a-live-contract-not-documentation).
- The `/mobile` customization guide in `src/mobile-guide.ts` is the agent-facing customization contract: keep it aligned with customization limits, extension Host/Client APIs and published mobile DOM markers, and run `npx vitest run tests/mobile-guide.test.ts`; see [custom assets and page extension workers](../dsh-mobile-maintenance/references/mobile-presentation.md#custom-assets-and-page-extension-workers).
- Download refused, blocked or failed version check? Check [a component download can fail in the antivirus](../dsh-mobile-maintenance/references/packaging-and-components.md#a-component-download-can-fail-in-the-antivirus).
- Portable Windows cpolar MSI/CAB read-only extraction? Check [Windows MSI and CAB extraction](../dsh-mobile-maintenance/references/packaging-and-components.md#windows-msi-and-cab-extraction).
- For VPS setup, choose [the deploy tier, measured on a real host](../dsh-mobile-maintenance/references/packaging-and-components.md#the-deploy-tier-measured-on-a-real-host) or [the attach tier, measured](../dsh-mobile-maintenance/references/packaging-and-components.md#the-attach-tier-measured).

For a paired device with a missing drawer switch, check the live Host graph and packed client before changing the App. For live provider failures, check [connectivity](../dsh-mobile-connectivity/SKILL.md). Follow the affected surface for [Android and mobile UI](../dsh-mobile-android-ui/SKILL.md), [Windows](../dsh-mobile-windows/SKILL.md), [testing and CI](../dsh-mobile-testing-ci/SKILL.md) or [collaboration and releases](../dsh-mobile-collaboration-release/SKILL.md).
