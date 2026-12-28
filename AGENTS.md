# Agent maintenance

DSH Mobile is a standalone community plugin with an Android App and a portable Windows client (`apps/windows/`). The three products release on independent tracks (`v*`, `android-v*`, `windows-v*`); the Windows client's own version lives in its project file and is never advanced by a plugin or App change. Keep plugin work in this repository. DSH source and installed frontend artifacts are read-only: inspect them to diagnose failures, but do not patch or rewrite them to implement a Mobile fix. Use documented plugin extension points or retain an isolated upstream reproduction when the owning behavior cannot be repaired here. Upgrading a user's DSH installation remains a separate operation.

For implementation, DSH compatibility, PR/issue review, device debugging, desktop UI review or release work, read [dsh-mobile-maintenance](.agents/skills/dsh-mobile-maintenance/SKILL.md), then only the references relevant to the task. [CONTRIBUTING.md](CONTRIBUTING.md) owns the check commands and release procedure, and [REVIEW.md](REVIEW.md) owns the repository-specific review criteria; the skill supplies maintenance-specific decision guidance. For a documentation-only edit, consult the affected guide, follow the bilingual site rules, and run `npm run check:docs`; for maintenance skill edits, also run `npm run check:maintenance-skill-routing`.

Preserve original contributor commits, unrelated local changes, stored pairings, the established Android signer and each release track's own version. A request to inspect does not authorize merging, replying, closing issues, replacing a user's installed software/profile or publishing; preparation is not publication. Owned isolated test installations are diagnostic fixtures, not changes to the user's normal installation. A pull request whose work is accepted must end merged, never closed — its contribution record and the author's standing depend on the merge.

## Work in parallel, and give each task its own files

One agent working a multi-part change in sequence costs more rounds than the work needs and produces weaker evidence, because nothing is re-derived by a second reader. Delegate by default once a task has genuinely separable parts, and keep the integrations and the final diff for the agent that answers to the user.

Split so that no two writers touch the same file, and record each task's file scope before it starts. Independent review is not a formality: send a change to a reader who did not write it, and to one more that starts from the assumption the change is wrong. A reviewer that only confirms repeats the author's blind spot — the rule that keeps this repository honest is that the second reader must be able to contradict the first, and a claim of "already fixed" needs the reversed change shown to restore the symptom.

Give each task the context to finish without the conversation: the paths, the observed behavior, the evidence already collected and the acceptance check. A delegate that has to guess will either stall or invent. Collect its result, verify the parts it asserts against the tree yourself, and treat unverified claims as unverified rather than as work done.

Do not run a single writer to completion on a batch that has independent tracks. Reading, research, verification and the per-area implementation run concurrently; the integration, the cross-cutting edits and the judgement calls stay with one agent. When two tasks must touch the same file, order them instead of racing.

Maintain the skill when demonstrated behavior invalidates its guidance or reveals a reusable maintenance lesson. Link the owning source, test or guide; replace superseded advice rather than accumulating contradictory rules. Keep current versions, pending tasks and one-off test results in their existing owners, not in the skill. Do not add a new rule for a purely local or mechanical edit.

Agents that do not read `AGENTS.md` automatically should load the skill explicitly. This repository entrypoint does not install global agent settings or authorize background actions.
