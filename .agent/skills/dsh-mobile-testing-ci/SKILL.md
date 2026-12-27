---
name: dsh-mobile-testing-ci
description: >-
  Use for DSH Mobile flaky tests, timeouts, leaked ports or processes, shared fixtures,
  late callbacks and teardown failures. Diagnose GitHub Actions failures, missing runners,
  skipped jobs, dependency locks, green checks on a behind branch, path selection and DSH version matrices.
---

# DSH Mobile tests and CI

**Keep this skill current.** Follow the [shared update rules](../dsh-mobile-maintenance/SKILL.md#keep-this-skill-useful) when an authorized change affects this guidance.

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once. Use the relevant section below and the current [check commands](../../../CONTRIBUTING.md).

- For a flaky assertion, inspect [fixture reliability](../dsh-mobile-maintenance/references/testing-and-fixtures.md#choose-evidence-for-the-changed-behavior). Check the actual consumer, reproduce the failure and use a negative control to show the guard catches it: [a copy nobody reads still drifts](../dsh-mobile-maintenance/references/testing-and-fixtures.md#a-copy-nobody-reads-still-drifts), [confirm the guard actually guards](../dsh-mobile-maintenance/references/testing-and-fixtures.md#confirm-the-guard-actually-guards), and [a fixture can be the thing that is wrong](../dsh-mobile-maintenance/references/testing-and-fixtures.md#a-fixture-can-be-the-thing-that-is-wrong). For races, follow [asynchronous timing](../dsh-mobile-maintenance/references/testing-and-fixtures.md#control-asynchronous-timing) through late results and [cleanup](../dsh-mobile-maintenance/references/testing-and-fixtures.md#clean-up-and-verify-failures). Acquire resources under [isolation](../dsh-mobile-maintenance/references/testing-and-fixtures.md#isolate-acquired-resources), keep [Objective-C delegate callbacks synchronous](../dsh-mobile-maintenance/references/testing-and-fixtures.md#keep-objective-c-delegate-callbacks-synchronous), and [investigate without masking the failure](../dsh-mobile-maintenance/references/testing-and-fixtures.md#investigate-without-masking-the-failure).
- When a fix changes how much work a request does, [count the work a fix removes](../dsh-mobile-maintenance/references/testing-and-fixtures.md#count-the-work-a-fix-removes) instead of asserting it.
- For a failed run or a green check on a behind branch, identify the attempt, job, head and [tested merge snapshot](../dsh-mobile-maintenance/references/continuous-integration.md#a-green-check-describes-one-merge-snapshot). A step that looks like a code fault may be [a slow network](../dsh-mobile-maintenance/references/continuous-integration.md#a-failure-that-reads-like-a-code-fault-may-be-a-slow-network). If no tests started, check [runner acquisition and cancellation](../dsh-mobile-maintenance/references/continuous-integration.md#when-a-run-fails-before-tests-start) first.
- For workflow or lock changes, inspect [CI](../dsh-mobile-maintenance/references/continuous-integration.md#a-green-check-describes-one-merge-snapshot) and verify [path selection](../dsh-mobile-maintenance/references/continuous-integration.md#trim-the-heavy-jobs-by-changed-path-not-by-a-workflow-filter) against the affected jobs. A workflow edit that parses can still [truncate a step](../dsh-mobile-maintenance/references/continuous-integration.md#a-workflow-edit-that-parses-can-still-truncate-a-step), and shortening a matrix has its own [measurement rule](../dsh-mobile-maintenance/references/continuous-integration.md#before-shortening-a-matrix-measure-which-number-you-are-shortening). For matrix changes, check [upstream support](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#rolling-upstream-version-support) and measure runtime and coverage.

Use [plugin compatibility](../dsh-mobile-plugin/SKILL.md) for packed DSH behavior and [collaboration and release](../dsh-mobile-collaboration-release/SKILL.md) for integration or publication decisions. Record which checks actually ran and what remains unverified.
