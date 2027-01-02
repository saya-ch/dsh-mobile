---
name: dsh-mobile-collaboration-release
description: >-
  Use for DSH Mobile issue triage, PR review and merging, REVIEW.md criteria, contributor credit,
  concurrent edits, bilingual documentation, mobile-skill locale parity and site catalog changes.
  Prepare, publish or verify independent plugin, Android APK, Windows and component releases,
  including signatures, checksums and download links.
  用于 Issue/PR 审查合并、REVIEW.md 标准、贡献者署名、并行编辑、双语文档、站点目录、mobile-skill locale 与独立发版流程。
---

# DSH Mobile collaboration and releases

**Keep this skill current.** Follow the [shared update rules](../dsh-mobile-maintenance/SKILL.md#keep-this-skill-useful) when an authorized change affects this guidance.

Read the [shared maintenance rules](../dsh-mobile-maintenance/SKILL.md) once. Check the request's authorization and the current [contribution and release procedure](../../../CONTRIBUTING.md).

- For review or integration, use [PR and issue work](../dsh-mobile-maintenance/references/collaboration-and-releases.md#pr-and-issue-work). Check the current head, inspect PR review-bot conclusions before merge or release, preserve accepted author commits, and verify the actual merge tree. For parallel edits, assign [disjoint file scopes](../dsh-mobile-maintenance/references/collaboration-and-releases.md#concurrent-maintainer-edits).
- For documentation, follow [Documentation](../dsh-mobile-maintenance/references/collaboration-and-releases.md#documentation), **always update both Chinese and English paired documents in the same change** and match intra-doc links to the document's language (for example, `README.md` → `CHANGELOG.zh-CN.md`, `README.en.md` → `CHANGELOG.md`), verify claims against owning source (keeping uppercase/secondary docs free of stale `"unreleased"`/`"future"` wording and hardcoded line numbers, and keeping bilingual safety warnings aligned), keep `REVIEW.md` and `SOURCERY.md` aligned, and run `npm run check:docs`. A change to a management route, a channel field, a pairing format or a diagnostic also changes the bundled access skill, so update `packages/mobile-skill/` in the same change: see [the live contract](../dsh-mobile-maintenance/references/packaging-and-components.md#the-bundled-access-skill-is-a-live-contract-not-documentation). For `/en/` routes or `docs/SITE_INDEX.json`, check [the bilingual site and CDN catalog](../dsh-mobile-maintenance/references/collaboration-and-releases.md#public-bilingual-site-and-docs-catalog).
- For releases, identify the [independent version owner](../dsh-mobile-maintenance/references/collaboration-and-releases.md#independent-versions). Follow [preparation and publication](../dsh-mobile-maintenance/references/collaboration-and-releases.md#prepare-then-publish-only-when-authorized) for the authorized track. Verify the exact candidate, then independently check public artifacts and reconcile partial publication before retrying.
- For updating maintenance guidance itself, follow [maintain the guidance](../dsh-mobile-maintenance/references/collaboration-and-releases.md#maintain-the-guidance).

Use [tests and CI](../dsh-mobile-testing-ci/SKILL.md) for check failures. Select [plugin](../dsh-mobile-plugin/SKILL.md), [Android](../dsh-mobile-android-ui/SKILL.md) or [Windows](../dsh-mobile-windows/SKILL.md) for product-specific evidence. For workspace cleanup, use the shared entry's [local workspace hygiene route](../dsh-mobile-maintenance/SKILL.md#choose-the-relevant-maintenance-route).
