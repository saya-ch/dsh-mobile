# Live task progress API

Read-only Host view of local agent Sessions for paired phones and home-screen
widgets. It answers "what is each task doing right now" without scraping the
rendered page.

Source: [`src/task-progress.ts`](../src/task-progress.ts) (tracker) and
[`src/gateway.ts`](../src/gateway.ts) (transport).

## Privacy and bounds

The tracker folds the public `session/event` bus and keeps **structural
metadata only**: opaque ids and counters, a closed activity enum, a validated
tool name and the bounded Session title. Prompts, tool arguments and tool output
never enter the record, so the payload is safe on a lock screen or a widget.

| Bound | Value |
| --- | --- |
| Retained Sessions | 32 (settled ones evicted first) |
| Settled retention | 30 minutes |
| Title | 80 Unicode code points, control characters folded; whole-value drop via `boundedSensitiveText` ([`src/sensitive-text.ts`](../src/sensitive-text.ts)) when matching sensitive patterns (URLs, paths, JWTs, API keys/tokens, private-key headers, or secret prose) |
| Tool name | `[A-Za-z0-9_.:-]`, at most 64 characters; anything else is dropped |
| Fan-out coalescing | 500 ms trailing window |

## Snapshot endpoint

```
GET /mobile-access/tasks
```

Authentication is the paired-device session used by
`/mobile-access/background-events` (renew it with
`POST /mobile-access/auth/native-renew`). A mobile document view header is
**not** required: a widget has no WebView.

```json
{
  "version": 1,
  "generatedAt": 1765250000000,
  "tasks": [
    {
      "sessionId": "session-1",
      "title": "Fix login",
      "state": "running",
      "turn": 2,
      "step": 1,
      "activity": "tool",
      "tool": "bash",
      "startedAt": 1765249990000,
      "updatedAt": 1765250000000
    }
  ]
}
```

- `200` with `Cache-Control: no-store`.
- `401` without a valid paired session.
- `405` for a non-GET method, `400` for a query string.
- Order is attention-first (`waiting`, `running`, `failed`, `cancelled`,
  `completed`, `idle`), then most recently updated.

Optional keys are omitted, never `null`. `parentSessionId` appears only for a
subagent Session.

## Stream events

The existing background stream carries progress as two additional SSE events:

```
GET /mobile-access/background-events
```

| Event | When | Data |
| --- | --- | --- |
| `task-progress-snapshot` | once on connect (production LAN/Remote gateways always wire `setTaskProgressSource` and emit `tasks: []` if none exist yet) | the current snapshot (same schema as above) |
| `task-progress` | on every coalesced change | the full snapshot (not a delta) |
| `task-notify` | unchanged | completed root turn |
| `device-revoked` | unchanged | this device was revoked |

The full snapshot is deliberately repeated instead of a delta: consumers stay
stateless after a reconnect, and the payload is bounded. Older Apps ignore
unknown event names, so the stream stays backward compatible.

## State mapping

| Session event | Progress effect |
| --- | --- |
| `turn/start` | `running`, `thinking`, new `startedAt` |
| `step/start` | `running`, keeps the current activity |
| `assistant/message` | `thinking` (does not clear `waiting`) |
| `tool/call` | `tool` + tool name; a waiting tool in `DEFAULT_WAITING_TOOLS` (`ask_user_question`, `askuserquestion`, `ask_user`, `ask_question`, `question`, `exit_plan_mode`) becomes `waiting` |
| `tool/result` | back to `thinking`, clears the tool |
| `turn/end` | `completed` / `failed` / `cancelled` / `idle` from the reason kind (`stateForTurnEnd`, including `max-tokens` / `blocked` → `failed` and `forked` / `rejected` → `cancelled`) |
| anything else | only `updatedAt` advances |

A closed turn stays closed: late events of the same turn cannot revive activity
or rewrite an accepted outcome. A stale turn never regresses a newer one. When
DSH provides the optional subagent runtime, a root `turn/end` with `completed`
stays `running` until teammates finish (and falls back to `idle` if the
30-minute outcome window expires before settlement).

## Limits

- The API reports what the Host observed since the plugin started; it is not a
  durable history. A restart begins with an empty snapshot.
- Tool detail is limited to the tool name. Arguments and results are
  intentionally unavailable.
- The snapshot is a full replacement, so a consumer should render the latest
  one rather than merge.
- Consumer differences: Android `0.8.20` records `task-progress-snapshot` (on
  both background and foreground SSE streams) and `GET /mobile-access/tasks`
  responses in `replay_history` for eligible succeeded root tasks (`state == DONE`
  and `parentSessionId == null`) so those retained completions do not re-alert;
  failed or cancelled tasks in an initial snapshot are not covered by
  `replay_history`. Windows `BackgroundEventWatcher` consumes `task-notify` and
  `device-revoked` only.
