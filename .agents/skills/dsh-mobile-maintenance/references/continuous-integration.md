# Continuous integration

Use this reference when reading a check result, integrating a branch, editing a workflow, trimming the
jobs a change does not need, or shortening the version matrix. The commands live in
[CONTRIBUTING](../../../../CONTRIBUTING.md#select-behavior-checks) and
[ci.yml](../../../../.github/workflows/ci.yml); this file is about what a check result proves.

## A green check describes one merge snapshot

`pull_request` checks do not run on the branch head. For a mergeable pull request GitHub builds
`refs/pull/<n>/merge`, and `actions/checkout` checks that commit out, so the run covers base + head as they were when
the event fired. Two consequences follow, and both look like "a green pull request":

- The snapshot expires. A branch that was mergeable when its checks ran keeps that green list after the base moves
  on; nothing re-runs until a new push. One Android pull request showed thirty green checks while being sixteen
  commits behind with a changelog conflict — the green list described a merge result that no longer existed.
- A conflicting pull request runs no check at all. GitHub does not create the merge ref while a conflict exists, so
  its newest green run is by definition older than the conflict.

A green list therefore answers "would this head have merged, with the base it had then"; it does not answer "will
this land now". Before integrating, merge the tested head into the current base in a throwaway worktree, resolve the
real conflicts there — a changelog-only conflict is the common shape and it still decides where the entry lands — and
run that track's checks on the result: the Android JVM suite, the plugin suite, or the Windows build, whichever owns
the changed files.

When the resolution has to recreate a section the base no longer has, confirm its neighbours survived. Dropping a
released version section by replacing a conflict region wholesale is silent: the file still parses and every link
still resolves.

Re-check what the pull request's own tests assert, rather than reading a green suite as evidence for the whole
change. One Android wiring test forbade a single spelling of the defect it guarded, and the method-reference form of
the same defect kept every test green; [test and fixture reliability](testing-and-fixtures.md#confirm-the-guard-actually-guards)
owns that shape.

A dependency bump has a second blind spot, and no pull-request check exercises it. `npm ci` trusts the committed
lock, so nothing re-resolves the peer graph: regenerate it (`npm install --package-lock-only`) on the merged tree and
confirm it succeeds. When a bumped package declares a peer range, confirm the workspace version satisfies it and bump
the peer too, rather than leaving a tree that only the old lock supports. Prefer the official registry, because a
local mirror writes its own URLs into `resolved` and those become part of the committed lock. The same shape applies
to any lockfile ecosystem: a green build against a frozen lock says the lock works, not that the declared ranges are
satisfiable.

A green lane also proves nothing about a branch it never ran. A lane gated behind a variable passes its strict branch
only when that variable is set: a `browser boot` lane "passed" pinned-tooltip coverage for weeks while never running
it, because the workflow in that run's merge snapshot predated the variable. The lane's log is the evidence — if the
variable does not appear in the `env:` block, the strict branch did not run.

## When a run fails before tests start

Use the [attempt comparison in CONTRIBUTING](../../../../CONTRIBUTING.md#diagnose-ci-failures). Check the run
conclusion first, then the job annotations for that attempt. A cancelled job in a failed run is not the same as a
cancelled run.

| Evidence | Action |
| --- | --- |
| No jobs and a summary saying approval expired | Have a maintainer review the latest fork revision for approval. Zero jobs alone does not establish the cause. |
| A newer run superseded this one in the same concurrency group | Check the replacement revision; do not count the superseded run as a test failure. |
| A job has no steps and GitHub says the hosted runner was not acquired | No test started. Once capacity returns, an authorized maintainer can retry just the affected CI job on the same revision. Check that the new attempt actually ran it. |
| A job was cancelled after a step started | Inspect the last step and run summary for a timeout, interruption or superseding run. Do not infer a runner shortage. |
| A step ran and failed | Preserve the original failure and investigate that step. A later pass alone does not establish a fix. |

For example, if all other jobs passed and the macOS runner was never assigned, increasing a test timeout cannot
help. Avoid rerunning the whole matrix. This guidance is for CI checks, not releases or other publishing jobs.

## A failure that reads like a code fault may be a slow network

A `browser boot` lane failed with `SIGKILL` and `timedOut: true` from [packed-profile.mjs](../../../../scripts/packed-profile.mjs).
The install had finished — pnpm printed `Done in ...` well past the script's deadline — because one registry
connection reset made pnpm retry with a ten-second backoff, and the install resolves and adds dozens of packages. The
deadline, not the code, was the cause.

The same failure appearing on a different lane and a different DSH version is the tell: a code defect does not move
between lanes. Read the log for `Done in ...` before reading it for the error, and size a deadline to the work instead
of removing it — a hung command must still fail.

## A workflow edit that parses can still truncate a step

Sharding this repository's browser-boot matrix looked correct by every static measure: the YAML parsed, the matrix
expanded to the expected jobs with the right names, and each shard's step count was balanced. It failed on the first
real run.

The cause: the script that inserted `if: matrix.shard == N` decided which steps were setup by matching keywords
against the `run:` line. For a multi-line step that line is just `run: |`, which matches nothing, so the most
important setup step (`Install DSH and pack the Mobile bundle`) was treated as an ordinary smoke and got a shard
condition inserted directly after the block opener. A YAML block scalar runs until a line indented no deeper than its
parent key, so the inserted line **ended the block**: the script became empty, DSH was never installed, and every
later smoke failed.

The static checks validated the document, not the steps. Parsing succeeds on a truncated block, the job list looks
right, and nothing in the YAML is syntactically wrong; the failure only exists when the step executes. So identify a
step by its whole item, never insert a sibling key immediately after a `run: |` opener, edit from the end so
insertions cannot shift pending indices, and re-read the parsed `run` value afterwards to confirm it is the text you
expected rather than merely non-empty.

Treat a workflow change as unverified until it has run. A local parse plus an expanded matrix is evidence about
structure only; say so when reporting, and do not describe the change as working before the jobs do.

## Before shortening a matrix, measure which number you are shortening

A DSH-version matrix costs two different things, and optimizing the wrong one shows no improvement to the person
waiting:

- **runner-minutes** is the sum over jobs, and is what a shared build cache would reduce.
- **wall clock** is the duration of the slowest job, because the jobs already run in parallel.

When the matrix was first gated by era, the slowest browser-boot job was 15.1 minutes and 12.8 after it, and setup
(checkout, `npm ci`, build, pack, Playwright) was 1.3 minutes of it. Sharing the build across the matrix would
therefore have saved runner-minutes and *nothing* in wall time, so the steps are what changed. The same arithmetic
applies to removing a version: dropping a fast job saves only runner-minutes, while wall clock moves only when the
slowest job is the one gone.

Reaching a much lower wall clock needs the heavy jobs sharded, which is a larger workflow change and should be its own
task with its own review.

What must stay on every version is the compatibility contract itself: the plugin installs and boots. What can be
sampled is the UI suite that measures our injection against upstream's DOM, because upstream's DOM changes between
minor releases rather than patch releases. One representative per era keeps the structural coverage while every
version still proves it boots.

The measurement is a few `gh api .../jobs` calls and the job timestamps; do it before editing the matrix, and state
which of the two numbers a change is meant to move.

## Trim the heavy jobs by changed path, not by a workflow filter

A workflow level `paths:` filter is the wrong place to save runner minutes. It stops the whole workflow from
starting, so a documentation only pull request reports no check at all: the required status checks are never
created, and branch protection waits for a check that will never arrive. The required checks keep their names
and stay unconditional — `tests/ci-reliability.test.ts` asserts the exact dependency lists of every lane and the
six names branch protection matches — and only the optional heavy lanes decide for themselves.

`scripts/ci-path-classifier.mjs` is that decision. It reads the event and the changed paths — the merge base of
a pull request, both sides of a rename, the whole push of a push — and prints one flag per optional lane. Two
rules matter more than the table itself: a path the table does not cover selects every lane, and a change set
that cannot be established (a shallow checkout, a missing object, a broken diff, an event the script does not
understand) selects every lane too. A lane is never skipped because the selection was uncertain.

The selection reaches the lanes through the outputs of a `select` job, so a lane reads `needs.select.outputs[...]`.
A lane the required check already gates keeps that dependency first; a lane that never depended on the required
check keeps not depending on it and waits for the selection only. Two standalone workflows keep their own path
selection outside the general classifier: `ios-preview.yml` keeps `apps/ios/scripts/select-preview-ci.mjs` and its
own `full` fallback, and `harmony.yml` keeps its workflow-level `paths:` filter (it builds an unsigned preview HAP
and owns no required branch-protection status check). Do not fold either into the general classifier.

Use `!cancelled()` so a superseded run stops even when selection fails. Group pushes by commit so a later
docs-only push cannot cancel checks for earlier source changes. A lane condition reads `!= 'false'`, not `== 'true'`. The path selection skips a lane only when it says so: a
missing output has to run the lane, because the opposite would turn every optional check off at once. A lane
can still be skipped by a failed prerequisite check: `dsh-compatibility` gates the browser boot, push and
cloudflared lanes, so a skipped lane does not always mean that the changed paths did not reach it.

The table has to know where the checks really run. The `scripts/check-*.mjs` scripts run inside the required
Gateway check through `npm run verify` — except `scripts/check-packed-profile.mjs`, which `verify` does not
contain: the browser boot matrix and the push lanes run it, and the Gateway only imports the module that calls
it. `tests/ci-path-lane-scripts.test.ts` derives the lanes from the workflow files and asserts that every file
a lane executes or reads selects that lane, unless a required lane runs the very same script. A file that a
required lane merely reads is not covered by it: reading a file is not the contract of the lane that validates
it.

That assertion is the discipline, not a convenience. A classification table is a claim about where the checks
live, and the claim rots as soon as a script moves, a lane is added, or a check is read by a job that never
runs it. Three real checks were dropped by a table that looked right: the Windows sidecar pin originally ran only
in the client lane, so changing the pin source skipped the comparison (now also in `verify`); the packed
profile contract was not in `npm run verify` at all, so nothing required ran it; and two Android sources the
plugin's own smoke tests read were not selected by the Android rule. Keep the invariant test: a new script that
a lane runs has to select that lane, and a new lane has to say which paths it owns.

The DSH runtime cache of the browser boot matrix restores the installed `@deepseek-ai/dsh` tree of one
version. CI and the scheduled sweep save it only after all smokes pass. Manual dispatch checks the expected
commit against the dispatch SHA before expanding the matrix. The install step always runs; a cache hit saves the downloads of that runtime, not the step itself.
The packed Mobile bundle comes from this repository alone, so a hit cannot change the artifact. What a hit
saves is not measured: compare the job durations with `gh api .../jobs` after the first real run before any
number is claimed.

The version matrix stays whole on a pull request and runs in full on a schedule.
[ci-matrix-schedule.yml](../../../../.github/workflows/ci-matrix-schedule.yml) sweeps the same ten versions
on `main`, and `tests/ci-path-workflows.test.ts` asserts that the sweep and the pull request lane cover the
same versions and the same steps. Shortening the matrix itself is a different decision: it belongs to the
compatibility policy — the rolling window and its current size are recorded in
[Rolling upstream version support](compatibility-and-upstream.md#rolling-upstream-version-support), not to a speed change.
