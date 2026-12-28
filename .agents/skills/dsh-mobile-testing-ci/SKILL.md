---
name: dsh-mobile-testing-ci
description: >-
  Use for DSH Mobile flaky tests, timeouts, leaked ports or processes, shared fixtures,
  late callbacks and teardown failures. Diagnose GitHub Actions failures, missing runners,
  skipped jobs, dependency locks, green checks on a behind branch, path selection, DSH version
  matrices, iOS preview and HarmonyOS checks.
  用于测试稳定性、异步竞态、夹具清理、负对照、GitHub Actions 排查、路径选择、版本矩阵及 iOS/HarmonyOS（鸿蒙）构建检查。
---

# DSH Mobile tests and CI

**Keep this skill current.** Follow the [shared update rules](../dsh-mobile-maintenance/SKILL.md#keep-this-skill-useful) when an authorized change affects this guidance.

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once. Use the relevant section below and the current [check commands](../../../CONTRIBUTING.md).

## Test and fixture reliability

- For a flaky assertion, inspect [choose evidence for the changed behavior](../dsh-mobile-maintenance/references/testing-and-fixtures.md#choose-evidence-for-the-changed-behavior).
- Use negative controls and single-source copies: [a copy nobody reads still drifts](../dsh-mobile-maintenance/references/testing-and-fixtures.md#a-copy-nobody-reads-still-drifts), [confirm the guard actually guards](../dsh-mobile-maintenance/references/testing-and-fixtures.md#confirm-the-guard-actually-guards), and [a fixture can be the thing that is wrong](../dsh-mobile-maintenance/references/testing-and-fixtures.md#a-fixture-can-be-the-thing-that-is-wrong).
- For iOS delegates, keep [Objective-C delegate callbacks synchronous](../dsh-mobile-maintenance/references/testing-and-fixtures.md#keep-objective-c-delegate-callbacks-synchronous).
- Acquire resources under [isolate acquired resources](../dsh-mobile-maintenance/references/testing-and-fixtures.md#isolate-acquired-resources), follow [control asynchronous timing](../dsh-mobile-maintenance/references/testing-and-fixtures.md#control-asynchronous-timing) through late results, and finish with [clean up and verify failures](../dsh-mobile-maintenance/references/testing-and-fixtures.md#clean-up-and-verify-failures).
- Keep root-cause discipline with [investigate without masking the failure](../dsh-mobile-maintenance/references/testing-and-fixtures.md#investigate-without-masking-the-failure).
- When a fix changes how much work a request does, [count the work a fix removes](../dsh-mobile-maintenance/references/testing-and-fixtures.md#count-the-work-a-fix-removes) instead of asserting it.

## Continuous integration

- For a failed run or a green check on a behind branch, identify the attempt, job, head and [a green check describes one merge snapshot](../dsh-mobile-maintenance/references/continuous-integration.md#a-green-check-describes-one-merge-snapshot).
- If no tests started, check [when a run fails before tests start](../dsh-mobile-maintenance/references/continuous-integration.md#when-a-run-fails-before-tests-start) first.
- A step that looks like a code fault may be [a failure that reads like a code fault may be a slow network](../dsh-mobile-maintenance/references/continuous-integration.md#a-failure-that-reads-like-a-code-fault-may-be-a-slow-network).
- A workflow edit that parses can still [truncate a step](../dsh-mobile-maintenance/references/continuous-integration.md#a-workflow-edit-that-parses-can-still-truncate-a-step).
- Before shortening a matrix, apply [before shortening a matrix, measure which number you are shortening](../dsh-mobile-maintenance/references/continuous-integration.md#before-shortening-a-matrix-measure-which-number-you-are-shortening) and check [rolling upstream version support](../dsh-mobile-maintenance/references/compatibility-and-upstream.md#rolling-upstream-version-support).
- For workflow or lock changes, verify [trim the heavy jobs by changed path, not by a workflow filter](../dsh-mobile-maintenance/references/continuous-integration.md#trim-the-heavy-jobs-by-changed-path-not-by-a-workflow-filter) (including the `ios-preview.yml` and `harmony.yml` exceptions).

Use [plugin compatibility](../dsh-mobile-plugin/SKILL.md) for packed DSH behavior and [collaboration and release](../dsh-mobile-collaboration-release/SKILL.md) for integration or publication decisions. Record which checks actually ran and what remains unverified.
