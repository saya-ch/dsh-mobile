# Compatibility and upstream behavior

The plugin runs inside a DSH the user installed, and both sides move independently. Start from the implementation that
is actually loaded, then decide whether the observed behavior is the plugin's, upstream's or a client's. Packaging and
distribution - artifact layout, install paths, bundled binaries, the deploy and attach tiers - belong to
[Packaging and components](packaging-and-components.md).

## Identify the loaded implementation

Locate the profile that belongs to the failing application. Official Desktop, community Desktop and DSH Web can have different binaries, profiles and running listeners. Inspect effective patches and installed package resolution rather than assuming the source checkout or most recent build is active. Never free a port by killing every Node process; identify its owning command and use normal shutdown for a user's active DSH.

Typical evidence chains:

| Observation | What to inspect |
| --- | --- |
| A new feature is missing | Runtime plugin version/path, effective bundle entries, served client bytes, frontend module selection and App capability |
| Webpage opens but models/workspaces/logs fail | Host service composition, actual API/WS requests, current upstream consumers and plugin gateway forwarding |
| `directoryPicker` or `mobileAccess` already registered | Duplicate providers and their scopes; reuse/select the existing seam instead of silently forcing a replacement |
| Package installation succeeds but runtime activation fails | Live plugin-manager operation stage/result, loader diagnostics and persisted profile, not only the package-manager exit code; do not assume completed installation was rolled back |
| Component imports from source but not the package | Actual tarball contents, installed Host entry, client package discovery and independently switchable component identity |

Read `src/plugin.ts`, `cordis.patch.yml`, `src/gateway.ts`, `src/client.ts` and the owning tests as appropriate; follow their imports rather than loading the entire tree.

Embedded source-map content does not prove the compiled artifact is unmodified: platform packaging can patch JavaScript without regenerating its map. Before replacing installed Host output, compare the actual old and new bundles and account for downstream-only behavior. Preserve required behavior through a narrow source change with rejection tests rather than silently dropping it or copying a blanket trust bypass. For NAS administration, the [delegated gateway guard](../../../../src/gateway.ts) must receive the same explicit management networks as the authenticated outer route; the [plugin regressions](../../../../tests/plugin.test.ts) cover that boundary.

DSH profile overrides replace an entry's whole `config`, not individual keys. Configuration examples must preserve required paths and access settings, and users with custom settings must retain their complete current config. The [cpolar guide smoke](../../../../scripts/smoke-cpolar-config.mjs) executes the shipped bilingual YAML through the real Loader and rejects an incomplete replacement for its missing required field; a parser-only or deep-merge fixture cannot establish this behavior.

Identify the missing feature's owner before deciding that the App needs updating. Ordinary web UI, a separately switchable client component and a new native capability have different loading requirements. The gateway's `/mobile-access/metadata` helps identify the running plugin; `/mobile-access/discovery` helps identify the computer instance and Origin. Compare the relevant fields with listener/profile ownership, without dumping complete pairing payloads. Neither route proves the target client code loaded.

For failed plugin imports, capture the actual entry/batch mapping, the first failed script's HTTP status and content type, and execution or module-registration errors. HTTP 200 does not establish that a script executed or registered; many dependent failures can repeat one underlying resource failure. Use the [boot diagnostics helper](../../../../scripts/mobile-boot-diagnostics.mjs) and [existing behavior-check guidance](../../../../CONTRIBUTING.md#select-behavior-checks) for redacted evidence and negative-control acceptance, including evidence and cleanup failures.

## Wrapping an error can erase the code a caller reads

A message improvement that rethrows `new Error('explained', { cause: error })` silently drops the
error's own `code`. `origin-proxy.ts` reads `error.code` to tell a taken port (`EADDRINUSE`) from an
unreachable address (`EADDRNOTAVAIL`) from anything else, and it maps each to its own precise
`errorCode`. Wrapping without carrying `code` over collapsed all three into
`origin_gateway_start_failed` — the panel lost the distinction, and only the plugin suite noticed.

Before replacing an error with a friendlier one, find what reads its fields: `code`, `errno`, `name`,
`status` and any custom property are all contracts. Carry the ones the consumer uses onto the
replacement, or attach the original and let the consumer read it from `cause` — but then change the
consumer too. The [gateway](../../../../src/gateway.ts), the [origin proxy](../../../../src/origin-proxy.ts)
and the [plugin regressions](../../../../tests/plugin.test.ts) own this boundary.

A report of an errno name with no address and no remedy is also a report that cannot be acted on:
`EADDRINUSE` alone does not say which port, whether another instance holds it, or that the port is
configurable. Say the address, the likely cause and the setting that moves it.

## A shared error identity is not proof of one cause

`InvalidOperationException,Microsoft.PowerShell.Commands.StartProcessCommand` looks
like the signature of a declined elevation prompt. It is the identity every
`Start-Process` failure carries: an elevation refused by policy, a `-FilePath` that
does not exist and a wait timeout all report it, all with exit code 1. A rule built
on it classified real failures as the user's decision, and the consequence
compounded — the message said "declined", which the report filter drops by design,
and the logger recorded `error.stack`, which never contains `cause`. A firewall left
unconfigured disappeared from both the log and the report.

Before treating a failure as a decision, ask what else produces that identity. Where
it cannot be narrowed, report the ambiguity: `mayBeRefusedElevation` in
[the Windows LAN setup](../../../../src/lan-setup.ts) says the prompt may have been
declined *or* refused by policy, and stays reportable, while only the cancellation
exit codes are treated as a decision. Prefer the noise of an ambiguous report to the
silence of a swallowed failure.

Two smaller rules follow from the same failure. A message that grew a suffix breaks
`===` matching on the old literal — match the code, not the line. And a cancellation
phrase borrowed from the platform (`this operation was aborted` is `AbortSignal`'s
default reason) describes a timeout as well; a message naming its own timeout has to
stay reportable. Both are covered in [the sentry filter tests](../../../../tests/sentry-privacy.test.ts).

## A child process's stderr is not UTF-8 unless it says so

PowerShell writes console output in the system code page, while Node decodes the bytes as UTF-8. On a
Simplified Chinese Windows (code page 936) every message arrives as replacement characters, which is
unreadable in a report and impossible to match on. Set `[Console]::OutputEncoding` to UTF-8 at the
start of the command; it is a no-op on a UTF-8 host and must be guarded so a host without a console
cannot fail the command over it.

The same mismatch makes a text-based rule useless: a declined elevation prompt arrives with its wording
in the system code page, so recognising it by wording works on one machine and not the next. Prefer
what localisation does not change — the cancellation exit codes, or the error id on the last line
(`FullyQualifiedErrorId`), which is an ASCII identifier in every locale. The [Windows LAN setup](../../../../src/lan-setup.ts)
and its [tests](../../../../tests/lan-setup.test.ts) own both shapes.

A development machine with the Windows UTF-8 option enabled cannot reproduce this. Say so rather than
claiming the failure was verified.

## Adapt to upstream behavior

Check both the package graph and the runtime service when the renderer gains an injection.
The [contract check](../../../../scripts/check-dsh-compatibility.mjs) accepts the module service
because the immediate web plugin publishes the Loader's own module system without depending
on another client package. A renderer dependency that reaches Remote or Connection needs a
separate ordering review. Keep the [rejection cases](../../../../tests/dsh-compatibility-contract.test.ts)
alongside the positive fixture.

For suspected Session copies, distinguish a fresh client's initial blank Session from a fork.
Use a completed synthetic Turn like the [history fixture](../../../../scripts/smoke-history-scroll-stability.mjs),
keep the desktop Session open and record the list after the phone has started. Compare the
selected ID, the target of `session/prompt` and the Host's events. An explicit `session/fork`
provides a control with a new ID and inherited history. A count change at startup alone cannot
establish that a message went to a copy.

Inspect the official release/channel and the exact source or published packages corresponding to it. An npm `latest`, an alpha tag and a source branch may name different releases. Do not upgrade a dirty user checkout with an unconditional pull or replace a running Desktop profile as a diagnostic shortcut.

A Remote RPC can change its argument shape between releases, and the change is visible in the mounted descriptor rather than in a version number. The Client mounts every Remote contribution into its own Typert registry, so the descriptor of a mounted endpoint names the wire fields that endpoint accepts: `path` before DSH 0.4, `location` (`{ path, hostId? }`) from 0.4.0-alpha.2 on, which also makes an absolute path mandatory. Read that field instead of branching on a version, and refuse a descriptor that names neither shape rather than guessing. Two rules follow. The Host rejects args that name a field the endpoint does not have, so an options object belongs only to the RPC that declares one - `readBytes` takes `options`, `stat` does not. And a relative path is a second, independent failure: a host that requires an absolute path refuses it before it ever reaches the file, so a relative address path has to be joined to the Session's working directory, the same base the host itself uses when it builds the address. The [wire shape module](../../../../src/workspace-files-shape.ts), the [viewer menu](../../../../src/mobile-viewer-file-menu.ts) and [their tests](../../../../tests/workspace-files-shape.test.ts) own this behavior; the [boot smoke](../../../../scripts/smoke-dsh-mobile-boot.mjs) reads the shape from the Host under test, and the [viewer identity smoke](../../../../scripts/smoke-viewer-identity.mjs) exercises the packed viewer menu in either shape.

When an existing installation passes but a fresh install or CI fails at the same DSH version, compare the resolved Cordis, Loader, include and application-boot packages. Semver ranges can admit a changed dependency while the application version stays fixed. Reproduce the affected public operation in an isolated official DSH profile without Mobile and retain an older dependency graph as a separate control. A confirmed upstream failure is not permission to patch installed bundles or global hooks, silently pin older dependencies, or skip the failing compatibility lane. The [packed settings smoke](../../../../scripts/smoke-mobile-settings.mjs) records settings RPC failures separately from HTTP status; a successful HTTP response does not establish that the settings write succeeded.

Use `scripts/check-dsh-compatibility.mjs` as a source-contract check, then exercise the affected published paths with an isolated supported DSH launch. A new version number alone is neither proof of incompatibility nor permission to weaken dependency checks. Conversely, broad peer ranges do not prove that moved services, frontend slots, API methods or settings consumers still work.

A healthy gateway and a successful pairing do not prove the dedicated layout survives. DSH 0.2.3 moved the launch URL to the public `webserver/entry-url` event and request identity to the Peer WebServer admits, so a plugin reading the removed `connection.authenticatedUrl` answers `502 upstream_unavailable` on the paired document while health stays 200 ([plugin](../../../../src/plugin.ts), [tests](../../../../tests/plugin.test.ts)). The same release replaced `GET /plugins/events` with the authenticated Remote stream `pluginEvents/follow`, whose opening baseline carries the raw Host graph: a gateway that adapts only the old route mounts the dedicated page and then loses its layout, with pairing and Workspace traffic still healthy. On a packed host, wait for that baseline before asserting the dedicated shell and a later live change ([`observePluginEvents`](../../../../scripts/mobile-boot-fixture.mjs), `smoke:dsh-boot -- --live-graph`); a missing drawer toggle after mount is a graph-transport symptom, not a sidebar selector change. The [document graph refresh](../../../../src/gateway.ts), the [Mobile follower](../../../../packages/mobile-graph-follower/src/client.ts) and [their tests](../../../../tests/gateway-event-stream.test.ts) own the adaptation.

A WebServer may bind only a concrete interface rather than loopback. An `upstream auth` transport error against `127.0.0.1` can therefore precede authentication entirely. Follow the public `webServer.getOrigin()` when available, using the same validated origin for token exchange, HTTP and WebSocket forwarding; retain the port-only fallback only for older hosts without that method. Keep the non-loopback allowance internal and exact, including every later configuration parse during LAN startup or rebind, rather than accepting arbitrary private-network upstreams. The [origin resolver and propagation](../../../../src/plugin.ts), [configuration boundary](../../../../src/config.ts) and [plugin regressions](../../../../tests/plugin.test.ts) own this behavior. The existing HTTP transport does not gain HTTPS support from a URL parser exception.

Directory picking has separate Host and Client owners. Keep DSH's selected Host backend and desktop flow intact; a remote page cannot operate a chooser on the host display. The [dedicated Mobile flow](../../../../src/mobile-directory-picker.ts) uses the public workspace slots and an authenticated folder-listing route without composing a second `directoryPicker` service. Check the [real patch/Loader regressions](../../../../tests/desktop-picker.test.ts) and `smoke:directory-picker` before replacing this separation with platform-marker guards or disabling the upstream default. Verify both workspace entry points, independent cancellation, editable absolute paths and body-level modal ownership, not only the presence of a registration.

Inspect the actual frontend package for DOM ownership, slots, keyboard/menu behavior, theme tokens and settings writes. Client slots can be absent in a new or old release; do not remove a working fallback before verifying the replacement exists. Trace preferences to the renderer: Markdown and code fonts can be CSS-driven while xterm reads a ThemeRuntime snapshot. A control that changes only storage is not a completed adaptation.

A settings launcher may replace a direct button with an account menu while retaining the same sidebar seat and settings panel. Check the mounted launcher and its actual menu action before treating a missing old selector as a product failure. Browser fixtures must follow the supported navigation and dismiss only recognized onboarding actions; never skip arbitrary authentication or approval dialogs. Host-backed native settings and Mobile's Origin-local typography are separate owners: verify both instead of assuming a removed memory-only settings branch changes the plugin preference's scope.

The settings dialog may also move from a navigation/content pair to four direct grid seats. Identify the mounted settings owner and its structure before applying legacy column overrides. Keep the upstream grid and responsive navigation when present; sharing a close-button target does not require importing the old container, form or navigation rules. The [surface marker](../../../../src/native-mobile.ts) and [mounted settings smoke](../../../../scripts/smoke-mobile-settings.mjs) check both structures, close hit testing and non-overlapping navigation/content placement.

A newer stock shell can retain a hidden, inert desktop sidebar while a public opener controls a separate modal drawer. Nonzero row geometry does not establish visibility or ownership. Let that shell keep its layout, focus and scrim instead of forcing the desktop column visible; retain the dedicated Mobile layout and older stock fallback separately. The [surface adaptation](../../../../src/native-mobile.ts) and [sidebar smoke](../../../../scripts/smoke-mobile-sidebar.mjs) check the actual opener, modal Session selection, Escape and the hidden desktop column without forced clicks.

For skin conflicts, inspect the attached images as well as the installed package bytes: a missing background, unreadable drawer, shadowed header and blank trace are separate observations. A fix in the skin repository does not establish that the same-version npm package includes it. Reproduce the reported artifact before widening compatibility claims; [skin guidance](../../../../docs/SKIN_COMPATIBILITY.en.md) distinguishes existing semantic markers and per-device module selection from recreating a skin's private layout.

Keep implementation changes within the plugin; the read-only rule for DSH source and installed artifacts is owned by the [cross-layer decisions](../SKILL.md#cross-layer-decisions). Prefer an existing optional capability or version-independent feature detection to a brittle version allowlist. When the documented DSH seam cannot provide the requested behavior, explain the limitation and retain an isolated upstream reproduction rather than patching private implementation or bundles.

### Check viewer identity across Host generations

Keep the dotted `remote.workspaceFiles` injection while older Cordis versions are supported. Cordis 4.2.1 resolves only the dotted name and 4.3.0 normalizes it to `remote:workspaceFiles`. A missing injection can leave the menu inactive without a startup error. Recheck both registries before changing the key. Run the [packed viewer smoke](../../../../scripts/smoke-viewer-identity.mjs) on both shapes and check the preview body, the filename menu and the bytes sent to Share.

For a relative local file, read the live Session directory first, then the shared list projection, the row projection and finally `cwd`. A moved Session can leave a same-named file in the original directory. Reject malformed host IDs and ignore query-like text after a fragment. See the [directory precedence tests](../../../../tests/workspace-files-shape.test.ts) and [address tests](../../../../tests/mobile-viewer-file-share.test.ts).

## Client props and the host's React version

Plugin client code renders into DSH's React tree, and `react` is an optional peer dependency: the installed major belongs to the host, not to this repository. A prop whose DOM effect differs between React 18 and 19 must be written in the form both accept.

`inert` is the concrete case. React 18 does not know the property, so a boolean value is dropped as a non-boolean attribute and the panel stays interactive; React 19 knows it as a boolean attribute and treats an empty string as false. Only the non-empty string (`inert: 'true'`) sets the attribute under both, which is why the layout passes it as a literal ([mobile-layout](../../../../src/mobile-layout.ts)). Values that only mean "on" can otherwise ride on the `data-*`/`aria-*` prefixes: React's DOM branch stringifies their booleans to `"true"` and removes a boolean value from every other attribute, so a boolean `data-*`/`aria-*` prop is safe while a boolean custom attribute is not.

Acceptance: the mounted DOM carries `inert="true"`, and the prop's source form is a string literal. A DOM assertion under the installed major alone cannot catch the React 18 drop, because React 19 renders a boolean `true` as `"true"` as well; review the source form, and read the installed `react-dom` property branch before relying on this for a third major.

## Scoped optional services

If a service works in a root mock or sibling plugin but fails inside Mobile, check the actual scoped Context before declaring the runtime unsupported. A direct `ctx.service` getter can throw `cannot get property "service" without inject`; optional chaining still invokes that getter. Static plugin-export and Loader-entry `inject` declarations are required dependencies, not optional capability flags: adding a newer service there can prevent ordinary Mobile from starting when it is absent.

Use public `ctx.get(name)` for an instantaneous, exact-name, isolation-scoped lookup of an active provider; it does not wait for readiness. If an optional feature must follow provider activation, removal or replacement, use a public `ctx.inject(dependencies, callback)` child lifecycle while keeping the base plugin operational. Initialize and dispose feature resources within that lifecycle, and keep long-lived consumers from capturing an initial absent service. The child awaits its async callback; its `.await()` settles current lifecycle work and can resolve while dependencies are still missing, so resolution alone does not prove feature activation. Parent teardown owns the child. Provider loss does not cancel an arbitrary pending initialization promise: invalidate that attempt, let supported cancellation or completion settle it, then drain cleanup before a replacement opens the same single-writer state.

The [plugin composition](../../../../src/plugin.ts) and [scoped lifecycle tests](../../../../tests/plugin.test.ts) own this boundary. Verify real scoped sibling providers, genuine absence, late activation, provider loss/replacement and disposal during initialization; root-provided mocks or dependency-array assertions alone cannot establish compatibility. Follow with the affected packed consumer, not just a successful base-plugin boot.

## Passive request observers and persisted-source checks

When a public request is known to dispatch but an observer never enters, distinguish listener ordering from a missing API. Compare an observer installed before Agent setup with a pass-through probe prepended after setup; a later setup answerer can preempt an earlier prepend. If that is the cause, keep one plugin-owned global observer pair (`user-questions/request` and `approval/request`) and refresh its prepend position after every public `agent/created`, including runtime children, rather than accumulating per-Agent handlers. Delegate `next()` exactly once and preserve its return, throw and cancellation; claiming a wait is not passive observation. The [push adapter](../../../../src/mobile-push/host.ts), [lifetime tests](../../../../tests/mobile-push-host.test.ts) and [real public-contract smoke](../../../../scripts/smoke-mobile-push-contract.mjs) own the ordering and teardown evidence. A unit event bus with only an initial prepend does not reproduce later setup answerers; required observer-registration failure must fail the optional feature closed rather than silently drop a category.

When checking an already-persisted notification source after restart, verify its original identity/freshness through public live state or a disposable public Session observation; do not create an Agent or turn historical replay into new alerts. If standard projections cannot prove a terminal reason, a plugin-owned public projection can retain strict, bounded, text-free lifecycle metadata, with required registration and observation disposal. The [reconciler](../../../../src/mobile-push/reconcile.ts) and [cold/live tests](../../../../tests/mobile-push-reconcile.test.ts) own these boundaries. Keep request answerability distinct from outcome freshness: a timed question publicly `open`/`continued` can survive a later turn or unrelated inbox activity, while a matching full-callId queued answer in either inbox lane suppresses it; newer work can still invalidate an obsolete completion/failure. Test that distinction with both live and cold projections, not an always-eligible restart stub.

## Make a change take effect without restarting DSH

The base bundle enables HMR whenever the launcher supplies a profile context, so a stock Desktop profile already has it: `- id: hmr` with `disabled: !!js "!ctx.get('profileContext')"` and `config: { root: [] }`. `root: []` only turns off *source-directory* watching; it does not turn HMR off.

Editing anything in the profile's `cordis.patch.yml` — even appending a comment line — triggers a recomposition. The proof that the plugin reloaded is `logging initialized file=…` in `<state>/logs/dsh-mobile.log`, which is written from the plugin's `apply`. That is the cheapest way to make an installed-file change take effect during development; a real restart is not required.

The reload replaces plugins whose loaded files below the profile directory changed on disk, covering installed packages under `node_modules` and the targets of linked packages, **without** `root` watching. Two boundaries matter:

- A change confined to a `package.json` is not detected, and manifest notifications below `node_modules` are ignored. Altering `exports` or `files` needs the recomposition to be driven by something else, and a genuinely stuck case needs the process restarted.
- Changes that land in host modules — anything the process entry point imports statically, such as `dsh-app-boot`, the Loader or Cordis from a dsh checkout — stay pending, and Plugin Manager reports `restart-required` until the process restarts.

Configuring `root: ["."]` adds source watching but is not needed for the installed-package case, and a failed replacement stops the previous plugin rather than leaving it running, so a broken build is visible immediately instead of being masked.

## Rolling upstream version support

Treat the supported upstream set as a **rolling window of the latest N DSH versions**, maintained as upstream releases advance: add new versions and retire versions that fall out of the window instead of accumulating old versions indefinitely. Versions older than the window lie outside the CI support window and need no longer run CI.

N is a maintainer policy decision informed by upstream release cadence, real compatibility evidence and CI cost. It is currently fixed at **10**, and the count is durable guidance while the literal set is not: read [ci.yml](../../../../.github/workflows/ci.yml) and [ci-matrix-schedule.yml](../../../../.github/workflows/ci-matrix-schedule.yml) for the current window rather than repeating it here. Do not hardcode a literal version list as a permanent contract in this skill.

The window is anchored to the **official DSH Desktop supported release channel**, not to this repository: its newest version is the release the official Desktop currently ships, and a version enters the window when the Desktop ships it while the oldest falls out. This repository's own plugin version does not set the anchor, and neither does a newer prerelease channel — an `alpha` or `next` dist-tag that the official Desktop has not adopted is not evidence that a version belongs in the window. Confirm the anchor from the official release/channel the user actually receives, because an npm `latest`, another dist-tag and a source branch can name different releases (see [Adapt to upstream behavior](#adapt-to-upstream-behavior)). When the window must yield a version, prefer one that a later release of the same era has already superseded and that is not the sole trigger of any check step: a version that still hosts a check alone does not qualify as "too old to run" — migrate that check to another version or explicitly accept losing its coverage, and never leave a condition no matrix entry can satisfy. Retiring a version is a compatibility policy decision, not a speed tweak: before removing one, check that no required compatibility contract or demonstrated user need depends on it, and apply the runner-minutes versus wall-clock measurement in [continuous-integration.md](continuous-integration.md#before-shortening-a-matrix-measure-which-number-you-are-shortening). Every version inside the window still keeps the compatibility contract — the plugin installs and boots — while per-era UI suite sampling remains governed by [continuous-integration.md](continuous-integration.md#before-shortening-a-matrix-measure-which-number-you-are-shortening).

When the window changes, keep the pull request lane, the scheduled sweep's default list and the contract tests in sync: [tests/ci-path-workflows.test.ts](../../../../tests/ci-path-workflows.test.ts) asserts that the sweep and the pull request lane cover the same versions and the same steps, and [scripts/validate-dsh-version-list.mjs](../../../../scripts/validate-dsh-version-list.mjs) validates manually dispatched sweeps. Do not leave a dispatch fallback list that contradicts the pull request lane.

The **CI support window** is not **runtime backwards compatibility**. Leaving an old upstream version out of CI does not authorize deleting shipped fallbacks for older hosts or older WebViews (see [Older WebViews](#older-webviews)), nor does it invite adding new version-specific exceptions for a retired upstream. Likewise, a window change is not license to weaken dependency checks or skip a compatibility lane for a version still inside the window.

## Older WebViews

Check the actual WebView engine and missing feature, not only Android's OS version or the vendor's package-version naming. The compatibility entry is `src/mobile-compat.ts`; the helpers it installs live in `src/mobile-abort-signal.ts`, `src/mobile-boot-feedback.ts` and `src/mobile-url-authority.ts`, and the authenticated early-boot injection is served from `src/mobile-compat-bootstrap.ts`. Preserve native implementations, CSP/nonces, cancellation semantics and owned listener cleanup. A getter installed over a captured native getter must not reuse that name for the installed function: a named function expression binds its own name in scope, so `function hostname` would shadow the captured `hostname` and recurse until the stack overflows.

A compatibility script must run before code that needs its APIs. Pair a failing missing-feature fixture with a negative control that fails for the intended marker; an unrelated install or timeout failure is not a passing negative control. Height compatibility must preserve a real conversation scroll range, not merely replace `dvh` text in a stylesheet.

Use the existing old-WebView boot and conversation-scroll checks documented in `CONTRIBUTING.md`. Report a missing-API simulation separately from the reporter's physical device. A nonblocking obsolete-engine reminder is not a promise to support every old engine; unknown engine versions must not be falsely classified as obsolete.
