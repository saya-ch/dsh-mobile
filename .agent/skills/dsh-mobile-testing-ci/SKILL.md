---
name: dsh-mobile-testing-ci
description: >-
  Use for DSH Mobile flaky tests, timeouts, leaked ports or processes, shared fixtures,
  late callbacks and teardown failures. Diagnose GitHub Actions failures, missing runners,
  skipped jobs, dependency locks, green checks on a behind branch, path selection and DSH version matrices.
---

# DSH Mobile tests and CI

**Keep this skill current.** When verified behavior, architecture or a durable requirement changes a maintenance decision, update the owning guidance alongside the authorized change. For a read-only review, report the finding. Link the source or test, replace superseded advice and keep one-off results out of the skill. See [maintenance guidance](../dsh-mobile-maintenance/references/collaboration-and-releases.md#maintain-the-guidance).

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once. Use the relevant section below and the current [check commands](../../../CONTRIBUTING.md).

- For a flaky assertion, inspect [fixture reliability](../dsh-mobile-maintenance/references/testing-and-fixtures.md). Check the actual consumer, reproduce the failure and use a negative control to show the guard catches it. For races, follow [asynchronous timing](../dsh-mobile-maintenance/references/testing-and-fixtures.md#control-asynchronous-timing) through late results and [cleanup](../dsh-mobile-maintenance/references/testing-and-fixtures.md#clean-up-and-verify-failures).
- For a failed run or a green check on a behind branch, identify the attempt, job, head and [tested merge snapshot](../dsh-mobile-maintenance/references/continuous-integration.md#a-green-check-describes-one-merge-snapshot). If no tests started, check [runner acquisition and cancellation](../dsh-mobile-maintenance/references/continuous-integration.md#when-a-run-fails-before-tests-start) first.
- For workflow or lock changes, inspect [CI](../dsh-mobile-maintenance/references/continuous-integration.md) and verify [path selection](../dsh-mobile-maintenance/references/continuous-integration.md#trim-the-heavy-jobs-by-changed-path-not-by-a-workflow-filter) against the affected jobs. For matrix changes, check [upstream support](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#rolling-upstream-version-support) and measure runtime and coverage.

Use [plugin compatibility](../dsh-mobile-plugin/SKILL.md) for packed DSH behavior and [collaboration and release](../dsh-mobile-collaboration-release/SKILL.md) for integration or publication decisions. Record which checks actually ran and what remains unverified.
