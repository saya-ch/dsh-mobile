# Test and fixture reliability

Use this reference when tests acquire files, ports, profiles, processes or Workers, mutate shared state, or exercise late asynchronous results. It supplements the repository's checks; it does not make every change require the full runtime or device matrix.

## Choose evidence for the changed behavior

[CONTRIBUTING](../../../../CONTRIBUTING.md#select-behavior-checks) owns commands and check selection. Read the current [package scripts](../../../../package.json), [Vitest configuration](../../../../vitest.config.ts) and [CI workflow](../../../../.github/workflows/ci.yml) when execution topology or time budgets matter. DSH core's coverage, snapshot and pre-push rules are not this plugin's testing policy.

Keep source and artifact checks explicit. Source tests exercise the implementation; distribution claims require the actual tarball, installed resolution and built entry. Reuse the [packed-profile helpers](../../../../scripts/packed-profile.mjs) and [shared mobile fixture](../../../../scripts/mobile-boot-fixture.mjs), rather than replacing a user's installation or silently substituting checkout files.

Match assertions to the consumer. A healthy HTTP endpoint does not prove that scripts execute, modules register or Workspace streams recover. Browser checks should observe the mounted DSH interface and affected authenticated requests; retention claims should compare the actual document, editor and draft. A loopback proxy, simulated bridge or USB reverse remains isolated evidence, not a public-route result.

A stylesheet assertion that matches selector text is a snapshot, not a behavior check: a rule rewritten with different whitespace reintroduces the same defect while every `toContain` and `not.toContain` still passes. Assert the harmful selector is absent rather than that a replacement is present, and where the rule's effect is the claim, measure it in Chromium against the upstream DOM shape. The same applies to guard predicates that restate the condition they test — re-implementing the branch in the test proves only that the test and the implementation were written alike; extract the decision into an object the test can call.

An absolutely positioned element with no positioned ancestor takes its containing block from the nearest positioned ancestor further up the tree — or from the initial containing block when there is none — which is often a container the stylesheet never meant to make scrollable. The symptom is not a crash: the DOM is intact, the console is silent, every slot still has its content, and the page simply reads as blank because the browser scrolled a container it cannot scroll back. Distinguish it from a render failure by measuring the container's `scrollTop`, `scrollHeight` and `clientHeight` rather than by looking for an error. A settings row that pairs a visually hidden checkbox with a visible pill needs `position:relative` on the row for exactly this reason; without it the checkbox sits at its content offset, and focusing it scrolls the panel to its maximum. Assert the container's scroll position after activating the control, and assert the control's `offsetParent` is its own row — see [the settings smoke](../../../../scripts/smoke-mobile-settings.mjs).

A mounted shell and Workspace stream baseline can legitimately contain no workspaces or open conversation. Before testing editor or draft retention, create an owned Workspace and Session through the real services/actions and observe its exact conversation identity. Do not infer a composer fixture from Landing, inject a substitute editor, or increase waits for a missing setup step. The [customization smoke](../../../../scripts/smoke-mobile-custom-assets.mjs) and [attachment smoke](../../../../scripts/smoke-mobile-attachments.mjs) establish these prerequisites without submitting a model request.

Android JVM gate tests and source-wiring checks do not execute an Activity or physical WebView. Build and lint evidence also does not establish keyboard, system Back, rotation or foreground/background behavior on a device. Follow the [App build guide](../../../../apps/mobile/README.md#build) and the [runtime/device guidance](runtime-ui-android.md#android-and-adb) for the affected native surface; do not replace formal signing or pairings to make a test runnable.

Distinguish the webpage's WebSocket recovery from native session renewal. A provisional navigation aborted in CDP need not trigger WebView's native failure callback; require an observed native-renew request before claiming a native-recovery test. A failed main document may already have replaced the live page, so also compare the actual document/editor/draft before claiming retention. First-run notices and credential setup can block interaction with an otherwise mounted shell; settle the owned fixture's onboarding rather than substituting another editor or treating a failed input attempt as lost draft state.

## A copy nobody reads still drifts

`EXTENSION_RECOVERY_MESSAGES` was a second table of the same ten copy keys per
language. Nothing in the product read it — the panel went through the main
dictionary — and eight Japanese and Korean entries had drifted from the text users
actually see. The check compared the two tables in Chinese, English and Italian, so
the drift was in precisely the languages it did not cover.

When a table duplicates another, either project it from the single source or delete
it; keeping a visual copy invites the two to disagree. Where a test compares
duplicates, run it across every locale the product ships, not a representative
sample: the uncovered ones are where the drift collects. [The projection and its
check](../../../../tests/extension-recovery-ui.test.ts) are the current owners.

## Confirm the guard actually guards

A passing suite is not evidence that a new test covers the defect it was written for. After adding a regression test, remove or invert the implementation it is meant to catch, watch it fail, then restore and confirm `git status` shows only the intended files. A candidate once shipped a panel field that never reached the persisted record: the route test posted only the switch, so deleting the route's field handling left every suite green, and three independent reviews passed it on the strength of that green. Assert what the consumer reads — the stored record and the reported value — on each half of the path, so that removing either half is observable rather than silent. See the [route test](../../../../tests/plugin.test.ts) and [config and setup tests](../../../../tests/loopback-tunnel.test.ts).

A source-wiring test that forbids one spelling of a defect does not forbid the defect. An Android wiring test asserted the Activity's `onCreate` contained no `sanitizeNotificationNavigate(`, so a method reference — `NativeBridgePolicy::sanitizeNotificationNavigate`, the same recreation-blind reader with no parenthesis after the name — reintroduced the bug with the whole suite green. Forbid the bare identifier, and assert a count or an identity where the property is structural: one read of the extra, one assignment to the field. Cut a member's body by balancing braces; a boundary regex over the next member's modifiers misses a member that gains a modifier it does not enumerate, and drags the following KDoc into the body. [The wiring test](../../../../apps/mobile/android/app/src/test/java/io/github/sayach/dshmobile/NotificationNavigationWiringTest.kt) carries both the identifier check and the brace walk.

The same failure mode applies to the edit itself. A script that collects substitutions in memory and writes the file once at the end discards all of them when a later substitution raises, while its per-step output has already reported the earlier ones as applied; an import left unused by the aborted edit is not a TypeScript error. Confirm an edit by reading the file or the diff, not by the script's output.

An environment-gated check deserves the same suspicion: a lane that only runs its strict branch when a variable is set proves nothing until you have seen that branch execute. A `browser boot` lane "passed" pinned-tooltip coverage for weeks while never running it — the one green run was a `pull_request` event, which executes the *base* branch's workflow, and that copy predated the variable. The lane's log is the evidence: if the variable does not appear in the `env:` block, the strict branch did not run. Read the log before trusting a green lane that is supposed to be strict.

## A fixture can be the thing that is wrong

Three times now a browser lane has failed while the product code was correct, because the fixture no longer looked like the DOM it stands in for:

- Session-row fixtures lacked `role="treeitem"`/`aria-selected`, after a rule was scoped to `[role="treeitem"][aria-selected]`, breaking 13 lanes with `393/true: action visibility`. Workspace rows expose `aria-expanded` instead, so the scoping was right and the fixture was stale.
- The statistics dock fixture kept a `StatsPills_fixture_root` wrapper from an older shape, and carried the retired plural `data-composer-stats`, after the sheet moved to the singular attribute on each pill. The pills were ordered but the wrapper was not, so the ring and the statistics landed on separate rows.
- A smoke's own `dockSelector` and its injected `display:flex` rule still asked for the plural, so the dock never opened.

The shared tell is that the failure message points away from the fixture. The third case reported *"This lane requires a pinned statistics Tooltip; missing pinning must not silently skip coverage"* — which reads as an upstream capability gap and invites disabling the check. Before believing a message like that, confirm the fixture still matches: whether the code under test is unchanged, whether the same lane passed on an earlier commit, and whether the element the probe addresses exists at all.

A fourth shape is quieter than a stale DOM: the fixture supplies a field the upstream contract no longer publishes. The dedicated layout read the Session catalog's `current` field for the active Session, and a browser lane fed `{ current: 'live', byId: … }` into the selector, so it stayed green while DSH had already replaced that field with a per-Session `retainedBy.mainView` count. Nothing drifted on screen — the consumer simply never ran against real data, and every release of the plugin treated the catalog as "no Session is active". When a selector or renderer reads an upstream field, take the shape from the installed DSH package rather than from the fixture that was written beside the reader, and assert the branch's outcome (the seat it requests, the value it publishes) instead of the selector's source text. [The active-Session cases](../../../../tests/mobile-layout.test.ts) and [the streaming selector cases](../../../../tests/composer-collapse.test.ts) now fail when the reader goes back to the removed field.

Source-text assertions cannot catch this. `expect(styles).toContain('selector')` restates the code and stays green whether or not the selector matches anything; a fixture that drifted and a selector that never worked look identical. [tests/native-mobile-stats-selectors.test.ts](../../../../tests/native-mobile-stats-selectors.test.ts) instead pulls each selector out of the sheet and asks a matcher whether it matches a tree shaped like upstream, and [tests/native-mobile-dead-selectors.test.ts](../../../../tests/native-mobile-dead-selectors.test.ts) does the same for the JS lookups. When a rule is scoped or a marker renamed, update the fixture in the same change and prove the new rule matches the new shape.

## A CI failure that reads like a code fault may be a slow network

A `browser boot` lane failed with `SIGKILL` and `timedOut: true` from
[scripts/packed-profile.mjs](../../../../scripts/packed-profile.mjs). The install
had finished — pnpm printed `Done in 8m 9.8s` — but the script's fixed three-minute
deadline had already killed it: one registry connection reset made pnpm retry with
a ten-second backoff, and the install resolves and adds 84 packages.

The same failure appeared on a different lane and a different DSH version, which
is the tell: a code defect does not move between lanes. Read the log for
`Done in ...` before reading it for the error. When the deadline is the cause,
size it to the work instead of removing it — a hung command must still fail.

## Before shortening a matrix, measure which number you are shortening

A DSH-version matrix costs two different things, and optimizing the wrong one shows no improvement to the person
waiting:

- **runner-minutes** is the sum over jobs. It is what a shared build cache would reduce.
- **wall clock** is the duration of the slowest job, because the jobs already run in parallel.

Measured on this repository's fourteen browser-boot jobs: they were 124 of 172 runner-minutes, the slowest was
15.1 minutes, and setup (checkout, `npm ci`, build, pack, Playwright) was only 1.3 minutes of it. Sharing the
build across the matrix would therefore have saved about 18 minutes in total and *nothing* in wall time. The
steps were the cost, so that is what was changed.

What must stay on every version is the compatibility contract itself: the plugin installs and boots. What can be
sampled is the UI suite that measures our injection against upstream's DOM, because upstream's DOM changes
between minor releases rather than patch releases. One representative per era keeps the structural coverage
while every version still proves it boots.

After the change: browser-boot minutes 124 to 102, slowest job 15.1 to 12.8, and the lightest versions 4.5 to
1.6 minutes each. Modest, and honestly reported as modest. Reaching a much lower wall clock needs the heavy jobs
sharded, which is a larger change to the workflow and should be its own task with its own review.

The measurement is a few `gh api .../jobs` calls and the job timestamps; do it before editing the matrix, and
state which of the two numbers a change is meant to move.

## A workflow edit that parses can still truncate a step

Sharding this repository's browser-boot matrix looked correct by every static measure: the YAML parsed, the
matrix expanded to 28 jobs with the right names, and each shard's step count was balanced. It failed on the
first real run, in 30 jobs.

The cause: the script that inserted `if: matrix.shard == N` decided which steps were setup by matching keywords
against the `run:` line. For a multi-line step that line is just `run: |`, which matches nothing, so the most
important setup step (`Install DSH and pack the Mobile bundle`) was treated as an ordinary smoke and got a shard
condition inserted directly after the block opener. A YAML block scalar runs until a line indented no deeper
than its parent key, so the inserted line **ended the block**: the script became empty, DSH was never installed,
and every later smoke failed.

Why the static checks missed it: they validated the document, not the steps. Parsing succeeds on a truncated
block, the job list looks right, and nothing in the YAML is syntactically wrong. The failure only exists when
the step executes.

Two practices follow:

- When editing a workflow programmatically, identify a step by its whole item, and never insert a sibling key
  immediately after a `run: |` opener. Locate items first, edit from the end so insertions cannot shift pending
  indices, and re-read the parsed `run` value afterwards to confirm it is the text you expected, not merely
  non-empty.
- Treat a workflow change as unverified until it has run. A local parse plus an expanded matrix is evidence
  about structure only; say so when reporting, and do not describe the change as working before the jobs do.

The revert is `937a1c6`; the matrix gating that preceded it (`77fef58b`) was measured green and stands.

## Isolate acquired resources

- For ordinary network fixtures, bind loopback with `listen(0)` and read the port after the listening event; do not find a free port and claim it later. When a particular port or binding collision is the test subject, retain that input and explicitly own the competing listeners rather than using a user's running service. Literal addresses used only as parser inputs are not listeners.
- TCP allocation does not reserve the same UDP port, and Gateway startup permits broadcast discovery to degrade. Protocol/credential/CA tests use [an explicitly mapped UDP transport](../../../../tests/udp-discovery-fixture.ts): TCP and UDP each bind their own OS-assigned port and remain held, the production bind request must still name the advertised HTTP port, and the query driver uses the real UDP address. This proves real packet handling and advertised metadata, not a same-number TCP/UDP bind. Keep actual same-port failure and running-socket degradation tests on the normal path. The adapter is instance-local, restores socket/property ownership after startup, and fails on unexpected hooks, binding, notification or cleanup errors; [its tests](../../../../tests/udp-discovery-fixture.test.ts) own these checks. Never mask packet/assertion failure by reallocating, increasing an arbitrary candidate count, skipping the consumer or widening its receive deadline.
- Allocate private temporary roots and unique per-run namespaces. Register cleanup immediately after acquisition, including a fallback for assertions that fail during setup. Delete only validated owned roots; do not traverse projected links into outside data.
- Separate profile paths do not necessarily isolate installed files. The shared fixture's copied package files and the [file-metadata guidance](runtime-ui-android.md#connectivity-and-remote-performance) address pnpm hardlinks; do not change a user's package-manager settings as a fixture repair.
- Directly constructed `MobileAccessService` fixtures own `startLocal()` themselves: disposing the Cordis context unregisters the service but does not call `stopLocal()`. Stop and drain the local watcher before disposing its context or deleting its files, as the [production plugin](../../../../src/plugin.ts) does; do not add a competing production lifecycle hook solely to repair a test fixture.
- Restore process environment, global Fetch interception, clocks and other shared mutations to their exact previous state. Limit interception to the owned operation and await its completion before restoring hooks. A serial test runner does not isolate other test processes or host resources.

## Control asynchronous timing

Wait for an observable readiness or completion signal: a listening event, real handshake, baseline, settled request, stream closure or process exit. Bound the wait with a timeout, but do not use a fixed sleep or a returned Promise's truthiness as evidence that the state was reached.

A TLS listener and an internal CA file do not establish that an asynchronously managed leaf certificate is cached. The [Caddy TLS fixture](../../../../tests/helpers/caddy-tls-ready.ts) waits for a real CA- and hostname-verified handshake before issuing HTTP requests. Its bounded readiness probe retries only the identified startup alert, closes every socket and rejects trust/name failures; do not extend that retry to API calls or writes. [Controlled TLS cases](../../../../tests/caddy-tls-ready.test.ts) distinguish a held startup certificate from readiness, certificate rejection, abort and deadline failure.

For Caddy's port-zero fixture, observe the spawned process's [actual-listener INFO record](../../../../tests/helpers/caddy-listener.ts) instead of querying every system socket through a separate OS process. Capture it before awaiting startup so fast records are not lost. Listener discovery does not replace the verified TLS handshake or authenticated discovery request.

For a race, hold the old operation at an explicit barrier, change its owner, then release it and observe what it can still do. Verify that stale success, failure and queued callbacks cannot mutate the new owner, and that current work still completes. The [download cancellation tests](../../../../tests/component-download.test.ts) and [native restore-gate tests](../../../../apps/mobile/android/app/src/test/java/io/github/sayach/dshmobile/RestoreAttemptGateTest.kt) provide repository examples without requiring real credentials.

Observe a deliberately rejecting operation when it starts, before awaiting a separate readiness signal or HTTP probe. Attaching its first rejection handler afterward can let Node terminate the fixture for an expected timeout. A fulfilled settlement record can retain that result for later assertions, but unexpected errors and unexpected success must still fail; do not suppress process-wide unhandled rejections. When reproducing late observation, gate it on the actual worker exit or another owned transition; an HTTP response after exit is not evidence that the parent responded while the worker was blocked. Inspect the [supervised Worker runner](../../../../tests/supervised/extension-worker-blocking-runner.mjs) and [its wrapper](../../../../tests/extension-worker-supervised.test.ts) together when changing these scenarios.

A consumed response body does not establish that a follow-up request has rendered or that controls are idle. Where a save triggers a refresh, hold the refresh explicitly, assert the waiting-state guards, then release it and observe a control that becomes enabled at idle. A button already disabled by validation cannot distinguish that transition. Preserve intermediate and terminal assertions rather than adding sleeps or relaxing the expected copy; see the [control-state smoke](../../../../scripts/smoke-control-state.mjs).

Use the owning lane's case and hook budgets. A deadline regression needs an outer wait that cannot race the deadline under test. Report timeout, signal and exit independently: a terminated process can return zero, and a nonzero exit can come from setup rather than the intended fault.

## Clean up and verify failures

Stop new work and detach callbacks before teardown; await the owned close, exit or termination signal before removing its resources. Calling `abort()`, `destroy()` or `kill()` alone does not prove cleanup completed. Cover resources rejected before a consumer takes ownership, as described in [runtime stream cleanup](runtime-ui-android.md#connection-ownership-and-security).

Adding an owned flow must not turn a synchronous disposer into an async one ahead of cancellation-sensitive cleanup. Awaiting the new removal first defers every existing removal, including a queued native-call cancel, to a later microtask, so a disposed owner can still reach the device. Start the new removal synchronously so no further flow opens, keep the existing removals in the tick they already used, and await the new work last. [The voice-session smoke](../../../../scripts/smoke-voice-session.mjs) separates "the caller observed AbortError" from "no native side effect started"; only the second establishes cancellation.

A timed-out asynchronous test body can continue creating files or subprocesses. Bind subprocess work to test cancellation, drain the whole body, and await actual child close before taking the fixture-directory cleanup snapshot. An `execFile` abort callback does not establish that the child closed. [Artifact CLI tests](../../../../tests/caddy-artifacts.test.ts) cover cancellation before subsequent commands and writes; multi-command resource cases need a budget larger than a single command's deadline and a matching cleanup budget.

An isolated child also needs an owned temporary namespace when its dependencies use the OS temporary directory. Pass its private TMP/TEMP/TMPDIR and remove that directory only after actual child close, including spawn-error and timeout paths. Report exit code, signal, supervision timeout and cleanup separately; do not accept exit0 alone as successful completion.

Negative controls must fail for the deliberately introduced condition, not an install error, missing browser, generic timeout or teardown fault. Independently observe that condition, and emit an expected-failure marker only when required evidence capture and cleanup have succeeded. The [existing negative-control guidance](../../../../CONTRIBUTING.md#select-behavior-checks) and [diagnostic helper tests](../../../../tests/mobile-boot-diagnostics.test.ts) own these acceptance details; do not treat any nonzero exit or an early marker in a later aggregate error as passing.

The shared [negative-control helper](../../../../scripts/negative-control.mjs) emits a terminal receipt only after successful cleanup; CI checks the complete receipt line, not a substring in an error stack. [Its CLI tests](../../../../tests/negative-control.test.ts) distinguish the expected rejection from nested cleanup failures. Flatten aggregated failures before deciding that only the deliberate fault remains.

Verify effects rather than self-reports. For a rejected response, observe cancellation or stream closure and listener release, not merely HTTP 500. For an interrupted operation, distinguish withdrawn callbacks from already completed writes; cancellation is not rollback and does not justify automatic replay.

A native consumer test need not use an OS subprocess to construct its input. The [controlled ZIP fixtures](../../../../tests/helpers/windows-msi-zip-fixture.ts) use Node for preparation and verify the persisted metadata, actual deflated payload and CRC before the [real Windows reader](../../../../tests/windows-msi-zip-native.test.ts) runs. Preserve unsafe names, duplicate entries, attributes and actual oversized payloads; arbitrary corrupt ZIP bytes do not establish those specific rejection paths.

## Investigate without masking the failure

Keep the failing artifact, runtime and configuration stable while changing one suspected resource owner. Start with the smallest relevant topology; run independent processes concurrently when the claimed fix is cross-process isolation. Repeated successful runs cannot replace a controlled race or erase an earlier unexplained failure.

Do not make a deterministic regression pass by adding blind retries, sleeps, broad serialization or weaker assertions. A documented transient provider retry and a measured, bounded Windows file-handle retry belong to their owning implementations; they are not permission to retry arbitrary test failures.

Diagnose each new failure independently instead of attributing it to the last repaired case. A synchronous test can exceed the runner's deadline too; the timeout alone does not establish hidden asynchronous work, a product race or host contention. Compare the exact test, implementation, runner configuration and runtime with earlier evidence. Without a stack, timing breakdown or controlled reproduction, keep a suspected native initialization or scheduling delay unclassified. Preserve the failed run and leave an unresolved integration gate visible rather than rerunning until green.

Record redacted evidence and the commands actually run, including skips, pending CI and physical-device limits. Keep candidate versions, hashes, timings and one-off results in local evidence or release records, not this skill. After a relevant change, earlier passing evidence applies only to the unchanged surface.
