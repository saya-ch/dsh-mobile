# One response alert for team work

The gateway should announce the lead's final response, not each handoff. In a synthetic replay the current gateway produced a response on an empty lead turn with children still working and another for a nested child whose creator was offline. Neither observation identifies the exact events on a particular phone.

## Approaches

Use the shared host filter before Apple or Web Push delivery. This keeps both channels consistent without an app rebuild. An Apple-only change duplicates policy and leaves Web Push noisy. A longer timer delays ordinary responses but still leaks alerts from slower teammates.

## Behavior and constraints

Use the optional public DSH subagent service to identify a live agent's actual root and wait for progressing work without blocking the agent loop. A newer turn or incoming message supersedes a waiting response. Emit only a still-current response after the tree settles. Never delay questions, approvals, plans, failures or goals behind this wait. Preserve independent forks, isolated conversations and legacy behavior when the optional service is unavailable. Do not retain response text.

Work only on the isolated gateway branch based on v0.9.19. No native project, installed plugin, profile, pairing, version or deployment changes. Verify with controlled host events, teardown cases and the project suite; those checks are not a physical iPhone delivery test.
