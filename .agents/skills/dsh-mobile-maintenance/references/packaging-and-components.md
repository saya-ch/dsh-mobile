# Packaging and components

The main package, its optional per-platform packages and the components it downloads are separate artifacts with
separate release paths, and each failure has its own evidence. Adapting to upstream behavior and client props belong
to [Compatibility and upstream](compatibility-and-upstream.md); the error codes an installer reports stay with the
installer described here.

## Bundled binaries and the package they live in

A native helper shipped inside the main tarball costs every user the size of every
platform: three Funnel helpers made the plugin 74.6 MB unpacked, and adding macOS
would have taken it past 110 MB. They are now one optional package per target
(`dsh-mobile-funnel-<platform>-<arch>`) listed in `optionalDependencies`, so npm reads
`os`/`cpu` and installs only the one this machine runs. Two consequences matter when
touching this:

- The main package must never name a platform package that is not published yet, so
  the release publishes all of them before `dsh-mobile` itself; [check-mobile-release.mjs](../../../../scripts/check-mobile-release.mjs) asserts that
  `optionalDependencies`, each package's `name`/`version`/`os`/`cpu`/`files`, and the
  binary's executable header all agree, and refuses binaries left in the main tarball.
- A binary unpacked from a Windows working tree keeps mode 644, which Linux and macOS
  cannot execute; the POSIX files are committed `100755` and `funnel.ts` restores the
  bit before spawning, because a package published without it fails only on the
  platforms whose users cannot easily rebuild it.

Verify a cross-built executable by its header, not by its name: the Funnel build
rejects a Mach-O whose CPU type is the other architecture, since a swapped pair would
otherwise publish a package that cannot run on the machine it names. `bin/` is a
development fallback kept for a checkout that builds there; it is no longer published.

## Source, package and live installation are separate

When moving a host dependency to optional peers, install the tarball in an empty directory outside the checkout
and run [the CLI](../../../../src/cli.ts) with `--help` before testing a DSH profile. A value import from the host
extension service can pull Cordis into the standalone CLI even when only [ID validation](../../../../src/extension-id.ts)
is needed. Set `DSH_HOME` to a fresh fixture before exercising any command that writes files. The CLI uses the
user's home independently of the working directory.

`npm ci` workspace links can hide a distribution defect. Test `npm pack` output installed into an owned profile, and verify the actual Host and Client selected by DSH. Preserve the question-card component's identity and independent off/on behavior; disabling it must dispose listeners/styles rather than leave hidden state behind.

Node can resolve an installed npm dependency that the browser's DSH module loader cannot supply. Bundle browser-used runtime libraries explicitly, keep DSH-supplied peers external, and inspect the final imports. [The client bundle gate](../../../../scripts/check-client-bundle.mjs) rejects unbundled runtime imports; a source unit test alone cannot validate module registration in the packed browser.

The embedded `packages/question-fixes` component is private and belongs to the main plugin artifact. The relative file entry in `cordis.patch.yml` is anchored by DSH to the installed bundle directory. Keep the component manifest, Host, Client and license inside the tarball. Do not restore a private `file:` dependency plus nested `bundledDependencies` that depends on pnpm's linker layout, or assume a public package subpath is discoverable as a DSH client module.

Use `scripts/packed-profile.mjs`, `scripts/check-packed-profile.mjs`, `scripts/check-companion-package.mjs` and `scripts/smoke-plugin-installation.mjs`. The live smoke covers the plugin-manager operation, persisted bundle, DSH-selected Host/Client and component toggle. An upgrade can legitimately return `restart-required`; restart only the owned fixture before completing acceptance. Keep a fresh-install failure distinct from that upgrade result.

An installed companion file can still be absent at the path an old Host tries to load. DSH
`0.1.1-rc.2` resolves the relative `dsh-ui-fixes` entry from the web profile. The upstream patch
parser gained bundle-relative anchoring in
[`5f60e50d71`](https://github.com/deepseek-ai/deepseek-harness/commit/5f60e50d71).
Use [the isolated reproduction](../../../../scripts/repro-legacy-question-loader.mjs) with the legacy
Host and a verified plugin tarball. Keep the embedded component and its own client discovery intact
when investigating a Host outside the boot matrix.

For installation/upgrade fixes, cover hoisted and isolated pnpm, a fresh install and an existing published installation. Old nested files may remain after an upgrade; verify the new artifact is selected rather than deleting user installation directories. For a market-install report, test a registry package spec as well as a local tarball; the loopback registry fixture supplies the same real artifact without publishing it.

When converting an existing `link:` dependency to an archive, a successful `pnpm add` can update the manifest specifier while retaining the old link resolution. Inspect the lockfile resolution, selected filesystem target and installed manifest together; a targeted `pnpm update` can re-resolve the requested archive without changing unrelated dependencies. A package-manager store-format mismatch is a separate installation failure: preserve recoverable dependencies and align the profile's toolchain rather than changing the global store, clearing user data or granting an incompatibility exemption.

For iroh installation, a busy Windows rename can interrupt promotion after the previous version was moved aside. [Component publication](../../../../src/iroh-component.ts) passes the verified staging directory to `replaceManagedDirectory` so retries recheck parents and rollback can restore the previous directory without an empty destination in the way. Check transient contention, exhausted retries and backup retention on failed restoration in [the promotion tests](../../../../tests/iroh-component-rename-retry.test.ts). Preserve path-specific cleanup warnings and check [cleanup failures](../../../../tests/component-cleanup-failure.test.ts) when changing the removal callback.

## Native components ship from their own repositories

The iroh host binary is not built from this repository. `native/iroh-host` and `native/iroh-core` here are a copy; the published `dsh-mobile-iroh` package is built from the separate `saya-ch/dsh-mobile-iroh` repository, whose `host/` and `tether-core/` sources are the ones compiled into the binaries the plugin downloads. An edit to `native/iroh-host` therefore changes nothing a user receives until it is also carried into that repository and a new component version is published and re-pinned.

This matters most for release notes. `CHANGELOG.md` for 0.8.15 credited `phone-sim` with reporting the rendezvous path discovery knew, but that change (`bf281bb`) only ever reached this repository's copy; the released alpha.1 and alpha.2 binaries still print the older message. Downloading the pinned artifact and searching it for the new string is what settled it. Before crediting a `native/iroh-host` change as shipped, confirm it is in the bytes the pin names — the pin is verified by size and SHA-256, so a component built from different source is otherwise undetectable.

The Funnel helper does not have this problem: `native/funnel-host` is the source `scripts/build-funnel-host.mjs` compiles into `packages/funnel-*`, and CI rebuilds it to prove the committed binaries reproduce. The distinction is which repository the published artifact is built from, not whether a component is vendored.

When a component changes, reconcile the two copies deliberately: decide which side owns the change, land it there, publish a component version, re-pin, and only then describe the behaviour as released. `scripts/check-iroh-component-pins.mjs` proves the pins match the published bytes but cannot tell which source produced them.

## Nested components need a package specifier to show display metadata

The embedded components are inserted by file path and the plugin manager rendered their row titles as `file:///…/index.mjs`. The cause is the first line of `readPluginMeta` in `@deepseek-ai/dsh-app-boot`: `barePackageName(specifier)` returns `undefined` for any specifier beginning with `.`, `/`, `\`, `#` or containing `:`, and the function returns immediately — a file path can never carry package metadata, so the title falls back to the module specifier (`rowText` in `@deepseek-ai/dsh-client-ui-plugin-manager`).

Exporting `name` from the component module does **not** help. That identifier is the Cordis plugin name; the plugin manager never reads it. The bundled providers such as `@deepseek-ai/dsh-skill-badge` export `name` for Cordis, not for display.

**A subpath gives a readable title only to a component that ships no client module.** The client-modules registry keys each entry by the package it resolves to, so a `dsh-mobile/...` subpath resolves to `dsh-mobile` and a component's own `dsh.client` is never discovered — its bundle stops being served while the panel keeps reporting the plugin as running. This is not hypothetical: renaming the question-card entry to a subpath made every browser-boot lane fail with `DSH client discovery did not select the packed question-card component`.

Two shapes therefore coexist, and the choice is not a style preference:

| Component | Entry | Title |
| --- | --- | --- |
| Host-only, no `dsh.client` (the bundled skill) | package subpath, e.g. `dsh-mobile/mobile-skill` | readable, from its locale |
| Ships a client module (the question-card fix) | file path, e.g. `./packages/question-fixes/lib/index.mjs` | the module path |

For the subpath shape:

1. Main `package.json` exports the entry and **every** locale file (`./mobile-skill`, `./mobile-skill/locale/en.json`, `./mobile-skill/locale/zh.json`). `dictionariesOf` reads the whole locale directory with `readdirSync` and resolves each filename individually, so a partially exported locale directory throws and the row loses its metadata entirely.
2. The component ships `locale/{en,zh}.json` shaped `{"meta":{"title":…,"description":…}}`. `title` is required: the fallback is `manifest.name`, which is not read for a subpath specifier (`manifestPath` is only read when the specifier equals the package name), so a component without a locale title still shows the specifier.
3. `cordis.patch.yml` names the subpath for that component and the file for the other one.

The patch `id` is independent of the specifier, so activation keys, configuration and bookmarks survive a change of either. Before converting a row, check whether the component declares `dsh.client`; the packed browser-boot smoke is the gate that catches a wrong choice, so run it rather than only opening the panel.

## The bundled access skill is a live contract, not documentation

`packages/mobile-skill` is shipped to the agent as the DSH Mobile access contract. It states the component
versions, the Windows client version, the Android floor, the channel list, the management API shapes and the
pairing and diagnostic procedures. It goes stale in two ways, and both are user-visible:

- A number it states moves on another track. The Windows client version comes from the client project file, the
  Android floor from the plugin source and the component versions from the component constants. `npm run
  check:mobile-skill` compares exactly those, so a stale number there is a build failure rather than a silent
  drift.
- A shape it describes changes upstream. A renamed or re-signatured RPC, a moved endpoint or a removed route
  leaves the agent following a contract that no longer answers, and the user sees a failed file view or a
  silently ignored optimization instead of a diagnostic.

The plugin version is deliberately not one of those numbers: a client can be behind the plugin and still work,
so the skill must not present the plugin version as the client version.

Each fact has one owning file. `access.md` is the entry and the summary; the four references under
`references/` are the single source for detail. A fact stated twice is not updated until both places are.

| Changed surface | Owning file | Section |
| --- | --- | --- |
| Route path, request body, response shape, error code | `references/management-api.md` | Reading state, Channels and switching, Per-channel configuration, Pairing, Error shape |
| Channel field, config file, state and error codes | `references/channels.md` | the channel's own section |
| Pairing code, device store, cookie, descriptor fields | `references/pairing.md` | Pairing codes, Device store, Cookies, The iroh descriptor |
| Log line, diagnostic check and reason | `references/diagnostics.md` | Log file, Connection diagnostics, Diagnosing from evidence |
| Component version and platform targets | `references/channels.md` | each Component section, gated by `check:mobile-skill` |
| Client versions, floors and the entry summary | `access.md` | Other clients and version floors, gated by `check:mobile-skill` |

`npm run check:mobile-skill` enforces:

- Per-section component versions and bidirectional platform targets for all 6 components (including Caddy and Funnel).
- `access.md` client versions and floors (including the Windows client version from `DshMobile.Win.csproj` and `MINIMUM_ANDROID_APP_VERSION` from `src/version.ts`).
- Recursive key-set parity between `packages/mobile-skill/locale/en.json` and `packages/mobile-skill/locale/zh.json`, plus matching `package.json` exports for every locale file.
- The `packages/mobile-skill/index.mjs` `path` and description contract.
- Dynamic reachability of every reference file under `packages/mobile-skill/references/`.
- `LOCAL_ADMIN_PREFIX` route sync, `DiagnosticReason` sync and `REMOTE_ERROR_GUIDANCE` sync against the owning TypeScript modules.

When packaging or changing `dsh.dataDirs` in `package.json`, keep credentials, pairing stores and TLS/remote state in `exclude`; see [Runtime and connectivity](runtime-and-connectivity.md#error-propagation-child-process-encoding-and-data-directories). For the Windows client sidecar pin alignment across plugin, client and manifest, run `node scripts/check-windows-sidecar-pin.mjs`.

When an upstream version changes an RPC signature, an endpoint or a configuration shape, update the bundled skill
in the same change, before the release that ships the new call: change the owning reference first, then the summary line in
`access.md`, then the "Where to start" row if the entry point moved. Do not leave the old shape in place and do not
claim compatibility for an upstream version the plugin has not been checked against: the current support window
is the rolling upstream policy, and a version outside it is unsupported until the matrix covers it.

## A component download can fail in the antivirus

A Defender signature update can start flagging an official component binary. The name is not stable — this has
been seen as `Trojan:Win32/Suschil!rfn` (the `!rfn` suffix marks a failed-report heuristic, not a family) and as
`PUA:Win32/FRProxy` for the FRP release — so do not match on the name. Match on the shape: the installer reports
`tar.exe: Error opening archive: Failed to open '…\frp.zip'`, the archive is present at the right byte count,
and reading it fails with "the file contains a virus".

The [installer](../../../../src/frp-component.ts) verifies the download hash before staging the archive.
Check which command failed and whether the staged file could be read. An open handle alone proves little
on Windows, so `archiveIsRefused` reads four bytes. A refused read can indicate permissions or system policy.
A readable archive can still fail listing, extraction can fail after a successful listing, and the extracted
program can fail its version check. The [tool regressions](../../../../tests/frp-component-tools.test.ts)
separate these stages and check that command lines, paths and stderr stay out of the reported error.
Check permissions, system logs, tool availability and disk space as appropriate. Keep the hash checks intact.

**A fixture's path is not the product's path.** The first version of the FRP guide told people to exclude
`%TEMP%`, because that is where the *failing test* keeps its state: the test passes a `mkdtemp` directory as
`stateDirectory`, while the plugin derives it from the profile. Adding `%TEMP%` would have changed nothing for
the person following the guide. When writing a path into user-facing instructions, trace it from the production
construction site, not from the test that reproduced the failure.

The related maintenance lesson: **purging a component is destructive and may not be reversible on the spot.** `POST /api/mobile-access/remote/<channel>/component/purge` deletes the binary and, for FRP, the configuration and the self-signed certificates too. Purging to clear test configuration cost an installed component that could not be reinstalled until the antivirus exclusion was added. Clear test state with a narrower operation where one exists, and confirm the environment can reinstall before removing a working component.

## Windows MSI and CAB extraction

An MSI administrative install (`msiexec /a`) is not ordinary archive extraction: it can execute installer actions and create protected child ACLs that the calling account cannot read or remove. For portable components, keep extraction in the caller-owned staging directory through read-only database/CAB access, not elevation, ownership takeover or global ACL changes. [The Windows cpolar reader](../../../../src/windows-msi-extract.ts) never starts installer actions; [native fixture checks](../../../../tests/cpolar-readonly-msi.test.ts) and `smoke:cpolar-component` verify the resulting executable and cleanup without running it. Stage-specific errors must retain safe exit/timeout details without raw commands, paths or output.

Read the pinned ZIP through Unicode-aware .NET paths into a single new MSI file, not a general archive destination. Bound entry count, declared and actual copied bytes, reject links/unsafe entry names, and close all streams. CAB extraction uses the Unicode `SetupIterateCabinetW` callback to select one verified member in a fresh directory; reject continuation, duplicate matches, incorrect sizes and callback errors. Windows system tar/expand commands and ANSI path handling differ; native smoke must keep Unicode staging paths rather than substituting ASCII to pass. Fixed PowerShell scripts use environment data and named streams, never the automatic `$input` variable, which can wait for subprocess stdin.

## The deploy tier, measured on a real host

`src/vps-deploy.ts` is covered by unit tests that assert the generated script, the pinned host keys and the argv;
none of that runs the script. The first execution on a fresh Debian 13 host (2 vCPU, 50 GB, 2 Mbps) settled what
the tests cannot:

- **The script is self-sufficient when the archive is not uploaded.** `DSH_MOBILE_FRP_ARCHIVE` is optional; without
  it the script curls the pinned release and verifies the same SHA-256 the client would have. Running
  `vpsDeploymentScriptForTesting(settings)` on the host exercises the real path without the panel.
- **Both tiers work on trixie.** Cloudsmith's Caddy source resolves, `apt-get install -y caddy` succeeds, and the
  pinned `certbot==5.8.0` installs in a venv. `--preferred-profile` dates from certbot 4.0.0 and `--ip-address`
  from 5.3.0, so both flags are valid at the pin.
- **The certificate tiers differ by an order of magnitude.** `public-ip-cert` produced a Let's Encrypt certificate
  with `SAN = IP Address: <host>` valid for **7 days**, renewed by a daily `dsh-mobile-cert-renew.timer`; the
  hostname tier delegates to Caddy and yielded **90 days** with no timer of its own. Prefer the hostname tier when a
  name is available — it is less machinery for four times the validity.
- **An IP-SAN certificate verifies normally** against the Windows trust store. "IP certificates are awkward" is
  not a reason to refuse the tier; measure it.
- **`proxyBindAddr = "127.0.0.1"` is deliberate**, not a defect: frps binds proxy ports to loopback and Caddy fronts
  them. A reader who wants `attach` + `self-signed` (TLS passed through frps on its own port) needs a *different*
  frps configuration; changing the deployed one breaks the tier that is running.
- **The chain proves out.** With frpc on the host against `127.0.0.1:7000` and a throwaway listener, an outside
  request to the public hostname returned that listener's body — Caddy → frps `vhostHTTPPort` → frpc → local
  service, with the proxy routed by the `customDomains` the client generated.

Two mistakes worth not repeating:

1. **`%TEMP%` is not where the component lives.** See the antivirus section above.
2. **`nohup ... &` inside `exec_command` reports success before the child is detached**, so a check can run against
   a port nothing is listening on and read the failure as a product defect. `systemd-run --unit=...` gives a unit
   whose `is-active` means what it says. The same suspicion applies to `setsid` without a recorded pid.

## The attach tier, measured

`attach` + `self-signed` was verified on a real host with its own frps instance (public proxy binding, a control
port separate from the deploy tier's, `allowPorts` narrowed to the one public port), a local TLS listener standing
in for the gateway's 3443, and the generated frpc. A client connecting to the public TCP port received the local
self-signed certificate (`CN=local-gateway-verify`), not the public one — which is the whole contract of the tier:
frps forwards bytes and the machine's own ingress terminates TLS.

Two things to carry forward:

- **The tier needs a different frps than the deploy tier.** The deploy tier binds proxies to `127.0.0.1` behind
  Caddy on 443; attach needs a publicly bound proxy port. One frps cannot serve both without weakening the deploy
  tier, so verify attach with its own instance rather than editing the running one.
- **`createFrpAttachFrpcToml` returns a preview with the token masked as `***`.** The real file is written
  separately by the plugin. Using the preview as the artifact fails with
  `token in login doesn't match token from configuration` from frps — which reads as a credential or server fault
  and is neither. The same caution applies to any preview helper: check whether it redacts before shipping its
  output anywhere.
