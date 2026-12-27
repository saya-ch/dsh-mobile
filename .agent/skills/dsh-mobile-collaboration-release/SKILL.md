---
name: dsh-mobile-collaboration-release
description: >-
  Use for DSH Mobile issue triage, PR review and merging, contributor credit, concurrent edits,
  bilingual documentation and site catalog changes. Prepare, publish or verify independent plugin,
  Android APK, Windows and component releases, including signatures, checksums and download links.
---

# DSH Mobile collaboration and releases

**Keep this skill current.** When verified behavior, architecture or a durable requirement changes a maintenance decision, update the owning guidance alongside the authorized change. For a read-only review, report the finding. Link the source or test, replace superseded advice and keep one-off results out of the skill. See [maintenance guidance](../dsh-mobile-maintenance/references/collaboration-and-releases.md#maintain-the-guidance).

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once. Check the request's authorization and the current [contribution and release procedure](../../../CONTRIBUTING.md).

- For review or integration, use [PR and issue work](../dsh-mobile-maintenance/references/collaboration-and-releases.md#pr-and-issue-work). Check the current head, preserve accepted author commits and verify the actual merge tree. For parallel edits, assign [disjoint file scopes](../dsh-mobile-maintenance/references/collaboration-and-releases.md#concurrent-maintainer-edits).
- For documentation, follow the [affected guide](../dsh-mobile-maintenance/references/collaboration-and-releases.md#documentation) and run the documentation check. For `/en/` routes or `docs/SITE_INDEX.json`, check [the bilingual site and CDN catalog](../dsh-mobile-maintenance/references/collaboration-and-releases.md#public-bilingual-site-and-docs-catalog).
- For releases, identify the [independent version owner](../dsh-mobile-maintenance/references/collaboration-and-releases.md#independent-versions). Follow [preparation and publication](../dsh-mobile-maintenance/references/collaboration-and-releases.md#prepare-then-publish-only-when-authorized) for the authorized track. Verify the exact candidate, then independently check public artifacts and reconcile partial publication before retrying.

Use [tests and CI](../dsh-mobile-testing-ci/SKILL.md) for check failures. Select [plugin](../dsh-mobile-plugin/SKILL.md), [Android](../dsh-mobile-android-ui/SKILL.md) or [Windows](../dsh-mobile-windows/SKILL.md) for product-specific evidence. Before reclaiming disk space, read [local workspace hygiene](../dsh-mobile-maintenance/references/local-workspace.md).
